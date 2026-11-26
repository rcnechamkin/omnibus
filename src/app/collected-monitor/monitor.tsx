'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, BookOpen, Check, ChevronDown, CircleAlert, Clock3, Layers3, RefreshCw, ShieldCheck } from 'lucide-react';
import { STAGE_LABELS, type DashboardSnapshot, type Stage } from '@/lib/collected/dashboard';
import styles from './monitor.module.css';

type Edition = DashboardSnapshot['runs'][number]['editions'][number];
type Filter = 'all' | 'active' | 'review' | 'checked' | 'waiting';
const active = ['SUBMITTING', 'DOWNLOADING', 'STAGED'];
const review = ['REVIEW', 'SELECTED', 'HELD', 'VALIDATED', 'FAILED', 'UNKNOWN'];
const bytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : `${(n / 1024 ** 2).toFixed(0)} MiB`;
const time = (value: string | null) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Not observed';
function stageClass(stage: Stage) { return active.includes(stage) ? styles.active : ['FAILED','UNKNOWN'].includes(stage) ? styles.failed : review.includes(stage) ? styles.review : styles.waiting; }
function matches(e: Edition, filter: Filter, query: string) {
    return (!query || e.title.toLowerCase().includes(query.toLowerCase())) && (filter === 'all' ||
        filter === 'active' && active.includes(e.state) || filter === 'review' && review.includes(e.state) ||
        filter === 'checked' && e.archiveChecked || filter === 'waiting' && ['WAITING','NO_RELEASE'].includes(e.state));
}
function EditionRow({ edition: e }: { edition: Edition }) {
    const [expanded, setExpanded] = useState(false);
    return <article className={styles.edition}>
        <button className={styles.editionButton} onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
            <span className={styles.volume}>{e.number.padStart(2,'0')}</span>
            <span className={styles.editionName}><strong>{e.title}</strong><span>Issues {e.numbers.join(', ')}{e.publication ? ` · ${e.publication}` : ''}</span></span>
            <span className={`${styles.stage} ${stageClass(e.state)}`}><i />{STAGE_LABELS[e.state]}</span>
            <span className={styles.pageCount}>{e.archiveChecked ? `${e.pages ?? '—'} pages checked` : e.state === 'REVIEW' ? `${e.candidateCount} releases found` : '—'}</span>
            <ChevronDown size={16} className={expanded ? styles.rotated : ''} />
        </button>
        {expanded && <div className={styles.details}>
            <div><span>Selected release</span><p>{e.selectedRelease || 'No release selected'}</p></div>
            {e.reviewReason && <div><span>Release choice</span><p>{e.reviewReason}</p></div>}
            {e.heldReason && <div><span>Why it is held</span><p>Held because {e.heldReason}.</p></div>}
            {e.publication && <div><span>Publication</span><p>{e.publication}</p></div>}
            <div className={styles.checks}>
                <span className={e.archiveChecked ? styles.passed : ''}>{e.archiveChecked ? <Check size={15}/> : <Clock3 size={15}/>} Archive integrity & page decoding</span>
                <span className={e.identityVerified ? styles.passed : ''}>{e.identityVerified ? <Check size={15}/> : <Clock3 size={15}/>} Edition identity {e.identityVerified ? 'verified' : 'awaiting verification'}</span>
                <span className={e.coverageVerified ? styles.passed : ''}>{e.coverageVerified ? <Check size={15}/> : <Clock3 size={15}/>} Full issue coverage {e.coverageVerified ? 'verified' : 'awaiting verification'}</span>
            </div>
            <p className={styles.muted}>Last change {e.updatedAt ? new Date(e.updatedAt).toLocaleString() : 'not yet requested'}. Publication is tracked separately from download status.</p>
            {e.id && <Link href={`/collected-acquisitions?id=${encodeURIComponent(e.id)}#${encodeURIComponent(e.id)}`} className={styles.inlineLink}>Open release review <ArrowUpRight size={14}/></Link>}
        </div>}
    </article>;
}

