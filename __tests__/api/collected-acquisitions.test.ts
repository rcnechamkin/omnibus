import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ token: vi.fn(), behalf: vi.fn(), user: vi.fn(), owned: vi.fn(), list: vi.fn(), submit: vi.fn(), create: vi.fn() }));
vi.mock('next-auth/jwt', () => ({ getToken: mocks.token }));
vi.mock('@/lib/on-behalf', async () => ({ ...(await vi.importActual('@/lib/on-behalf-gate')), resolveOnBehalf: mocks.behalf }));
vi.mock('@/lib/db', () => ({ prisma: { user: { findUnique: mocks.user }, collectedAcquisition: { findMany: mocks.list } } }));
vi.mock('@/lib/collected/service', () => ({ createIntent: mocks.create, ownedIntent: mocks.owned, publicIntent: (row: unknown) => row, submit: mocks.submit,
    discover: vi.fn(), selectCandidate: vi.fn(), changeSelection: vi.fn(), reconcile: vi.fn() }));
vi.mock('@/lib/collected/validate', () => ({ validateIntent: vi.fn() }));
const approve = vi.hoisted(() => vi.fn());
vi.mock('@/lib/collected/publication', () => ({ approveIdentity: approve, publicationSummary: () => null, publicationSwitch: () => process.env.OMNIBUS_COLLECTED_PUBLICATION === 'on' }));
import { GET, POST } from '@/app/api/collected-acquisitions/route';
import { CollectedError } from '@/lib/collected/pilots';

const request = (body: unknown, headers = {}) => new NextRequest('http://localhost/api/collected-acquisitions', { method: 'POST', headers, body: JSON.stringify(body) });
beforeEach(() => {
    vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS', 'on');
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost');
    mocks.token.mockResolvedValue({ id: 'member' });
    mocks.user.mockResolvedValue({ id: 'member', role: 'USER', canRequest: true });
    mocks.owned.mockResolvedValue({ id: 'intent', userId: 'member', state: 'SELECTED' });
    mocks.submit.mockResolvedValue({ id: 'intent', state: 'DOWNLOADING' });
    mocks.list.mockResolvedValue([]);
});

describe('collected acquisition access and approval boundary', () => {
    it('is default-off without touching identity, database or downloader', async () => {
        vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS', '');
        expect((await POST(request({ operation: 'submit', id: 'intent' }))).status).toBe(404);
        expect(mocks.token).not.toHaveBeenCalled(); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('requires a valid authenticated actor', async () => {
        mocks.token.mockResolvedValue(null);
        expect((await GET(new NextRequest('http://localhost/api/collected-acquisitions'))).status).toBe(401);
    });
    it('uses current database permissions rather than the session role claim', async () => {
        mocks.token.mockResolvedValue({ id: 'member', role: 'ADMIN' });
        mocks.user.mockResolvedValue({ id: 'member', role: 'USER', canRequest: false });
        expect((await POST(request({ operation: 'create' }))).status).toBe(403);
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('does not let an on-behalf key borrow an admin cookie to approve a transfer', async () => {
        mocks.token.mockResolvedValue({ id: 'admin', role: 'ADMIN' });
        mocks.behalf.mockResolvedValue({ id: 'member' });
        expect((await POST(request({ operation: 'submit', id: 'intent' }, { 'x-api-key': 'test-only', 'x-omnibus-user': 'member' }))).status).toBe(403);
        expect(mocks.token).not.toHaveBeenCalled(); expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('does not fall back to the cookie when an on-behalf key fails', async () => {
        mocks.token.mockResolvedValue({ id: 'admin', role: 'ADMIN' }); mocks.behalf.mockResolvedValue(null);
        expect((await POST(request({ operation: 'create' }, { 'x-api-key': 'test-only', 'x-omnibus-user': 'member' }))).status).toBe(401);
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('requires session-admin approval even for an auto-approved member', async () => {
        expect((await POST(request({ operation: 'submit', id: 'intent' }))).status).toBe(403);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('allows a current admin to submit the already selected intent', async () => {
        mocks.user.mockResolvedValue({ id: 'admin', role: 'ADMIN', canRequest: true });
        expect((await POST(request({ operation: 'submit', id: 'intent', authorizedSource: true }))).status).toBe(200);
        expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'intent' }), 'admin', true);
    });
    it('does not expose another member intent', async () => {
        mocks.owned.mockRejectedValue(new CollectedError(404, 'Intent not found'));
        expect((await GET(new NextRequest('http://localhost/api/collected-acquisitions?id=private'))).status).toBe(404);
        expect(mocks.owned).toHaveBeenCalledWith('private', 'member', false);
    });
    it('bounds request payloads and returns safe errors', async () => {
        expect((await POST(request({ padding: 'x'.repeat(9000) }))).status).toBe(413);
        mocks.create.mockRejectedValue(new Error('token-bearing-secret-error'));
        const response = await POST(request({ operation: 'create' }));
        expect(await response.text()).not.toContain('token-bearing-secret-error');
    });
    it('rejects cross-origin browser approval requests', async () => {
        expect((await POST(request({ operation:'submit', id:'intent' }, { origin:'https://other.example.test' }))).status).toBe(403);
        expect(mocks.submit).not.toHaveBeenCalled();
    });
    it('accepts the configured HTTPS origin through an internal proxy URL without weakening authentication', async () => {
        vi.stubEnv('NEXTAUTH_URL', 'https://requestacomic.example.test');
        mocks.token.mockResolvedValue(null);
        const response = await POST(new NextRequest('http://container:3000/api/collected-acquisitions', {
            method: 'POST', headers: { origin: 'https://requestacomic.example.test' }, body: JSON.stringify({ operation: 'create' }),
        }));
        expect(response.status).toBe(401);
        expect(mocks.token).toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('allows the authenticated admin operation through a configured proxy origin', async () => {
        vi.stubEnv('NEXTAUTH_URL', 'https://requestacomic.example.test');
        mocks.user.mockResolvedValue({ id: 'admin', role: 'ADMIN', canRequest: true });
        const response = await POST(new NextRequest('http://container:3000/api/collected-acquisitions', {
            method: 'POST', headers: { origin: 'https://requestacomic.example.test' },
            body: JSON.stringify({ operation: 'submit', id: 'intent', authorizedSource: true }),
        }));
        expect(response.status).toBe(200);
        expect(mocks.submit).toHaveBeenCalledWith(expect.objectContaining({ id: 'intent' }), 'admin', true);
    });
    it('allows identity approval only for a session administrator, never a member or an on-behalf key', async () => {
        const body = { operation: 'approveIdentity', id: 'intent', note: 'checked cover' };
        expect((await POST(request(body))).status).toBe(403);
        mocks.token.mockResolvedValue({ id: 'admin', role: 'ADMIN' }); mocks.behalf.mockResolvedValue({ id: 'member' });
        expect((await POST(request(body, { 'x-api-key': 'test-only', 'x-omnibus-user': 'member' }))).status).toBe(403);
        expect(approve).not.toHaveBeenCalled();
        mocks.user.mockResolvedValue({ id: 'admin', role: 'ADMIN', canRequest: true });
        approve.mockResolvedValue({});
        expect((await POST(request(body))).status).toBe(200);
        expect(approve).toHaveBeenCalledWith(expect.objectContaining({ id: 'intent' }), 'admin', 'checked cover');
    });
});
