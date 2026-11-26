import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { prisma } from '@/lib/db';
import { CollectedError, type Pilot } from './pilots';
import { loadCatalog, type ReviewedRun } from './catalogs';
import { locateStagedArchive } from './validate';
import { contains } from './paths';
import { bookFileName, sameVolumePattern, seriesLayout, volumeTitle, type SeriesLayout } from './layout';
import * as pfs from './publish-fs';
import { LedgerWait, bindSeriesId, ensureRegistered, registeredReceipt } from './quiet-ledger';
import { KomgaWait, applyMetadata, findBook, komgaConfig, requestScan, type KomgaConfig } from './komga';
import type { PublicationSummary } from './publication-labels';

// Publication journal: PLANNED -> LEDGERED -> COPIED -> INDEX_REQUESTED -> INDEXED -> METADATA_APPLIED
// -> PUBLISHED, plus WAITING(reason, resumeState) and HELD(reason). Every step re-observes the
// filesystem, ledger and Komga, so a crash at any point resumes without re-copying or re-downloading.
// Originals are never touched. The acquisition row is never modified (coverageVerified stays false).
export const PUBLICATION_STATES = ['PLANNED', 'LEDGERED', 'COPIED', 'INDEX_REQUESTED', 'INDEXED', 'METADATA_APPLIED', 'PUBLISHED', 'WAITING', 'HELD', 'ADOPTED_UNVERIFIED'] as const;
const TERMINAL = ['PUBLISHED', 'HELD', 'ADOPTED_UNVERIFIED'];
const POLICY = 'collected_publication_policy_v1';
const STATUS = 'collected_publication_status_v1';
const RESCAN_EVERY = 30;

type Intent = Awaited<ReturnType<typeof prisma.collectedAcquisition.findUnique>> & {};
type Publication = Awaited<ReturnType<typeof prisma.collectedPublication.findUnique>> & {};
class Wait extends Error { constructor(public reason: string, public resume?: string) { super(reason); } }
class Hold extends Error { constructor(public reason: string) { super(reason); } }

export function publicationSwitch() { return process.env.OMNIBUS_COLLECTED_PUBLICATION === 'on'; }

type PublicationPolicy = { enabled: boolean; approvedBy: string; approvedAt: string };
export async function readPublicationPolicy(): Promise<PublicationPolicy | null> {
    const row = await prisma.systemSetting.findUnique({ where: { key: POLICY } });
    if (!row) return null;
    try {
        const value = JSON.parse(row.value);
        return typeof value.enabled === 'boolean' && typeof value.approvedBy === 'string' ? value : null;
    } catch { return null; }
}

export async function configurePublication(approver: string, enabled: unknown) {
    if (!publicationSwitch()) throw new CollectedError(503, 'Publication is switched off on this server');
    const owner = await prisma.user.findUnique({ where: { id: approver }, select: { role: true } });
    if (owner?.role !== 'ADMIN') throw new CollectedError(403, 'Administrator required');
    if (typeof enabled !== 'boolean') throw new CollectedError(400, 'Turn publishing on or off explicitly');
    const policy: PublicationPolicy = { enabled, approvedBy: approver, approvedAt: new Date().toISOString() };
    await prisma.$transaction([
        prisma.systemSetting.upsert({ where: { key: POLICY }, create: { key: POLICY, value: JSON.stringify(policy) }, update: { value: JSON.stringify(policy) } }),
        prisma.auditLog.create({ data: { userId: approver, action: enabled ? 'COLLECTED_PUBLICATION_ENABLED' : 'COLLECTED_PUBLICATION_PAUSED',
            details: JSON.stringify({ originals: 'retain', retirement: 'disabled' }) } }),
    ]);
    return policy;
}

export async function publicationActive() { return publicationSwitch() && (await readPublicationPolicy())?.enabled === true; }

export async function publicationMode(): Promise<'manual_review_required' | 'paused' | 'automatic'> {
    if (!publicationSwitch()) return 'manual_review_required';
    return (await readPublicationPolicy())?.enabled ? 'automatic' : 'paused';
}

