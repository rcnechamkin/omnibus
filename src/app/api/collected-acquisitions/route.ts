import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { prisma } from '@/lib/db';
import { resolveOnBehalf, wantsOnBehalf } from '@/lib/on-behalf';
import { CollectedError } from '@/lib/collected/pilots';
import { changeSelection, createIntent, discover, ownedIntent, publicIntent, reconcile, selectCandidate, submit } from '@/lib/collected/service';
import { validateIntent } from '@/lib/collected/validate';
import { assertCollectedOrigin } from '@/lib/collected/origin';
import { approveIdentity, publicationSummary, publicationSwitch } from '@/lib/collected/publication';

// Attach the plain publication journal state (never paths or hashes) while publication is on.
async function withPublication(rows: Parameters<typeof publicIntent>[0][]) {
    const views = rows.map(row => ({ ...publicIntent(row), publicationState: null as ReturnType<typeof publicationSummary> }));
    if (!publicationSwitch() || !rows.length) return views;
    const journal = await prisma.collectedPublication.findMany({ where: { acquisitionId: { in: rows.map(r => r.id) } },
        select: { acquisitionId: true, state: true, waitReason: true, holdReason: true, adoption: true, approvedAt: true } });
    return views.map(view => ({ ...view, publicationState: publicationSummary(journal.find(j => j.acquisitionId === view.id)) }));
}

export const dynamic = 'force-dynamic';

async function actor(request: NextRequest) {
    if (process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') throw new CollectedError(404, 'Not found');
    const onBehalf = wantsOnBehalf(request.nextUrl.pathname, request.method, request.headers);
    const token = onBehalf ? await resolveOnBehalf(request, 'collected edition intent') : await getToken({ req: request });
    const id = token?.id || token?.sub;
    if (!token || !id || ('error' in token && token.error)) throw new CollectedError(401, 'Unauthorized');
    const user = await prisma.user.findUnique({ where: { id: String(id) }, select: { id: true, role: true, canRequest: true } });
    if (!user || (onBehalf && user.role === 'ADMIN')) throw new CollectedError(401, 'Unauthorized');
    return { ...user, admin: !onBehalf && user.role === 'ADMIN' };
}

function failure(error: unknown) {
    return NextResponse.json({ error: error instanceof CollectedError ? error.message : 'Collected acquisition operation failed' },
        { status: error instanceof CollectedError ? error.status : 503 });
}

export async function GET(request: NextRequest) {
    try {
        const user = await actor(request);
        const id = request.nextUrl.searchParams.get('id');
        if (id) return NextResponse.json((await withPublication([await ownedIntent(id, user.id, user.admin)]))[0]);
        const rows = await prisma.collectedAcquisition.findMany({ where: user.admin ? {} : { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 50 });
        return NextResponse.json(await withPublication(rows));
    } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest) {
    try {
        assertCollectedOrigin(request);
        const user = await actor(request);
        if (!user.admin && !user.canRequest) throw new CollectedError(403, 'Request permission required');
        if (Number(request.headers.get('content-length') || 0) > 8192) throw new CollectedError(413, 'Request too large');
        const text = await request.text();
        if (text.length > 8192) throw new CollectedError(413, 'Request too large');
        let body;
        try { body = JSON.parse(text); } catch { throw new CollectedError(400, 'Invalid JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CollectedError(400, 'Invalid operation');
        if (body.operation === 'create') return NextResponse.json(publicIntent(await createIntent(user.id, body.idempotencyKey, body.pilotId)), { status: 201 });
        const row = await ownedIntent(body.id, user.id, user.admin);
        const owner = await prisma.user.findUnique({ where: { id: row.userId }, select: { role: true, canRequest: true } });
        if ((!owner || (owner.role !== 'ADMIN' && !owner.canRequest)) && !['reconcile', 'validate', 'approveIdentity'].includes(body.operation)) {
            throw new CollectedError(403, 'Intent owner no longer has Request permission');
        }
        if (body.operation === 'search') return NextResponse.json(publicIntent(await discover(row)));
        if (body.operation === 'select') return NextResponse.json(publicIntent(await selectCandidate(row, body.candidateId)));
        if (body.operation === 'changeSelection') return NextResponse.json(publicIntent(await changeSelection(row)));
        if (!user.admin) throw new CollectedError(403, 'A session-authenticated administrator must approve transfer and validation');
        if (body.operation === 'submit') return NextResponse.json(publicIntent(await submit(row, user.id, body.authorizedSource)));
        if (body.operation === 'reconcile') return NextResponse.json(publicIntent(await reconcile(row)));
        if (body.operation === 'validate') return NextResponse.json(publicIntent(await validateIntent(row)));
        if (body.operation === 'approveIdentity') {
            // Administrator session only: never an API key, on-behalf header or member.
            if (request.headers.has('x-api-key') || request.headers.has('x-omnibus-user')) throw new CollectedError(403, 'A session-authenticated administrator must approve identity');
            await approveIdentity(row, user.id, body.note);
            return NextResponse.json((await withPublication([row]))[0]);
        }
        throw new CollectedError(400, 'Unknown operation');
    } catch (error) { return failure(error); }
}
