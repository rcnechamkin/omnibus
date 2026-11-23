import crypto from 'node:crypto';
import sharp from 'sharp';

export type PageFingerprint = { page: number; name: string; width: number; height: number; pixels: string; sample: string; perceptual: string; informative: boolean };

function perceptualHash(sample: Buffer): string {
    if (sample.length !== 576) throw new Error('Invalid page sample');
    const coefficients: number[] = [];
    for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) {
        let value = 0;
        for (let y = 0; y < 24; y++) for (let x = 0; x < 24; x++) value += sample[y * 24 + x] * Math.cos((2 * x + 1) * u * Math.PI / 48) * Math.cos((2 * y + 1) * v * Math.PI / 48);
        coefficients.push(value);
    }
    const median = [...coefficients.slice(1)].sort((a, b) => a - b)[31];
    return coefficients.slice(1).reduce((hash, value) => (hash << BigInt(1)) | BigInt(value > median), BigInt(0)).toString(16).padStart(16, '0');
}

function hamming(a: string, b: string): number {
    if (!/^[0-9a-f]{16}$/.test(a) || !/^[0-9a-f]{16}$/.test(b)) throw new Error('Invalid perceptual hash');
    let bits = BigInt('0x' + a) ^ BigInt('0x' + b), count = 0;
    while (bits) { count++; bits &= bits - BigInt(1); }
    return count;
}

// Evidence only. Perceptual similarity never grants coverage, publication or retirement.
export async function fingerprintPage(bytes: Buffer, page: number, name: string): Promise<PageFingerprint> {
    const image = sharp(bytes, { failOn: 'error', limitInputPixels: 32_000_000 }).timeout({ seconds: 10 }).rotate().flatten({ background: '#ffffff' }).removeAlpha().toColourspace('srgb');
    const { data, info } = await image.clone().raw().toBuffer({ resolveWithObject: true });
    const sample = await image.clone().resize(24, 24, { fit: 'fill' }).greyscale().raw().toBuffer();
    const mean = sample.reduce((a, b) => a + b, 0) / sample.length;
    const variance = sample.reduce((a, b) => a + (b - mean) ** 2, 0) / sample.length;
    const pixels = crypto.createHash('sha256').update(`${info.width}:${info.height}:${info.channels}:`).update(data).digest('hex');
    return { page, name, width: info.width, height: info.height, pixels, sample: sample.toString('hex'), perceptual: perceptualHash(sample), informative: variance >= 100 };
}

export function comparePages(original: PageFingerprint[], trade: PageFingerprint[]) {
    const matches = original.map(page => {
        const exact = trade.filter(candidate => candidate.pixels === page.pixels);
        if (exact.length === 1 && page.informative) return { originalPage: page.page, tradePage: exact[0].page, kind: 'exact_pixels', distance: 0, ambiguous: false };
        if (exact.length) return { originalPage: page.page, tradePage: null, kind: 'ambiguous', distance: 0, ambiguous: true };
        const a = Buffer.from(page.sample, 'hex');
        const candidates = trade.filter(b => page.informative && b.informative && Math.abs(page.width / page.height - b.width / b.height) < 0.035).map(b => {
            const sample = Buffer.from(b.sample, 'hex');
            if (sample.length !== a.length || a.length !== 576) throw new Error('Invalid page fingerprint');
            const distance = a.reduce((sum, value, i) => sum + Math.abs(value - sample[i]), 0) / a.length;
            const bits = hamming(page.perceptual, b.perceptual);
            return { page: b.page, distance, bits, score: distance + 2 * bits };
        }).sort((a, b) => a.score - b.score);
        const best = candidates[0], second = candidates[1];
        const plausible = best && best.distance <= 15 && best.bits <= 10;
        const unique = plausible && (!second || second.score - best.score >= 8);
        return { originalPage: page.page, tradePage: unique ? best.page : null, kind: unique ? 'visual_candidate' : 'unmatched', distance: best?.distance ?? null,
            perceptualDistance: best?.bits ?? null, nearestTradePage: best?.page ?? null, ambiguous: Boolean(plausible && !unique) };
    });
    const bound = matches.filter(m => m.tradePage !== null);
    const ordered = bound.every((m, i) => i === 0 || m.tradePage! > bound[i - 1].tradePage!);
    const exactComplete = original.length > 0 && ordered && matches.every(m => m.kind === 'exact_pixels');
    return { originalPages: original.length, exactPages: matches.filter(m => m.kind === 'exact_pixels').length,
        candidatePages: matches.filter(m => m.kind === 'visual_candidate').length, unmatchedPages: matches.filter(m => m.tradePage === null).length,
        ordered, exactComplete, matches, coverageVerified: false, publication: 'not_requested', retirement: 'disabled' };
}
