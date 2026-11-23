import axios from 'axios';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { decryptSecret } from '@/lib/encryption';
import { CollectedError } from './pilots';

// Same configured client, credentials and network headers as DownloadService. Observation only.
async function read(client: { type: string; url: string; apiKey: string | null }, params: Record<string, string | number>) {
    if (client.type !== 'sab') throw new CollectedError(503, 'Collected staging currently requires SABnzbd');
    const custom = await prisma.customHeader.findMany();
    const headers = Object.fromEntries(custom.filter(h => h.key && h.value).map(h => [h.key.trim(), h.value.trim()]));
    try {
        const result = await axios.get(client.url.replace(/\/$/, '') + '/api', {
            params: { ...params, apikey: await decryptSecret(client.apiKey), output: 'json' }, headers, timeout: 15000,
        });
        return result.data;
    } catch (error) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const detail = Number.isInteger(status) ? ` (HTTP ${status})` : '';
        // Never surface Axios messages/config: these may contain the API key or private headers.
        throw new CollectedError(503, `SAB observation failed${detail}; check the configured SABnzbd address and credentials`);
    }
}

export async function checkSabStage(client: Parameters<typeof read>[0], category: string, root: string) {
    const data = await read(client, { mode: 'get_config', section: 'categories', keyword: category });
    const categories = data.config?.categories;
    const found = Array.isArray(categories) ? categories.filter(c => c.name === category) : [];
    if (found.length !== 1 || !path.isAbsolute(found[0].dir || '') || path.resolve(found[0].dir) !== path.resolve(root) ||
        !['', 'None'].includes(found[0].script ?? '')) throw new CollectedError(503, 'SAB staging category must use the isolated absolute root and no script');
    const sorters = await read(client, { mode: 'get_config', section: 'sorters' });
    let rows = sorters.config?.sorters;
    // SAB 4.2.2 omits unregistered empty sections: config.get_dconfig returns {}.
    // Accept that precise shape only for the verified daemon version, never arbitrary errors.
    if (!Array.isArray(rows) && sorters.config && Object.keys(sorters.config).length === 0 && !sorters.error &&
        (await read(client, { mode: 'version' })).version === '4.2.2') rows = [];
    if (!Array.isArray(rows) || rows.some((s: { is_active?: unknown }) => ![false, 0, '0'].includes(s.is_active as false | 0 | '0'))) {
        throw new CollectedError(503, 'Enabled SAB sorting is unsupported for isolated staging');
    }
    const preQueue = await read(client, { mode: 'get_config', section: 'misc', keyword: 'pre_script' });
    if (!['', 'None'].includes(preQueue.config?.misc?.pre_script)) throw new CollectedError(503, 'SAB pre-queue scripts are unsupported for isolated staging');
}

export async function observeSab(client: Parameters<typeof read>[0], name: string, category: string, jobId?: string | null) {
    const params: Record<string, string> = jobId ? { nzo_ids: jobId } : { search: name };
    const [q, h] = await Promise.all([
        read(client, { mode: 'queue', limit: 1000, ...params }),
        read(client, { mode: 'history', limit: 1000, ...params }),
    ]);
    if (!Array.isArray(q.queue?.slots) || !Array.isArray(h.history?.slots)) throw new CollectedError(503, 'SAB returned an incomplete observation');
    const matches = [...q.queue.slots, ...h.history.slots].filter(s =>
        (s.cat ?? s.category) === category && (s.filename ?? s.name) === name && (!jobId || s.nzo_id === jobId));
    const unique = new Map<string, typeof matches[number]>();
    for (const match of matches) {
        if (typeof match.nzo_id !== 'string' || !match.nzo_id) throw new CollectedError(503, 'SAB observation has no job identity');
        unique.set(match.nzo_id, match);
    }
    if (unique.size > 1) throw new CollectedError(409, 'Multiple jobs need operator reconciliation');
    return [...unique.values()][0] ?? null;
}
