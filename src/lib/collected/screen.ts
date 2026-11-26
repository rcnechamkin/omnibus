import type { Pilot } from './pilots';

// Larger or special formats are different products from the original trade paperback. Checked on
// the whole title, including text inside brackets or parentheses.
const EDITION_MARKER = /\b(?:deluxe|hardcover|hard cover|hc|oversized?|absolute edition|library edition|omnibus|compendium|box(?:ed)? set)\b/;
export function hasEditionMarker(title: string): boolean {
    return EDITION_MARKER.test(title.toLowerCase().replace(/[^a-z0-9]+/g, ' '));
}

// Title/volume screen for collected-edition releases. Pure, so the scheduler can reuse it.
export function candidateMatches(target: Pilot, title: string): boolean {
    if (hasEditionMarker(title)) return false;
    const normalize = (value: string) => value.toLowerCase().replace(/['â€™]/g, '').replace(/\bpart\s+one\b/g, 'part 1').replace(/\bpart\s+two\b/g, 'part 2').replace(/[^a-z0-9]+/g, ' ');
    const normalized = normalize(title);
    const words = normalize(target.query).split(' ').filter(w => w && !['the', 'into'].includes(w));
    if (!/^[1-9]\d{0,2}$/.test(target.number)) return false;
    const volume = new RegExp('\\b(?:v|vol\\.?|volume)\\s*0*' + target.number + '\\b(?!\\.\\d)', 'i');
    return words.every(w => normalized.split(' ').includes(w)) && volume.test(title) &&
        !/\b(?:annual|pack|singles|complete run|new edition|compendium|omnibus|ultimate collection|complete library)\b/i.test(normalized);
}
