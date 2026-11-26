// Entirely local: real temporary SQLite, real temp directories and a loopback Komga fixture.
// Never touches production paths, keys or a real Komga server.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import registry from '@/lib/collected/invincible-registry.json';

let db: PrismaClient;
let pub: typeof import('@/lib/collected/publication');
let root: string, caseDir: string, stage: string, publish: string, ledger: string;
let server: http.Server, origin: string;
const PREFIX = '/avrana_media/avrana_media/comics';
const KEY = 'test-only-komga-key';
type Book = { id: string; url: string; seriesId: string; metadata: Record<string, unknown> };
let komga: { series: { id: string; url: string; metadata: Record<string, unknown> }[]; books: Book[]; scans: number; patches: { route: string; body: Record<string, unknown> }[]; badKey: number };
let n = 0;

// Free space is the host's; pin it so the 10 GiB reserve check is deterministic (low-space test overrides).
const ample = () => vi.spyOn(fs, 'statfs').mockResolvedValue({ bavail: 1024 ** 2, bsize: 1024 ** 2 } as Awaited<ReturnType<typeof fs.statfs>>);
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const exists = (p: string) => fs.lstat(p).then(() => true, () => false);
const seriesDir = () => path.join(publish, 'Image', 'Invincible - Collected Editions (Original TPBs)');

// The fixture indexes whatever comic files exist below the publish root, mapped to Komga's view.
async function indexPublishRoot() {
    for (const publisher of await fs.readdir(publish)) {
        for (const folder of await fs.readdir(path.join(publish, publisher)).catch(() => [] as string[])) {
            const url = `${PREFIX}/${publisher}/${folder}`;
            let series = komga.series.find(s => s.url === url);
            if (!series) { series = { id: 'series-' + (komga.series.length + 1), url, metadata: {} }; komga.series.push(series); }
            for (const file of await fs.readdir(path.join(publish, publisher, folder)).catch(() => [] as string[])) {
                if (!/\.(cbz|cbr)$/i.test(file) || komga.books.some(b => b.url === `${url}/${file}`)) continue;
                komga.books.push({ id: 'book-' + (komga.books.length + 1), url: `${url}/${file}`, seriesId: series.id, metadata: {} });
            }
        }
    }
}

beforeAll(async () => {
    const scratch = path.join(process.cwd(), '.test-tmp');
    await fs.mkdir(scratch, { recursive: true });
    root = await fs.mkdtemp(path.join(scratch, 'publication-'));
    for (const name of ['library', 'watched', 'unmatched']) await fs.mkdir(path.join(root, name));
    const url = 'file:' + path.join(root, 'fixture.db').replaceAll('\\', '/');
    try {
        execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: url, RUST_LOG: 'info' }, stdio: 'pipe', timeout: 60000 });
    } catch (error) { throw new Error('Temporary SQLite setup failed: ' + String((error as { stdout?: Buffer }).stdout)); }
    db = new PrismaClient({ datasources: { db: { url } } });
    vi.doMock('@/lib/db', () => ({ prisma: db }));
    vi.stubEnv('OMNIBUS_WATCHED_DIR', path.join(root, 'watched'));
    vi.stubEnv('OMNIBUS_AWAITING_MATCH_DIR', path.join(root, 'unmatched'));
    await db.user.create({ data: { id: 'admin', username: 'admin', email: 'admin@example.test', password: 'test-only', role: 'ADMIN' } });
    await db.user.create({ data: { id: 'reader', username: 'reader', email: 'reader@example.test', password: 'test-only', canRequest: true } });
    await db.library.create({ data: { id: 'lib', name: 'Fixture library', path: path.join(root, 'library') } });
    server = http.createServer(async (req, res) => {
        const u = new URL(req.url!, 'http://fixture');
        res.setHeader('Content-Type', 'application/json');
        if (req.headers['x-api-key'] !== KEY) { komga.badKey++; res.statusCode = 401; res.end('{}'); return; }
        const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
        if (req.method === 'POST' && /^\/api\/v1\/libraries\/[^/]+\/scan$/.test(u.pathname)) { komga.scans++; await indexPublishRoot(); res.statusCode = 202; res.end(); return; }
        if (req.method === 'GET' && u.pathname === '/api/v1/series') { res.end(JSON.stringify({ content: komga.series })); return; }
        const books = u.pathname.match(/^\/api\/v1\/series\/([^/]+)\/books$/);
        if (req.method === 'GET' && books) { res.end(JSON.stringify({ content: komga.books.filter(b => b.seriesId === books[1]) })); return; }
        if (req.method === 'PATCH') { komga.patches.push({ route: u.pathname, body: JSON.parse(Buffer.concat(chunks).toString()) }); res.statusCode = 204; res.end(); return; }
        res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    pub = await import('@/lib/collected/publication');
}, 90000);

