import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { prisma } from '@/lib/db';
import { loadCatalog, automationKey, isAutomationKey, DEFAULT_MANIFEST_SHA, type ReviewedRun } from './catalogs';
import { CollectedError } from './pilots';
import { changeSelection, createIntent, discover, reconcile, selectCandidate, submit } from './service';
import { validateIntent } from './validate';
import { verifyOriginal } from './originals';
import { chooseRelease, REVIEW_KEY_PREFIX } from './release-choice';
import { publicationActive, runPublicationTick } from './publication';

const KEY = 'collected_automation_policy_v1';
const LOCK = 'collected_automation_lease_v1';
const DAY = 86400000;
export const LEASE_MS = 10 * 60000;
export const AUTOMATION_MANIFEST_SHA = DEFAULT_MANIFEST_SHA;
type Policy = { enabled: boolean; approvedBy: string; approvedAt: string; manifestSha256: string;
    scope: 'stage_only'; authorizedSource: true; maxPerDay: number; dailyByteBudget: number; minimumFreeBytes: number };

export async function readAutomationPolicy(): Promise<Policy | null> {
    const row = await prisma.systemSetting.findUnique({ where: { key: KEY } });
    if (!row) return null;
    try {
        const policy = JSON.parse(row.value);
        if (typeof policy.enabled !== 'boolean' || policy.manifestSha256 !== (await loadCatalog()).fingerprint || policy.scope !== 'stage_only' || policy.authorizedSource !== true ||
            typeof policy.approvedBy !== 'string' || !Number.isInteger(policy.maxPerDay) || policy.maxPerDay < 1 || policy.maxPerDay > 25 ||
            policy.dailyByteBudget !== 6 * 1024 ** 3 || policy.minimumFreeBytes !== 10 * 1024 ** 3) return null;
        return policy;
    } catch { return null; }
}

export async function configureAutomation(approver: string, enabled: unknown, authorizedSource: unknown, maxPerDay: unknown) {
    const owner = await prisma.user.findUnique({ where: { id: approver }, select: { role: true } });
    if (owner?.role !== 'ADMIN') throw new CollectedError(403, 'Administrator required');
    if (typeof enabled !== 'boolean') throw new CollectedError(400, 'Enable or disable the policy explicitly');
    if (enabled && (authorizedSource !== true || !Number.isInteger(maxPerDay) || Number(maxPerDay) < 1 || Number(maxPerDay) > 25)) {
        throw new CollectedError(400, 'Confirm authorized sources and choose 1â€“3 volumes per day');
    }
    const catalog = await loadCatalog();
    if (enabled) for (const run of catalog.runs) await verifyOriginals(run);
    const policy: Policy = { enabled, approvedBy: approver, approvedAt: new Date().toISOString(), manifestSha256: catalog.fingerprint,
        scope: 'stage_only', authorizedSource: true, maxPerDay: enabled ? Number(maxPerDay) : 1,
        dailyByteBudget: 6 * 1024 ** 3, minimumFreeBytes: 10 * 1024 ** 3 };
    await prisma.$transaction([
        prisma.systemSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify(policy) }, update: { value: JSON.stringify(policy) } }),
        prisma.auditLog.create({ data: { userId: approver, action: enabled ? 'COLLECTED_AUTOMATION_ENABLED' : 'COLLECTED_AUTOMATION_PAUSED',
            details: JSON.stringify({ manifestSha256: policy.manifestSha256, scope: policy.scope, maxPerDay: policy.maxPerDay, originals: 'retain' }) } }),
    ]);
    return policy;
}

async function verifyOriginals(registry: ReviewedRun) {
    const series = await prisma.series.findMany({ where: { cvId: Number(registry.parentId) }, select: { id: true, folderPath: true } });
    const required = new Map(Object.values(registry.editions).flatMap(t => t.numbers.map((number, i) => [number, t.issues[i]] as const)));
    const issues = await prisma.issue.findMany({ where: { seriesId: { in: series.map(s => s.id) }, filePath: { not: null } },
        select: { seriesId: true, cvId: true, number: true, filePath: true } });
    const observed = new Map<string, string>();
    for (const issue of issues) {
        const number = issue.number.replace(/^0+(?=\d)/, '');
        const expected = required.get(number);
        if (!expected) continue;
        const folder = series.find(s => s.id === issue.seriesId)?.folderPath;
        if (!issue.filePath || !folder || observed.has(number) || (issue.cvId && String(issue.cvId) !== expected)) throw new CollectedError(409, 'Original issue bindings need review');
        await verifyOriginal(issue.filePath, folder, expected, number);
        observed.set(number, issue.filePath);
    }
    if (required.size < registry.requiredMainNumbers.length || registry.requiredMainNumbers.some(n => !required.has(n)) || [...required.keys()].some(number => !observed.has(number))) throw new CollectedError(409, 'The completed main-run holdings no longer match the reviewed plan');
}

