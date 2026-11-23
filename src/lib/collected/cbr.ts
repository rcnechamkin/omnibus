import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { XMLParser } from 'fast-xml-parser';
import { crc32 } from './validate';
import { CollectedError, type Pilot } from './pilots';

const run = promisify(execFile);
type RarEntry = Record<string, unknown> & { XADFileName: string; XADFileSize: number; XADCompressedSize: number; RAR5CRC32?: number; RARCRC32?: number };

// Stream one explicitly named entry to stdout. No shell, extraction directory, conversion,
// archive mutation, password prompt, or execution of archived content is involved.
export async function inspectCbr(file: string, target: Pilot) {
    const before = await fs.stat(file);
    if (!before.isFile() || before.size > 2 * 1024 ** 3 || path.extname(file).toLowerCase() !== '.cbr') throw new CollectedError(409, 'Only bounded CBR archives are supported');
    const fd = await fs.open(file, 'r');
    let format: 'rar4' | 'rar5';
    try {
        const signature = Buffer.alloc(8); await fd.read(signature, 0, 8, 0);
        if (signature.toString('hex') === '526172211a070100') format = 'rar5';
        else if (signature.subarray(0, 7).toString('hex') === '526172211a0700') format = 'rar4';
        else throw new CollectedError(409, 'CBR requires a supported single-volume RAR4 or RAR5 archive');
    } finally { await fd.close(); }
    let pages = 0, expanded = 0;
    let metadata: { web?: string; number?: string; format?: string; language?: string } | null = null;
    const deadline = Date.now() + 120000;
    try {
        const listing = await run('lsar', ['-j', file], { timeout: 15000, maxBuffer: 4 * 1024 ** 2, encoding: 'utf8' });
        const data = JSON.parse(listing.stdout);
        const volumes = data.lsarProperties?.XADVolumes;
        if (!Array.isArray(volumes) || volumes.length !== 1 || typeof volumes[0] !== 'string' || path.resolve(volumes[0]) !== path.resolve(file)) throw new Error('Split or unknown RAR volumes');
        const entries: RarEntry[] = data.lsarContents;
        if (!Array.isArray(entries) || !entries.length || entries.length > 4096) throw new Error('Invalid RAR listing');
        const names = new Set<string>();
        // Validate the complete listing before decompressing any entry.
        for (const entry of entries) {
            const name = entry.XADFileName;
            if (typeof name !== 'string' || !name || name.length > 1024 || /[\\\x00-\x1f*?\[\]@]/.test(name) || name.startsWith('/') ||
                name.split('/').some(s => s === '..' || s === '.') || /^[a-z]:/i.test(name) || names.has(name.toLowerCase()) ||
                entry.XADIsEncrypted || entry.XADIsLink || entry.XADLinkDestination || entry.XADIsSolid || entry.XADIsSplit ||
                entry.XADIsCorrupted || entry.XADIsResourceFork || entry.XADFileType === 'SymbolicLink' ||
                Object.entries(entry).some(([key, value]) => /redirect|link|encrypt|split|corrupt/i.test(key) && Boolean(value)) ||
                (typeof entry.XADPosixPermissions === 'number' && (entry.XADPosixPermissions & 0xf000) === 0xa000)) throw new Error('Unsupported RAR entry');
            names.add(name.toLowerCase());
            if (entry.XADIsDirectory) continue;
            const crc = format === 'rar5' ? entry.RAR5CRC32 : entry.RARCRC32;
            const flags = entry.RARFlags;
            const solid = entry.XADSolidObject as { Encrypted?: unknown; Parts?: unknown[] }[] | undefined;
            const boundedCompression = format === 'rar5' ? Number.isSafeInteger(entry.RAR5DictionarySize) &&
                (entry.RAR5DictionarySize as number) >= 0 && (entry.RAR5DictionarySize as number) <= 32 * 1024 ** 2 :
                Number.isInteger(flags) && ((flags as number) & 0x0017) === 0 && ((flags as number) & 0x00e0) !== 0x00e0 &&
                [20, 29].includes(entry.RARCompressionVersion as number) && entry.RARSolidIndex === 0 &&
                Array.isArray(solid) && solid.length === 1 && !solid[0].Encrypted && Array.isArray(solid[0].Parts) && solid[0].Parts.length === 1;
            if (!Number.isSafeInteger(entry.XADFileSize) || entry.XADFileSize < 0 || entry.XADFileSize > 32 * 1024 ** 2 ||
                !Number.isSafeInteger(entry.XADCompressedSize) || entry.XADCompressedSize < 0 || entry.XADFileSize / Math.max(1, entry.XADCompressedSize) > 300 ||
                !Number.isInteger(crc) || (crc as number) < 0 || (crc as number) > 0xffffffff || !boundedCompression ||
                (!/\.(?:jpg|jpeg|png|webp|avif|gif)$/i.test(name) && path.posix.basename(name).toLowerCase() !== 'comicinfo.xml')) throw new Error('Unsupported RAR content/limits');
            expanded += entry.XADFileSize;
            if (expanded > 2 * 1024 ** 3) throw new Error('RAR expansion limit exceeded');
        }
        for (const entry of entries) {
            if (entry.XADIsDirectory) continue;
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error('RAR inspection deadline exceeded');
            const result = await run('unrar', ['p', '-cfg-', '-@', '-p-', '-inul', '-c-', '--', file, entry.XADFileName],
                { timeout: Math.min(10000, remaining), maxBuffer: 32 * 1024 ** 2, encoding: 'buffer' });
            const buffer = result.stdout;
            if (buffer.length !== entry.XADFileSize || crc32(buffer) !== (format === 'rar5' ? entry.RAR5CRC32 : entry.RARCRC32)) throw new Error('RAR checksum/size mismatch');
            if (path.posix.basename(entry.XADFileName).toLowerCase() === 'comicinfo.xml') {
                if (metadata || buffer.length > 1024 ** 2 || /<!DOCTYPE|<!ENTITY/i.test(buffer.toString('utf8'))) throw new Error('Invalid ComicInfo');
                const xml = new XMLParser({ processEntities: false, parseTagValue: false }).parse(buffer.toString('utf8')).ComicInfo;
                if (!xml || typeof xml !== 'object') throw new Error('Invalid ComicInfo');
                metadata = { web: xml.Web, number: xml.Number, format: xml.Format, language: xml.LanguageISO };
            } else {
                if (++pages > 2048) throw new Error('Too many pages');
                await sharp(buffer, { failOn: 'error', limitInputPixels: 32 * 1000 * 1000 }).timeout({ seconds: Math.min(10, Math.max(1, Math.floor((deadline - Date.now()) / 1000))) }).raw().toBuffer();
            }
        }
    } catch { throw new CollectedError(409, 'CBR failed integrity, readability, metadata or safety checks'); }
    if (!pages) throw new CollectedError(409, 'Archive contains no readable pages');
    const meta = metadata as { web?: string; number?: string; format?: string; language?: string } | null;
    const match = typeof meta?.web === 'string' ? meta.web.match(/^https:\/\/comicvine\.gamespot\.com\/[^/?#]+\/4000-(\d+)\/?$/) : null;
    const identityVerified = match?.[1] === target.itemId && meta?.number === target.number && (!meta?.language || meta.language.toLowerCase() === 'en');
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const after = await fs.stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new CollectedError(409, 'Archive changed during validation');
    return { sha256: hash.digest('hex'), bytes: after.size, pages, archiveIntegrity: true, pagesDecoded: true, archiveFormat: 'cbr-' + format,
        metadata: meta, identityVerified, coverageVerified: false, requiresContentReview: true, retirement: 'disabled', publication: 'not_requested' };
}