beforeEach(async () => {
    caseDir = path.join(root, 'case-' + (++n));
    stage = path.join(caseDir, 'stage'); publish = path.join(caseDir, 'publish'); ledger = path.join(caseDir, 'editions', 'quiet.json');
    for (const dir of [stage, publish, path.dirname(ledger)]) await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(ledger, JSON.stringify({ version: 1, records: [{ series_id: 'other-series', receipt_id: 'core-receipt-1', reason: 'edition_reconciliation', extra: { kept: true } }], note: 'unknown top-level field' }, null, 2));
    for (const [k, v] of Object.entries({ OMNIBUS_COLLECTED_PUBLICATION: 'on', OMNIBUS_COLLECTED_STAGE_ROOT: stage, OMNIBUS_COLLECTED_PUBLISH_ROOT: publish,
        OMNIBUS_COLLECTED_KOMGA_PATH_PREFIX: PREFIX, OMNIBUS_COLLECTED_QUIET_LEDGER_FILE: ledger, OMNIBUS_COLLECTED_KOMGA_URL: '', OMNIBUS_COLLECTED_KOMGA_LIBRARY_IDS: '',
        OMNIBUS_COLLECTED_KOMGA_KEY_FILE: '', OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR: '' })) vi.stubEnv(k, v);
    komga = { series: [], books: [], scans: 0, patches: [], badKey: 0 };
    await db.collectedPublication.deleteMany(); await db.collectedAcquisition.deleteMany();
    await pub.configurePublication('admin', true);
    ample();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
    await db?.$disconnect();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true });
});

async function connectKomga() {
    const keyFile = path.join(caseDir, 'komga.key'); await fs.writeFile(keyFile, KEY + '\n');
    vi.stubEnv('OMNIBUS_COLLECTED_KOMGA_URL', origin); vi.stubEnv('OMNIBUS_COLLECTED_KOMGA_LIBRARY_IDS', 'lib1'); vi.stubEnv('OMNIBUS_COLLECTED_KOMGA_KEY_FILE', keyFile);
}
async function intent(key: keyof typeof registry.editions, opts: { state?: string; identityVerified?: boolean; ext?: string; bytes?: Buffer } = {}) {
    const folder = path.join(stage, 'job-' + crypto.randomUUID());
    await fs.mkdir(folder);
    const bytes = opts.bytes || Buffer.from('test-only-trade-' + key + '-' + crypto.randomUUID());
    const file = path.join(folder, 'trade' + (opts.ext || '.cbr'));
    await fs.writeFile(file, bytes);
    const verified = opts.identityVerified ?? true;
    const row = await db.collectedAcquisition.create({ data: { userId: 'reader', idempotencyKey: crypto.randomUUID(), fingerprint: 'fixture',
        targetJson: JSON.stringify(registry.editions[key]), state: opts.state || (verified ? 'VALIDATED' : 'HELD'), submitName: 'avrana-trade-' + crypto.randomUUID(),
        stagedPath: folder, receiptJson: JSON.stringify({ sha256: sha(bytes), bytes: bytes.length, pages: 2, archiveIntegrity: true, pagesDecoded: true,
            identityVerified: verified, coverageVerified: false, requiresContentReview: true, metadata: verified ? { web: 'x', number: '1' } : null }) } });
    return { row, file, bytes };
}
async function ticks(count = 6) { for (let i = 0; i < count; i++) await pub.runPublicationTick(); }
const journal = (acquisitionId: string) => db.collectedPublication.findUnique({ where: { acquisitionId } });
const readLedger = async () => JSON.parse(await fs.readFile(ledger, 'utf8'));

