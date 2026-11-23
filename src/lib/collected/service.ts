import crypto from 'node:crypto';
import { prisma } from '@/lib/db';
import { encryptSecret, decryptSecret } from '@/lib/encryption';
import { DownloadService } from '@/lib/download-clients';
import { cachedCvGet } from '@/lib/metadata/metadata-cache';
import { WATCHED_DIR, UNMATCHED_DIR } from '@/lib/utils/paths';
import { CollectedError, pilot, type Pilot } from './pilots';
import { loadCatalog } from './catalogs';
import { stageRoot, stagedPath } from './paths';
import { checkSabStage, observeSab } from './sab';
import axios from 'axios';

type Row = Awaited<ReturnType<typeof prisma.collectedAcquisition.findUnique>> & {};
type Candidate = { id: string; title: string; size: number; protocol: string; indexerId: number; encryptedUrl: string; releaseKey: string; expiresAt: number };
const MAX_BYTES = 2 * 1024 ** 3;
const digest = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const publicCandidate = ({ encryptedUrl: _secret, ...publicFields }: Candidate) => publicFields;
export function publicIntent(row: Row) {
    return { id: row.id, state: row.state, target: JSON.parse(row.targetJson),
        candidates: (JSON.parse(row.candidatesJson) as Candidate[]).map(publicCandidate),
        selection: row.selectionJson ? JSON.parse(row.selectionJson) : null,
        jobId: row.jobId, receipt: row.receiptJson ? JSON.parse(row.receiptJson) : null,
        createdAt: row.createdAt, updatedAt: row.updatedAt, retirement: 'disabled', publication: 'manual_review_required' };
}

export async function createIntent(userId: string, key: unknown, pilotId: unknown) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(key)) throw new CollectedError(400, 'Use an 8â€“128 character idempotency key');
    const catalog = await loadCatalog();
    const target = typeof pilotId === 'string' && Object.hasOwn(catalog.editions, pilotId) ? catalog.editions[pilotId] : pilot(pilotId);
    const fingerprint = digest(target);
    const row = await prisma.collectedAcquisition.upsert({
        where: { userId_idempotencyKey: { userId, idempotencyKey: key } }, update: {},
        create: { userId, idempotencyKey: key, fingerprint, targetJson: JSON.stringify(target), submitName: 'avrana-trade-' + crypto.randomUUID() },
    });
    if (row.fingerprint !== fingerprint) throw new CollectedError(409, 'Idempotency key is already bound to another edition/revision');
    return row;
}

export async function ownedIntent(id: unknown, userId: string, admin: boolean) {
    if (typeof id !== 'string') throw new CollectedError(400, 'Intent id is required');
    const row = await prisma.collectedAcquisition.findUnique({ where: { id } });
    if (!row || (!admin && row.userId !== userId)) throw new CollectedError(404, 'Intent not found');
    return row;
}

