import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';

vi.mock('@/lib/db', () => ({ prisma: {} }));
import { crc32, inspectCbz } from '@/lib/collected/validate';
import { PILOTS } from '@/lib/collected/pilots';
import { stageRoot, stagedPath } from '@/lib/collected/paths';
import { verifyOriginal } from '@/lib/collected/originals';

const target = PILOTS['absolute-batman-the-zoo'];
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

async function fixture(options: { wrongId?: boolean; corruptPage?: boolean; nested?: boolean; noWeb?: boolean } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnibus-collected-test-')); dirs.push(dir);
    const image = await sharp({ create: { width: 12, height: 18, channels: 3, background: '#abcdef' } }).png().toBuffer();
    const zip = new AdmZip();
    zip.addFile('001.png', options.corruptPage ? Buffer.from('not an image') : image);
    zip.addFile('ComicInfo.xml', Buffer.from(`<ComicInfo><Number>1</Number><Format>TPB</Format><LanguageISO>en</LanguageISO>${options.noWeb ? '' : `<Web>https://comicvine.gamespot.com/the-zoo/4000-${options.wrongId ? '1073108' : target.itemId}/</Web>`}</ComicInfo>`));
    if (options.nested) zip.addFile('issue-1.cbz', Buffer.from('nested single'));
    const file = path.join(dir, 'trade.cbz');
    zip.writeZip(file);
    return { dir, file };
}

describe('collected archive validation', () => {
    it('decodes every image and records integrity without claiming story coverage', async () => {
        const { file } = await fixture();
        const before = await fs.readFile(file);
        const result = await inspectCbz(file, target);
        expect(result).toMatchObject({ pages: 1, archiveIntegrity: true, pagesDecoded: true, identityVerified: true, coverageVerified: false, requiresContentReview: true, retirement: 'disabled' });
        expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(await fs.readFile(file)).toEqual(before);
    });
    it('does not accept original issue #1 metadata as trade #1', async () => {
        const { file } = await fixture({ wrongId: true });
        expect((await inspectCbz(file, target)).identityVerified).toBe(false);
    });
    it('holds missing identity rather than inventing a catalog match', async () => {
        const { file } = await fixture({ noWeb: true });
        expect((await inspectCbz(file, target)).identityVerified).toBe(false);
    });
    it.each([{ corruptPage: true }, { nested: true }])('rejects unreadable pages and nested singles (%j)', async options => {
        const { file } = await fixture(options);
        await expect(inspectCbz(file, target)).rejects.toThrow(/failed/);
    });
    it('detects CRC corruption even when page data still decodes', async () => {
        const { file } = await fixture();
        const bytes = await fs.readFile(file);
        const central = bytes.indexOf(Buffer.from('504b0102', 'hex'));
        bytes.writeUInt32LE(0, central + 16);
        await fs.writeFile(file, bytes);
        await expect(inspectCbz(file, target)).rejects.toThrow(/failed/);
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    });
    it('rejects extension/signature mismatch', async () => {
        const { file } = await fixture();
        await fs.writeFile(file, 'Rar!not-a-cbz');
        await expect(inspectCbz(file, target)).rejects.toThrow(/signature/);
    });
    it('keeps staging outside library trees and rejects escaped artifact paths', async () => {
        const { dir, file } = await fixture();
        await expect(stageRoot(dir, [dir])).rejects.toThrow(/overlaps/);
        await expect(stagedPath(dir, path.dirname(dir))).rejects.toThrow(/outside/);
        expect(await stagedPath(dir, file)).toBe(await fs.realpath(file));
    });
    it('verifies original ComicInfo identity without rewriting and rejects conflicting mappings', async () => {
        const { dir, file } = await fixture(); const before = await fs.readFile(file);
        await verifyOriginal(file, dir, target.itemId, '1');
        expect(await fs.readFile(file)).toEqual(before);
        await expect(verifyOriginal(file, dir, 'different-item', '1')).rejects.toThrow(/identity/);
        await expect(verifyOriginal(file, dir, target.itemId, '2')).rejects.toThrow(/identity/);
        await expect(verifyOriginal(file, path.join(dir, 'missing'), target.itemId, '1')).rejects.toThrow();
    });
});
