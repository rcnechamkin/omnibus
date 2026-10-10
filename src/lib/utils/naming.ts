// Avrana backport: only sanitizeNamingPart from upstream's naming.ts (as of 7bd001c, v1.4.7-beta.008),
// which the series-folder security fix needs. Upstream's other helpers come with a full rebase.

/** Sanitize one metadata value before it becomes a folder or filename component. */
export function sanitizeNamingPart(value: string): string {
    const cleaned = String(value || '').replace(/[<>:"/\\|?*]/g, '').trim();
    const safe = cleaned.replace(/^\.+/, '').replace(/\.+$/, '').trim();
    return !safe && cleaned ? '_' : safe;
}