export function candidateMatches(target: Pilot, title: string): boolean {
    const normalize = (value: string) => value.toLowerCase().replace(/['â€™]/g, '').replace(/\bpart\s+one\b/g, 'part 1').replace(/\bpart\s+two\b/g, 'part 2').replace(/[^a-z0-9]+/g, ' ');
    const normalized = normalize(title);
    const words = normalize(target.query).split(' ').filter(w => w && !['the', 'into'].includes(w));
    if (!/^[1-9]\d{0,2}$/.test(target.number)) return false;
    const volume = new RegExp('\\b(?:v|vol\\.?|volume)\\s*0*' + target.number + '\\b(?!\\.\\d)', 'i');
    return words.every(w => normalized.split(' ').includes(w)) && volume.test(title) &&
        !/\b(?:annual|pack|singles|complete run|new edition|compendium|omnibus|ultimate collection|complete library)\b/i.test(normalized);
}

export async function discover(row: Row) {
    if (row.state !== 'REVIEW') throw new CollectedError(409, 'Only an unselected intent can search');
    const target = JSON.parse(row.targetJson) as Pilot;
    const cvKey = (await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } }))?.value;
    if (!cvKey) throw new CollectedError(503, 'ComicVine is not configured');
    const metadata = await cachedCvGet(`https://comicvine.gamespot.com/api/issue/4000-${target.itemId}/`, {
        params: { api_key: cvKey, format: 'json', field_list: 'id,volume,issue_number' }, headers: { 'User-Agent': 'Omnibus/1.0' }, timeout: 15000,
    });
    const edition = metadata.data?.results;
    if (metadata.data?.status_code !== 1 || String(edition?.id) !== target.itemId || String(edition?.volume?.id) !== target.seriesId || String(edition?.issue_number) !== target.number) {
        throw new CollectedError(409, 'Collected catalog identity changed or could not be verified');
    }
    // Reuse Omnibus's configured Prowlarr search contract. No request queue, title normalization,
    // whole-series expansion, DDL fan-out or downloader interaction occurs during selection.
    const settings = await prisma.systemSetting.findMany({ where: { key: { in: ['prowlarr_url', 'prowlarr_key', 'prowlarr_categories'] } } });
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const indexers = await prisma.indexer.findMany();
    if (!config.prowlarr_url || !config.prowlarr_key || !indexers.length) throw new CollectedError(503, 'Prowlarr/indexers are not configured');
    const headers = Object.fromEntries((await prisma.customHeader.findMany()).map(h => [h.key, h.value]));
    const params = new URLSearchParams({ query: target.query, type: 'search', limit: '100', offset: '0' });
    for (const c of (config.prowlarr_categories || '7030').split(',').map(c => c.trim()).filter(c => c && c !== '8030')) params.append('categories', c);
    for (const indexer of indexers) params.append('indexerIds', String(indexer.id));
    const response = await axios.get(config.prowlarr_url.replace(/\/$/, '') + '/api/v1/search', {
        params, headers: { ...headers, 'X-Api-Key': config.prowlarr_key, Accept: 'application/json' }, timeout: 30000,
    });
    if (!Array.isArray(response.data)) throw new CollectedError(503, 'Search did not return candidate observations');
    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    for (const result of response.data.slice(0, 100)) {
        if (typeof result.title !== 'string' || !candidateMatches(target, result.title) ||
            !['usenet', 'nzb'].includes(String(result.protocol).toLowerCase()) || !Number.isSafeInteger(result.size) || result.size <= 0 || result.size > MAX_BYTES ||
            !indexers.some(i => i.id === result.indexerId) || typeof result.downloadUrl !== 'string') continue;
        let url: URL;
        try { url = new URL(result.downloadUrl); } catch { continue; }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
        seen.add(url.href);
        candidates.push({ id: crypto.randomUUID(), title: result.title.slice(0, 500), size: result.size, protocol: 'usenet',
            indexerId: result.indexerId, encryptedUrl: await encryptSecret(url.href) as string,
            releaseKey: digest([result.indexerId, result.guid || url.href]), expiresAt: Date.now() + 15 * 60 * 1000 });
    }
    const updated = await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: 'REVIEW', updatedAt: row.updatedAt }, data: { candidatesJson: JSON.stringify(candidates) } });
    if (updated.count !== 1) throw new CollectedError(409, 'Intent changed while searching');
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}

export async function selectCandidate(row: Row, id: unknown) {
    if (row.state !== 'REVIEW') throw new CollectedError(409, 'Intent is already selected');
    const selected = (JSON.parse(row.candidatesJson) as Candidate[]).find(c => c.id === id && c.expiresAt > Date.now());
    if (!selected) throw new CollectedError(409, 'Candidate expired or does not belong to this intent');
    let changed;
    try {
        changed = await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: 'REVIEW', updatedAt: row.updatedAt },
            data: { state: 'SELECTED', selectionJson: JSON.stringify(publicCandidate(selected)), encryptedUrl: selected.encryptedUrl,
                releaseKey: selected.releaseKey, candidatesJson: '[]' } });
    } catch (error) {
        if ((error as { code?: string }).code === 'P2002') throw new CollectedError(409, 'This release is already reserved; operator review required');
        throw error;
    }
    if (changed.count !== 1) throw new CollectedError(409, 'Intent changed while selecting');
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}

