import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { prisma } from '@/lib/db';
import { loadCatalog } from '@/lib/collected/catalogs';
import { configureAutomation, readAutomationPolicy } from '@/lib/collected/automation';
import { assertCollectedOrigin } from '@/lib/collected/origin';
import { CollectedError } from '@/lib/collected/pilots';
import { configurePublication, publicationMode, publicationSwitch } from '@/lib/collected/publication';

export const dynamic = 'force-dynamic';
async function admin(request: NextRequest) {
    if (process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') throw new CollectedError(404, 'Not found');
    // Scheduled authority can only be granted through a real admin session, never an API key.
    const token = await getToken({ req: request });
    const id = token?.id || token?.sub;
    if (!id || token?.error || request.headers.has('x-omnibus-user') || request.headers.has('x-api-key')) throw new CollectedError(401, 'Administrator session required');
    const user = await prisma.user.findUnique({ where: { id: String(id) }, select: { id: true, role: true } });
    if (user?.role !== 'ADMIN') throw new CollectedError(403, 'Administrator required');
    return user;
}
function failure(error: unknown) {
    return NextResponse.json({ error: error instanceof CollectedError ? error.message : 'Automation operation failed' }, { status: error instanceof CollectedError ? error.status : 503 });
}
export async function GET(request: NextRequest) {
    try {
        await admin(request);
        const policy = await readAutomationPolicy();
        const catalog = await loadCatalog();
        const last = await prisma.systemSetting.findUnique({ where: { key: 'collected_automation_status_v1' } });
        return NextResponse.json({ enabled: policy?.enabled || false, maxPerDay: policy?.maxPerDay || 1,
            run: catalog.runs.length === 1 ? catalog.runs[0].title : `${catalog.runs.length} reviewed completed runs`, editions: Object.keys(catalog.editions).length, issues: catalog.runs.reduce((n,r) => n + r.requiredMainNumbers.length,0),
            manifestSha256: catalog.fingerprint, lastStatus: last?.value ? JSON.parse(last.value) : null,
            workerEnabled: process.env.OMNIBUS_COLLECTED_AUTOMATION === 'on', transfersEnabled: process.env.OMNIBUS_COLLECTED_TRANSFERS === 'on',
            publication: publicationSwitch() ? await publicationMode() : 'not_implemented', publicationSwitch: publicationSwitch(), retirement: 'disabled' });
    } catch (error) { return failure(error); }
}
export async function POST(request: NextRequest) {
    try {
        assertCollectedOrigin(request);
        const user = await admin(request);
        if (Number(request.headers.get('content-length') || 0) > 1024) throw new CollectedError(413, 'Request too large');
        const text = await request.text();
        if (text.length > 1024) throw new CollectedError(413, 'Request too large');
        let body;
        try { body = JSON.parse(text); } catch { throw new CollectedError(400, 'Invalid JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CollectedError(400, 'Invalid policy');
        if (body.operation === 'run') {
            const policy = await readAutomationPolicy();
            if (!policy?.enabled || process.env.OMNIBUS_COLLECTED_AUTOMATION !== 'on') throw new CollectedError(409, 'Enable the reviewed automation policy first');
            const { omnibusQueue } = await import('@/lib/queue');
            await omnibusQueue.add('COLLECTED_RECONCILE', { type: 'COLLECTED_RECONCILE' }, { jobId: 'collected-check-' + Math.floor(Date.now() / 60000), attempts: 1 });
            return NextResponse.json({ queued: true });
        }
        if (body.operation === 'publication') {
            const saved = await configurePublication(user.id, body.enabled);
            return NextResponse.json({ publication: saved.enabled ? 'automatic' : 'paused' });
        }
        const policy = await configureAutomation(user.id, body.enabled, body.authorizedSource, body.maxPerDay);
        return NextResponse.json({ enabled: policy.enabled, maxPerDay: policy.maxPerDay, scope: policy.scope, manifestSha256: policy.manifestSha256 });
    } catch (error) { return failure(error); }
}