type CheckedReceipt = { sha256: string; bytes: number; identityVerified: boolean };
function receiptOf(intent: Pick<Intent, 'receiptJson'>): Record<string, unknown> {
    try { const value = JSON.parse(intent.receiptJson || '{}'); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}
function checkedReceipt(intent: Pick<Intent, 'receiptJson'>): CheckedReceipt | null {
    const r = receiptOf(intent);
    if (r.archiveIntegrity !== true || r.pagesDecoded !== true || typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256) ||
        typeof r.bytes !== 'number' || !Number.isSafeInteger(r.bytes) || r.bytes <= 0) return null;
    return { sha256: r.sha256, bytes: r.bytes, identityVerified: r.identityVerified === true };
}

/** auto: exact embedded identity. approved: administrator approved this exact staged file. */
export function eligibility(intent: Intent, publication?: Pick<Publication, 'approvedBy' | 'approvedSha256' | 'adoption'> | null) {
    const receipt = checkedReceipt(intent);
    if (!receipt || !intent.stagedPath) return 'ineligible' as const;
    if (intent.state === 'VALIDATED' && receipt.identityVerified) return 'auto' as const;
    if (intent.state === 'HELD' && !receipt.identityVerified) {
        if (publication?.approvedBy && publication.approvedSha256 === receipt.sha256) return 'approved' as const;
        if (publication?.adoption === 'adopted_verified') return 'adopted' as const;
        return 'needs_review' as const;
    }
    return 'ineligible' as const;
}

type Context = { root: string; prefix: string; catalog: Awaited<ReturnType<typeof loadCatalog>>; komga: KomgaConfig | null; renew?: () => Promise<void> };
async function context(): Promise<Context> {
    const root = await pfs.canonicalRoot(process.env.OMNIBUS_COLLECTED_PUBLISH_ROOT);
    const prefix = (process.env.OMNIBUS_COLLECTED_KOMGA_PATH_PREFIX || '').replace(/\/+$/, '');
    if (!prefix.startsWith('/') || prefix.includes('\0') || prefix.split('/').some(p => p === '..' || p === '.')) throw new pfs.PublishFsError('path_refused');
    const stage = process.env.OMNIBUS_COLLECTED_STAGE_ROOT;
    if (!stage || !path.isAbsolute(stage)) throw new pfs.PublishFsError('path_refused');
    const stageReal = await fs.realpath(stage).catch(() => { throw new pfs.PublishFsError('path_refused'); });
    if (contains(root, stageReal) || contains(stageReal, root)) throw new pfs.PublishFsError('path_refused');
    return { root, prefix, catalog: await loadCatalog(), komga: komgaConfig() };
}

function editionKey(ctx: Context, target: Pilot) {
    return Object.entries(ctx.catalog.editions).find(([, t]) => t.itemId === target.itemId && t.revision === target.revision)?.[0] || target.itemId;
}

type Plan = { target: Pilot; layout: SeriesLayout; key: string; source: string; sha256: string; bytes: number; fileName: string;
    seriesDir: string; destination: string; seriesRelative: string; komgaSeriesPath: string; komgaBookPath: string; planHash: string };

async function buildPlan(ctx: Context, intent: Intent): Promise<Plan> {
    const target = JSON.parse(intent.targetJson) as Pilot;
    const run = ctx.catalog.runs.find(r => r.parentId === target.parentId) as (ReviewedRun & { publication?: unknown }) | undefined;
    const layout = seriesLayout(target.parentId, run);
    if (!layout) throw new Wait('destination_unmapped');
    const receipt = checkedReceipt(intent);
    if (!receipt || !intent.stagedPath) throw new Hold('source_changed');
    let source: string;
    try { source = (await locateStagedArchive(intent.stagedPath)).archive; } catch { throw new Wait('source_unavailable'); }
    const stat = await fs.lstat(source).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw new Wait('source_unavailable');
    if (stat.size !== receipt.bytes) throw new Hold('source_changed');
    const fileName = bookFileName(layout, target, path.extname(source));
    if (!fileName) throw new Hold('path_refused');
    const seriesDir = path.join(ctx.root, layout.publisher, layout.folder);
    const destination = path.join(seriesDir, fileName);
    await pfs.assertSafePath(ctx.root, destination);
    const seriesRelative = `${layout.publisher}/${layout.folder}`;
    const komgaSeriesPath = `${ctx.prefix}/${seriesRelative}`;
    const planHash = crypto.createHash('sha256').update(JSON.stringify({ version: 1, acquisitionId: intent.id, itemId: target.itemId,
        revision: target.revision, sourceSha256: receipt.sha256, sizeBytes: receipt.bytes, destination: `${seriesRelative}/${fileName}` })).digest('hex');
    return { target, layout, key: editionKey(ctx, target), source, sha256: receipt.sha256, bytes: receipt.bytes, fileName, seriesDir, destination,
        seriesRelative, komgaSeriesPath, komgaBookPath: `${komgaSeriesPath}/${fileName}`, planHash };
}

