import fs from 'node:fs/promises';
import path from 'node:path';

// Minimal Komga 1.25 client for the publication lane. Optional: without configuration the
// journal waits in an awaiting-index state. The API key is read from a file on every use and
// never stored in the database, returned, or included in an error message.
export type KomgaConfig = { url: string; libraryIds: string[]; keyFile: string };
export type KomgaReason = 'komga_unconfigured' | 'komga_key_unreadable' | 'komga_unreachable' | 'komga_rejected' | 'komga_ambiguous';
export class KomgaWait extends Error {
    constructor(public reason: KomgaReason) { super(reason); }
}

export function komgaConfig(): KomgaConfig | null {
    const raw = process.env.OMNIBUS_COLLECTED_KOMGA_URL || '', ids = process.env.OMNIBUS_COLLECTED_KOMGA_LIBRARY_IDS || '';
    const keyFile = process.env.OMNIBUS_COLLECTED_KOMGA_KEY_FILE || '';
    if (!raw || !ids || !keyFile || !path.isAbsolute(keyFile)) return null;
    let url: URL;
    try { url = new URL(raw); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const libraryIds = ids.split(',').map(s => s.trim()).filter(Boolean);
    if (!libraryIds.length || libraryIds.length > 10 || libraryIds.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) return null;
    return { url: url.href.replace(/\/$/, ''), libraryIds, keyFile };
}

async function apiKey(config: KomgaConfig): Promise<string> {
    try {
        const stat = await fs.stat(config.keyFile);
        if (!stat.isFile() || stat.size > 4096) throw new Error('bounds');
        const key = (await fs.readFile(config.keyFile, 'utf8')).trim();
        if (!key || /\s/.test(key)) throw new Error('format');
        return key;
    } catch { throw new KomgaWait('komga_key_unreadable'); }
}

async function call(config: KomgaConfig, method: string, route: string, body?: unknown): Promise<unknown> {
    const key = await apiKey(config);
    let response: Response;
    try {
        response = await fetch(config.url + route, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
            headers: { 'X-API-Key': key, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw new KomgaWait('komga_unreachable'); }
    if (response.status === 401 || response.status === 403) throw new KomgaWait('komga_rejected');
    if (!response.ok) throw new KomgaWait(response.status >= 500 ? 'komga_unreachable' : 'komga_rejected');
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new KomgaWait('komga_unreachable'); }
}

export async function requestScan(config: KomgaConfig) {
    for (const id of config.libraryIds) await call(config, 'POST', `/api/v1/libraries/${encodeURIComponent(id)}/scan?deep=false`);
}

// Komga reports a file path in `url`; older builds may report a file: URI. Compare decoded paths.
export function komgaPath(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null;
    let decoded = value;
    if (value.startsWith('file:')) {
        try { decoded = decodeURIComponent(new URL(value).pathname); } catch { return null; }
    }
    return decoded.length > 1 ? decoded.replace(/\/+$/, '') : decoded;
}

type Page<T> = { content?: T[] };
type SeriesDto = { id: string; url: string; libraryId?: string; metadata?: Record<string, unknown> };
type BookDto = { id: string; url: string; seriesId?: string; metadata?: Record<string, unknown> };

export async function findBook(config: KomgaConfig, seriesPath: string, bookPath: string, searchTerms: string[]) {
    const series: SeriesDto[] = [];
    for (const library of config.libraryIds) {
        for (const term of searchTerms) {
            const query = new URLSearchParams({ library_id: library, search: term, size: '100' });
            const page = await call(config, 'GET', `/api/v1/series?${query}`) as Page<SeriesDto> | null;
            for (const s of page?.content || []) if (s && typeof s.id === 'string' && komgaPath(s.url) === seriesPath && !series.some(x => x.id === s.id)) series.push(s);
            if (series.length) break;
        }
    }
    if (!series.length) return null;
    if (series.length > 1) throw new KomgaWait('komga_ambiguous');
    const books = await call(config, 'GET', `/api/v1/series/${encodeURIComponent(series[0].id)}/books?unpaged=true`) as Page<BookDto> | null;
    const matches = (books?.content || []).filter(b => b && typeof b.id === 'string' && komgaPath(b.url) === bookPath);
    if (matches.length > 1) throw new KomgaWait('komga_ambiguous');
    return matches.length ? { series: series[0], book: matches[0] } : null;
}

export type EditionMetadata = { seriesTitle: string; publisher: string; language: string; bookTitle: string; number: string; numberSort: number; comicVineUrl: string };

// Fields someone already locked in Komga with a different value are left alone.
export async function applyMetadata(config: KomgaConfig, series: SeriesDto, book: BookDto, meta: EditionMetadata) {
    const sm = (series.metadata || {}) as Record<string, unknown>;
    const seriesPatch: Record<string, unknown> = {};
    const keep = (m: Record<string, unknown>, field: string, value: unknown) => m[field + 'Lock'] === true && m[field] !== value;
    if (!keep(sm, 'title', meta.seriesTitle)) Object.assign(seriesPatch, { title: meta.seriesTitle, titleLock: true });
    if (!keep(sm, 'publisher', meta.publisher)) Object.assign(seriesPatch, { publisher: meta.publisher, publisherLock: true });
    if (!keep(sm, 'language', meta.language)) Object.assign(seriesPatch, { language: meta.language, languageLock: true });
    if (Object.keys(seriesPatch).length) await call(config, 'PATCH', `/api/v1/series/${encodeURIComponent(series.id)}/metadata`, seriesPatch);
    const bm = (book.metadata || {}) as Record<string, unknown>;
    const bookPatch: Record<string, unknown> = {};
    if (!keep(bm, 'title', meta.bookTitle)) Object.assign(bookPatch, { title: meta.bookTitle, titleLock: true });
    if (!keep(bm, 'number', meta.number)) Object.assign(bookPatch, { number: meta.number, numberLock: true });
    if (!keep(bm, 'numberSort', meta.numberSort)) Object.assign(bookPatch, { numberSort: meta.numberSort, numberSortLock: true });
    if (bm.linksLock !== true) Object.assign(bookPatch, { links: [{ label: 'ComicVine', url: meta.comicVineUrl }], linksLock: true });
    if (Object.keys(bookPatch).length) await call(config, 'PATCH', `/api/v1/books/${encodeURIComponent(book.id)}/metadata`, bookPatch);
}
