import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
const mocked = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', async () => {
    const { promisify } = await import('node:util');
    Object.defineProperty(mocked.run, promisify.custom, { value: (...args: unknown[]) => new Promise((resolve, reject) =>
        mocked.run(...args, (error: Error | null, stdout: unknown, stderr: unknown) => error ? reject(error) : resolve({ stdout, stderr }))) });
    return { execFile: mocked.run };
});
vi.mock('@/lib/db', () => ({ prisma: {} }));
import { inspectCbr } from '@/lib/collected/cbr';
import { crc32 } from '@/lib/collected/validate';
import { PILOTS } from '@/lib/collected/pilots';
const dirs: string[] = [];
afterEach(async () => { vi.clearAllMocks(); for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function fixture(options: { field?: Record<string, unknown>; corrupt?: boolean; metadata?: boolean; fail?: boolean; rar4?: boolean; split?: boolean } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnibus-cbr-test-')); dirs.push(dir);
    const file = path.join(dir, 'trade.cbr'); await fs.writeFile(file, Buffer.from(options.rar4 ? '526172211a0700cf' : '526172211a070100', 'hex'));
    const image = await sharp({ create: { width: 12, height: 18, channels: 3, background: '#123456' } }).png().toBuffer();
    const xml = Buffer.from('<ComicInfo><Number>1</Number><Web>https://comicvine.gamespot.com/zoo/4000-1136229/</Web></ComicInfo>');
    const entries = [{ XADFileName: '001.png', XADFileSize: image.length, XADCompressedSize: image.length, RAR5CRC32: crc32(image), RAR5DictionarySize: 8 * 1024 ** 2, ...options.field }];
    if (options.rar4) Object.assign(entries[0], { RARCRC32: crc32(image), RARFlags: 0x80a0, RARCompressionVersion: 29, RARSolidIndex: 0,
        XADSolidObject: [{ Encrypted: 0, Parts: [{ CRC32: crc32(image) }] }], ...options.field });
    if (options.metadata) entries.push({ XADFileName: 'ComicInfo.xml', XADFileSize: xml.length, XADCompressedSize: xml.length, RAR5CRC32: crc32(xml), RAR5DictionarySize: 8 * 1024 ** 2 });
    mocked.run.mockImplementation((command, args, _config, cb) => {
        if (options.fail) return cb(new Error('tool failure'));
        cb(null, command === 'lsar' ? JSON.stringify({ lsarContents: entries, lsarProperties: { XADVolumes: options.split ? [file, file + '.r00'] : [file] } }) : args.at(-1) === 'ComicInfo.xml' ? xml : options.corrupt ? Buffer.alloc(image.length) : image, '');
    });
    return file;
}
describe('bounded CBR validation', () => {
    it('streams named pages, verifies CRC and full decode, and preserves the source', async () => {
        const file = await fixture(); const before = await fs.readFile(file);
        expect(await inspectCbr(file, PILOTS['absolute-batman-the-zoo'])).toMatchObject({ pages: 1, archiveFormat: 'cbr-rar5', identityVerified: false, coverageVerified: false, retirement: 'disabled' });
        expect(await fs.readFile(file)).toEqual(before);
        expect(mocked.run.mock.calls[1][1]).toEqual(['p', '-cfg-', '-@', '-p-', '-inul', '-c-', '--', file, '001.png']);
        expect(mocked.run.mock.calls[1][2]).toMatchObject({ maxBuffer: 32 * 1024 ** 2, encoding: 'buffer' });
    });
    it('requires exact collected metadata rather than treating decoded pages as identity', async () => {
        expect(await inspectCbr(await fixture({ metadata: true }), PILOTS['absolute-batman-the-zoo'])).toMatchObject({ identityVerified: true, coverageVerified: false });
    });
    it.each([
        { XADFileName: '../001.png' }, { XADFileName: '*001.png' }, { XADFileName: '@list' },
        { XADFileName: 'issue.cbz' }, { XADFileName: 'file.js' }, { XADIsEncrypted: true },
        { XADIsLink: true }, { XADIsSolid: 1 }, { XADIsSplit: true }, { XADFileSize: 33 * 1024 ** 2 },
        { RAR5RedirectionType: 1 }, { RAR5DictionarySize: 64 * 1024 ** 2 },
    ])('rejects unsafe listing before decompressing (%j)', async field => {
        await expect(inspectCbr(await fixture({ field }), PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/failed/);
        expect(mocked.run).toHaveBeenCalledTimes(1);
    });
    it('rejects CRC damage, tool errors and extension/signature mismatches', async () => {
        await expect(inspectCbr(await fixture({ corrupt: true }), PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/failed/);
        await expect(inspectCbr(await fixture({ fail: true }), PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/failed/);
        const file = await fixture(); await fs.writeFile(file, 'not RAR');
        await expect(inspectCbr(file, PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/RAR4 or RAR5/);
    });
    it('accepts bounded non-solid RAR4 with its own CRC metadata', async () => {
        expect(await inspectCbr(await fixture({ rar4: true }), PILOTS['absolute-batman-the-zoo'])).toMatchObject({ archiveFormat: 'cbr-rar4', pages: 1, archiveIntegrity: true });
    });
    it.each([0x80a1, 0x80a2, 0x80a4, 0x80b0])('rejects split/encrypted/solid RAR4 flags (%i)', async flags => {
        await expect(inspectCbr(await fixture({ rar4: true, field: { RARFlags: flags } }), PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/failed/);
        expect(mocked.run).toHaveBeenCalledTimes(1);
    });
    it('rejects a multi-volume archive before reading any content', async () => {
        await expect(inspectCbr(await fixture({ split: true }), PILOTS['absolute-batman-the-zoo'])).rejects.toThrow(/failed/);
        expect(mocked.run).toHaveBeenCalledTimes(1);
    });
});