// Python's json.dumps(sort_keys=True, separators=(',', ':')) with ensure_ascii, as used by the
// earlier host operator to compute plan_sha256. Only JSON plan values (no floats) are expected.
export function pythonCanonicalJson(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return JSON.stringify(value).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    if (Array.isArray(value)) return '[' + value.map(pythonCanonicalJson).join(',') + ']';
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(k => pythonCanonicalJson(k) + ':' + pythonCanonicalJson(object[k])).join(',') + '}';
}

async function legacyPlans(): Promise<Record<string, unknown>[]> {
    const dir = process.env.OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR;
    if (!dir || !path.isAbsolute(dir)) return [];
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const plans: Record<string, unknown>[] = [];
    for (const name of names.filter(n => n.toLowerCase().endsWith('.json')).slice(0, 200)) {
        try {
            const file = path.join(dir, name), stat = await fs.lstat(file);
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024) continue;
            const value = JSON.parse(await fs.readFile(file, 'utf8'));
            if (value && typeof value === 'object' && !Array.isArray(value)) plans.push(value);
        } catch { /* unreadable receipts prove nothing */ }
    }
    return plans;
}

// A hand-made publication counts as verified only when an earlier reviewed plan (or its applied
// receipt) is bound by hash to the folder marker and names exactly this file, bytes and edition.
async function proveLegacy(plan: Plan, file: string, sha: string, size: number, marker: pfs.MarkerState) {
    const name = path.basename(file);
    if (sha === plan.sha256 && size === plan.bytes) return true;
    if (marker.kind === 'v2' && marker.marker.volumes.some(v => v.file === name && v.sha256 === sha && v.item_id === plan.target.itemId)) return true;
    const legacy = marker.kind === 'legacy' ? [marker.legacy] : marker.kind === 'v2' ? (marker.marker.legacy || []) as Record<string, unknown>[] : [];
    const hashes = new Set(legacy.map(l => l && typeof l === 'object' ? (l as Record<string, unknown>).plan_sha256 : null).filter(h => typeof h === 'string'));
    if (!hashes.size) return false;
    const editions = new Set([plan.key, plan.target.itemId, '4000-' + plan.target.itemId]);
    const sameFile = (destination: unknown) => typeof destination === 'string' && destination.split('/').pop() === name &&
        destination.split('/').slice(-2, -1)[0] === plan.layout.folder;
    for (const p of await legacyPlans()) {
        const asPlan = hashes.has(crypto.createHash('sha256').update(pythonCanonicalJson(p)).digest('hex')) &&
            p.identity_review === 'cover_and_story_pairs_reviewed' && p.sha256 === sha && p.bytes === size;
        const asReceipt = typeof p.plan_sha256 === 'string' && hashes.has(p.plan_sha256) && p.applied === true && p.destination_sha256 === sha;
        if ((asPlan || asReceipt) && sameFile(p.destination) && editions.has(String(p.edition_id))) return true;
    }
    return false;
}

