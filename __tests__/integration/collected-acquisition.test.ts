// Entirely local: real temporary SQLite, real encryption/HTTP transport/CBZ decoding,
// loopback Prowlarr and SAB fixtures. Never uses production settings or a real NNTP server.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import AdmZip from 'adm-zip';
import sharp from 'sharp';

vi.mock('@/lib/metadata/metadata-cache', () => ({ cachedCvGet: vi.fn() }));
import { cachedCvGet } from '@/lib/metadata/metadata-cache';

let db: PrismaClient;
let service: typeof import('@/lib/collected/service');
let validate: typeof import('@/lib/collected/validate');
let root: string, stage: string, library: string, origin: string;
let server: http.Server;
let submissions = 0, dropResponse = false;
let jobs: Array<Record<string, string>> = [];
const target = { id: 1136229, volume: { id: 167340 }, issue_number: '1' };

beforeAll(async () => {
    // Keep the native SQLite fixture under this checkout's disposable scratch directory.
    const scratch = path.join(process.cwd(), '.test-tmp');
    await fs.mkdir(scratch, { recursive: true });
    root = await fs.mkdtemp(path.join(scratch, 'collected-'));
    stage = path.join(root, 'stage'); library = path.join(root, 'library');
    for (const name of ['stage', 'library', 'watched', 'unmatched']) await fs.mkdir(path.join(root, name));
    const url = 'file:' + path.join(root, 'fixture.db').replaceAll('\\', '/');
    try {
        execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], {
            env: { ...process.env, DATABASE_URL: url, RUST_LOG: 'info' }, stdio: 'pipe', timeout: 30000,
        });
    } catch (error) {
        throw new Error('Temporary SQLite setup failed: ' + String((error as { stdout?: Buffer }).stdout));
    }
    db = new PrismaClient({ datasources: { db: { url } } });
    vi.doMock('@/lib/db', () => ({ prisma: db }));
    vi.stubEnv('OMNIBUS_WATCHED_DIR', path.join(root, 'watched'));
    vi.stubEnv('OMNIBUS_AWAITING_MATCH_DIR', path.join(root, 'unmatched'));
    vi.stubEnv('OMNIBUS_COLLECTED_STAGE_ROOT', stage);
    vi.stubEnv('OMNIBUS_COLLECTED_SAB_CATEGORY', 'trade-stage');
    vi.stubEnv('OMNIBUS_COLLECTED_TRANSFERS', 'on');
    vi.stubEnv('NEXTAUTH_SECRET', 'test-only-collected-encryption-secret');
    await db.user.create({ data: { id: 'reader', username: 'reader', email: 'reader@example.test', password: 'test-only', canRequest: true } });
    await db.library.create({ data: { id: 'lib', name: 'Fixture library', path: library } });
    await fs.writeFile(path.join(library, 'original-single.cbz'), 'test-only-original-unchanged');
    await db.series.create({ data: { id:'original-run', name:'Absolute Batman', year:2024, folderPath:library, metadataId:'160294', libraryId:'lib' } });
    await db.issue.create({ data: { id:'original-issue', seriesId:'original-run', number:'1', metadataId:'1073108', status:'DOWNLOADED', filePath:path.join(library,'original-single.cbz'), pageCount:45 } });
    await db.readProgress.create({ data: { userId:'reader', issueId:'original-issue', currentPage:17, totalPages:45, isCompleted:false } });
    server = http.createServer(async (req, res) => {
        const query = new URL(req.url!, 'http://fixture');
        res.setHeader('Content-Type', 'application/json');
        if (query.pathname === '/api/v1/search') {
            res.end(JSON.stringify([{ title: 'Absolute Batman v01-The Zoo [2025] [digital]', size: 1000000, protocol: 'usenet', indexerId: 7,
                downloadUrl: origin + '/fixture.nzb?token=test-only' }, { title: 'Absolute Batman #1 (2024)', size: 1000, protocol: 'usenet', indexerId: 7, downloadUrl: origin + '/single.nzb' }])); return;
        }
        if (query.pathname === '/fixture.nzb') { res.end('<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>'); return; }
        if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = Buffer.concat(chunks).toString();
            const field = (name: string) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]+)`))?.[1];
            expect(field('script')).toBe('None'); expect(field('pp')).toBe('2'); expect(field('cat')).toBe('trade-stage');
            const name = field('nzbname')!;
            submissions++;
            const folder = path.join(stage, name); await fs.mkdir(folder, { recursive: true });
            const image = await sharp({ create: { width: 10, height: 20, channels: 3, background: '#aabbcc' } }).png().toBuffer();
            const zip = new AdmZip(); zip.addFile('001.png', image); zip.addFile('002.png', image);
            zip.addFile('ComicInfo.xml', Buffer.from('<ComicInfo><Number>1</Number><LanguageISO>en</LanguageISO><Web>https://comicvine.gamespot.com/the-zoo/4000-1136229/</Web></ComicInfo>'));
            zip.writeZip(path.join(folder, 'trade.cbz'));
            // pp=2 retains outer transport archives after unpacking; they are not extra comic books.
            await fs.writeFile(path.join(folder, 'fixture.part01.rar'), 'test-only-retained-transport');
            jobs.push({ nzo_id: 'fixture-' + submissions, name, category: 'trade-stage', status: 'Downloading', storage: folder, script: 'None' });
            if (dropResponse) { res.destroy(); return; }
            res.end(JSON.stringify({ status: true, nzo_ids: [jobs.at(-1)!.nzo_id] })); return;
        }
        switch (query.searchParams.get('mode')) {
            case 'get_config': res.end(JSON.stringify({ config: query.searchParams.get('section') === 'categories' ? { categories: [{ name: 'trade-stage', dir: stage, script: 'None' }] } : query.searchParams.get('section') === 'misc' ? {misc:{pre_script:'None'}} : { sorters: [] } })); return;
            case 'queue': res.end(JSON.stringify({ queue: { slots: jobs.filter(j => j.status !== 'Completed').map(j => ({ ...j, filename: j.name, cat: j.category })) } })); return;
            case 'history': res.end(JSON.stringify({ history: { slots: jobs.filter(j => j.status === 'Completed') } })); return;
            default: res.statusCode = 404; res.end('{}');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await db.downloadClient.create({ data: { id: 'sab', name: 'Fixture SAB', type: 'sab', protocol: 'Usenet', url: origin + '/sab', apiKey: 'test-only', category: 'comics' } });
    vi.stubEnv('OMNIBUS_COLLECTED_SAB_CLIENT', 'sab');
    for (const [key, value] of Object.entries({ prowlarr_url: origin, prowlarr_key: 'test-only', prowlarr_categories: '7030', cv_api_key: 'test-only' })) {
        await db.systemSetting.create({ data: { key, value } });
    }
    await db.indexer.create({ data: { id: 7, name: 'Fixture indexer', protocol: 'usenet' } });
    service = await import('@/lib/collected/service'); validate = await import('@/lib/collected/validate');
}, 60000);

beforeEach(async () => {
    await db.collectedAcquisition.deleteMany();
    jobs = []; submissions = 0; dropResponse = false;
    vi.mocked(cachedCvGet).mockResolvedValue({ data: { status_code: 1, results: target }, cached: false });
});
afterAll(async () => {
    await db?.$disconnect();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true });
});

async function selected() {
    const created = await service.createIntent('reader', crypto.randomUUID(), 'absolute-batman-the-zoo');
    const searched = await service.discover(created);
    const publicResult = service.publicIntent(searched);
    expect(publicResult.candidates).toHaveLength(1);
    expect(JSON.stringify(publicResult)).not.toContain('token=test-only');
    expect(searched.candidatesJson).not.toContain('/fixture.nzb');
    return service.selectCandidate(searched, publicResult.candidates[0].id);
}

describe('exact collected acquisition with real persistence and fixture transport', () => {
    it('searches, selects, submits once, stages and decodes an actual synthetic CBZ without publishing', async () => {
        const row = await selected();
        const result = await service.submit(row, 'fixture-admin', true);
        expect(result.state).toBe('DOWNLOADING'); expect(submissions).toBe(1);
        expect(await db.request.count()).toBe(0); expect(await db.issue.count()).toBe(1);
        jobs[0].status = 'Completed';
        const staged = await service.reconcile(result); expect(staged.state).toBe('STAGED');
        const checked = await validate.validateIntent(staged); expect(checked.state).toBe('VALIDATED');
        expect(JSON.parse(checked.receiptJson!)).toMatchObject({ pages: 2, pagesDecoded: true, coverageVerified: false, retirement: 'disabled', retainedTransportArchives: 1 });
        expect(await fs.readFile(path.join(library, 'original-single.cbz'), 'utf8')).toBe('test-only-original-unchanged');
        expect(await db.issue.findUnique({where:{id:'original-issue'}})).toMatchObject({ metadataId:'1073108', number:'1', filePath:path.join(library,'original-single.cbz') });
        expect(await db.readProgress.findUnique({where:{userId_issueId:{userId:'reader',issueId:'original-issue'}}})).toMatchObject({currentPage:17,totalPages:45,isCompleted:false});
    });
    it('rechecks a retained archive after a validation failure without submitting another download', async () => {
        const result = await service.submit(await selected(), 'fixture-admin', true);
        jobs[0].status = 'Completed';
        const staged = await service.reconcile(result);
        const failed = await db.collectedAcquisition.update({ where: { id: staged.id }, data: {
            state: 'FAILED', receiptJson: JSON.stringify({ validationError: 'Previously unsupported archive format' }),
        } });
        const checked = await validate.validateIntent(failed);
        expect(checked.state).toBe('VALIDATED');
        expect(checked.jobId).toBe(result.jobId);
        expect(JSON.parse(checked.receiptJson!)).toMatchObject({ pages: 2, pagesDecoded: true, retirement: 'disabled' });
        expect(submissions).toBe(1);
        expect(await fs.readFile(path.join(library, 'original-single.cbz'), 'utf8')).toBe('test-only-original-unchanged');
        expect(await db.readProgress.findUnique({where:{userId_issueId:{userId:'reader',issueId:'original-issue'}}})).toMatchObject({currentPage:17,totalPages:45,isCompleted:false});
        const unstaged = await db.collectedAcquisition.update({ where: { id: staged.id }, data: {
            state: 'FAILED', stagedPath: null, receiptJson: JSON.stringify({ validationError: 'No retained archive' }),
        } });
        await expect(validate.validateIntent(unstaged)).rejects.toThrow();
        expect(submissions).toBe(1);
    });
    it('persists exact-edition idempotency and refuses reusing a key for another edition', async () => {
        const key = crypto.randomUUID();
        const first = await service.createIntent('reader', key, 'absolute-batman-the-zoo');
        expect((await service.createIntent('reader', key, 'absolute-batman-the-zoo')).id).toBe(first.id);
        await expect(service.createIntent('reader', key, 'invincible-family-matters-original')).rejects.toThrow(/bound/);
    });
    it('concurrent approvals cannot create duplicate jobs', async () => {
        const row = await selected();
        await Promise.all([service.submit(row, 'admin', true), service.submit(row, 'admin', true)]);
        expect(submissions).toBe(1);
    });
    it('recovers a lost submission response by job name instead of submitting again', async () => {
        const row = await selected(); dropResponse = true;
        await expect(service.submit(row, 'admin', true)).rejects.toThrow(/uncertain/);
        const uncertain = (await db.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
        expect(uncertain.state).toBe('SUBMITTING'); expect(uncertain.jobId).toBeNull();
        await service.submit(uncertain, 'admin', true); expect(submissions).toBe(1);
        const recovered = await service.reconcile(uncertain);
        expect(recovered.state).toBe('DOWNLOADING'); expect(recovered.jobId).toBe(jobs[0].nzo_id);
    });
    it('cannot bind a forged selection from another intent', async () => {
        const row = await service.createIntent('reader', crypto.randomUUID(), 'absolute-batman-the-zoo');
        await expect(service.selectCandidate(row, crypto.randomUUID())).rejects.toThrow(/belong/);
    });
    it('fails closed when the provider returns original issue #1 instead of the trade', async () => {
        vi.mocked(cachedCvGet).mockResolvedValue({ data: { status_code: 1, results: { ...target, id: 1073108, volume: { id: 160294 } } }, cached: false });
        const row = await service.createIntent('reader', crypto.randomUUID(), 'absolute-batman-the-zoo');
        await expect(service.discover(row)).rejects.toThrow(/identity/);
        expect(submissions).toBe(0);
    });
    it('rejects an ordinary importer category before any downloader submission', async () => {
        const row = await selected(); vi.stubEnv('OMNIBUS_COLLECTED_SAB_CATEGORY', 'comics');
        try { await expect(service.submit(row, 'admin', true)).rejects.toThrow(/dedicated/); expect(submissions).toBe(0); }
        finally { vi.stubEnv('OMNIBUS_COLLECTED_SAB_CATEGORY', 'trade-stage'); }
    });
    it('never guesses that a missing job may safely be submitted again', async () => {
        const row = await selected(); const result = await service.submit(row, 'admin', true); jobs = [];
        await expect(service.reconcile(result)).rejects.toThrow(/do not resubmit/);
        await service.submit(result, 'admin', true); expect(submissions).toBe(1);
    });
    it('does not reserve the same release for another intent, even with a new idempotency key', async () => {
        await selected();
        const second = await service.createIntent('reader', crypto.randomUUID(), 'absolute-batman-the-zoo');
        const found = await service.discover(second);
        const candidate = service.publicIntent(found).candidates[0];
        await expect(service.selectCandidate(found, candidate.id)).rejects.toThrow(/reserved/);
    });
    it('can refresh an expired selection only before submission', async () => {
        const row = await selected();
        const edited = await service.changeSelection(row); expect(edited.state).toBe('REVIEW'); expect(edited.releaseKey).toBeNull();
        const fresh = await service.discover(edited);
        const selectedAgain = await service.selectCandidate(fresh, service.publicIntent(fresh).candidates[0].id);
        const submitted = await service.submit(selectedAgain, 'admin', true);
        await expect(service.changeSelection(submitted)).rejects.toThrow(/submitted/);
    });
});
