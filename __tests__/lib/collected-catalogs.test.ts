import { describe, expect, it } from 'vitest';
import baseline from '@/lib/collected/invincible-registry.json';
import { automationKey, parseCatalog } from '@/lib/collected/catalogs';

describe('Core-owned reviewed catalog exports', () => {
    it('accepts the reviewed baseline and preserves deployed intent keys', () => {
        expect(parseCatalog({ version: 1, runs: [baseline] })).toHaveLength(1);
        const target = Object.values(baseline.editions)[0];
        expect(automationKey(target)).toBe(`auto-invincible-original-${target.itemId}-r1`);
        expect(automationKey({ ...target, parentId: '123' })).toBe(`auto-collected-${target.itemId}-r1`);
    });
    it('rejects missing main issues, conflicting identities and duplicate products across runs', () => {
        const incomplete = structuredClone(baseline); incomplete.requiredMainNumbers.push('145');
        expect(() => parseCatalog({ version: 1, runs: [incomplete] })).toThrow(/incomplete/);
        expect(() => parseCatalog({ version: 1, runs: [baseline, baseline] })).toThrow();
        const conflict = structuredClone(baseline); const entries = Object.values(conflict.editions); entries[1].numbers[0] = entries[0].numbers[0];
        expect(() => parseCatalog({ version: 1, runs: [conflict] })).toThrow(/Conflicting/);
    });
    it('rejects untrusted protocol and title-only pseudo mappings', () => {
        expect(() => parseCatalog({ version: 1, runs: [{ ...baseline, completionSource: 'http://example.test' }] })).toThrow();
        expect(() => parseCatalog({ version: 1, runs: [{ title: 'Complete TPB' }] })).toThrow();
    });
});