type Existing = { kind: 'none' } | { kind: 'identical' } | { kind: 'legacy'; file: string; sha: string; verified: boolean };
async function detectExisting(plan: Plan): Promise<Existing> {
    const dir = await fs.lstat(plan.seriesDir).catch(() => null);
    if (!dir) return { kind: 'none' };
    if (dir.isSymbolicLink() || !dir.isDirectory()) throw new Hold('path_refused');
    const marker = await pfs.readMarker(plan.seriesDir);
    const exact = await pfs.existingFile(plan.destination);
    if (exact) {
        if (marker.kind === 'absent') throw new Hold('destination_unowned');
        const sha = await pfs.sha256File(plan.destination);
        if (sha !== plan.sha256 || exact.size !== plan.bytes) throw new Hold('destination_conflict');
        return { kind: 'identical' };
    }
    const pattern = sameVolumePattern(plan.layout, plan.target);
    const matches = (await fs.readdir(plan.seriesDir)).filter(n => pattern.test(n));
    if (matches.length > 1) throw new Hold('destination_conflict');
    if (matches.length === 1) {
        const file = path.join(plan.seriesDir, matches[0]);
        const stat = await pfs.existingFile(file);
        if (!stat) throw new Hold('destination_conflict');
        const sha = await pfs.sha256File(file);
        return { kind: 'legacy', file, sha, verified: await proveLegacy(plan, file, sha, stat.size, marker) };
    }
    if (marker.kind === 'absent' && !(await pfs.onlyOwnLeftovers(plan.seriesDir))) throw new Hold('destination_unowned');
    return { kind: 'none' };
}

// A partial younger than this may belong to a copy still running in an overlapping pass.
export const PARTIAL_GRACE_MS = 15 * 60000;
async function partialBlocked(partial: string): Promise<never> {
    const age = await pfs.partialAge(partial);
    if (age !== null && age < PARTIAL_GRACE_MS) throw new Wait('copy_in_progress');
    throw new Hold('partial_retained');
}

const planFields = (plan: Plan) => ({ planHash: plan.planHash, sourcePath: plan.source, sourceSha256: plan.sha256, sizeBytes: plan.bytes,
    destinationPath: plan.destination, seriesRelativePath: plan.seriesRelative, komgaSeriesPath: plan.komgaSeriesPath, komgaBookPath: plan.komgaBookPath });

type StepResult = { state: string; data?: Record<string, unknown> };
async function stepPlanned(ctx: Context, pub: Publication, intent: Intent): Promise<StepResult> {
    const allowed = eligibility(intent, pub);
    if (allowed === 'needs_review') {
        if (pub.approvedBy) throw new Hold('approval_stale');
        throw new Hold('source_changed');
    }
    if (allowed === 'ineligible') throw new Hold('source_changed');
    const plan = await buildPlan(ctx, intent);
    if (pub.planHash && pub.planHash !== plan.planHash && !pub.adoption) throw new Hold('plan_changed');
    const data: Record<string, unknown> = { ...planFields(plan), plannedAt: pub.plannedAt || new Date() };
    if (pub.adoption && pub.adoption !== 'copied') delete data.destinationPath; // keep the adopted file
    if (!pub.adoption || pub.adoption === 'copied') {
        const existing = await detectExisting(plan);
        if (existing.kind === 'legacy') {
            Object.assign(data, { destinationPath: existing.file, destinationSha256: existing.sha, adoptedFrom: 'legacy_operator' });
            if (!existing.verified) return { state: 'ADOPTED_UNVERIFIED', data: { ...data, adoption: 'adopted_unverified' } };
            data.adoption = 'adopted_verified';
        } else if (existing.kind === 'identical') {
            Object.assign(data, { adoption: 'adopted_identical', destinationSha256: plan.sha256 });
        } else data.adoption = 'copied';
    }
    const receipt = await ensureRegistered(plan.komgaSeriesPath, 'omnibus-collected-' + plan.planHash.slice(0, 32));
    return { state: 'LEDGERED', data: { ...data, quietReceiptId: receipt, ledgeredAt: new Date() } };
}

async function recordVolume(plan: Plan, file: string, sha: string, bytes: number, adoption: string) {
    const state = await pfs.readMarker(plan.seriesDir);
    if (state.kind === 'absent') throw new Hold('destination_unowned');
    const name = path.basename(file);
    if (state.kind === 'v2' && state.marker.volumes.some(v => v.file === name && v.sha256 === sha)) return;
    const marker = pfs.upgradeMarker(state);
    marker.volumes.push({ plan_sha256: plan.planHash, file: name, sha256: sha, bytes, item_id: plan.target.itemId, edition: plan.key,
        added_at: new Date().toISOString(), ...(adoption === 'copied' ? {} : { adoption }) });
    try { await pfs.writeMarker(plan.seriesDir, marker); } catch { throw new Wait('destination_unwritable'); }
}

