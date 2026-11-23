import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mock = vi.hoisted(() => ({ token: vi.fn(), user: vi.fn(), configure: vi.fn(), policy: vi.fn(), add: vi.fn() }));
vi.mock('next-auth/jwt', () => ({ getToken: mock.token }));
vi.mock('@/lib/db', () => ({ prisma: { user: { findUnique: mock.user }, systemSetting: { findUnique: vi.fn().mockResolvedValue(null) } } }));
vi.mock('@/lib/collected/automation', () => ({ configureAutomation: mock.configure, readAutomationPolicy: mock.policy, AUTOMATION_MANIFEST_SHA: 'test-only-manifest' }));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { add: mock.add } }));
import { GET, POST } from '@/app/api/collected-automation/route';
const request = (headers = {}, body: unknown = { enabled: true, authorizedSource: true, maxPerDay: 1 }) => new NextRequest('https://request.example.test/api/collected-automation', {
    method: 'POST', headers: { origin: 'https://request.example.test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
beforeEach(() => {
    vi.clearAllMocks(); vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS', 'on'); vi.stubEnv('NEXTAUTH_URL', 'https://request.example.test');
    mock.token.mockResolvedValue({ id: 'owner', role: 'ADMIN' }); mock.user.mockResolvedValue({ id: 'owner', role: 'ADMIN' });
    mock.policy.mockResolvedValue(null); mock.configure.mockResolvedValue({ enabled: true, maxPerDay: 1, scope: 'stage_only', manifestSha256: 'test-only-manifest' });
});
describe('scheduled acquisition authority', () => {
    it('requires current administrator role rather than a stale JWT role', async () => {
        mock.user.mockResolvedValue({ id: 'owner', role: 'USER' }); expect((await POST(request())).status).toBe(403);
        expect(mock.configure).not.toHaveBeenCalled();
    });
    it('does not allow API-key or on-behalf callers to grant scheduled authority', async () => {
        expect((await POST(request({ 'x-api-key': 'test-only-key' }))).status).toBe(401);
        expect((await POST(request({ 'x-omnibus-user': 'owner' }))).status).toBe(401);
        expect(mock.configure).not.toHaveBeenCalled();
    });
    it('rejects foreign origins and defaults off', async () => {
        expect((await POST(request({ origin: 'https://foreign.example.test' }))).status).toBe(403);
        vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS', ''); expect((await POST(request())).status).toBe(404);
        expect(mock.configure).not.toHaveBeenCalled();
    });
    it('binds the grant to the genuine session owner and returns a disabled initial policy', async () => {
        expect((await POST(request())).status).toBe(200); expect(mock.configure).toHaveBeenCalledWith('owner', true, true, 1);
        const response = await GET(new NextRequest('https://request.example.test/api/collected-automation'));
        expect(await response.json()).toMatchObject({ enabled: false, editions: 25, issues: 144, retirement: 'disabled', publication: 'not_implemented' });
    });
    it('queues an operator check only while the saved policy and worker are enabled', async () => {
        vi.stubEnv('OMNIBUS_COLLECTED_AUTOMATION', 'on');
        expect((await POST(request({}, { operation: 'run' }))).status).toBe(409);
        mock.policy.mockResolvedValue({ enabled: true });
        expect((await POST(request({}, { operation: 'run' }))).status).toBe(200);
        expect(mock.add).toHaveBeenCalledWith('COLLECTED_RECONCILE', { type: 'COLLECTED_RECONCILE' }, expect.objectContaining({ attempts: 1 }));
        expect(mock.configure).not.toHaveBeenCalled();
    });
});
