import type { ReviewedRun } from './catalogs';
import { acquisitionHoldWords, publicationWords, type PublicationSummary } from './publication-labels';
import { REVIEW_REASON_WORDS, type ReviewReason } from './release-choice';

type Row = { id: string; state: string; targetJson: string; candidatesJson: string; selectionJson: string | null;
    receiptJson: string | null; approvedAt: Date | null; createdAt: Date; updatedAt: Date };
type Policy = { enabled: boolean; maxPerDay: number; dailyByteBudget: number; minimumFreeBytes: number } | null;
export const STAGE_LABELS = { WAITING: 'Waiting for search', NO_RELEASE: 'Waiting for a release', REVIEW: 'Release review', SELECTED: 'Selected',
    SUBMITTING: 'Confirming submission', DOWNLOADING: 'Downloading', STAGED: 'Checking archive',
    VALIDATED: 'Archive checked', HELD: 'Content review', FAILED: 'Needs attention', UNKNOWN: 'Unknown state' } as const;
export type Stage = keyof typeof STAGE_LABELS;
const parse = (value: string | null) => { try { return JSON.parse(value || '{}'); } catch { return {}; } };
const text = (value: unknown, fallback = '') => typeof value === 'string' ? value.slice(0, 400) : fallback;
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
type Extras = { publications: Map<string, PublicationSummary>; publicationOn: boolean; reviews: Record<string, { decision?: unknown; reason?: unknown }> };
function reviewWords(review: { decision?: unknown; reason?: unknown } | undefined) {
    if (!review || typeof review.reason !== 'string') return null;
    if (review.decision === 'chosen') return 'Chose one of several matching releases: ' + review.reason.replace(/[^a-z0-9 ,]/gi, '').slice(0, 120);
    return Object.hasOwn(REVIEW_REASON_WORDS, review.reason) ? REVIEW_REASON_WORDS[review.reason as ReviewReason] : null;
}
function product(row: Row, extras: Extras) {
    const target = parse(row.targetJson), receipt = parse(row.receiptJson), selection = parse(row.selectionJson);
    const candidates = parse(row.candidatesJson);
    const state: Stage = row.state === 'REVIEW' && (!Array.isArray(candidates) || !candidates.length) ? 'NO_RELEASE' : Object.hasOwn(STAGE_LABELS, row.state) ? row.state as Stage : 'UNKNOWN';
    return { id: row.id, title: text(target.title, 'Unidentified edition'), itemId: text(target.itemId), parentId: text(target.parentId),
        revision: positive(target.revision), state, number: text(target.number),
        numbers: Array.isArray(target.numbers) ? target.numbers.filter((n: unknown) => typeof n === 'string').slice(0, 200) as string[] : [],
        candidateCount: Array.isArray(candidates) ? candidates.length : 0,
        selectedRelease: text(selection.title) || null, indexedBytes: positive(selection.size),
        archiveChecked: receipt.archiveIntegrity === true && receipt.pagesDecoded === true,
        pages: positive(receipt.pages), identityVerified: receipt.identityVerified === true, coverageVerified: receipt.coverageVerified === true,
        updatedAt: row.updatedAt.toISOString(), approvedAt: row.approvedAt?.toISOString() || null,
        heldReason: row.state === 'HELD' ? acquisitionHoldWords(receipt) : null,
        reviewReason: row.state === 'REVIEW' ? reviewWords(extras.reviews[text(target.itemId)]) : null,
        publication: publicationWords({ intentState: row.state, summary: extras.publications.get(row.id) || null, switchOn: extras.publicationOn }),
        published: ['PUBLISHED', 'ADOPTED_UNVERIFIED'].includes(extras.publications.get(row.id)?.state || '') };
}