export async function changeSelection(row: Row) {
    if (!['REVIEW', 'SELECTED'].includes(row.state)) throw new CollectedError(409, 'Cannot change a submitted intent');
    const updated = await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: row.state, updatedAt: row.updatedAt },
        data: { state: 'REVIEW', encryptedUrl: null, selectionJson: null, releaseKey: null, candidatesJson: '[]' } });
    if (updated.count !== 1) throw new CollectedError(409, 'Intent changed while releasing selection');
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}

async function stageConfig() {
    const client = await prisma.downloadClient.findUnique({ where: { id: process.env.OMNIBUS_COLLECTED_SAB_CLIENT || '' } });
    const category = process.env.OMNIBUS_COLLECTED_SAB_CATEGORY || '';
    const clients = await prisma.downloadClient.findMany();
    if (!client || client.type !== 'sab' || !/^[a-z0-9_-]{1,64}$/.test(category) ||
        clients.some(c => (c.category || 'comics').split(',').map(s => s.trim().toLowerCase()).includes(category))) {
        throw new CollectedError(503, 'Use a dedicated staging category outside all normal importer categories');
    }
    const libraries = await prisma.library.findMany({ select: { path: true } });
    if (!libraries.length) throw new CollectedError(503, 'Library boundaries must be configured');
    const root = await stageRoot(process.env.OMNIBUS_COLLECTED_STAGE_ROOT, [...libraries.map(l => l.path), WATCHED_DIR, UNMATCHED_DIR]);
    await checkSabStage(client, category, root);
    return { client, category, root };
}

export async function submit(row: Row, approver: string, authorizedSource: unknown) {
    if (process.env.OMNIBUS_COLLECTED_TRANSFERS !== 'on') throw new CollectedError(503, 'Collected transfers are disabled');
    if (row.state !== 'SELECTED') return row; // Never re-send SUBMITTING, even after a crash or timeout.
    if (authorizedSource !== true) throw new CollectedError(400, 'Confirm authorization for the selected source');
    const selection = JSON.parse(row.selectionJson!) as Omit<Candidate, 'encryptedUrl'>;
    if (selection.expiresAt <= Date.now()) throw new CollectedError(409, 'Selection expired; create a fresh reviewed intent');
    const { client, category } = await stageConfig();
    const changed = await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: 'SELECTED' },
        data: { state: 'SUBMITTING', clientId: client.id, category, approvedBy: approver, approvedAt: new Date() } });
    if (changed.count !== 1) return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
    try {
        const receipt = await DownloadService.addDownload(client, await decryptSecret(row.encryptedUrl) as string, row.submitName, 0, 0, false, { category });
        if (!receipt || !('jobId' in receipt) || !receipt.jobId) throw new Error('No job receipt');
        await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: 'SUBMITTING' }, data: { state: 'DOWNLOADING', jobId: receipt.jobId } });
    } catch {
        // Durable uncertainty is intentional: an absent response cannot prove that no job was added.
        throw new CollectedError(409, 'Submission uncertain; reconcile this intent instead of submitting again');
    }
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}

export async function reconcile(row: Row) {
    if (!['SUBMITTING', 'DOWNLOADING'].includes(row.state)) return row;
    const { client, category, root } = await stageConfig();
    if (client.id !== row.clientId || category !== row.category) throw new CollectedError(409, 'Staging configuration changed during transfer');
    const job = await observeSab(client, row.submitName, category, row.jobId);
    if (!job) throw new CollectedError(409, 'No job observed; retain intent for operator reconciliation, do not resubmit');
    const data: { jobId: string; state: string; stagedPath?: string } = { jobId: job.nzo_id, state: 'DOWNLOADING' };
    if (job.status === 'Failed') data.state = 'FAILED';
    if (job.status === 'Completed') {
        if (job.script && job.script !== 'None') throw new CollectedError(409, 'Unexpected post-processing script');
        data.stagedPath = await stagedPath(root, job.storage);
        data.state = 'STAGED';
    }
    await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: row.state }, data });
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}
