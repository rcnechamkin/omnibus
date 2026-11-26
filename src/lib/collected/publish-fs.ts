import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { contains } from './paths';

// Filesystem safety for publication, ported from the reviewed host-side operator:
// configured roots only, no symlinks, owned folders only, exclusive .partial copies that are
// re-verified, and a final name created without overwrite. Nothing here deletes or rewrites a
// published archive; a failed partial is retained for an operator.
export const MARKER = 'avrana-edition-publication.json';
export const RESERVE_BYTES = 10 * 1024 ** 3;
export type FsReason = 'path_refused' | 'destination_unowned' | 'destination_conflict' | 'marker_malformed' | 'partial_retained' |
    'source_changed' | 'source_unavailable' | 'link_unsupported' | 'low_space';
export class PublishFsError extends Error {
    constructor(public reason: FsReason) { super(reason); }
}

export async function sha256File(file: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex');
}

/** The configured root must be an absolute, existing, canonical directory (no symlinked root). */
export async function canonicalRoot(configured: string | undefined): Promise<string> {
    if (!configured || !path.isAbsolute(configured)) throw new PublishFsError('path_refused');
    const resolved = path.resolve(configured);
    let real: string;
    try { real = await fs.realpath(resolved); } catch { throw new PublishFsError('path_refused'); }
    const same = process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved;
    if (!same || !(await fs.stat(real)).isDirectory()) throw new PublishFsError('path_refused');
    return real;
}

/** Refuse anything outside the root or with a symlink anywhere between the root and the target. */
export async function assertSafePath(root: string, target: string): Promise<void> {
    if (!path.isAbsolute(target) || path.resolve(target) !== target || target === root || !contains(root, target)) throw new PublishFsError('path_refused');
    let current = root;
    for (const part of path.relative(root, target).split(path.sep)) {
        current = path.join(current, part);
        let stat;
        try { stat = await fs.lstat(current); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw new PublishFsError('path_refused'); }
        if (stat.isSymbolicLink()) throw new PublishFsError('path_refused');
    }
}

export type Volume = { plan_sha256: string; file: string; sha256: string; bytes: number; item_id: string; edition: string; added_at: string; adoption?: string };
export type Marker = { version: 2; owner: 'omnibus-collected-publication'; policy: 'retain_all_originals'; volumes: Volume[]; legacy?: unknown[] };
export type MarkerState = { kind: 'absent' } | { kind: 'legacy'; legacy: Record<string, unknown> } | { kind: 'v2'; marker: Marker };

