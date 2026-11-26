import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import sharp from 'sharp';
import { XMLParser } from 'fast-xml-parser';
import { prisma } from '@/lib/db';
import { WATCHED_DIR, UNMATCHED_DIR } from '@/lib/utils/paths';
import { CollectedError, type Pilot } from './pilots';
import { stageRoot, stagedPath } from './paths';

const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let i = 0; i < 8; i++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
export function crc32(buffer: Buffer): number {
    let value = 0xffffffff;
    for (const byte of buffer) value = table[(value ^ byte) & 255] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
    const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, value) => error ? reject(error) : resolve(value!)));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > 32 * 1024 ** 2) { (stream as NodeJS.ReadableStream & { destroy(): void }).destroy(); throw new Error('Entry too large'); }
        chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length !== entry.uncompressedSize || crc32(buffer) !== entry.crc32) throw new Error('Archive checksum/size mismatch');
    return buffer;
}

export async function inspectCbz(file: string, target: Pilot) {
    const before = await fs.stat(file);
    if (!before.isFile() || before.size > 2 * 1024 ** 3 || path.extname(file).toLowerCase() !== '.cbz') throw new CollectedError(409, 'Only bounded CBZ archives are supported by the pilot validator');
    const fd = await fs.open(file, 'r');
    try {
        const signature = Buffer.alloc(4);
        await fd.read(signature, 0, 4, 0);
        if (signature.toString('hex') !== '504b0304') throw new CollectedError(409, 'Archive extension/signature mismatch');
    } finally { await fd.close(); }
    const zip = await new Promise<ZipFile>((resolve, reject) => yauzl.open(file, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
        (error, value) => error ? reject(error) : resolve(value!)));
    let pages = 0, entries = 0, expanded = 0;
    let metadata: { web?: string; number?: string; format?: string; language?: string } | null = null;
    const names = new Set<string>();
    const deadline = Date.now() + 120000;
    try {
        await new Promise<void>((resolve, reject) => {
            zip.on('error', reject);
            zip.on('end', resolve);
            zip.on('entry', (entry: Entry) => {
                (async () => {
                    if (++entries > 4096 || Date.now() > deadline) throw new Error('Archive inspection limit exceeded');
                    const name = entry.fileName;
                    if (name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || /^[a-z]:/i.test(name) || names.has(name.toLowerCase()) ||
                        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 || (entry.generalPurposeBitFlag & 1)) throw new Error('Unsafe/duplicate/encrypted archive entry');
                    names.add(name.toLowerCase());
                    if (name.endsWith('/')) { zip.readEntry(); return; }
                    expanded += entry.uncompressedSize;
                    if (entry.uncompressedSize > 32 * 1024 ** 2 || expanded > 2 * 1024 ** 3 || entry.uncompressedSize / Math.max(1, entry.compressedSize) > 300) throw new Error('Archive expansion limit exceeded');
                    if (/\.(?:cbz|cbr|zip|rar|7z|exe|js|html|svg)$/i.test(name)) throw new Error('Nested archive or active content is not a collected comic');
                    const buffer = await readEntry(zip, entry);
                    if (/\.(?:jpg|jpeg|png|webp|avif|gif)$/i.test(name)) {
                        if (++pages > 2048) throw new Error('Too many pages');
                        // Force a complete decode, not just a header or thumbnail read. One page at a time.
                        await sharp(buffer, { failOn: 'error', limitInputPixels: 32 * 1000 * 1000 }).timeout({ seconds: 10 }).raw().toBuffer();
                    } else if (path.posix.basename(name).toLowerCase() === 'comicinfo.xml') {
                        if (metadata || buffer.length > 1024 ** 2 || /<!DOCTYPE|<!ENTITY/i.test(buffer.toString('utf8'))) throw new Error('Invalid comic metadata');
                        const xml = new XMLParser({ processEntities: false, parseTagValue: false }).parse(buffer.toString('utf8')).ComicInfo;
                        if (!xml || typeof xml !== 'object') throw new Error('Invalid ComicInfo');
                        metadata = { web: xml.Web, number: xml.Number, format: xml.Format, language: xml.LanguageISO };
                    }
                    zip.readEntry();
                })().catch(reject);
            });
            zip.readEntry();
        });
    } catch { throw new CollectedError(409, 'Archive failed integrity, readability, metadata or safety checks'); }
    finally { zip.close(); }
    if (!pages) throw new CollectedError(409, 'Archive contains no readable pages');
    const meta = metadata as { web?: string; number?: string; format?: string; language?: string } | null;
    const match = typeof meta?.web === 'string' ? meta.web.match(/^https:\/\/comicvine\.gamespot\.com\/[^/?#]+\/4000-(\d+)\/?$/) : null;
    const identityVerified = match?.[1] === target.itemId && meta?.number === target.number && (!meta?.language || meta.language.toLowerCase() === 'en');
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const after = await fs.stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new CollectedError(409, 'Archive changed during validation');
    return { sha256: hash.digest('hex'), bytes: after.size, pages, archiveIntegrity: true, pagesDecoded: true,
        metadata: meta, identityVerified, coverageVerified: false, requiresContentReview: true, retirement: 'disabled', publication: 'not_requested' };
}

// The single collected archive inside a staged job, re-resolved inside the stage root.
export async function locateStagedArchive(staged: string) {
    const libraries = await prisma.library.findMany({ select: { path: true } });
    if (!libraries.length) throw new CollectedError(503, 'Library boundaries must be configured');
    const root = await stageRoot(process.env.OMNIBUS_COLLECTED_STAGE_ROOT, [...libraries.map(l => l.path), WATCHED_DIR, UNMATCHED_DIR]);
    const folder = await stagedPath(root, staged);
    const candidates: string[] = [];
    let retainedTransportArchives = 0;
    let visited = 0;
    const walk = async (dir: string, depth: number) => {
        if (depth > 3) throw new CollectedError(409, 'Unexpected staging directory depth');
        const entries = await fs.readdir(dir, { withFileTypes: true });
        if (entries.length > 100) throw new CollectedError(409, 'Too many staging files');
        for (const entry of entries) {
            if (++visited > 256) throw new CollectedError(409, 'Too many staging entries');
            if (entry.isSymbolicLink()) throw new CollectedError(409, 'Staged symlinks are unsupported');
            const full = await stagedPath(root, path.join(dir, entry.name));
            if (entry.isDirectory()) await walk(full, depth + 1);
            else if (/\.(?:cbz|cbr|pdf|epub)$/i.test(entry.name)) candidates.push(full);
            else if (/\.(?:zip|rar|r\d\d)$/i.test(entry.name)) retainedTransportArchives++;
        }
    };
    if ((await fs.stat(folder)).isDirectory()) await walk(folder, 0); else candidates.push(folder);
    if (candidates.length !== 1) throw new CollectedError(409, 'Expected one collected archive, not a pack or ambiguous payload');
    return { root, archive: candidates[0], retainedTransportArchives };
}

export async function validateIntent(row: Awaited<ReturnType<typeof prisma.collectedAcquisition.findUnique>> & {}) {
    const retry = row.state === 'FAILED' && row.stagedPath && row.receiptJson && JSON.parse(row.receiptJson).validationError;
    if (row.state !== 'STAGED' && !retry) throw new CollectedError(409, 'Only a staged artifact or retained validation failure can be checked');
    const { archive, retainedTransportArchives } = await locateStagedArchive(row.stagedPath!);
    const candidates = [archive];
    const inspect = path.extname(candidates[0]).toLowerCase() === '.cbr' ? (await import('./cbr')).inspectCbr : inspectCbz;
    const receipt = { ...await inspect(candidates[0], JSON.parse(row.targetJson) as Pilot), retainedTransportArchives };
    const updated = await prisma.collectedAcquisition.updateMany({ where: { id: row.id, state: row.state, updatedAt: row.updatedAt },
        data: { state: receipt.identityVerified ? 'VALIDATED' : 'HELD', receiptJson: JSON.stringify(receipt) } });
    if (updated.count !== 1) throw new CollectedError(409, 'Intent changed during validation');
    return (await prisma.collectedAcquisition.findUnique({ where: { id: row.id } }))!;
}
