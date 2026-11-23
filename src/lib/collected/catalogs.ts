import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import baseline from './invincible-registry.json';
import { CollectedError, type Pilot } from './pilots';

export type ReviewedRun = { id: string; parentId: string; title: string; scope: string; retirement: string;
    completionSource: string; requiredMainNumbers: string[]; editions: Record<string, Pilot> };
export const DEFAULT_MANIFEST_SHA = crypto.createHash('sha256').update(JSON.stringify(baseline)).digest('hex');
const id = /^[1-9]\d{0,11}$/;
const number = /^(?:0|[1-9]\d{0,4})(?:\.\d{1,2})?$/;
export function parseCatalog(value: unknown): ReviewedRun[] {
    const doc = value as { version?: unknown; runs?: unknown[] };
    if (!doc || doc.version !== 1 || !Array.isArray(doc.runs) || !doc.runs.length || doc.runs.length > 100) throw new CollectedError(409, 'Reviewed catalog is invalid');
    const parents = new Set<string>(), keys = new Set<string>(), products = new Set<string>(); let count = 0;
    for (const raw of doc.runs) {
        const run = raw as ReviewedRun;
        if (!run || !/^[a-z0-9-]{3,100}$/.test(run.id) || !id.test(run.parentId) || parents.has(run.parentId) || typeof run.title !== 'string' || !run.title || run.title.length > 300 ||
            run.scope !== 'acquisition_only' || run.retirement !== 'disabled' || !Array.isArray(run.requiredMainNumbers) || !run.requiredMainNumbers.length || run.requiredMainNumbers.length > 1000 ||
            run.requiredMainNumbers.some(n => typeof n !== 'string' || !number.test(n)) || new Set(run.requiredMainNumbers).size !== run.requiredMainNumbers.length || !run.editions || typeof run.editions !== 'object') throw new CollectedError(409, 'Reviewed run needs identity review');
        const source = new URL(run.completionSource); if (source.protocol !== 'https:' || source.username || source.password) throw new CollectedError(409, 'Reviewed completion source is invalid');
        parents.add(run.parentId); const covered = new Map<string, string>();
        for (const [key, t] of Object.entries(run.editions)) {
            if (++count > 2000 || !/^[a-z0-9-]{3,120}$/.test(key) || keys.has(key) || products.has(t.itemId) || !id.test(t.itemId) || !id.test(t.seriesId) || t.parentId !== run.parentId ||
                !/^[1-9]\d{0,2}$/.test(t.number) || !Number.isSafeInteger(t.revision) || t.revision < 1 || !Array.isArray(t.issues) || !Array.isArray(t.numbers) || !t.issues.length || t.issues.length !== t.numbers.length || t.issues.length > 200 ||
                t.issues.some(i => typeof i !== 'string' || !id.test(i)) || t.numbers.some(n => typeof n !== 'string' || !number.test(n)) || typeof t.query !== 'string' || !t.query || t.query.length > 300 || typeof t.title !== 'string' || !t.title || t.title.length > 300) throw new CollectedError(409, 'Reviewed edition needs identity review');
            const citation = new URL(t.source); if (citation.protocol !== 'https:' || citation.username || citation.password) throw new CollectedError(409, 'Edition provenance is invalid');
            keys.add(key); products.add(t.itemId);
            t.numbers.forEach((n, i) => { if (covered.has(n) && covered.get(n) !== t.issues[i]) throw new CollectedError(409, 'Conflicting constituent identity'); covered.set(n, t.issues[i]); });
        }
        if (run.requiredMainNumbers.some(n => !covered.has(n))) throw new CollectedError(409, 'Reviewed run has incomplete collected mapping');
    }
    return doc.runs as ReviewedRun[];
}

export async function loadCatalog() {
    const filename = process.env.OMNIBUS_COLLECTED_CATALOG_FILE;
    if (!filename) return { runs: [baseline as ReviewedRun], editions: baseline.editions as Record<string, Pilot>, fingerprint: DEFAULT_MANIFEST_SHA };
    const f = await fs.open(filename, 'r'); let bytes: Buffer;
    try { const stat = await f.stat(); if (!stat.isFile() || stat.size > 1024 ** 2) throw new CollectedError(409, 'Reviewed catalog exceeds bounds'); bytes = Buffer.alloc(Number(stat.size) + 1); const { bytesRead } = await f.read(bytes, 0, bytes.length, 0); if (bytesRead !== stat.size) throw new CollectedError(409, 'Reviewed catalog changed'); bytes = bytes.subarray(0, bytesRead); } finally { await f.close(); }
    const runs = parseCatalog(JSON.parse(bytes.toString('utf8')));
    const fingerprint = runs.length === 1 && JSON.stringify(runs[0]) === JSON.stringify(baseline) ? DEFAULT_MANIFEST_SHA : crypto.createHash('sha256').update(JSON.stringify(runs)).digest('hex');
    return { runs, fingerprint, editions: Object.assign({}, ...runs.map(r => r.editions)) as Record<string, Pilot> };
}

export function automationKey(target: Pilot): string {
    // Preserve deployed Invincible keys so held acquisitions are never recreated after generalization.
    return (target.parentId === baseline.parentId ? 'auto-invincible-original-' : 'auto-collected-') + target.itemId + '-r' + target.revision;
}

export function isAutomationKey(key: string) { return key.startsWith('auto-invincible-original-') || key.startsWith('auto-collected-'); }