// Old single-plan marker: {plan_sha256, edition_id, created_at, policy}. It still proves the folder
// was created by Avrana's reviewed operator, so it is upgraded rather than treated as foreign.
export async function readMarker(dir: string): Promise<MarkerState> {
    const file = path.join(dir, MARKER);
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' }; throw new PublishFsError('marker_malformed'); }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256 * 1024) throw new PublishFsError('marker_malformed');
    let value: Record<string, unknown>;
    try { value = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new PublishFsError('marker_malformed'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PublishFsError('marker_malformed');
    if (value.version === 2) {
        const marker = value as unknown as Marker;
        if (marker.owner !== 'omnibus-collected-publication' || !Array.isArray(marker.volumes) || marker.volumes.length > 500 ||
            marker.volumes.some(v => !v || typeof v.file !== 'string' || typeof v.sha256 !== 'string' || typeof v.plan_sha256 !== 'string')) throw new PublishFsError('marker_malformed');
        return { kind: 'v2', marker };
    }
    if (typeof value.plan_sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.plan_sha256)) return { kind: 'legacy', legacy: value };
    throw new PublishFsError('marker_malformed');
}

export function upgradeMarker(state: MarkerState): Marker {
    if (state.kind === 'v2') return { ...state.marker, volumes: [...state.marker.volumes] };
    return { version: 2, owner: 'omnibus-collected-publication', policy: 'retain_all_originals', volumes: [],
        ...(state.kind === 'legacy' ? { legacy: [state.legacy] } : {}) };
}

async function syncDirectory(dir: string) {
    if (process.platform === 'win32') return;
    const handle = await fs.open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
}

/** Atomic marker replacement: exclusive temp file in the same folder, fsync, rename. */
export async function writeMarker(dir: string, marker: Marker): Promise<void> {
    const temp = path.join(dir, `.avrana-marker-${crypto.randomUUID()}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(marker, null, 2) + '\n', 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, path.join(dir, MARKER));
    await syncDirectory(dir).catch(() => undefined);
}

const OWN_LEFTOVER = /^\.avrana-(?:[0-9a-f]{64}\.partial|marker-[0-9a-f-]{36}\.tmp)$/;
/**
 * True when a folder holds nothing but this lane's own leftovers (a partial copy or a marker temp
 * file), e.g. after a crash between mkdir and the first marker write. Anything else is foreign.
 */
export async function onlyOwnLeftovers(dir: string): Promise<boolean> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.every(e => e.isFile() && !e.isSymbolicLink() && OWN_LEFTOVER.test(e.name));
}

/** Age of a partial copy in milliseconds, or null if absent. */
export async function partialAge(partial: string): Promise<number | null> {
    const stat = await fs.lstat(partial).catch(() => null);
    return stat ? Date.now() - stat.mtimeMs : null;
}

/** Create one missing directory level (never recursive, never through a symlink). */
export async function ensureDirectory(root: string, dir: string): Promise<boolean> {
    await assertSafePath(root, dir);
    try { await fs.mkdir(dir, { mode: 0o755 }); return true; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new PublishFsError('path_refused');
        const stat = await fs.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PublishFsError('path_refused');
        return false;
    }
}

export async function freeBytes(dir: string): Promise<number> {
    const stat = await fs.statfs(dir);
    return Number(stat.bavail) * Number(stat.bsize);
}

export async function existingFile(file: string): Promise<{ size: number; ino: number } | null> {
    try {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new PublishFsError('destination_conflict');
        return { size: stat.size, ino: stat.ino };
    } catch (error) {
        if (error instanceof PublishFsError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new PublishFsError('path_refused');
    }
}

/**
 * Copy into an exclusive partial file, fsync, then verify hash, size and source stability.
 * The partial is never truncated, reused or adopted; on any failure it stays for an operator.
 */
export async function copyToPartial(source: string, partial: string, sha256: string, size: number, heartbeat?: () => Promise<void>): Promise<void> {
    let lastBeat = Date.now();
    const beat = async (force = false) => {
        if (heartbeat && (force || Date.now() - lastBeat > 30000)) { await heartbeat(); lastBeat = Date.now(); }
    };
    let input;
    try { input = await fs.open(source, 'r'); } catch { throw new PublishFsError('source_unavailable'); }
    try {
        const before = await input.stat();
        if (!before.isFile() || before.size !== size) throw new PublishFsError('source_changed');
        let output;
        try { output = await fs.open(partial, 'wx', 0o644); }
        catch (error) { throw new PublishFsError((error as NodeJS.ErrnoException).code === 'EEXIST' ? 'partial_retained' : 'path_refused'); }
        const hash = crypto.createHash('sha256');
        try {
            const buffer = Buffer.alloc(1024 * 1024);
            let position = 0;
            for (;;) {
                const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
                if (!bytesRead) break;
                hash.update(buffer.subarray(0, bytesRead));
                let written = 0;
                while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written, position + written)).bytesWritten;
                position += bytesRead;
                await beat();
            }
            await output.sync();
        } finally { await output.close(); }
        const after = await fs.stat(source);
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino || hash.digest('hex') !== sha256) throw new PublishFsError('source_changed');
        await beat(true); // renew before the full re-hash of the partial
        const copied = await fs.stat(partial);
        if (copied.size !== size || await sha256File(partial) !== sha256) throw new PublishFsError('source_changed');
    } finally { await input.close(); }
}

/** Create the final name atomically without replacing anything (hard link, then drop our partial). */
export async function linkNoReplace(partial: string, destination: string): Promise<void> {
    try { await fs.link(partial, destination); }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new PublishFsError('destination_conflict');
        throw new PublishFsError(['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EOPNOTSUPP'].includes(code || '') ? 'link_unsupported' : 'path_refused');
    }
    await fs.unlink(partial); // only our verified, now-linked temporary name; source retained
    await syncDirectory(path.dirname(destination)).catch(() => undefined);
}

/** After a crash between link and unlink, our partial is the same inode as the final file. */
export async function releaseLinkedPartial(partial: string, destination: string): Promise<boolean> {
    const [p, d] = await Promise.all([fs.lstat(partial).catch(() => null), fs.lstat(destination).catch(() => null)]);
    if (!p) return true;
    if (!d || !p.isFile() || p.isSymbolicLink() || !p.ino || p.ino !== d.ino || p.dev !== d.dev || p.size !== d.size) return false;
    await fs.unlink(partial);
    return true;
}
