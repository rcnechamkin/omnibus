import type { NextRequest } from 'next/server';
import { CollectedError } from './pilots';

// Next's request URL can use the container hostname behind a reverse proxy. Only a
// configured public origin is trusted here; client-supplied forwarding headers are not.
export function assertCollectedOrigin(request: NextRequest) {
    const origin = request.headers.get('origin');
    if (!origin) return; // Server-to-server callers still require their own authentication.

    let expected: string;
    try {
        const configured = process.env.NEXTAUTH_URL;
        const url = new URL(configured || request.nextUrl.origin);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid origin');
        expected = url.origin;
    } catch {
        throw new CollectedError(503, 'Trusted origin is not configured correctly');
    }
    if (origin !== expected) throw new CollectedError(403, 'Cross-origin operation refused');
}