async function stepLedgered(ctx: Context, pub: Publication, intent: Intent): Promise<StepResult> {
    const plan = await buildPlan(ctx, intent);
    if (pub.planHash !== plan.planHash) throw new Hold('plan_changed');
    if (pub.adoption === 'adopted_verified' || pub.adoption === 'adopted_identical') {
        const file = pub.destinationPath!;
        await pfs.assertSafePath(ctx.root, file);
        const stat = await pfs.existingFile(file);
        if (!stat || await pfs.sha256File(file) !== pub.destinationSha256) throw new Hold('destination_conflict');
        await recordVolume(plan, file, pub.destinationSha256!, stat.size, pub.adoption);
        return { state: 'COPIED', data: { copiedAt: new Date() } };
    }
    await pfs.ensureDirectory(ctx.root, path.dirname(plan.seriesDir));
    const created = await pfs.ensureDirectory(ctx.root, plan.seriesDir);
    // A folder we created but could not mark yet (crash or failed write) holds only our own
    // leftovers; claim it. Any other content in an unmarked folder stays foreign.
    if ((await pfs.readMarker(plan.seriesDir)).kind === 'absent') {
        if (!created && !(await pfs.onlyOwnLeftovers(plan.seriesDir))) throw new Hold('destination_unowned');
        try { await pfs.writeMarker(plan.seriesDir, pfs.upgradeMarker({ kind: 'absent' })); } catch { throw new Wait('destination_unwritable'); }
    }
    const partial = path.join(plan.seriesDir, `.avrana-${plan.planHash}.partial`);
    const existing = await pfs.existingFile(plan.destination);
    if (existing) {
        // Resume after a crash once the final name exists: identical bytes are ours, never re-copied.
        if (existing.size !== plan.bytes || await pfs.sha256File(plan.destination) !== plan.sha256) throw new Hold('destination_conflict');
        if (!(await pfs.releaseLinkedPartial(partial, plan.destination))) await partialBlocked(partial);
    } else {
        if (await fs.lstat(partial).then(() => true, () => false)) await partialBlocked(partial);
        if (await pfs.freeBytes(plan.seriesDir) < plan.bytes + pfs.RESERVE_BYTES) throw new Wait('low_space');
        if (!(await registeredReceipt(plan.komgaSeriesPath))) throw new Wait('ledger_missing', 'PLANNED');
        await ctx.renew?.();
        await pfs.copyToPartial(plan.source, partial, plan.sha256, plan.bytes, ctx.renew);
        await ctx.renew?.();
        // The ledger is re-read and validated immediately before the archive gets its final name.
        let registered: string | null;
        try { registered = await registeredReceipt(plan.komgaSeriesPath); } catch (error) { throw error instanceof LedgerWait ? new Wait(error.reason, 'PLANNED') : error; }
        if (!registered) throw new Wait('ledger_missing', 'PLANNED');
        await pfs.linkNoReplace(partial, plan.destination);
    }
    await recordVolume(plan, plan.destination, plan.sha256, plan.bytes, 'copied');
    return { state: 'COPIED', data: { destinationPath: plan.destination, destinationSha256: plan.sha256, copiedAt: new Date(), ...(existing ? {} : { copyAttempts: { increment: 1 } }) } };
}

function searchTerms(pub: Publication) {
    const folder = (pub.seriesRelativePath || '').split('/').pop() || '';
    const words = folder.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return [...new Set([words, words.split(' ')[0]].filter(Boolean))];
}

async function observe(ctx: Context, pub: Publication) {
    if (!ctx.komga) throw new Wait('komga_unconfigured');
    return findBook(ctx.komga, pub.komgaSeriesPath!, pub.komgaBookPath!, searchTerms(pub));
}

