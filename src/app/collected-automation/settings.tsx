'use client';
import { useEffect, useState } from 'react';
type State = { enabled: boolean; maxPerDay: number; run: string; editions: number; issues: number;
    lastStatus: { observedAt: string; message: string } | null; workerEnabled: boolean; transfersEnabled: boolean;
    publication?: string; publicationSwitch?: boolean };
export default function Automation() {
    const [state, setState] = useState<State | null>(null);
    const [limit, setLimit] = useState(1);
    const [authorized, setAuthorized] = useState(false);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    async function read() {
        const response = await fetch('/api/collected-automation'); const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not read automation');
        setState(data); setLimit(data.maxPerDay);
    }
    useEffect(() => { void read().catch(e => setMessage(e.message)); }, []);
    async function save(enabled: boolean) {
        setBusy(true); setMessage('');
        try {
            const response = await fetch('/api/collected-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled, maxPerDay: limit, authorizedSource: authorized }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not save automation');
            await read();
        } catch (e) { setMessage(e instanceof Error ? e.message : 'Automation update failed'); }
        finally { setBusy(false); }
    }
    async function savePublication(enabled: boolean) {
        setBusy(true); setMessage('');
        try {
            const response = await fetch('/api/collected-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'publication', enabled }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not save publishing');
            await read();
        } catch (e) { setMessage(e instanceof Error ? e.message : 'Publishing update failed'); }
        finally { setBusy(false); }
    }
    async function runNow() {
        setBusy(true); setMessage('');
        try {
            const response = await fetch('/api/collected-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: 'run' }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not queue the check');
            setMessage('Automation check queued. Refresh status to see its result.');
        } catch (e) { setMessage(e instanceof Error ? e.message : 'Could not queue the check'); }
        finally { setBusy(false); }
    }
    const button = 'rounded bg-indigo-600 px-4 py-2 text-white disabled:opacity-50';
    return <main className="mx-auto max-w-3xl space-y-5 p-6">
        <h1 className="text-3xl font-bold">Completed-series automation</h1>
        <a className="inline-block text-indigo-400 underline" href="/collected-monitor">Open the transition dashboard</a>
        <p>Find and download reviewed collected editions on a schedule, keeping your original issues and reading history.</p>
        {state && <>
            <h2 className="text-xl font-semibold">{state.run}</h2>
            <p>{state.editions} volumes cover the {state.issues}-issue main run in the reviewed catalog map. Downloaded contents still require validation.</p>
            <p>Policy: {state.enabled ? 'Enabled' : 'Disabled'} Â· Worker: {state.workerEnabled ? 'Enabled' : 'Disabled'} Â· Transfers: {state.transfersEnabled ? 'Enabled' : 'Disabled'}</p>
            <p>Downloads go to the review area. {state.publicationSwitch ? 'Retirement of originals is disabled.' : 'Publication to Komga and retirement of originals are disabled.'} Only reviewed catalog runs are eligible; ambiguous candidates stay under review.</p>
            <label className="block">Maximum new volumes per day <select className="rounded border bg-background p-2" value={limit} onChange={e => setLimit(Number(e.target.value))}>
                {[1, 3, 5, 10, 25].map(n => <option key={n} value={n}>{n}</option>)}
            </select></label>
            <p>One active transfer, a 6 GiB daily acquisition budget and a 10 GiB disk reserve. Searches retry after one day; uncertain submissions are reconciled.</p>
            <label className="block"><input type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} /> I authorize this reviewed run to use the configured acquisition sources.</label>
            <div className="flex flex-wrap gap-3"><button className={button} disabled={busy || !authorized} onClick={() => void save(true)}>Enable reviewed run</button>
                <button className={button} disabled={busy || !state.enabled} onClick={() => void save(false)}>Pause automation</button>
                <button className={button} disabled={busy || !state.enabled || !state.workerEnabled} onClick={() => void runNow()}>Run check now</button>
                <button className={button} disabled={busy} onClick={() => void read().catch(e => setMessage(e.message))}>Refresh status</button></div>
            {state.lastStatus && <p>Last check: {state.lastStatus.message}</p>}
            {state.publicationSwitch && <section className="space-y-3 rounded-xl border p-5">
                <h2 className="text-xl font-semibold">Publishing to Komga</h2>
                <p>Publishing is {state.publication === 'automatic' ? 'on' : 'paused'}. Checked volumes with matching edition details are copied into their series folder and shown in Komga quietly. Held volumes need an identity approval first. Original issues and downloads are never moved or deleted.</p>
                <div className="flex flex-wrap gap-3"><button className={button} disabled={busy || state.publication === 'automatic'} onClick={() => void savePublication(true)}>Turn on publishing</button>
                    <button className={button} disabled={busy || state.publication !== 'automatic'} onClick={() => void savePublication(false)}>Pause publishing</button></div>
            </section>}
        </>}
        <p role="status">{busy ? 'Savingâ€¦' : message}</p>
        <a className="underline" href="/collected-acquisitions">Review collected downloads</a>
    </main>;
}
