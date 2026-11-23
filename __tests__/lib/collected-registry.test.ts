import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: {} }));
vi.mock('@/lib/metadata/metadata-cache', () => ({ cachedCvGet: vi.fn() }));
import { pilot } from '@/lib/collected/pilots';
import registry from '@/lib/collected/invincible-registry.json';
import { candidateMatches } from '@/lib/collected/service';
describe('reviewed multi-volume acquisition catalog', () => {
    it('binds all 25 volumes to 144 distinct canonical original issues', () => {
        const targets = Object.values(registry.editions);
        expect(targets).toHaveLength(25);
        expect(new Set(targets.flatMap(t => t.issues)).size).toBe(144);
        expect(new Set(targets.flatMap(t => t.numbers)).size).toBe(144);
        expect(targets.find(t => t.number === '5')!.numbers).toEqual(['20', '21', '22', '23', '24']);
        expect(pilot('invincible-original-25').number).toBe('25');
        expect(() => pilot('caller-supplied-unknown-edition')).toThrow(/Unknown/);
    });
    it('matches the actual target volume and handles known part-number spelling', () => {
        const target = pilot('invincible-original-25');
        expect(candidateMatches(target, 'Invincible v25 - The End Of All Things Part Two (2018) (Digital).cbz')).toBe(true);
        expect(candidateMatches(target, 'Invincible v25 - The End Of All Things Part 2 (2018) (Digital).cbz')).toBe(true);
        expect(candidateMatches(target, 'Invincible v24 - The End Of All Things Part 2')).toBe(false);
        expect(candidateMatches(target, 'Invincible v25.5 - The End Of All Things Part 2')).toBe(false);
    });
    it('does not confuse the original line with a new edition or compendium', () => {
        const target = pilot('invincible-original-01');
        expect(candidateMatches(target, 'Invincible v01 - Family Matters (Digital)')).toBe(true);
        expect(candidateMatches(target, 'Invincible v01 - Family Matters New-Edition')).toBe(false);
        expect(candidateMatches(target, 'Invincible v01 - Family Matters Omnibus')).toBe(false);
        expect(candidateMatches(target, 'Invincible v01 (2023) (New Edition)')).toBe(false);
    });
});
