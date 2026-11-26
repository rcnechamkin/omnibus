import { NextRequest, NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { loadCatalog } from '@/lib/collected/catalogs';
import { readAutomationPolicy } from '@/lib/collected/automation';
import { REVIEW_KEY_PREFIX } from '@/lib/collected/release-choice';
import { publicationMode, publicationSummary, publicationSwitch } from '@/lib/collected/publication';
import { buildDashboard } from '@/lib/collected/dashboard';
import { CollectedError } from '@/lib/collected/pilots';

export const dynamic = 'force-dynamic';
async function quietCount() {
    const catalog = process.env.OMNIBUS_COLLECTED_CATALOG_FILE;
    if (!catalog) return null;
    try {
        const file = await fs.open(path.join(path.dirname(catalog), 'quiet.json'), 'r');
        let bytes: Buffer;
        try { const stat = await file.stat(); if (!stat.isFile() || stat.size > 1048576) return null;
            bytes = Buffer.alloc(stat.size + 1); const { bytesRead } = await file.read(bytes,0,bytes.length,0);
            if (bytesRead !== stat.size) return null; bytes = bytes.subarray(0,bytesRead);
        } finally { await file.close(); }
        const doc = JSON.parse(bytes.toString('utf8'));
        if (doc.version !== 1 || !Array.isArray(doc.records) || doc.records.length > 1000 ||
            doc.records.some((r: Record<string, unknown>) => !r || r.reason !== 'edition_reconciliation' ||
                typeof r.receipt_id !== 'string' || !r.receipt_id || (!r.series_id && !r.series_path))) return null;
        return doc.records.length;
    } catch { return null; }
}

async function publicationExtras() {
    const [mode, publications, check, reviews] = await Promise.all([publicationMode(),
        prisma.collectedPublication.findMany({ take: 2000, orderBy: { createdAt: 'desc' },
            select: { acquisitionId: true, state: true, waitReason: true, holdReason: true, adoption: true, approvedAt: true } }),
        prisma.systemSetting.findUnique({ where: { key: 'collected_publication_status_v1' } }),
        prisma.systemSetting.findMany({ where: { key: { startsWith: REVIEW_KEY_PREFIX } }, take: 500 })]);
    let publicationCheck = null; try { publicationCheck = check ? JSON.parse(check.value) : null; } catch { /* unknown */ }
    const reviewMap: Record<string, { decision?: unknown; reason?: unknown }> = {};
    for (const r of reviews) { try { reviewMap[r.key.slice(REVIEW_KEY_PREFIX.length)] = JSON.parse(r.value); } catch { /* ignore */ } }
    return { publicationMode: mode, publicationCheck, reviews: reviewMap,
        publications: publications.map(p => ({ acquisitionId: p.acquisitionId, ...publicationSummary(p)! })) };
}

export async function GET(request: NextRequest) {
    try {
        if (process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') throw new CollectedError(404, 'Not found');
        const token = await getToken({ req: request }); const id = token?.id || token?.sub;
        if (!id || token?.error || request.headers.has('x-omnibus-user') || request.headers.has('x-api-key')) throw new CollectedError(401, 'Administrator session required');
        const actor = await prisma.user.findUnique({ where: { id: String(id) }, select: { role: true } });
        if (actor?.role !== 'ADMIN') throw new CollectedError(403, 'Administrator required');
        const [catalog, policy, rows, last, activity, quietSeries] = await Promise.all([
            loadCatalog(), readAutomationPolicy(), prisma.collectedAcquisition.findMany({ orderBy: { createdAt: 'desc' }, take: 2001,
                select: { id: true, state: true, targetJson: true, candidatesJson: true, selectionJson: true, receiptJson: true, approvedAt: true, createdAt: true, updatedAt: true } }),
            prisma.systemSetting.findUnique({ where: { key: 'collected_automation_status_v1' } }),
            prisma.jobLog.findMany({ where: { jobType: 'COLLECTED_RECONCILE' }, orderBy: { createdAt: 'desc' }, take: 20,
                select: { id: true, status: true, message: true, createdAt: true, durationMs: true } }), quietCount()]);
        if (rows.length > 2000) throw new CollectedError(503, 'Monitoring history exceeds this view; pagination is required');
        let lastCheck = null; try { lastCheck = last ? JSON.parse(last.value) : null; } catch { /* unknown heartbeat */ }
        // The publication journal is only read while its switch is on, so a server without the
        // new table behaves exactly as before.
        const extras = publicationSwitch() ? await publicationExtras() : {};
        return NextResponse.json(buildDashboard({ runs: catalog.runs, rows, policy, lastCheck, activity, quietSeries, ...extras,
            workerEnabled: process.env.OMNIBUS_COLLECTED_AUTOMATION === 'on', transfersEnabled: process.env.OMNIBUS_COLLECTED_TRANSFERS === 'on' }),
            { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return NextResponse.json({ error: error instanceof CollectedError ? error.message : 'Monitoring is temporarily unavailable' },
        { status: error instanceof CollectedError ? error.status : 503, headers: { 'Cache-Control': 'private, no-store' } }); }
}