describe('collected publication journal', () => {
    it('publishes a validated volume end to end and leaves originals, stage and the acquisition row untouched', async () => {
        await connectKomga();
        const { row, file, bytes } = await intent('invincible-original-05');
        await ticks(1);
        const done = await journal(row.id);
        expect(done).toMatchObject({ state: 'PUBLISHED', adoption: 'copied', copyAttempts: 1, komgaSeriesId: 'series-1', komgaBookId: 'book-1' });
        const destination = path.join(seriesDir(), 'Invincible - 005 - The Facts of Life.cbr');
        expect(sha(await fs.readFile(destination))).toBe(sha(bytes));
        expect(await fs.readFile(file)).toEqual(bytes);
        expect((await fs.readdir(seriesDir())).filter(f => f.endsWith('.partial'))).toEqual([]);
        const doc = await readLedger();
        expect(doc.note).toBe('unknown top-level field');
        expect(doc.records[0]).toEqual({ series_id: 'other-series', receipt_id: 'core-receipt-1', reason: 'edition_reconciliation', extra: { kept: true } });
        expect(doc.records[1]).toEqual({ series_path: `${PREFIX}/Image/Invincible - Collected Editions (Original TPBs)`, receipt_id: done!.quietReceiptId, reason: 'edition_reconciliation', series_id: 'series-1' });
        const marker = JSON.parse(await fs.readFile(path.join(seriesDir(), 'avrana-edition-publication.json'), 'utf8'));
        expect(marker).toMatchObject({ version: 2, volumes: [{ file: 'Invincible - 005 - The Facts of Life.cbr', sha256: sha(bytes), item_id: '269285' }] });
        expect(komga.patches.map(p => p.route)).toEqual(['/api/v1/series/series-1/metadata', '/api/v1/books/book-1/metadata']);
        expect(komga.patches[1].body).toMatchObject({ title: 'Vol. 5: The Facts of Life', number: '5', numberSort: 5, links: [{ label: 'ComicVine', url: 'https://comicvine.gamespot.com/issue/4000-269285/' }], titleLock: true });
        expect(await db.collectedAcquisition.findUnique({ where: { id: row.id } })).toMatchObject({ state: 'VALIDATED', receiptJson: row.receiptJson });
        expect(JSON.parse(row.receiptJson!).coverageVerified).toBe(false);
        // A repeat pass recognizes the finished entry and copies nothing.
        await ticks(2);
        expect(await journal(row.id)).toMatchObject({ state: 'PUBLISHED', copyAttempts: 1 });
    });

    it('registers the series path in the ledger before the archive gets its final name', async () => {
        const { row } = await intent('invincible-original-05');
        const destination = path.join(seriesDir(), 'Invincible - 005 - The Facts of Life.cbr');
        const real = fs.link.bind(fs);
        const observed: boolean[] = [];
        vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
            observed.push(!(await exists(destination)), (await readLedger()).records.some((r: { series_path?: string }) => r.series_path?.endsWith('Invincible - Collected Editions (Original TPBs)')));
            return real(from, to);
        });
        await ticks(1);
        expect(observed).toEqual([true, true]);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured', resumeState: 'COPIED' });
    });

    it('resumes after a crash at every step without a second copy', async () => {
        await connectKomga();
        const { row } = await intent('invincible-original-04');
        let partialOpens = 0;
        const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(((file: string, flags?: string, mode?: number) => { if (String(file).endsWith('.partial') && flags === 'wx') partialOpens++; return open(file, flags, mode); }) as typeof fs.open);
        const created = await db.collectedPublication.create({ data: { acquisitionId: row.id, editionKey: 'invincible-original-04', itemId: '269284', revision: 1 } });
        const states: string[] = [];
        // A crash right after the final link: the final name exists and our partial is still linked.
        const unlink = fs.unlink.bind(fs); let crashed = false;
        vi.spyOn(fs, 'unlink').mockImplementation(async file => { if (!crashed && String(file).endsWith('.partial')) { crashed = true; throw new Error('simulated crash'); } return unlink(file); });
        for (let i = 0; i < 8; i++) { const after = await pub.advancePublication(created.id, 1); states.push(after!.state); }
        expect(states).toEqual(['LEDGERED', 'LEDGERED', 'COPIED', 'INDEX_REQUESTED', 'INDEXED', 'METADATA_APPLIED', 'PUBLISHED', 'PUBLISHED']);
        expect(partialOpens).toBe(1);
        expect((await fs.readdir(path.join(publish, 'Image', 'Invincible - Collected Editions (Original TPBs)'))).sort()).toEqual(['Invincible - 004 - Head of the Class.cbr', 'avrana-edition-publication.json']);
    });

    it('waits without exposing a file when the ledger is malformed or read-only', async () => {
        const { row } = await intent('invincible-original-05');
        await fs.writeFile(ledger, '{"version":1,"records":[{"receipt_id":"x"}]}');
        await ticks(2);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'ledger_malformed', resumeState: 'PLANNED' });
        expect(await exists(seriesDir())).toBe(false);
        expect(await fs.readFile(ledger, 'utf8')).toBe('{"version":1,"records":[{"receipt_id":"x"}]}');
        await fs.writeFile(ledger, JSON.stringify({ version: 1, records: [] }));
        const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(((file: string, ...rest: unknown[]) => String(file).endsWith('quiet.json.lock')
            ? Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' })) : (open as (...a: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof fs.open);
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'ledger_unwritable' });
        expect(await exists(seriesDir())).toBe(false);
        vi.restoreAllMocks(); ample();
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(await exists(path.join(seriesDir(), 'Invincible - 005 - The Facts of Life.cbr'))).toBe(true);
    });

    it('proceeds with a read-only ledger when the series path is already registered', async () => {
        await fs.writeFile(ledger, JSON.stringify({ version: 1, records: [{ series_path: `${PREFIX}/Image/Invincible - Collected Editions (Original TPBs)`, receipt_id: 'core-owned', reason: 'edition_reconciliation' }] }));
        const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(((file: string, ...rest: unknown[]) => String(file).endsWith('quiet.json.lock')
            ? Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' })) : (open as (...a: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof fs.open);
        const { row } = await intent('invincible-original-05');
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured', quietReceiptId: 'core-owned' });
    });

    it('holds a destination conflict and never overwrites it', async () => {
        await fs.mkdir(seriesDir(), { recursive: true });
        await fs.writeFile(path.join(seriesDir(), 'avrana-edition-publication.json'), JSON.stringify({ version: 2, owner: 'omnibus-collected-publication', policy: 'retain_all_originals', volumes: [] }));
        const destination = path.join(seriesDir(), 'Invincible - 005 - The Facts of Life.cbr');
        await fs.writeFile(destination, 'test-only-other-book');
        const { row } = await intent('invincible-original-05');
        await ticks(2);
        expect(await journal(row.id)).toMatchObject({ state: 'HELD', holdReason: 'destination_conflict' });
        expect(await fs.readFile(destination, 'utf8')).toBe('test-only-other-book');
    });

    it('holds an existing series folder without an ownership marker that has foreign content', async () => {
        await fs.mkdir(seriesDir(), { recursive: true });
        await fs.writeFile(path.join(seriesDir(), 'notes.txt'), 'test-only-foreign');
        const { row } = await intent('invincible-original-05');
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'HELD', holdReason: 'destination_unowned' });
        expect(await fs.readdir(seriesDir())).toEqual(['notes.txt']);
    });

    it('claims a folder it created when the marker write failed, then continues', async () => {
        const { row } = await intent('invincible-original-05');
        const rename = fs.rename.bind(fs); let failed = false;
        vi.spyOn(fs, 'rename').mockImplementation(async (a, b) => {
            if (!failed && String(b).endsWith('avrana-edition-publication.json')) { failed = true; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
            return rename(a, b);
        });
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'destination_unwritable', resumeState: 'LEDGERED' });
        const leftovers = await fs.readdir(seriesDir());
        expect(leftovers).toHaveLength(1);
        expect(leftovers[0].startsWith('.avrana-marker-') && leftovers[0].endsWith('.tmp')).toBe(true);
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(JSON.parse(await fs.readFile(path.join(seriesDir(), 'avrana-edition-publication.json'), 'utf8')).volumes).toHaveLength(1);
    });

    it('takes over a stale ledger lock but waits on a fresh one', async () => {
        const lock = ledger + '.lock';
        await fs.writeFile(lock, JSON.stringify({ pid: 1, token: 'other-writer', created_at: new Date().toISOString() }));
        const { row } = await intent('invincible-original-05');
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'ledger_busy' });
        expect(JSON.parse(await fs.readFile(lock, 'utf8')).token).toBe('other-writer');
        const old = new Date(Date.now() - 6 * 60000);
        await fs.writeFile(lock, JSON.stringify({ pid: 1, token: 'dead-writer', created_at: old.toISOString() }));
        await fs.utimes(lock, old, old);
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(await exists(lock)).toBe(false);
        expect((await fs.readdir(path.dirname(ledger))).filter(name => name !== 'quiet.json')).toEqual([]);
        expect((await readLedger()).records).toHaveLength(2);
    });

    it('waits on a young partial from an overlapping copy, holds an old one, and renews the lease during a copy', async () => {
        vi.spyOn(fs, 'statfs').mockResolvedValue({ bavail: 1, bsize: 4096 } as Awaited<ReturnType<typeof fs.statfs>>);
        const { row } = await intent('invincible-original-05');
        await ticks(1);
        const planned = (await journal(row.id))!;
        ample();
        const partial = path.join(seriesDir(), '.avrana-' + planned.planHash + '.partial');
        await fs.writeFile(partial, 'test-only-in-flight');
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'copy_in_progress', resumeState: 'LEDGERED' });
        const old = new Date(Date.now() - 20 * 60000); await fs.utimes(partial, old, old);
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'HELD', holdReason: 'partial_retained' });
        expect(await fs.readFile(partial, 'utf8')).toBe('test-only-in-flight');
        // Another volume copies while renewing the caller's lease; a lost lease aborts before the final name.
        const next = await intent('invincible-original-04');
        const lost = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('lease lost'));
        await pub.runPublicationTick(lost);
        expect(lost).toHaveBeenCalledTimes(2);
        expect(await exists(path.join(seriesDir(), 'Invincible - 004 - Head of the Class.cbr'))).toBe(false);
        expect(await journal(next.row.id)).toMatchObject({ state: 'LEDGERED', lastError: 'unexpected_failure' });
        const renew = vi.fn().mockResolvedValue(undefined);
        const fresh = await intent('invincible-original-03');
        await pub.runPublicationTick(renew); // the aborted volume now waits on its own young partial
        await pub.runPublicationTick(renew);
        expect(await journal(next.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'copy_in_progress' });
        expect(await journal(fresh.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(renew.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it('re-approves a stale identity approval only after re-hashing the new staged file', async () => {
        const held = await intent('invincible-original-05', { identityVerified: false });
        await pub.approveIdentity(held.row, 'admin', 'Checked first download');
        // The archive is replaced and re-checked: the old approval no longer matches.
        const replacement = Buffer.from('test-only-replacement-archive-bytes');
        await fs.writeFile(held.file, replacement);
        const receipt = { ...JSON.parse(held.row.receiptJson!), sha256: sha(replacement), bytes: replacement.length };
        const updated = await db.collectedAcquisition.update({ where: { id: held.row.id }, data: { receiptJson: JSON.stringify(receipt) } });
        await ticks(1);
        expect(await journal(held.row.id)).toMatchObject({ state: 'HELD', holdReason: 'approval_stale' });
        await fs.writeFile(held.file, 'test-only-tampered-after-receipt-xx');
        await expect(pub.approveIdentity(updated, 'admin', 'Checked again')).rejects.toMatchObject({ status: 409 });
        await fs.writeFile(held.file, replacement);
        const again = await pub.approveIdentity(updated, 'admin', 'Checked the replacement');
        expect(again).toMatchObject({ state: 'PLANNED', holdReason: null, approvedSha256: sha(replacement), approvalNote: 'Checked the replacement' });
        await ticks(1);
        expect(await journal(held.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(await exists(path.join(seriesDir(), 'Invincible - 005 - The Facts of Life.cbr'))).toBe(true);
        // Any other held reason is not re-approvable.
        await db.collectedPublication.update({ where: { acquisitionId: held.row.id }, data: { state: 'HELD', holdReason: 'destination_conflict', approvedSha256: 'c'.repeat(64) } });
        await expect(pub.approveIdentity(updated, 'admin', 'Another note')).rejects.toMatchObject({ status: 409 });
    });

    it('waits on low space before creating any partial copy', async () => {
        vi.spyOn(fs, 'statfs').mockResolvedValue({ bavail: 1, bsize: 4096 } as Awaited<ReturnType<typeof fs.statfs>>);
        const { row } = await intent('invincible-original-05');
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'low_space', resumeState: 'LEDGERED' });
        expect((await fs.readdir(seriesDir())).filter(f => f !== 'avrana-edition-publication.json')).toEqual([]);
    });

    it('adds a second volume to the same owned series folder', async () => {
        const first = await intent('invincible-original-04'), second = await intent('invincible-original-05', { ext: '.cbz' });
        await ticks(3);
        expect((await journal(first.row.id))!.state).toBe('WAITING');
        expect((await journal(second.row.id))!.state).toBe('WAITING');
        const marker = JSON.parse(await fs.readFile(path.join(seriesDir(), 'avrana-edition-publication.json'), 'utf8'));
        expect(marker.volumes.map((v: { file: string }) => v.file).sort()).toEqual(['Invincible - 004 - Head of the Class.cbr', 'Invincible - 005 - The Facts of Life.cbz']);
        expect((await readLedger()).records.filter((r: { series_path?: string }) => r.series_path)).toHaveLength(1);
    });

    it('adopts an identical existing file and a verified hand-made publication without copying', async () => {
        // Earlier operator: single-plan marker, repacked .cbz, plan receipt bound by hash.
        await fs.mkdir(seriesDir(), { recursive: true });
        const repack = Buffer.from('test-only-repacked-family-matters');
        const legacyFile = path.join(seriesDir(), 'Invincible - 001 - Family Matters.cbz');
        await fs.writeFile(legacyFile, repack);
        const plan = { schema_version: 1, policy: 'retain_all_originals', identity_review: 'cover_and_story_pairs_reviewed', coverage_verified: false, retirement: 'disabled',
            edition_id: 'invincible-original-01', source: '/mnt/avrana_media/incoming/avrana-tpb-stage/x/repack.cbz',
            destination: '/mnt/avrana_media/comics_omnibus/library/Image/Invincible - Collected Editions (Original TPBs)/Invincible - 001 - Family Matters.cbz',
            bytes: repack.length, sha256: sha(repack), originals: [{ path: '/mnt/avrana_media/comics/x.cbz', sha256: 'a'.repeat(64) }] };
        const planHash = sha(pub.pythonCanonicalJson(plan));
        const oldMarker = { plan_sha256: planHash, edition_id: 'invincible-original-01', created_at: 1763000000.5, policy: 'retain_all_originals' };
        await fs.writeFile(path.join(seriesDir(), 'avrana-edition-publication.json'), JSON.stringify(oldMarker));
        const plans = path.join(caseDir, 'plans'); await fs.mkdir(plans); await fs.writeFile(path.join(plans, 'family-matters.json'), JSON.stringify(plan));
        vi.stubEnv('OMNIBUS_COLLECTED_ADOPTION_PLANS_DIR', plans);
        const held = await intent('invincible-original-01', { identityVerified: false });
        // Same bytes already at the exact destination name (published earlier, identical).
        const identicalBytes = Buffer.from('test-only-identical-vol-2');
        await fs.writeFile(path.join(seriesDir(), 'Invincible - 002 - Eight is Enough.cbr'), identicalBytes);
        const identical = await intent('invincible-original-02', { bytes: identicalBytes });
        let partialOpens = 0; const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(((file: string, ...rest: unknown[]) => { if (String(file).endsWith('.partial')) partialOpens++; return (open as (...a: unknown[]) => Promise<unknown>)(file, ...rest); }) as typeof fs.open);
        await ticks(4);
        expect(await journal(held.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured', adoption: 'adopted_verified', destinationPath: legacyFile, copyAttempts: 0 });
        expect(await journal(identical.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured', adoption: 'adopted_identical', copyAttempts: 0 });
        expect(partialOpens).toBe(0);
        expect(await fs.readFile(legacyFile)).toEqual(repack);
        expect(await exists(path.join(seriesDir(), 'Invincible - 001 - Family Matters.cbr'))).toBe(false);
        const marker = JSON.parse(await fs.readFile(path.join(seriesDir(), 'avrana-edition-publication.json'), 'utf8'));
        expect(marker.legacy).toEqual([oldMarker]);
        expect(marker.volumes.map((v: { file: string; adoption?: string }) => [v.file, v.adoption]).sort()).toEqual([
            ['Invincible - 001 - Family Matters.cbz', 'adopted_verified'], ['Invincible - 002 - Eight is Enough.cbr', 'adopted_identical']]);
        expect(await db.collectedAcquisition.findUnique({ where: { id: held.row.id } })).toMatchObject({ state: 'HELD' });
    });

    it('journals an unprovable hand-made publication as adopted unverified and never copies', async () => {
        await fs.mkdir(seriesDir(), { recursive: true });
        const marker = JSON.stringify({ plan_sha256: 'b'.repeat(64), edition_id: 'zoo', created_at: 1, policy: 'retain_all_originals' });
        await fs.writeFile(path.join(seriesDir(), 'avrana-edition-publication.json'), marker);
        await fs.writeFile(path.join(seriesDir(), 'Invincible - 001 - Family Matters.cbz'), 'test-only-unknown-repack');
        const held = await intent('invincible-original-01', { identityVerified: false });
        await ticks(3);
        expect(await journal(held.row.id)).toMatchObject({ state: 'ADOPTED_UNVERIFIED', adoption: 'adopted_unverified' });
        expect(await fs.readFile(path.join(seriesDir(), 'avrana-edition-publication.json'), 'utf8')).toBe(marker);
        expect(await fs.readdir(seriesDir())).toHaveLength(2);
        expect((await readLedger()).records).toHaveLength(1);
    });

    it('requires an administrator identity approval for held editions and refuses stale or unauthorized approvals', async () => {
        const held = await intent('invincible-original-05', { identityVerified: false });
        await ticks(1);
        expect(await journal(held.row.id)).toBeNull();
        await expect(pub.approveIdentity(held.row, 'reader', 'checked cover')).rejects.toMatchObject({ status: 403 });
        await expect(pub.approveIdentity(held.row, 'admin', 'x')).rejects.toMatchObject({ status: 400 });
        vi.stubEnv('OMNIBUS_COLLECTED_PUBLICATION', '');
        await expect(pub.approveIdentity(held.row, 'admin', 'checked cover')).rejects.toMatchObject({ status: 503 });
        vi.stubEnv('OMNIBUS_COLLECTED_PUBLICATION', 'on');
        const validated = await intent('invincible-original-04');
        await expect(pub.approveIdentity(validated.row, 'admin', 'checked cover')).rejects.toMatchObject({ status: 409 });
        await fs.writeFile(held.file, 'test-only-changed-bytes-!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!'.slice(0, held.bytes.length));
        await expect(pub.approveIdentity(held.row, 'admin', 'checked cover')).rejects.toMatchObject({ status: 409 });
        await fs.writeFile(held.file, held.bytes);
        const approved = await pub.approveIdentity(held.row, 'admin', 'Checked cover and story pairs');
        expect(approved).toMatchObject({ approvedBy: 'admin', approvalNote: 'Checked cover and story pairs', approvedSha256: sha(held.bytes), state: 'PLANNED' });
        expect(await db.auditLog.count({ where: { action: 'COLLECTED_IDENTITY_APPROVED' } })).toBeGreaterThan(0);
        await ticks(4);
        expect(await journal(held.row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured' });
        expect(JSON.parse((await db.collectedAcquisition.findUnique({ where: { id: held.row.id } }))!.receiptJson!)).toMatchObject({ identityVerified: false, coverageVerified: false });
    });

    it('waits for Komga while unconfigured, then binds the series id and applies metadata once connected', async () => {
        const { row } = await intent('invincible-original-05');
        await ticks(2);
        expect(await journal(row.id)).toMatchObject({ state: 'WAITING', waitReason: 'komga_unconfigured', komgaSeriesId: null });
        expect(komga.scans).toBe(0);
        await connectKomga();
        await ticks(1);
        expect(await journal(row.id)).toMatchObject({ state: 'PUBLISHED', komgaSeriesId: 'series-1', komgaBookId: 'book-1' });
        expect((await readLedger()).records[1].series_id).toBe('series-1');
        expect(komga.badKey).toBe(0);
        const status = await db.systemSetting.findUnique({ where: { key: 'collected_publication_status_v1' } });
        expect(status!.value).not.toContain(KEY);
    });

    it('refuses a symlinked publish root and a series folder that links outside the root', async () => {
        const outside = path.join(caseDir, 'outside'); await fs.mkdir(outside);
        const linkedRoot = path.join(caseDir, 'linked-root');
        await fs.symlink(publish, linkedRoot, 'junction');
        vi.stubEnv('OMNIBUS_COLLECTED_PUBLISH_ROOT', linkedRoot);
        const { row } = await intent('invincible-original-05');
        expect(await pub.runPublicationTick()).toBe('Publication folders are not configured or not available');
        expect(await journal(row.id)).toBeNull();
        vi.stubEnv('OMNIBUS_COLLECTED_PUBLISH_ROOT', publish);
        await fs.mkdir(path.join(publish, 'Image'));
        await fs.symlink(outside, seriesDir(), 'junction');
        await ticks(2);
        expect(await journal(row.id)).toMatchObject({ state: 'HELD', holdReason: 'path_refused' });
        expect(await fs.readdir(outside)).toEqual([]);
    });

    it('does nothing at all while the switch is off', async () => {
        vi.stubEnv('OMNIBUS_COLLECTED_PUBLICATION', '');
        const { row } = await intent('invincible-original-05');
        expect(await pub.runPublicationTick()).toBe('Publication switched off');
        expect(await journal(row.id)).toBeNull();
        expect(await fs.readdir(publish)).toEqual([]);
    });
});

describe('Python-compatible plan hashing', () => {
    it('matches json.dumps(sort_keys=True, separators=(",", ":")) with ensure_ascii', () => {
        expect(pub.pythonCanonicalJson({ b: 1, a: 'café', c: [true, null, { z: 'x', y: 2 }] })).toBe('{"a":"caf\\u00e9","b":1,"c":[true,null,{"y":2,"z":"x"}]}');
    });
});