async function currentGrant(policy: Policy) {
    const latest = await readAutomationPolicy();
    const owner = await prisma.user.findUnique({ where: { id: policy.approvedBy }, select: { role: true } });
    if (!latest?.enabled || JSON.stringify(latest) !== JSON.stringify(policy) || owner?.role !== 'ADMIN') throw new CollectedError(409, 'Automation authorization changed; no new submission');
}

// Why the scheduler did or did not choose among several releases; shown in the monitor.

async function recordReview(itemId: string, decision: 'chosen' | 'review', reason: string, count: number) {
    const key = REVIEW_KEY_PREFIX + itemId, value = JSON.stringify({ decision, reason, count, observedAt: new Date().toISOString() });
    await prisma.systemSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

async function status(message: string) {
    const value = JSON.stringify({ observedAt: new Date().toISOString(), message });
    await prisma.systemSetting.upsert({ where: { key: 'collected_automation_status_v1' }, create: { key: 'collected_automation_status_v1', value }, update: { value } });
    return message;
}

// Uses an explicit saved administrator grant, not an impersonated session or member API key.
// One durable intent per catalog product/revision; uncertain submissions are only reconciled.
export async function runCollectedAutomation() {
    if (process.env.OMNIBUS_COLLECTED_AUTOMATION !== 'on' || process.env.OMNIBUS_COLLECTED_ACQUISITIONS !== 'on') return 'Automation disabled';
    const policy = await readAutomationPolicy();
    // Publication has its own switch and saved toggle; it may run while acquisition is paused.
    const publishing = await publicationActive();
    if (!policy?.enabled && !publishing) return 'No enabled reviewed policy';
    if (policy?.enabled) await currentGrant(policy);
    const empty = await prisma.systemSetting.upsert({ where: { key: LOCK }, create: { key: LOCK, value: '' }, update: {} });
    let prior: { expires?: number } = {};
    try { prior = JSON.parse(empty.value || '{}'); } catch { return status('Invalid lease; operator review required'); }
    if ((prior.expires || 0) > Date.now()) return 'Another collected run is active';
    const token = crypto.randomUUID();
    let lease = JSON.stringify({ token, expires: Date.now() + LEASE_MS });
    const acquired = await prisma.systemSetting.updateMany({ where: { key: LOCK, value: empty.value }, data: { value: lease } });
    if (acquired.count !== 1) return 'Another collected run acquired the lease';
    // Long copy/verify steps renew the lease (compare-and-swap); a lost lease aborts the work.
    const renew = async () => {
        const next = JSON.stringify({ token, expires: Date.now() + LEASE_MS });
        const renewed = await prisma.systemSetting.updateMany({ where: { key: LOCK, value: lease }, data: { value: next } });
        if (renewed.count !== 1) throw new CollectedError(409, 'Collected lease lost');
        lease = next;
    };
    try {
        return policy?.enabled ? await acquire(policy, renew) : 'No enabled reviewed policy';
    } finally {
        // One bounded publication pass after the acquisition work, inside the same lease.
        if (publishing) await runPublicationTick(renew).catch(() => 'Publication check stopped on an unexpected failure');
        await prisma.systemSetting.updateMany({ where: { key: LOCK, value: lease }, data: { value: '' } });
    }
}

async function acquire(policy: Policy, renew: () => Promise<void>) {
    try {
        const active = await prisma.collectedAcquisition.findMany({ where: { state: { in: ['SUBMITTING', 'DOWNLOADING', 'STAGED'] } }, orderBy: { createdAt: 'asc' } });
        if (active.length) {
            const row = active[0];
            if (!isAutomationKey(row.idempotencyKey)) return status('An existing staged transfer needs reconciliation before automation');
            const updated = row.state === 'STAGED' ? row : await reconcile(row);
            if (updated.state === 'STAGED') {
                await renew(); // never inside the try: a lost lease must not mark the artifact failed
                try { await validateIntent(updated); }
                catch (error) {
                    if (!(error instanceof CollectedError) || error.status !== 409) throw error;
                    await prisma.collectedAcquisition.updateMany({ where: { id: updated.id, state: 'STAGED', updatedAt: updated.updatedAt },
                        data: { state: 'FAILED', receiptJson: JSON.stringify({ pages: 0, archiveIntegrity: false, pagesDecoded: false,
                            identityVerified: false, coverageVerified: false, requiresContentReview: true, validationError: error.message,
                            retirement: 'disabled', publication: 'not_requested' }) } });
                    return status('Archive validation failed; artifact retained for review without automatic retry');
                }
                return status('Downloaded archive checked; content/identity review remains required');
            }
            return status('Existing transfer observed; no additional submission');
        }
        if (process.env.OMNIBUS_COLLECTED_TRANSFERS !== 'on') return status('Transfers disabled; existing originals retained');
        const midnight = new Date(); midnight.setUTCHours(0, 0, 0, 0);
        const daily = await prisma.collectedAcquisition.findMany({ where: { approvedAt: { gte: midnight } } });
        const usedBytes = daily.reduce((n, row) => n + Number(JSON.parse(row.selectionJson || '{}').size || policy.dailyByteBudget), 0);
        if (daily.length >= policy.maxPerDay || usedBytes >= policy.dailyByteBudget) return status('Daily acquisition limit reached');
        const catalog = await loadCatalog();
        for (const [key, target] of Object.entries(catalog.editions)) {
            let row = await createIntent(policy.approvedBy, automationKey(target), key);
            if (!['REVIEW', 'SELECTED'].includes(row.state)) continue;
            if (row.state === 'SELECTED' && JSON.parse(row.selectionJson!).expiresAt <= Date.now()) row = await changeSelection(row);
            if (row.state === 'REVIEW') {
                const searchKey = 'collected_automation_search_' + target.itemId;
                const searched = await prisma.systemSetting.findUnique({ where: { key: searchKey } });
                if (searched && Date.now() - Number(searched.value) < DAY) continue;
                const attempted = String(Date.now());
                await prisma.systemSetting.upsert({ where: { key: searchKey }, create: { key: searchKey, value: attempted }, update: { value: attempted } });
                row = await discover(row);
                const candidates = JSON.parse(row.candidatesJson) as { id: string; title: string; size: number }[];
                const unique = new Map(candidates.map(c => [c.title.trim().toLowerCase() + ':' + c.size, c]));
                if (!unique.size) return status(`Volume ${target.number}: no matching release; retry after one day`);
                let chosen = [...unique.values()][0];
                if (unique.size > 1) {
                    // Several screened releases: choose only between copies of the same product.
                    const decision = chooseRelease(target, [...unique.values()]);
                    await recordReview(target.itemId, decision.choice ? 'chosen' : 'review', decision.reason, decision.count);
                    if (!decision.choice) return status(`Volume ${target.number}: multiple releases need review`);
                    chosen = decision.choice;
                    await prisma.auditLog.create({ data: { userId: policy.approvedBy, action: 'COLLECTED_AUTOMATION_RELEASE_CHOSEN',
                        details: JSON.stringify({ itemId: target.itemId, revision: target.revision, title: chosen.title, size: chosen.size, reason: decision.reason, candidates: decision.count }) } });
                }
                row = await selectCandidate(row, chosen.id);
            }
            const run = catalog.runs.find(r => r.parentId === target.parentId);
            if (!run) throw new CollectedError(409, "Reviewed run is unavailable");
            await verifyOriginals(run);
            const selection = JSON.parse(row.selectionJson!);
            if (usedBytes + selection.size > policy.dailyByteBudget) return status('Selected archive exceeds remaining daily byte budget');
            const space = await fs.statfs(process.env.OMNIBUS_COLLECTED_STAGE_ROOT || '');
            if (Number(space.bavail) * Number(space.bsize) < policy.minimumFreeBytes + 3 * selection.size) return status('Insufficient staging disk reserve');
            await currentGrant(policy);
            await submit(row, 'policy:' + policy.approvedBy, true);
            return status(`Volume ${target.number}: submitted once to isolated staging; originals retained`);
        }
        return status('Reviewed editions are acquired, held, or waiting for their next search window');
    } catch (error) {
        return status(error instanceof CollectedError ? error.message : 'Automation check stopped on an unexpected operation failure; inspect the intent');
    }
}
