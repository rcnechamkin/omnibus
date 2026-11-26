import type { Pilot } from './pilots';
import { candidateMatches, hasEditionMarker } from './screen';

// Deterministic, conservative choice among several screened releases of ONE product.
// Chooses only when every candidate passes the screen and all share the same core title,
// volume marker and year. Preference: cbz, then cbr, then unknown format; then the larger size,
// provided the sizes are within a sane spread; then title order as a stable tie-break.
export type Observed = { id: string; title: string; size: number };
export type ReviewReason = 'no_release' | 'edition_marker' | 'screen_failed' | 'year_missing' | 'different_products' | 'size_spread';
export type Choice = { choice: Observed; reason: string; format: 'cbz' | 'cbr' | 'unknown'; count: number } | { choice: null; reason: ReviewReason; count: number };
export const MAX_SIZE_SPREAD = 3;

export function releaseFacts(title: string) {
    const format = /\bcbz\b/i.test(title) ? 'cbz' as const : /\bcbr\b/i.test(title) ? 'cbr' as const : 'unknown' as const;
    const years = [...new Set([...title.matchAll(/[([]\s*((?:19|20)\d\d)\s*[)\]]/g)].map(m => m[1]))];
    const volume = title.match(/\b(?:v|vol\.?|volume)\s*0*(\d{1,3})\b/i)?.[1] ?? null;
    const core = title.toLowerCase()
        .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
        .replace(/\.(?:cbz|cbr)\s*$/i, ' ')
        .replace(/\b(?:v|vol\.?|volume)\s*0*(\d{1,3})\b/gi, ' vol $1 ')
        .replace(/['\u2019]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim();
    return { format, year: years.length === 1 ? years[0] : null, volume, core };
}

const rank = { cbz: 0, cbr: 1, unknown: 2 } as const;
export function chooseRelease(target: Pilot, candidates: Observed[]): Choice {
    const count = candidates.length;
    if (!count) return { choice: null, reason: 'no_release', count };
    // Never choose across deluxe/hardcover/oversized/omnibus-style products, even in brackets.
    if (candidates.some(c => hasEditionMarker(c.title))) return { choice: null, reason: 'edition_marker', count };
    const facts = candidates.map(c => ({ c, ...releaseFacts(c.title) }));
    if (facts.some(f => !candidateMatches(target, f.c.title) || !Number.isSafeInteger(f.c.size) || f.c.size <= 0)) return { choice: null, reason: 'screen_failed', count };
    if (facts.some(f => !f.year || !f.volume)) return { choice: null, reason: 'year_missing', count };
    if (new Set(facts.map(f => `${f.core}|${f.volume}|${f.year}`)).size !== 1) return { choice: null, reason: 'different_products', count };
    const sizes = facts.map(f => f.c.size);
    if (Math.max(...sizes) > MAX_SIZE_SPREAD * Math.min(...sizes)) return { choice: null, reason: 'size_spread', count };
    const best = [...facts].sort((a, b) => rank[a.format] - rank[b.format] || b.c.size - a.c.size || a.c.title.localeCompare(b.c.title))[0];
    return { choice: best.c, format: best.format, count,
        reason: `${best.format === 'unknown' ? 'no stated format' : best.format + ' preferred'}, largest of ${count} matching releases` };
}

export const REVIEW_REASON_WORDS: Record<ReviewReason, string> = {
    no_release: 'No matching release was found',
    edition_marker: 'Some releases are a deluxe, hardcover or other special edition',
    screen_failed: 'Some releases do not clearly match this volume',
    year_missing: 'Releases do not state one clear year',
    different_products: 'Releases look like different editions',
    size_spread: 'Release sizes differ too much to choose safely',
};

// Settings key prefix for the scheduler's per-edition choice record (monitor reads it).
export const REVIEW_KEY_PREFIX = 'collected_automation_review_';