// Only explicit fields leave the server. Never serialize download URLs, keys, paths,
// approval actors, raw receipts or raw exception messages into the monitoring page.
export function buildDashboard(input: { runs: ReviewedRun[]; rows: Row[]; policy: Policy;
    workerEnabled: boolean; transfersEnabled: boolean; quietSeries: number | null;
    lastCheck: { observedAt?: string; message?: string } | null;
    activity: { id: string; status: string; message: string | null; createdAt: Date; durationMs: number | null }[];
    now?: Date; publications?: (PublicationSummary & { acquisitionId: string | null })[];
    publicationMode?: 'manual_review_required' | 'paused' | 'automatic';
    publicationCheck?: { observedAt?: string; message?: string } | null;
    reviews?: Record<string, { decision?: unknown; reason?: unknown }> }) {
    const now = input.now || new Date(), midnight = new Date(now); midnight.setUTCHours(0, 0, 0, 0);
    const rows = [...input.rows].sort((a,b) => b.createdAt.getTime() - a.createdAt.getTime());
    const mode = input.publicationMode || 'manual_review_required';
    const extras: Extras = { publicationOn: mode !== 'manual_review_required', reviews: input.reviews || {},
        publications: new Map((input.publications || []).filter(p => p.acquisitionId).map(p => [p.acquisitionId!, p])) };
    const observed = rows.map(row => product(row, extras)), matched = new Set<string>();
    const runs = input.runs.map(run => ({ id: run.id, title: run.title, issues: run.requiredMainNumbers.length,
        editions: Object.entries(run.editions).map(([key, target]) => {
            const row = observed.find(r => r.itemId === target.itemId && r.parentId === target.parentId && r.revision === target.revision);
            // Retain all observations separately in the activity list; the catalog shows
            // the latest intent for this exact product revision, never a title match.
            if (row) matched.add(row.id);
            return { key, ...(row || { id: null, title: target.title, itemId: target.itemId, parentId: target.parentId,
                revision: target.revision, state: 'WAITING' as Stage, number: target.number, numbers: target.numbers,
                candidateCount: 0, selectedRelease: null, indexedBytes: null, archiveChecked: false, pages: null,
                identityVerified: false, coverageVerified: false, updatedAt: null, approvedAt: null,
                heldReason: null, reviewReason: null, publication: null, published: false }) };
        }) }));
    const today = observed.filter(r => r.approvedAt && new Date(r.approvedAt) >= midnight);
    const catalogProducts = runs.flatMap(r => r.editions);
    return { observedAt: now.toISOString(), runs, otherEditions: observed.filter(r => !matched.has(r.id)),
        totals: { catalog: catalogProducts.length, issues: input.runs.reduce((n,r) => n + r.requiredMainNumbers.length, 0),
            archiveChecked: observed.filter(r => r.archiveChecked).length,
            review: observed.filter(r => ['REVIEW', 'SELECTED', 'HELD', 'VALIDATED', 'FAILED', 'UNKNOWN'].includes(r.state)).length,
            active: observed.filter(r => ['SUBMITTING', 'DOWNLOADING', 'STAGED'].includes(r.state)).length,
            today: today.length, todayIndexedBytes: today.reduce((n,r) => n + (r.indexedBytes ?? input.policy?.dailyByteBudget ?? 6 * 1024 ** 3),0),
            waiting: catalogProducts.filter(r => ['WAITING','NO_RELEASE'].includes(r.state)).length,
            published: observed.filter(r => r.published).length },
        automation: { enabled: input.policy?.enabled === true, policyValid: input.policy !== null,
            maxPerDay: input.policy?.maxPerDay ?? null, dailyByteBudget: input.policy?.dailyByteBudget ?? 6 * 1024 ** 3,
            minimumFreeBytes: input.policy?.minimumFreeBytes ?? 10 * 1024 ** 3,
            workerEnabled: input.workerEnabled, transfersEnabled: input.transfersEnabled, configuredIntervalSeconds: 120,
            lastCheckAt: typeof input.lastCheck?.observedAt === 'string' && Number.isFinite(Date.parse(input.lastCheck.observedAt)) ? new Date(input.lastCheck.observedAt).toISOString() : null,
            lastMessage: safeMessage(text(input.lastCheck?.message)) },
        quietSeries: input.quietSeries, publication: mode, retirement: 'disabled' as const,
        publicationCheck: { lastCheckAt: typeof input.publicationCheck?.observedAt === 'string' && Number.isFinite(Date.parse(input.publicationCheck.observedAt)) ? new Date(input.publicationCheck.observedAt).toISOString() : null,
            message: publicationMessage(text(input.publicationCheck?.message)) },
        activity: input.activity.map(e => ({ id: e.id, status: e.status === 'SUCCESS' ? 'SUCCESS' : 'ATTENTION',
            message: safeMessage(e.message || ''), at: e.createdAt.toISOString(), durationMs: e.durationMs })) };
}

export function safeMessage(message: string) {
    if (/^Volume \d{1,3}: (submitted once to isolated staging; originals retained|multiple releases need review|no matching release; retry after one day)$/.test(message)) return message;
    const allowed = ['Daily acquisition limit reached', 'No enabled reviewed policy', 'Automation disabled',
        'Downloaded archive checked; content/identity review remains required', 'Existing transfer observed; no additional submission',
        'Reviewed editions are acquired, held, or waiting for their next search window',
        'Selected archive exceeds remaining daily byte budget', 'Insufficient staging disk reserve',
        'Archive validation failed; artifact retained for review without automatic retry',
        'Transfers disabled; existing originals retained'];
    return allowed.includes(message) ? message : 'Check recorded; inspect edition states for details';
}
const PUBLICATION_STEP = /^Volume \d{1,12}: publication (planned|ledgered|copied|index_requested|indexed|metadata_applied|published|adopted_unverified|changed concurrently|waiting \([a-z_]{1,40}\)|held \([a-z_]{1,40}\))$/;
export function publicationMessage(message: string) {
    if (!message) return null;
    if (PUBLICATION_STEP.test(message)) return message;
    const allowed = ['Publication paused', 'Nothing to publish', 'Published files are waiting for Komga', 'Publication folders are not configured or not available'];
    return allowed.includes(message) ? message : 'Publication check recorded';
}
export type DashboardSnapshot = ReturnType<typeof buildDashboard>;
