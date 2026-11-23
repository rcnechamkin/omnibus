import registry from './invincible-registry.json';

// Reviewed acquisition snapshots. Canonical coverage remains outside the downloader.
export type Pilot = { readonly title: string; readonly query: string; readonly seriesId: string;
    readonly itemId: string; readonly number: string; readonly parentId: string;
    readonly issues: readonly string[]; readonly numbers: readonly string[]; readonly year: string;
    readonly revision: number; readonly source: string };
// Reviewed bibliographic seeds. Catalog item #1 is never original story #1.
export const PILOTS = {
    'absolute-batman-the-zoo': {
        title: 'Absolute Batman Vol. 1: The Zoo', query: 'Absolute Batman The Zoo',
        seriesId: '167340', itemId: '1136229', number: '1', parentId: '160294',
        issues: ['1073108', '1077465', '1083601', '1089295', '1095530', '1099460'],
        numbers: ['1', '2', '3', '4', '5', '6'], year: '2025', revision: 1,
        source: 'https://www.dc.com/graphic-novels/absolute-batman-2024/absolute-batman-vol-1-the-zoo',
    },
    'nightwing-leaping-into-the-light': {
        title: 'Nightwing Vol. 1: Leaping into the Light', query: 'Nightwing Leaping Into The Light',
        seriesId: '148290', itemId: '972359', number: '1', parentId: '92569',
        issues: ['837682', '844020', '850417', '859357', '872352', '880321'],
        numbers: ['78', '79', '80', '81', '82', '83'], year: '2021', revision: 1,
        source: 'https://www.dc.com/graphic-novels/nightwing-2016/nightwing-vol-1-leaping-into-the-light',
    },
    'invincible-family-matters-original': {
        title: 'Invincible Vol. 1: Family Matters', query: 'Invincible Family Matters',
        seriesId: '39340', itemId: '265714', number: '1', parentId: '17993',
        issues: ['105347', '105532', '105533', '105534'], numbers: ['1', '2', '3', '4'],
        year: '2003', revision: 1,
        source: 'https://imagecomics.com/comics/releases/invincible-vol-1-family-matters',
    },
} as const;
export const REVIEWED_EDITIONS: Record<string, Pilot> = { ...PILOTS, ...registry.editions };

export class CollectedError extends Error {
    constructor(public status: number, message: string) { super(message); }
}

export function pilot(id: unknown): Pilot {
    if (typeof id !== 'string' || !Object.hasOwn(REVIEWED_EDITIONS, id)) throw new CollectedError(400, 'Unknown reviewed edition');
    return REVIEWED_EDITIONS[id];
}
