import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ settings: new Map<string, string>(), admin: true, active: [] as unknown[], daily: [] as unknown[],
    originals: [] as unknown[], create: vi.fn(), discover: vi.fn(), select: vi.fn(), submit: vi.fn(), reconcile: vi.fn(), validate: vi.fn(),
    transaction: vi.fn(), stat: vi.fn(), statfs: vi.fn(), update: vi.fn() }));
vi.mock('node:fs/promises', () => ({ default: { stat: mocks.stat, statfs: mocks.statfs } }));
vi.mock('@/lib/db', () => ({ prisma: {
    user: { findUnique: vi.fn(async () => ({ role: mocks.admin ? 'ADMIN' : 'USER' })) },
    series: { findMany: vi.fn(async () => [{ id: 'series', folderPath: '/test-only' }]) },
    issue: { findMany: vi.fn(async () => mocks.originals) },
    systemSetting: {
        findUnique: vi.fn(async ({ where }) => mocks.settings.has(where.key) ? { key: where.key, value: mocks.settings.get(where.key) } : null),
        upsert: vi.fn(async ({ where, create, update }) => { const value = mocks.settings.has(where.key) ? update.value ?? mocks.settings.get(where.key) : create.value; mocks.settings.set(where.key, value); return { key: where.key, value }; }),
        updateMany: vi.fn(async ({ where, data }) => { if (mocks.settings.get(where.key) !== where.value) return { count: 0 }; mocks.settings.set(where.key, data.value); return { count: 1 }; }),
    },
    collectedAcquisition: { findMany: vi.fn(async ({ where }) => where.approvedAt ? mocks.daily : mocks.active), updateMany: mocks.update },
    auditLog: { create: vi.fn(async () => ({})) }, $transaction: mocks.transaction,
} }));
vi.mock('@/lib/collected/service', () => ({ createIntent: mocks.create, discover: mocks.discover, selectCandidate: mocks.select,
    submit: mocks.submit, reconcile: mocks.reconcile, changeSelection: vi.fn() }));
vi.mock('@/lib/collected/validate', () => ({ validateIntent: mocks.validate }));
vi.mock('@/lib/collected/originals', () => ({ verifyOriginal: vi.fn().mockResolvedValue(undefined) }));
const publication = vi.hoisted(() => ({ active: vi.fn(async () => false), tick: vi.fn(async (_renew?: () => Promise<void>) => 'Nothing to publish') }));
vi.mock('@/lib/collected/publication', () => ({ publicationActive: publication.active, runPublicationTick: publication.tick }));
import registry from '@/lib/collected/invincible-registry.json';
import { configureAutomation, readAutomationPolicy, runCollectedAutomation } from '@/lib/collected/automation';
import { CollectedError } from '@/lib/collected/pilots';

beforeEach(async () => {
    vi.clearAllMocks(); mocks.settings.clear(); mocks.admin = true; mocks.active = []; mocks.daily = [];
    vi.stubEnv('OMNIBUS_COLLECTED_AUTOMATION', 'on'); vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS', 'on'); vi.stubEnv('OMNIBUS_COLLECTED_TRANSFERS', 'on');
    vi.stubEnv('OMNIBUS_COLLECTED_STAGE_ROOT', '/test-only-stage');
    mocks.originals = Object.values(registry.editions).flatMap(t => t.issues.map((id, i) => ({ cvId: Number(id), number: t.numbers[i], seriesId: 'series', filePath: '/test-only/' + id })));
    mocks.stat.mockResolvedValue({ isFile: () => true }); mocks.statfs.mockResolvedValue({ bavail: 100 * 1024 ** 3, bsize: 1 });
    mocks.transaction.mockImplementation(async values => Promise.all(values));
    await configureAutomation('admin', true, true, 1);
    mocks.create.mockResolvedValue({ id: 'intent', state: 'REVIEW', idempotencyKey: 'auto-invincible-original-first' });
    mocks.discover.mockResolvedValue({ id: 'intent', state: 'REVIEW', candidatesJson: JSON.stringify([{ id: 'candidate', title: 'one reviewed release', size: 1000 }]) });
    mocks.select.mockResolvedValue({ id: 'intent', state: 'SELECTED', selectionJson: JSON.stringify({ size: 1000 }) });
    mocks.submit.mockResolvedValue({ state: 'DOWNLOADING' });
});
afterEach(() => vi.unstubAllEnvs());

