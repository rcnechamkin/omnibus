import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { comparePages, fingerprintPage, type PageFingerprint } from '@/lib/collected/content';

function page(n: number, hash = String(n), value = 40): PageFingerprint {
    return { page: n, name: `${n}.jpg`, width: 600, height: 900, pixels: hash, sample: Buffer.alloc(576, value).toString('hex'), perceptual: '0000000000000000', informative: true };
}
describe('read-only comic content evidence', () => {
    it('finds ordered exact pages but never grants publication or retirement', () => {
        expect(comparePages([page(1), page(2)], [page(4, '1'), page(5, '2')])).toMatchObject({ exactComplete: true, exactPages: 2, coverageVerified: false, retirement: 'disabled', publication: 'not_requested' });
    });
    it('rejects reordered pages and duplicate/blank matches as exact-complete evidence', () => {
        expect(comparePages([page(1), page(2)], [page(4, '2'), page(5, '1')]).exactComplete).toBe(false);
        expect(comparePages([page(1)], [page(3, '1'), page(4, '1')]).unmatchedPages).toBe(1);
        expect(comparePages([{ ...page(1), informative: false }], [page(2, '1')]).exactComplete).toBe(false);
        expect(comparePages([], []).exactComplete).toBe(false);
    });
    it('labels perceptual matches as candidates and rejects close alternatives', () => {
        expect(comparePages([page(1)], [page(3, 'x', 43), page(4, 'y', 100)])).toMatchObject({ candidatePages: 1, exactComplete: false });
        expect(comparePages([page(1)], [page(3, 'x', 43), page(4, 'y', 44)])).toMatchObject({ candidatePages: 0, unmatchedPages: 1 });
    });
    it('hashes decoded pixels across lossless encodings and marks uniform pages uninformative', async () => {
        const input = Buffer.from(Array.from({ length: 24 * 24 * 3 }, (_, i) => i % 256));
        const image = sharp(input, { raw: { width: 24, height: 24, channels: 3 } });
        const a = await fingerprintPage(await image.clone().png().toBuffer(), 1, 'one.png');
        const b = await fingerprintPage(await image.clone().webp({ lossless: true }).toBuffer(), 2, 'two.webp');
        expect(a.pixels).toBe(b.pixels); expect(a.informative).toBe(true);
        expect(a.perceptual).toBe(b.perceptual);
        const blank = await fingerprintPage(await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).png().toBuffer(), 1, 'blank.png');
        expect(blank.informative).toBe(false);
    });
});
