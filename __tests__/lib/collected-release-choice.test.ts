import { describe, expect, it } from 'vitest';
import registry from '@/lib/collected/invincible-registry.json';
import { chooseRelease, releaseFacts } from '@/lib/collected/release-choice';
import { candidateMatches, hasEditionMarker } from '@/lib/collected/screen';
import { PILOTS } from '@/lib/collected/pilots';
import type { Pilot } from '@/lib/collected/pilots';

const target = registry.editions['invincible-original-05'] as Pilot;
const r = (id: string, title: string, size: number) => ({ id, title, size });

describe('conservative automatic release choice', () => {
    it('prefers cbz over cbr for the same product, then the larger size, and says why', () => {
        const decision = chooseRelease(target, [
            r('a', 'Invincible v05 - The Facts of Life (2005) (Digital) (Group-A).cbr', 90_000_000),
            r('b', 'Invincible Vol. 5 - The Facts of Life (2005) (digital) (Group-B).cbz', 60_000_000),
            r('c', 'Invincible Volume 5 - The Facts of Life (2005) [cbz] (Group-C)', 70_000_000),
        ]);
        expect(decision.choice?.id).toBe('c');
        expect(decision.reason).toBe('cbz preferred, largest of 3 matching releases');
    });
    it('picks the larger cbr when no cbz exists and is deterministic regardless of order', () => {
        const list = [r('a', 'Invincible v05 - The Facts of Life (2005) (Digital).cbr', 50_000_000), r('b', 'Invincible v05 - The Facts of Life (2005) (Scan).cbr', 80_000_000)];
        expect(chooseRelease(target, list).choice?.id).toBe('b');
        expect(chooseRelease(target, [...list].reverse()).choice?.id).toBe('b');
    });
    it('keeps review when products differ, a year is missing, a title fails the screen or sizes spread too far', () => {
        expect(chooseRelease(target, [r('a', 'Invincible v05 - The Facts of Life (2005).cbz', 5e7), r('b', 'Invincible v05 - The Facts of Life (2014).cbz', 5e7)]).reason).toBe('different_products');
        expect(chooseRelease(target, [r('a', 'Invincible v05 - The Facts of Life.cbz', 5e7), r('b', 'Invincible v05 - The Facts of Life (2005).cbz', 5e7)]).reason).toBe('year_missing');
        expect(chooseRelease(target, [r('a', 'Invincible v05 - The Facts of Life (2005).cbz', 5e7), r('b', 'Invincible v05 - The Facts of Life Annual (2005).cbz', 5e7)]).reason).toBe('screen_failed');
        expect(chooseRelease(target, [r('a', 'Invincible v05 - The Facts of Life (2005).cbz', 1e7), r('b', 'Invincible v05 - The Facts of Life (2005).cbr', 9e7)]).reason).toBe('size_spread');
        expect(chooseRelease(target, []).reason).toBe('no_release');
    });
    it('extracts format, year and volume marker without treating group tags as title', () => {
        expect(releaseFacts('Invincible v05 - The Facts of Life (2005) (Digital) (Zone-Empire).cbr')).toEqual({ format: 'cbr', year: '2005', volume: '5', core: 'invincible vol 5 the facts of life' });
    });
    it('never picks a deluxe, hardcover, oversized or other special edition, even when the marker is in brackets', () => {
        const trade = r('t', 'Invincible v05 - The Facts of Life (2005) (Digital).cbr', 50_000_000);
        for (const title of ['Invincible v05 - The Facts of Life (2005) (Deluxe Edition).cbz', 'Invincible v05 - The Facts of Life (2005) [HC].cbz',
            'Invincible v05 - The Facts of Life Hardcover (2005).cbz', 'Invincible v05 - The Facts of Life (2005) (Oversized).cbz',
            'Invincible v05 - The Facts of Life (2005) (Library Edition).cbz', 'Invincible v05 - The Facts of Life (2005) (Absolute Edition).cbz',
            'Invincible v05 - The Facts of Life (2005) [Box Set].cbz', 'Invincible v05 - The Facts of Life (2005) (Compendium).cbz',
            'Invincible v05 - The Facts of Life (2005) (Omnibus).cbz']) {
            expect(hasEditionMarker(title)).toBe(true);
            expect(candidateMatches(target, title)).toBe(false);
            expect(chooseRelease(target, [trade, r('x', title, 60_000_000)])).toMatchObject({ choice: null, reason: 'edition_marker' });
        }
        expect(candidateMatches(target, trade.title)).toBe(true);
        expect(candidateMatches(PILOTS['absolute-batman-the-zoo'] as Pilot, 'Absolute Batman v01-The Zoo [2025] [digital]')).toBe(true);
        expect(hasEditionMarker('Invincible v05 - The Facts of Life (2005) (Digital) (Zone-Empire)')).toBe(false);
    });
});
