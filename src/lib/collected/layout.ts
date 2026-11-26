import type { Pilot } from './pilots';

// One owned series folder per reviewed run under the publish root:
//   <publisher>/<folder>/<series> - <NNN> - <volume title>.<original extension>
// A Core catalog run may override this with an explicit `publication` object. Runs without a
// layout are never guessed; publication waits with reason destination_unmapped.
export type SeriesLayout = { publisher: string; folder: string; series: string; komgaSeriesTitle: string; publisherName: string; language: string };
type LayoutInput = { publisher?: unknown; folder?: unknown; series?: unknown; komgaSeriesTitle?: unknown; publisherName?: unknown; language?: unknown };

const DEFAULTS: Record<string, LayoutInput> = {
    // Folders that already exist on Avrana, created by the earlier host-side operator.
    '17993': { publisher: 'Image', folder: 'Invincible - Collected Editions (Original TPBs)', series: 'Invincible' },
    '160294': { publisher: 'DC Comics', folder: 'Absolute Batman - Collected Editions', series: 'Absolute Batman' },
};

export function safeSegment(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const cleaned = value.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 150 || cleaned.startsWith('.')) return null;
    return cleaned;
}

function build(input: LayoutInput | undefined): SeriesLayout | null {
    if (!input) return null;
    const publisher = safeSegment(input.publisher), folder = safeSegment(input.folder), series = safeSegment(input.series);
    if (!publisher || !folder || !series) return null;
    const title = typeof input.komgaSeriesTitle === 'string' && input.komgaSeriesTitle.trim() ? input.komgaSeriesTitle.trim().slice(0, 300) : folder;
    const publisherName = typeof input.publisherName === 'string' && input.publisherName.trim() ? input.publisherName.trim().slice(0, 200) : publisher;
    const language = typeof input.language === 'string' && /^[a-z]{2}$/.test(input.language) ? input.language : 'en';
    return { publisher, folder, series, komgaSeriesTitle: title, publisherName, language };
}

export function seriesLayout(parentId: string, run?: { publication?: unknown } | null): SeriesLayout | null {
    const explicit = run && run.publication && typeof run.publication === 'object' ? run.publication as LayoutInput : undefined;
    return explicit ? build(explicit) : build(DEFAULTS[parentId]);
}

export function volumeTitle(target: Pick<Pilot, 'title'>): string {
    const title = target.title;
    const colon = title.indexOf(': ');
    return colon >= 0 ? title.slice(colon + 2) : title;
}

export function volumeNumber(target: Pick<Pilot, 'number'>): string {
    return target.number.padStart(3, '0');
}

export function bookFileName(layout: SeriesLayout, target: Pick<Pilot, 'title' | 'number'>, extension: string): string | null {
    const ext = extension.toLowerCase();
    if (!['.cbz', '.cbr'].includes(ext)) return null;
    const title = safeSegment(volumeTitle(target));
    if (!title || !/^[1-9]\d{0,2}$/.test(target.number)) return null;
    const name = `${layout.series} - ${volumeNumber(target)} - ${title}${ext}`;
    return name.length <= 200 ? name : null;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Matches an existing publication of the same volume under any comic extension, including the
// earlier operator's repacked `.cbz` copies, so a volume is never published twice.
export function sameVolumePattern(layout: SeriesLayout, target: Pick<Pilot, 'number'>): RegExp {
    return new RegExp(`^${escape(layout.series)} - 0*${escape(target.number)} - .+\\.(?:cbz|cbr)$`, 'i');
}
