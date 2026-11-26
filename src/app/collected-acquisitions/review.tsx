'use client';

import { useEffect, useState } from 'react';
import { acquisitionHoldWords, publicationWords, type PublicationSummary } from '@/lib/collected/publication-labels';

type Candidate = { id: string; title: string; size: number };
type Intent = { id: string; state: string; target: { title: string; source: string; numbers: string[] };
    candidates: Candidate[]; selection: Candidate | null;
    receipt: { pages: number; sha256: string; identityVerified: boolean; validationError?: string; metadata?: unknown } | null;
    publicationState?: PublicationSummary | null };

export default function Review({ admin, canRequest, publication = false }: { admin: boolean; canRequest: boolean; publication?: boolean }) {
    const [items, setItems] = useState<Intent[]>([]);
    const [pilot, setPilot] = useState('absolute-batman-the-zoo');
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [authorized, setAuthorized] = useState<Record<string, boolean>>({});
    const [focused, setFocused] = useState(false);
    const [notes, setNotes] = useState<Record<string, string>>({});
    const read = async () => {
        const id = new URLSearchParams(window.location.search).get('id');
        setFocused(Boolean(id));
        const response = await fetch('/api/collected-acquisitions' + (id ? `?id=${encodeURIComponent(id)}` : ''));
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not load requests');
        setItems(id ? [result] : result);
    };
    useEffect(() => { read().catch(error => setMessage(error.message)); }, []);
    async function action(body: Record<string, unknown>) {
        const response = await fetch('/api/collected-acquisitions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Request failed');
        return result as Intent;
    }
    async function run(work: () => Promise<unknown>) {
        setBusy(true); setMessage('');
        try { await work(); await read(); }
        catch (error) { setMessage(error instanceof Error ? error.message : 'Request failed'); await read().catch(() => {}); }
        finally { setBusy(false); }
    }
    const button = 'rounded bg-indigo-600 px-4 py-2 text-white disabled:opacity-50';
    return <main className="mx-auto max-w-3xl space-y-6 p-6">
        <h1 className="text-3xl font-bold">Find collected editions</h1>
        <a className="inline-block text-indigo-400 underline" href="/collected-monitor">Observe the edition transition</a>
        {focused && <a className="ml-4 inline-block underline" href="/collected-acquisitions">All acquisition requests</a>}
        <p>Find a publisher’s collected volume to add alongside your individual issues. Downloads require administrator approval. Your original issues and reading history stay in place.</p>
        {canRequest && !focused && <form className="flex flex-wrap gap-3" onSubmit={event => { event.preventDefault(); void run(async () => {
            const created = await action({ operation: 'create', pilotId: pilot, idempotencyKey: `pilot-${pilot}-v1` });
            if (created.state === 'REVIEW') await action({ operation: 'search', id: created.id });
        }); }}>
            <label>Collection <select className="rounded border bg-background p-2" value={pilot} onChange={event => setPilot(event.target.value)}>
                <option value="absolute-batman-the-zoo">Absolute Batman: The Zoo</option>
                <option value="nightwing-leaping-into-the-light">Nightwing: Leaping into the Light</option>
                <option value="invincible-family-matters-original">Invincible: Family Matters (original)</option>
            </select></label>
            <button className={button} disabled={busy}>Find available editions</button>
        </form>}
        <p role="status" aria-live="polite">{busy ? 'Working…' : message}</p>
        {items.map(item => <article id={item.id} key={item.id} className="scroll-mt-24 space-y-3 rounded-xl border p-5">
            <h2 className="text-xl font-semibold">{item.target.title}</h2>
            <p>Collects issues {item.target.numbers.join(', ')} · <a className="underline" href={item.target.source} target="_blank" rel="noreferrer">Publisher contents</a></p>
            <p>{({ REVIEW: 'Choose a release', SELECTED: 'Awaiting administrator approval', SUBMITTING: 'Submission needs reconciliation', DOWNLOADING: 'Downloading to the review area', STAGED: 'Downloaded; ready for archive checks', VALIDATED: 'Archive checks passed; story contents still need review', HELD: 'Archive readable; edition identity needs review', FAILED: 'Download or archive validation failed' } as Record<string, string>)[item.state] || item.state}</p>
            {item.state === 'REVIEW' && <>
                {!item.candidates.length && <p>No matching releases in this search. An unsuccessful search does not mean the volume is unavailable everywhere.</p>}
                <ul className="space-y-3">{item.candidates.map(candidate => <li key={candidate.id} className="space-y-2">
                    <p>{candidate.title} · {(candidate.size / 1024 ** 2).toFixed(0)} MiB</p>
                    <button className={button} disabled={busy || !canRequest} onClick={() => void run(() => action({ operation: 'select', id: item.id, candidateId: candidate.id }))}>Choose this release</button>
                </li>)}</ul>
                <button className={button} disabled={busy || !canRequest} onClick={() => void run(() => action({ operation: 'search', id: item.id }))}>Search again</button>
            </>}
            {item.selection && <p>Selected: {item.selection.title}</p>}
            {item.state === 'SELECTED' && canRequest && <button className={button} disabled={busy} onClick={() => void run(() => action({ operation: 'changeSelection', id: item.id }))}>Change release</button>}
            {item.state === 'SELECTED' && admin && <div className="space-y-3">
                <label className="block"><input type="checkbox" checked={authorized[item.id] || false} onChange={event => setAuthorized({ ...authorized, [item.id]: event.target.checked })} /> I confirm this source is authorized for this acquisition.</label>
                <button className={button} disabled={busy || !authorized[item.id]} onClick={() => void run(() => action({ operation: 'submit', id: item.id, authorizedSource: true }))}>Approve staged download</button>
            </div>}
            {admin && ['SUBMITTING', 'DOWNLOADING'].includes(item.state) && <button className={button} disabled={busy} onClick={() => void run(() => action({ operation: 'reconcile', id: item.id }))}>Check download</button>}
            {admin && item.state === 'STAGED' && <button className={button} disabled={busy} onClick={() => void run(() => action({ operation: 'validate', id: item.id }))}>Check archive and pages</button>}
            {admin && item.state === 'FAILED' && item.receipt?.validationError && <>
                <p>Archive check: {item.receipt.validationError}</p>
                <button className={button} disabled={busy} onClick={() => void run(() => action({ operation: 'validate', id: item.id }))}>Retry archive checks</button>
            </>}
            {item.state === 'HELD' && item.receipt && !item.receipt.identityVerified && <p>Held because {acquisitionHoldWords(item.receipt)}.</p>}
            {publication && (() => { const words = publicationWords({ intentState: item.state, summary: item.publicationState || null, switchOn: true }); return words && <p>Publication: {words}</p>; })()}
            {publication && admin && item.state === 'HELD' && item.receipt && !item.receipt.identityVerified && !item.publicationState && <div className="space-y-3">
                <p>Check the cover and the collected stories yourself. Approving lets Avrana publish this exact file. It does not mark issue coverage as verified.</p>
                <label className="block">Approval note <input className="w-full rounded border bg-background p-2" maxLength={280} value={notes[item.id] || ''}
                    onChange={event => setNotes({ ...notes, [item.id]: event.target.value })} placeholder="What you checked" /></label>
                <button className={button} disabled={busy || (notes[item.id] || '').trim().length < 3}
                    onClick={() => void run(() => action({ operation: 'approveIdentity', id: item.id, note: notes[item.id] }))}>Approve identity</button>
            </div>}
            {item.receipt && <p>{item.receipt.pages} pages decoded. Edition identity {item.receipt.identityVerified ? 'matches the collected catalog item' : 'needs review'}. This does not yet establish complete issue coverage.</p>}
        </article>)}
    </main>;
}