async function step(ctx: Context, from: string, pub: Publication, intent: Intent | null): Promise<StepResult> {
    if (!intent) throw new Hold('source_changed');
    switch (from) {
        case 'PLANNED': return stepPlanned(ctx, pub, intent);
        case 'LEDGERED': return stepLedgered(ctx, pub, intent);
        case 'COPIED': {
            if (!ctx.komga) throw new Wait('komga_unconfigured');
            // Komga's own periodic scan may already have indexed it; observing first avoids a scan.
            if (await observe(ctx, pub)) return { state: 'INDEX_REQUESTED', data: { indexRequestedAt: new Date() } };
            await requestScan(ctx.komga);
            return { state: 'INDEX_REQUESTED', data: { indexRequestedAt: new Date(), indexAttempts: 0 } };
        }
        case 'INDEX_REQUESTED': {
            const found = await observe(ctx, pub);
            if (!found) {
                const attempts = pub.indexAttempts + 1;
                if (attempts % RESCAN_EVERY === 0) await requestScan(ctx.komga!);
                return { state: 'INDEX_REQUESTED', data: { indexAttempts: attempts } };
            }
            try { await bindSeriesId(pub.komgaSeriesPath!, found.series.id); }
            catch (error) { throw error instanceof LedgerWait ? new Wait(error.reason, 'INDEX_REQUESTED') : error; }
            return { state: 'INDEXED', data: { komgaSeriesId: found.series.id, komgaBookId: found.book.id, indexedAt: new Date() } };
        }
        case 'INDEXED': {
            const found = await observe(ctx, pub);
            if (!found || found.series.id !== pub.komgaSeriesId || found.book.id !== pub.komgaBookId) return { state: 'INDEX_REQUESTED', data: { indexAttempts: 0 } };
            const target = JSON.parse(intent.targetJson) as Pilot;
            const run = ctx.catalog.runs.find(r => r.parentId === target.parentId) as (ReviewedRun & { publication?: unknown }) | undefined;
            const layout = seriesLayout(target.parentId, run);
            if (!layout) throw new Wait('destination_unmapped');
            await applyMetadata(ctx.komga!, found.series, found.book, { seriesTitle: layout.komgaSeriesTitle, publisher: layout.publisherName, language: layout.language,
                bookTitle: `Vol. ${target.number}: ${volumeTitle(target)}`, number: target.number, numberSort: Number(target.number),
                comicVineUrl: `https://comicvine.gamespot.com/issue/4000-${target.itemId}/` });
            return { state: 'METADATA_APPLIED', data: { metadataAppliedAt: new Date() } };
        }
        case 'METADATA_APPLIED': return { state: 'PUBLISHED', data: { publishedAt: new Date() } };
        default: throw new Hold('plan_changed');
    }
}

async function save(pub: Publication, data: Record<string, unknown>): Promise<Publication | null> {
    const updated = await prisma.collectedPublication.updateMany({ where: { id: pub.id, updatedAt: pub.updatedAt }, data });
    if (updated.count !== 1) return null;
    return prisma.collectedPublication.findUnique({ where: { id: pub.id } });
}