describe('completed-run scheduled staging', () => {
    it('supports 25 globally budgeted volumes, rejects an unbounded count and retains the disk reserve', async () => {
        const policy = await configureAutomation('admin', true, true, 25);
        expect(policy.maxPerDay).toBe(25);
        expect(policy.dailyByteBudget).toBe(6 * 1024 ** 3);
        await expect(configureAutomation('admin', true, true, 26)).rejects.toThrow();
        mocks.daily = Array.from({ length: 25 }, () => ({ selectionJson: JSON.stringify({ size: 1000 }) }));
        expect(await runCollectedAutomation()).toMatch(/Daily/);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('submits one reviewed target under the saved grant and releases its lease', async () => {
        expect(await runCollectedAutomation()).toMatch(/submitted once/);
        expect(mocks.submit).toHaveBeenCalledTimes(1);
        expect(mocks.submit.mock.calls[0].slice(1)).toEqual(['policy:admin', true]);
        expect(mocks.settings.get('collected_automation_lease_v1')).toBe('');
    });
    it('reconciles an uncertain submission without creating or uploading another', async () => {
        mocks.active = [{ state: 'SUBMITTING', idempotencyKey: 'auto-invincible-original-first' }];
        mocks.reconcile.mockResolvedValue({ state: 'DOWNLOADING' });
        await runCollectedAutomation(); expect(mocks.reconcile).toHaveBeenCalledOnce();
        expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('validates staged content without claiming publication or starting a second download', async () => {
        mocks.active = [{ state: 'STAGED', idempotencyKey: 'auto-invincible-original-first' }];
        await runCollectedAutomation(); expect(mocks.validate).toHaveBeenCalledOnce(); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('honors pause, manifest changes, revoked role and an existing lease', async () => {
        await configureAutomation('admin', false, false, 1);
        expect(await runCollectedAutomation()).toMatch(/No enabled/);
        await configureAutomation('admin', true, true, 1);
        const key = 'collected_automation_policy_v1'; const policy = JSON.parse(mocks.settings.get(key)!);
        mocks.settings.set(key, JSON.stringify({ ...policy, manifestSha256: 'changed' }));
        expect(await readAutomationPolicy()).toBeNull();
        mocks.settings.set(key, JSON.stringify(policy)); mocks.admin = false;
        await expect(runCollectedAutomation()).rejects.toThrow(/authorization/);
        mocks.admin = true; mocks.settings.set('collected_automation_lease_v1', JSON.stringify({ expires: Date.now() + 60000 }));
        expect(await runCollectedAutomation()).toMatch(/Another/); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('enforces daily budget, free space and original-file availability', async () => {
        mocks.daily = [{ selectionJson: JSON.stringify({ size: 1000 }) }];
        expect(await runCollectedAutomation()).toMatch(/Daily/); expect(mocks.discover).not.toHaveBeenCalled();
        mocks.daily = []; mocks.statfs.mockResolvedValue({ bavail: 1, bsize: 1 });
        expect(await runCollectedAutomation()).toMatch(/disk reserve/); expect(mocks.submit).not.toHaveBeenCalled();
        mocks.settings.delete('collected_automation_search_' + Object.values(registry.editions)[0].itemId);
        mocks.originals = [];
        expect(await runCollectedAutomation()).toMatch(/holdings/); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('holds ambiguous releases and backs off even when discovery throws', async () => {
        mocks.discover.mockResolvedValueOnce({ candidatesJson: JSON.stringify([{ id: 'a', title: 'release a', size: 100 }, { id: 'b', title: 'release b', size: 200 }]) });
        expect(await runCollectedAutomation()).toMatch(/multiple/); expect(mocks.submit).not.toHaveBeenCalled();
        mocks.discover.mockRejectedValue(new Error('private request details must not escape'));
        expect(await runCollectedAutomation()).not.toMatch(/private request/);
        expect(mocks.settings.has('collected_automation_search_' + Object.values(registry.editions)[1].itemId)).toBe(true);
    });
    it('chooses the cbz among copies of the same product, records why, and still submits once', async () => {
        mocks.discover.mockResolvedValueOnce({ id: 'intent', state: 'REVIEW', candidatesJson: JSON.stringify([
            { id: 'cbr', title: 'Invincible v01 - Family Matters (2003) (Digital).cbr', size: 1000 },
            { id: 'cbz', title: 'Invincible v01 - Family Matters (2003) (Digital) (Other).cbz', size: 900 }]) });
        expect(await runCollectedAutomation()).toMatch(/submitted once/);
        expect(mocks.select).toHaveBeenCalledWith(expect.anything(), 'cbz');
        expect(mocks.submit).toHaveBeenCalledTimes(1);
        const itemId = Object.values(registry.editions)[0].itemId;
        expect(JSON.parse(mocks.settings.get('collected_automation_review_' + itemId)!)).toMatchObject({ decision: 'chosen', reason: 'cbz preferred, largest of 2 matching releases', count: 2 });
    });
    it('keeps review and records the reason when releases look like different editions', async () => {
        mocks.discover.mockResolvedValueOnce({ id: 'intent', state: 'REVIEW', candidatesJson: JSON.stringify([
            { id: 'a', title: 'Invincible v01 - Family Matters (2003) (Digital).cbz', size: 1000 },
            { id: 'b', title: 'Invincible v01 - Family Matters (2014) (Digital).cbz', size: 1000 }]) });
        expect(await runCollectedAutomation()).toMatch(/multiple releases need review/);
        expect(mocks.select).not.toHaveBeenCalled(); expect(mocks.submit).not.toHaveBeenCalled();
        const itemId = Object.values(registry.editions)[0].itemId;
        expect(JSON.parse(mocks.settings.get('collected_automation_review_' + itemId)!)).toMatchObject({ decision: 'review', reason: 'different_products' });
    });
    it('checks authorization again after discovery before submitting', async () => {
        mocks.discover.mockImplementationOnce(async () => {
            const key = 'collected_automation_policy_v1'; const policy = JSON.parse(mocks.settings.get(key)!);
            mocks.settings.set(key, JSON.stringify({ ...policy, enabled: false }));
            return { candidatesJson: JSON.stringify([{ id: 'candidate', title: 'release', size: 1000 }]) };
        });
        expect(await runCollectedAutomation()).toMatch(/authorization changed/);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('uses compare-and-swap to prevent two workers from submitting concurrently', async () => {
        await Promise.all([runCollectedAutomation(), runCollectedAutomation()]);
        expect(mocks.submit).toHaveBeenCalledTimes(1);
    });
    it('retains a corrupt artifact and stops repeated automatic validation attempts', async () => {
        mocks.active = [{ id: 'artifact', state: 'STAGED', idempotencyKey: 'auto-invincible-original-first', updatedAt: new Date() }];
        mocks.validate.mockRejectedValueOnce(new CollectedError(409, 'CBR failed integrity checks'));
        expect(await runCollectedAutomation()).toMatch(/retained.*without automatic retry/);
        expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'FAILED' }) }));
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('renews the lease by compare-and-swap during a long publication step and aborts once it is lost', async () => {
        publication.active.mockResolvedValue(true);
        let first = '', second = '';
        publication.tick.mockImplementationOnce(async renew => {
            first = mocks.settings.get('collected_automation_lease_v1')!;
            await new Promise(resolve => setTimeout(resolve, 5));
            await renew!();
            second = mocks.settings.get('collected_automation_lease_v1')!;
            mocks.settings.set('collected_automation_lease_v1', JSON.stringify({ token: 'another-worker', expires: Date.now() + 60000 }));
            await expect(renew!()).rejects.toThrow(/lease lost/);
            return 'stopped';
        });
        await configureAutomation('admin', false, false, 1);
        expect(await runCollectedAutomation()).toMatch(/No enabled/);
        expect(publication.tick).toHaveBeenCalledOnce();
        expect(JSON.parse(second).token).toBe(JSON.parse(first).token);
        expect(JSON.parse(second).expires).toBeGreaterThan(JSON.parse(first).expires);
        // The other worker's lease is left alone when this run finishes.
        expect(JSON.parse(mocks.settings.get('collected_automation_lease_v1')!).token).toBe('another-worker');
        publication.active.mockResolvedValue(false);
    });
});