export default function Monitor() {
    const [data, setData] = useState<DashboardSnapshot | null>(null), [error, setError] = useState('');
    const [busy, setBusy] = useState(false), [filter, setFilter] = useState<Filter>('all'), [query, setQuery] = useState('');
    const [age, setAge] = useState(0);
    const pending = useRef<AbortController | null>(null);
    const refresh = useCallback(async () => {
        if (pending.current) return;
        const controller = new AbortController(); pending.current = controller; setBusy(true);
        const timeout = window.setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch('/api/collected-monitor', { cache: 'no-store', signal: controller.signal });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Could not refresh monitoring');
            if (!controller.signal.aborted) { setData(result); setError(''); setAge(0); }
        } catch (err) { if (pending.current === controller) setError(controller.signal.aborted ? 'Refresh timed out. Showing the last successful snapshot.' : err instanceof Error ? err.message : 'Could not refresh monitoring'); }
        finally { window.clearTimeout(timeout); if (pending.current === controller) { pending.current = null; setBusy(false); } }
    }, []);
    useEffect(() => {
        void refresh();
        const interval = window.setInterval(() => { if (document.visibilityState !== 'hidden') void refresh(); }, 30000);
        const clock = window.setInterval(() => setAge(n => n + 1), 1000);
        const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
        document.addEventListener('visibilitychange', visible);
        return () => { window.clearInterval(interval); window.clearInterval(clock); document.removeEventListener('visibilitychange', visible);
            const controller = pending.current; pending.current = null; controller?.abort(); };
    }, [refresh]);
    const running = data?.automation.enabled && data.automation.workerEnabled && data.automation.transfersEnabled;
    const heartbeatOld = data?.automation.lastCheckAt ? Date.now() - new Date(data.automation.lastCheckAt).getTime() > 10 * 60000 : true;
    const filtered = data?.runs.map(run => ({ ...run, visible: run.editions.filter(e => matches(e,filter,query)) })).filter(r => r.visible.length) || [];
    const others = data?.otherEditions.map(e => ({ ...e, key: e.id })).filter(e => matches(e,filter,query)) || [];
    return <main className={styles.monitor}>
        <div className={styles.topline}><span><span className={styles.brandMark}>A</span> AVRANA <span className={styles.separator}>/</span> LIBRARY MAINTENANCE</span><Link href="/collected-automation">Automation settings <ArrowUpRight size={14}/></Link></div>
        <header className={styles.hero}>
            <div><div className={styles.eyebrow}>COMIC EDITION RECONCILIATION</div><h1>Edition transition<span>.</span></h1><p>A clearer library, one collected volume at a time.</p></div>
            <div className={styles.liveBox}><span className={`${styles.liveBadge} ${running ? styles.running : ''}`}><i/>{!data ? 'Connecting' : running ? 'Acquisition enabled' : 'Acquisition paused'}</span><span>Original issues retained</span></div>
        </header>
        <div className={styles.refreshBar}><span aria-live="polite">{data ? `Updated ${time(data.observedAt)} · refreshes every 30 seconds` : 'Loading the current acquisition ledger…'}</span><button onClick={() => void refresh()} disabled={busy}><RefreshCw size={14} className={busy ? styles.spin : ''}/>{busy ? 'Refreshing' : 'Refresh'}</button></div>
        {error && <div role="alert" className={styles.error}><CircleAlert size={18}/><span>{error} {data && 'These values may be out of date.'}</span></div>}
        {!error && data && age > 90 && <div role="status" className={styles.error}>Snapshot is over 90 seconds old. Refresh to see current activity.</div>}
        {data && <>
            <section className={styles.metrics} aria-label="Transition summary">
                <div><Layers3 size={20}/><strong>{data.totals.catalog}</strong><span>Reviewed volumes</span><small>{data.runs.length} runs · {data.totals.issues} main issues mapped</small></div>
                <div><BookOpen size={20}/><strong>{data.totals.archiveChecked}</strong><span>Archives checked</span><small>Readable downloads · content review follows</small></div>
                <div><CircleAlert size={20}/><strong>{data.totals.review}</strong><span>Awaiting review</span><small>Release choices, contents & exceptions</small></div>
                <div><Clock3 size={20}/><strong>{data.totals.today}<em> / {data.automation.maxPerDay ?? '—'}</em></strong><span>Acquisitions today</span><small>Global ceiling · resets at midnight UTC</small></div>
            </section>
            <div className={styles.layout}>
                <div className={styles.mainColumn}>
                    <section className={styles.panel}>
                        <div className={styles.panelHeading}><div><h2>Through the pipeline</h2><p>Downloads progress independently. Publication remains a reviewed step.</p></div><span className={styles.countTag}>{data.totals.active} active</span></div>
                        <div className={styles.pipeline}>
                            {[['01', 'Cataloged', `${data.totals.catalog} volumes`], ['02', 'Acquiring', `${data.totals.active} active · ${data.totals.waiting} waiting`], ['03', 'Archive checked', `${data.totals.archiveChecked} observations`], ['04', 'Publish', data.publication === 'manual_review_required' ? 'Manual content review' : `${data.totals.published} published · ${data.publication === 'automatic' ? 'on' : 'paused'}`]].map(([step,label,value]) => <div key={step}><small>{step}</small><strong>{label}</strong><span>{value}</span></div>)}
                        </div>
                    </section>
                    <section className={styles.panel}>
                        <div className={styles.panelHeading}><div><h2>Collected editions</h2><p>Expand any volume for its checks and release details.</p></div></div>
                        <div className={styles.tools}><label className={styles.search}><span className={styles.srOnly}>Search editions</span><input placeholder="Find a series or volume…" value={query} onChange={e=>setQuery(e.target.value)}/></label><select aria-label="Filter editions" value={filter} onChange={e=>setFilter(e.target.value as Filter)}><option value="all">All stages</option><option value="active">Active</option><option value="review">Needs review</option><option value="checked">Archive checked</option><option value="waiting">Waiting</option></select></div>
                        {filtered.map(run => <section key={run.id} className={styles.run}><div className={styles.runHeading}><h3>{run.title}</h3><span>{run.editions.length} volumes · {run.issues} issues mapped</span></div>{run.visible.map(e=><EditionRow key={e.key} edition={e}/>)}</section>)}
                        {!!others.length && <section className={styles.run}><div className={styles.runHeading}><h3>Other acquisition observations</h3><span>Pilots and earlier product revisions</span></div>{others.map(e=><EditionRow key={e.id} edition={e}/>)}</section>}
                        {!filtered.length && !others.length && <div className={styles.empty}>No editions match this view. Try another stage or search.</div>}
                    </section>
                </div>
                <aside className={styles.sidebar}>
                    <section className={styles.panel}><div className={styles.panelHeading}><h2>Automation</h2><span className={styles.miniLabel}>STAGE ONLY</span></div>
                        <dl className={styles.facts}><div><dt>Configured check interval</dt><dd>{data.automation.configuredIntervalSeconds / 60} minutes</dd></div><div><dt>Active transfer ceiling</dt><dd>1 volume</dd></div><div><dt>Today’s indexed bytes</dt><dd>{bytes(data.totals.todayIndexedBytes)} / {bytes(data.automation.dailyByteBudget)}</dd></div><div><dt>Required disk reserve</dt><dd>{bytes(data.automation.minimumFreeBytes)}</dd></div></dl>
                        <div className={styles.budget}><span style={{width:`${Math.min(100,data.totals.todayIndexedBytes/data.automation.dailyByteBudget*100)}%`}}/></div>
                        <p className={styles.note}>Indexed sizes are budget estimates, not live transfer progress or available disk space.</p>
                        <div className={styles.flags}><span><i className={data.automation.workerEnabled ? styles.enabled : ''}/>Worker {data.automation.workerEnabled ? 'enabled' : 'disabled'}</span><span><i className={data.automation.transfersEnabled ? styles.enabled : ''}/>Transfers {data.automation.transfersEnabled ? 'enabled' : 'disabled'}</span></div>
                        {running && heartbeatOld && <p className={styles.warning}>No recent worker check observed. Settings alone do not confirm worker health.</p>}
                        <div className={styles.lastCheck}><span>Last worker check · {time(data.automation.lastCheckAt)}</span><p>{data.automation.lastMessage}</p></div>
                        {data.publication !== 'manual_review_required' && <div className={styles.lastCheck}><span>Publication {data.publication === 'automatic' ? 'on' : 'paused'} · {time(data.publicationCheck.lastCheckAt)}</span><p>{data.publicationCheck.message || 'No publication check recorded yet.'}</p></div>}
                    </section>
                    <section className={`${styles.panel} ${styles.quietPanel}`}><ShieldCheck size={23}/><h2>A quiet transition</h2><p>{data.quietSeries === null ? 'Quiet-import ledger could not be observed.' : `${data.quietSeries} series registered for quiet reconciliation imports.`}</p><p className={styles.note}>Registered replacements stay out of New to Avrana. Original issues stay available.</p><div className={styles.manualNote}>Publication is tracked separately. A readable archive does not certify complete story coverage.</div></section>
                    <section className={styles.panel}><div className={styles.panelHeading}><h2>Recent checks</h2><span className={styles.countTag}>Worker log</span></div><ol className={styles.activity}>{data.activity.slice(0,8).map(e=><li key={e.id}><i className={e.status==='SUCCESS' ? styles.enabled : styles.attention}/><div><p>{e.message}</p><span>{new Date(e.at).toLocaleString()}{e.durationMs !== null ? ` · ${(e.durationMs/1000).toFixed(1)}s` : ''}</span></div></li>)}</ol>{!data.activity.length && <p className={styles.note}>No worker checks recorded yet.</p>}</section>
                    <Link className={styles.reviewLink} href="/collected-acquisitions">Open acquisition review <ArrowUpRight size={16}/></Link>
                </aside>
            </div>
        </>}
        {!data && !error && <div className={styles.loading}><RefreshCw size={22} className={styles.spin}/>Reading catalog and acquisition records…</div>}
        <footer className={styles.footer}>Observed from Omnibus · No actions are taken by this page · Original retirement disabled</footer>
    </main>;
}