const waitReasons = new Set(['low_space', 'source_unavailable']);
/** Advance one journal entry through as many steps as it can take now (bounded). */
export async function advancePublication(id: string, maxSteps = 8, renew?: () => Promise<void>): Promise<Publication | null> {
    let pub = await prisma.collectedPublication.findUnique({ where: { id } });
    if (!pub) return null;
    let ctx: Context;
    try { ctx = { ...await context(), renew }; }
    catch { return save(pub, { state: 'WAITING', waitReason: 'publish_unconfigured', resumeState: pub.state === 'WAITING' ? pub.resumeState : pub.state, attempts: { increment: 1 } }); }
    const intent = pub.acquisitionId ? await prisma.collectedAcquisition.findUnique({ where: { id: pub.acquisitionId } }) : null;
    for (let i = 0; i < maxSteps && pub; i++) {
        const from = pub.state === 'WAITING' ? (pub.resumeState || 'PLANNED') : pub.state;
        if (TERMINAL.includes(from)) break;
        let result: StepResult;
        try { result = await step(ctx, from, pub, intent); }
        catch (error) {
            const base = { attempts: { increment: 1 } };
            if (error instanceof Wait || error instanceof LedgerWait || (error instanceof KomgaWait && error.reason !== 'komga_ambiguous') ||
                (error instanceof pfs.PublishFsError && waitReasons.has(error.reason))) {
                const resume = error instanceof Wait && error.resume ? error.resume : from;
                pub = await save(pub, { ...base, state: 'WAITING', waitReason: error.reason, resumeState: resume, holdReason: null, lastError: error.reason });
            } else if (error instanceof Hold || error instanceof pfs.PublishFsError || error instanceof KomgaWait) {
                pub = await save(pub, { ...base, state: 'HELD', holdReason: error.reason, resumeState: from, waitReason: null, lastError: error.reason });
            } else {
                pub = await save(pub, { ...base, lastError: 'unexpected_failure' });
            }
            break;
        }
        const progressed = result.state !== from;
        pub = await save(pub, { ...(result.data || {}), state: result.state, waitReason: null, resumeState: null, holdReason: null, lastError: null });
        if (!progressed) break;
    }
    return pub;
}

async function status(message: string) {
    const value = JSON.stringify({ observedAt: new Date().toISOString(), message });
    await prisma.systemSetting.upsert({ where: { key: STATUS }, create: { key: STATUS, value }, update: { value } });
    return message;
}

function targetOf(intent: Intent): Pilot { return JSON.parse(intent.targetJson) as Pilot; }

// Journal rows are created without side effects: auto-eligible editions become PLANNED, and held
// editions that were already published by hand are recognized (verified or journal only).
async function journalEligible(ctx: Context) {
    const intents = await prisma.collectedAcquisition.findMany({ where: { state: { in: ['VALIDATED', 'HELD'] } }, orderBy: { createdAt: 'asc' }, take: 200 });
    if (!intents.length) return;
    const known = new Set((await prisma.collectedPublication.findMany({ where: { acquisitionId: { in: intents.map(i => i.id) } }, select: { acquisitionId: true } })).map(p => p.acquisitionId));
    let created = 0;
    for (const intent of intents) {
        if (known.has(intent.id) || created >= 25) continue;
        const allowed = eligibility(intent, null);
        const target = targetOf(intent);
        const base = { acquisitionId: intent.id, editionKey: editionKey(ctx, target), itemId: target.itemId, revision: target.revision };
        let data: Record<string, unknown> | null = null;
        if (allowed === 'auto') data = { ...base, state: 'PLANNED' };
        else if (allowed === 'needs_review') {
            try {
                const plan = await buildPlan(ctx, intent);
                const existing = await detectExisting(plan);
                if (existing.kind === 'legacy') data = { ...base, ...planFields(plan), destinationPath: existing.file, destinationSha256: existing.sha, adoptedFrom: 'legacy_operator',
                    ...(existing.verified ? { state: 'PLANNED', adoption: 'adopted_verified' } : { state: 'ADOPTED_UNVERIFIED', adoption: 'adopted_unverified', plannedAt: new Date() }) };
            } catch { /* nothing recognizable; the edition waits for an identity review */ }
        }
        if (!data) continue;
        try { await prisma.collectedPublication.create({ data: data as Parameters<typeof prisma.collectedPublication.create>[0]['data'] }); created++; }
        catch (error) { if ((error as { code?: string }).code !== 'P2002') throw error; }
    }
}

