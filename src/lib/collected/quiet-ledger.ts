import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// Quiet-arrivals ledger shared with Core and legacy Home. Reconciliation imports registered here
// stay out of "New to Avrana". This module fails closed: a malformed, oversized or unreadable
// ledger is never rewritten, and the caller must not expose an archive under its final name.
export const LEDGER_MAX_BYTES = 1024 ** 2;
export const LEDGER_MAX_RECORDS = 1000;
export type LedgerReason = 'ledger_unconfigured' | 'ledger_missing' | 'ledger_malformed' | 'ledger_unwritable' | 'ledger_busy' | 'ledger_full' | 'ledger_conflict';
export class LedgerWait extends Error {
    constructor(public reason: LedgerReason) { super(reason); }
}
type LedgerRecord = Record<string, unknown> & { receipt_id: string; reason: 'edition_reconciliation'; series_id?: string; series_path?: string };
type LedgerDoc = Record<string, unknown> & { version: 1; records: LedgerRecord[] };

export function ledgerFile(): string | null {
    const explicit = process.env.OMNIBUS_COLLECTED_QUIET_LEDGER_FILE;
    if (explicit) return path.isAbsolute(explicit) ? explicit : null;
    const catalog = process.env.OMNIBUS_COLLECTED_CATALOG_FILE;
    return catalog && path.isAbsolute(catalog) ? path.join(path.dirname(catalog), 'quiet.json') : null;
}

export function validLedger(doc: unknown): doc is LedgerDoc {
    const value = doc as LedgerDoc;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !Array.isArray(value.records) || value.records.length > LEDGER_MAX_RECORDS) return false;
    return value.records.every(r => r && typeof r === 'object' && !Array.isArray(r) && r.reason === 'edition_reconciliation' &&
        typeof r.receipt_id === 'string' && r.receipt_id.length > 0 && r.receipt_id.length <= 200 &&
        (r.series_id === undefined || (typeof r.series_id === 'string' && r.series_id.length > 0)) &&
        (r.series_path === undefined || (typeof r.series_path === 'string' && r.series_path.startsWith('/'))) &&
        (r.series_id !== undefined || r.series_path !== undefined));
}

async function read(file: string): Promise<{ doc: LedgerDoc; mode: number }> {
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { throw new LedgerWait((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ledger_missing' : 'ledger_malformed'); }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > LEDGER_MAX_BYTES) throw new LedgerWait('ledger_malformed');
    let text: string;
    try { text = await fs.readFile(file, 'utf8'); } catch { throw new LedgerWait('ledger_malformed'); }
    if (Buffer.byteLength(text) > LEDGER_MAX_BYTES) throw new LedgerWait('ledger_malformed');
    let doc: unknown;
    try { doc = JSON.parse(text); } catch { throw new LedgerWait('ledger_malformed'); }
    if (!validLedger(doc)) throw new LedgerWait('ledger_malformed');
    return { doc, mode: stat.mode & 0o777 };
}

function configured(): string {
    const file = ledgerFile();
    if (!file) throw new LedgerWait('ledger_unconfigured');
    return file;
}

/** Read and validate; returns the receipt id registered for this series path, if any. */
export async function registeredReceipt(seriesPath: string): Promise<string | null> {
    const { doc } = await read(configured());
    return doc.records.find(r => r.series_path === seriesPath)?.receipt_id ?? null;
}

async function syncDirectory(dir: string) {
    if (process.platform === 'win32') return;
    const handle = await fs.open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
}

// Lock file + temp file + fsync + rename. Existing records and unknown fields are preserved.
async function mutate(change: (doc: LedgerDoc) => boolean) {
    const file = configured();
    await read(file); // fail closed before taking the lock
    const lock = file + '.lock';
    let lockHandle;
    try { lockHandle = await fs.open(lock, 'wx', 0o600); }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code || '';
        if (code === 'EEXIST') throw new LedgerWait('ledger_busy');
        throw new LedgerWait('ledger_unwritable');
    }
    try {
        await lockHandle.close();
        const { doc, mode } = await read(file);
        if (!change(doc)) return;
        if (doc.records.length > LEDGER_MAX_RECORDS) throw new LedgerWait('ledger_full');
        const text = JSON.stringify(doc, null, 2) + '\n';
        if (Buffer.byteLength(text) > LEDGER_MAX_BYTES) throw new LedgerWait('ledger_full');
        const temp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
        let handle;
        try { handle = await fs.open(temp, 'wx', mode || 0o644); }
        catch { throw new LedgerWait('ledger_unwritable'); }
        try { await handle.writeFile(text, 'utf8'); await handle.sync(); }
        finally { await handle.close(); }
        try { await fs.rename(temp, file); }
        catch { throw new LedgerWait('ledger_unwritable'); }
        await syncDirectory(path.dirname(file)).catch(() => undefined);
    } finally {
        await fs.unlink(lock).catch(() => undefined);
    }
}

/** Ensure a record exists for the Komga series path. Reuses an existing record for the same path. */
export async function ensureRegistered(seriesPath: string, receiptId: string): Promise<string> {
    if (!seriesPath.startsWith('/')) throw new LedgerWait('ledger_conflict');
    const existing = await registeredReceipt(seriesPath);
    if (existing) return existing;
    let used = receiptId;
    await mutate(doc => {
        const found = doc.records.find(r => r.series_path === seriesPath);
        if (found) { used = found.receipt_id; return false; }
        doc.records.push({ series_path: seriesPath, receipt_id: receiptId, reason: 'edition_reconciliation' });
        return true;
    });
    return used;
}

/** Bind the Komga series id onto the record registered for this path (once observed). */
export async function bindSeriesId(seriesPath: string, seriesId: string): Promise<void> {
    const { doc } = await read(configured());
    const record = doc.records.find(r => r.series_path === seriesPath);
    if (!record) throw new LedgerWait('ledger_missing');
    if (record.series_id === seriesId) return;
    if (record.series_id !== undefined) throw new LedgerWait('ledger_conflict');
    await mutate(next => {
        const target = next.records.find(r => r.series_path === seriesPath);
        if (!target) throw new LedgerWait('ledger_missing');
        if (target.series_id === seriesId) return false;
        if (target.series_id !== undefined) throw new LedgerWait('ledger_conflict');
        target.series_id = seriesId;
        return true;
    });
}
