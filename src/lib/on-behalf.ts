// src/lib/on-behalf.ts
// Server-to-server requests on a member's behalf (e.g. a home page that lets members ask for comics).
//
// A caller sends BOTH headers:
//   X-Api-Key:      an admin API key whose `allowOnBehalf` flag an admin switched on
//   X-Omnibus-User: the username of the member to act as
// and may then use GET /api/search, GET/POST /api/request, and the default-off collected-acquisitions route.
// Collected transfers/validation still require a separate administrator session. Everything else needs a
// session. Their own Request permission, auto-approve and approval rules apply unchanged. Each use is written to the
// audit log.
//
// Avrana (2026-12-01, owner): the named user may be the owner's own ADMIN account (the token below is still role USER,
// so the key grants no admin power), and a username that does not exist yet is provisioned as a MEMBER on first use:
// role USER, approved, allowed to request (not auto-approved), no password (sign-in stays OIDC), a placeholder
// address, and the default library access Omnibus gives new members. Members no longer need to have opened Omnibus.
import crypto from 'crypto';
import { prisma } from './db';
import { Logger } from './logger';
import { MEMBER_USERNAME } from './member-username';
import { getDefaultLibraryIds, setUserLibraryAccess } from './library-access';

import { ON_BEHALF_METHODS, ON_BEHALF_ROUTES, wantsOnBehalf } from './on-behalf-gate';

export { ON_BEHALF_METHODS, ON_BEHALF_ROUTES, wantsOnBehalf };   // the middleware imports them from on-behalf-gate

export interface OnBehalfToken {
    id: string;
    sub: string;
    name: string;
    role: 'USER';
    onBehalfKeyId: string;
}

/**
 * The member to act as, or null. Only the `X-Api-Key` header is read for the key (never a query string or Basic
 * auth, so the key cannot end up in an access log). Never throws.
 */
/** Creates the member for a first on-behalf use; null when a case-insensitive twin exists (never guess). */
async function provisionMember(username: string, keyOwnerId: string, keyPrefix: string) {
    const twin = await prisma.$queryRaw<unknown[]>`SELECT 1 FROM "User" WHERE LOWER(username) = ${username.toLowerCase()} LIMIT 1`;
    if (twin.length > 0) return null;
    const member = await prisma.user.create({
        data: {
            username, email: `${username.toLowerCase()}@members.avrana.invalid`, password: '', role: 'USER',
            isApproved: true, autoApproveRequests: false, canRequest: true, canDownload: false, canCreateGlobalLists: false,
        },
        select: { id: true, username: true, role: true },
    });
    await setUserLibraryAccess(member.id, await getDefaultLibraryIds());
    prisma.auditLog.create({
        data: { userId: keyOwnerId, action: 'API_ON_BEHALF_PROVISION', details: `provisioned member ${username} (key ${keyPrefix})` },
    }).catch(() => {});
    return member;
}

export async function resolveOnBehalf(req: Request, action: string): Promise<OnBehalfToken | null> {
    const raw = req.headers.get('x-api-key')?.trim();
    const username = req.headers.get('x-omnibus-user')?.trim();
    if (!raw || !username || !MEMBER_USERNAME.test(username)) return null;
    try {
        const keyHash = crypto.createHash('sha256').update(raw).digest('hex');
        const key = await prisma.apiKey.findUnique({ where: { keyHash }, include: { createdBy: true } });
        if (!key || !key.allowOnBehalf || key.createdBy?.role !== 'ADMIN') return null;
        if (key.expiresAt && new Date() > key.expiresAt) return null;
        let member = await prisma.user.findUnique({
            where: { username },
            select: { id: true, username: true, role: true },
        });
        if (!member) member = await provisionMember(username, key.createdById, key.prefix);
        if (!member) return null;
        prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
        prisma.auditLog.create({
            data: { userId: key.createdById, action: 'API_ON_BEHALF', details: `${action} as ${member.username} (key ${key.prefix})` },
        }).catch(() => {});
        return { id: member.id, sub: member.id, name: member.username, role: 'USER', onBehalfKeyId: key.id };
    } catch (e) {
        Logger.log('[On Behalf] lookup failed', 'warn');
        return null;
    }
}