/** One bounded publication pass, run inside the COLLECTED_RECONCILE lease after acquisition work. */
/** renew: extends the caller's lease; called before, during and after a copy. A lost lease aborts. */
export async function runPublicationTick(renew?: () => Promise<void>): Promise<string> {
    if (!publicationSwitch()) return 'Publication switched off';
    const policy = await readPublicationPolicy();
    if (!policy?.enabled) return status('Publication paused');
    let ctx: Context;
    try { ctx = await context(); } catch { return status('Publication folders are not configured or not available'); }
    await journalEligible(ctx);
    const open = await prisma.collectedPublication.findMany({ where: { state: { notIn: TERMINAL } }, orderBy: { updatedAt: 'asc' }, take: 500 });
    const runnable = open.filter(p => !(p.state === 'WAITING' && p.waitReason === 'komga_unconfigured' && !ctx.komga));
    const next = runnable.find(p => p.state !== 'WAITING') || runnable[0];
    if (!next) return status(open.length ? 'Published files are waiting for Komga' : 'Nothing to publish');
    const result = await advancePublication(next.id, 8, renew);
    const label = result ? (result.state === 'WAITING' ? `waiting (${result.waitReason})` : result.state === 'HELD' ? `held (${result.holdReason})` : result.state.toLowerCase()) : 'changed concurrently';
    return status(`Volume ${next.itemId}: publication ${label}`);
}

export function publicationSummary(pub: Pick<Publication, 'state' | 'waitReason' | 'holdReason' | 'adoption' | 'approvedAt'> | null | undefined): PublicationSummary | null {
    if (!pub) return null;
    return { state: pub.state, waitReason: pub.waitReason, holdReason: pub.holdReason, adoption: pub.adoption, approvedAt: pub.approvedAt ? pub.approvedAt.toISOString() : null };
}

/** Administrator approves the identity of a held edition. Records who and when; never flips coverage. */
export async function approveIdentity(intent: Intent, approver: string, note: unknown) {
    if (!publicationSwitch()) throw new CollectedError(503, 'Publication is switched off on this server');
    const admin = await prisma.user.findUnique({ where: { id: approver }, select: { role: true } });
    if (admin?.role !== 'ADMIN') throw new CollectedError(403, 'Administrator required');
    const text = typeof note === 'string' ? note.trim() : '';
    if (text.length < 3 || text.length > 280) throw new CollectedError(400, 'Add a short note of 3 to 280 characters');
    if (intent.state !== 'HELD') throw new CollectedError(409, 'Only an edition held for identity review can be approved');
    const receipt = checkedReceipt(intent);
    if (!receipt || receipt.identityVerified || !intent.stagedPath) throw new CollectedError(409, 'This edition has no checked archive awaiting identity review');
    let archive: string;
    try { archive = (await locateStagedArchive(intent.stagedPath)).archive; } catch { throw new CollectedError(409, 'The downloaded archive is unavailable'); }
    const stat = await fs.stat(archive);
    if (stat.size !== receipt.bytes || await pfs.sha256File(archive) !== receipt.sha256) throw new CollectedError(409, 'The downloaded archive changed after its checks; check it again before approving');
    const existing = await prisma.collectedPublication.findUnique({ where: { acquisitionId: intent.id } });
    if (existing?.approvedBy && existing.approvedSha256 === receipt.sha256) return existing;
    const stale = existing?.state === 'HELD' && existing.holdReason === 'approval_stale';
    if (existing && existing.state !== 'PLANNED' && !stale) throw new CollectedError(409, 'A publication is already recorded for this edition');
    const target = targetOf(intent);
    const catalog = await loadCatalog();
    const key = Object.entries(catalog.editions).find(([, t]) => t.itemId === target.itemId && t.revision === target.revision)?.[0] || target.itemId;
    const approval = { approvedBy: approver, approvedAt: new Date(), approvalNote: text, approvedSha256: receipt.sha256 };
    // Re-approval of a stale approval restarts planning for the newly hashed file; nothing was
    // copied under the old approval (approval_stale is only raised before the ledger step).
    const restart = stale ? { state: 'PLANNED', holdReason: null, resumeState: null, waitReason: null, planHash: null, lastError: null } : {};
    const row = existing
        ? await prisma.collectedPublication.update({ where: { id: existing.id }, data: { ...approval, ...restart } })
        : await prisma.collectedPublication.create({ data: { acquisitionId: intent.id, editionKey: key, itemId: target.itemId, revision: target.revision, state: 'PLANNED', ...approval } });
    await prisma.auditLog.create({ data: { userId: approver, action: 'COLLECTED_IDENTITY_APPROVED',
        details: JSON.stringify({ acquisitionId: intent.id, itemId: target.itemId, sha256: receipt.sha256, coverageVerified: false, reapproval: stale }) } });
    return row;
}
