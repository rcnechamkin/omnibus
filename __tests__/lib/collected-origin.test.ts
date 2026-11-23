import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { assertCollectedOrigin } from '@/lib/collected/origin';

const request = (origin?: string, headers = {}) => new NextRequest('http://container:3000/api/collected-acquisitions', {
    method: 'POST', headers: { ...(origin ? { origin } : {}), ...headers },
});

beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://requestacomic.example.test'));

describe('collected acquisition browser origin behind a proxy', () => {
    it('uses the configured public origin instead of the internal container URL', () => {
        expect(() => assertCollectedOrigin(request('https://requestacomic.example.test'))).not.toThrow();
    });
    it('does not trust forwarded headers for an attacker origin', () => {
        expect(() => assertCollectedOrigin(request('https://other.example.test', {
            'x-forwarded-host': 'other.example.test', 'x-forwarded-proto': 'https', host: 'other.example.test',
        }))).toThrow('Cross-origin operation refused');
    });
    it('rejects a different scheme, port, suffix host, or opaque origin', () => {
        for (const origin of ['http://requestacomic.example.test', 'https://requestacomic.example.test:444', 'https://requestacomic.example.test.evil.test', 'null']) {
            expect(() => assertCollectedOrigin(request(origin))).toThrow('Cross-origin operation refused');
        }
    });
    it('fails closed for malformed or credential-bearing configured URLs', () => {
        const credentials = new URL('https://example.test');
        credentials.username = 'fixture';
        credentials.password = 'fixture';
        for (const url of ['not a URL', credentials.href, 'file:///tmp/test']) {
            vi.stubEnv('NEXTAUTH_URL', url);
            expect(() => assertCollectedOrigin(request('https://requestacomic.example.test'))).toThrow('Trusted origin is not configured correctly');
        }
    });
    it('retains the local request-origin fallback when no public URL is configured', () => {
        vi.stubEnv('NEXTAUTH_URL', '');
        expect(() => assertCollectedOrigin(request('http://container:3000'))).not.toThrow();
        expect(() => assertCollectedOrigin(request('https://other.example.test'))).toThrow('Cross-origin operation refused');
    });
    it('leaves origin-less server callers to the existing authentication gates', () => {
        expect(() => assertCollectedOrigin(request())).not.toThrow();
    });
});
