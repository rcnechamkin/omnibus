// Plain-word publication status shared by the monitor and the review page. Browser-safe: no
// paths, ids, hashes or raw errors. Only known reason codes are translated; anything else is
// reported generically.
export type PublicationSummary = { state: string; waitReason: string | null; holdReason: string | null; adoption: string | null; approvedAt: string | null };

const WAIT: Record<string, string> = {
    komga_unconfigured: 'Komga is not connected yet', komga_key_unreadable: 'the Komga key file cannot be read',
    komga_unreachable: 'Komga did not respond', komga_rejected: 'Komga refused the request',
    ledger_unconfigured: 'the quiet arrivals list is not configured', ledger_missing: 'the quiet arrivals list was not found',
    ledger_malformed: 'the quiet arrivals list needs repair', ledger_unwritable: 'the quiet arrivals list is read-only',
    ledger_busy: 'the quiet arrivals list is locked', ledger_full: 'the quiet arrivals list is full',
    ledger_conflict: 'the quiet arrivals list has a different entry', low_space: 'not enough free space',
    destination_unmapped: 'no library folder is set for this series', source_unavailable: 'the downloaded file is unavailable',
    destination_unwritable: 'the series folder is read-only', publish_unconfigured: 'the library folders are not configured',
    copy_in_progress: 'a copy is still in progress',
};
const HOLD: Record<string, string> = {
    destination_conflict: 'a different file already uses this name', destination_unowned: 'the series folder is not managed by Avrana',
    partial_retained: 'an interrupted copy needs a look', source_changed: 'the downloaded file changed after its checks',
    marker_malformed: 'the folder ownership note needs repair', plan_changed: 'the publication plan changed',
    link_unsupported: 'the library disk cannot finish the copy safely', path_refused: 'the folder path is not allowed',
    approval_stale: 'the identity approval no longer matches the file', komga_ambiguous: 'Komga shows more than one match',
};

export function holdReasonWords(code: string | null | undefined) { return (code && HOLD[code]) || 'needs a person to look'; }
export function waitReasonWords(code: string | null | undefined) { return (code && WAIT[code]) || 'a condition outside Omnibus'; }

/** Acquisition-side hold explained from the archive receipt (there is no hold-reason column). */
export function acquisitionHoldWords(receipt: { identityVerified?: unknown; metadata?: unknown } | null): string {
    const meta = receipt && receipt.metadata && typeof receipt.metadata === 'object' ? receipt.metadata as { web?: unknown; number?: unknown; language?: unknown } : null;
    if (!meta || (meta.web === undefined && meta.number === undefined)) return 'the archive has no edition details inside';
    if (typeof meta.language === 'string' && meta.language && meta.language.toLowerCase() !== 'en') return 'the archive says it is not in English';
    return 'the edition details inside the archive do not match this volume';
}

export function publicationWords(input: { intentState: string; summary: PublicationSummary | null; switchOn: boolean }): string | null {
    const { intentState, summary } = input;
    if (!input.switchOn) return null;
    if (!summary) {
        if (intentState === 'HELD') return 'Waiting for a review';
        if (intentState === 'VALIDATED') return 'Ready to publish';
        return null;
    }
    switch (summary.state) {
        case 'PLANNED': return 'Waiting to publish';
        case 'LEDGERED': return 'Copying';
        case 'COPIED': return 'Copied, waiting for Komga';
        case 'INDEX_REQUESTED': return 'Waiting for Komga to index';
        case 'INDEXED': case 'METADATA_APPLIED': return 'In Komga';
        case 'PUBLISHED': return summary.adoption ? 'Published (recognized from earlier)' : 'Published';
        case 'ADOPTED_UNVERIFIED': return 'Published earlier by hand, not verified';
        case 'WAITING': return 'Waiting: ' + waitReasonWords(summary.waitReason);
        case 'HELD': return 'Held: ' + holdReasonWords(summary.holdReason);
        default: return 'Unknown publication state';
    }
}
