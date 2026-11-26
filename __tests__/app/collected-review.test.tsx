// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import Review from '@/app/collected-acquisitions/review';

const candidate = { id: 'candidate', title: 'Absolute Batman v01-The Zoo [2025] [digital]', size: 1000000 };
const target = { title: 'Absolute Batman Vol. 1: The Zoo', numbers: ['1','2','3','4','5','6'], source: 'https://www.dc.com/graphic-novels/absolute-batman-2024/absolute-batman-vol-1-the-zoo' };
let rows: Array<{ id: string; target: typeof target; state: string; candidates: typeof candidate[];
    selection: typeof candidate | null; receipt: { pages: number; identityVerified: boolean } | null }>;
let operations: Array<Record<string, unknown>>;
beforeEach(() => {
    rows = []; operations = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        if (!options?.method) return { ok: true, json: async () => structuredClone(rows) };
        const body = JSON.parse(options.body); operations.push(body);
        if (body.operation === 'create') rows = [{ id:'intent', target, state:'REVIEW', candidates:[], selection:null, receipt:null }];
        if (body.operation === 'search') rows[0].candidates = [candidate];
        if (body.operation === 'select') { rows[0].selection = candidate; rows[0].state = 'SELECTED'; rows[0].candidates = []; }
        if (body.operation === 'submit') rows[0].state = 'DOWNLOADING';
        if (body.operation === 'reconcile') rows[0].state = 'STAGED';
        if (body.operation === 'validate') { rows[0].state = 'VALIDATED'; rows[0].receipt = { pages:166, identityVerified:true }; }
        return { ok:true, json:async () => structuredClone(rows[0]) };
    }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('real collected-edition review flow', () => {
    it('requires explicit release selection and admin approval, then distinguishes archive checks from coverage', async () => {
        render(<Review admin canRequest />);
        expect(operations).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name:'Find available editions' }));
        expect(await screen.findByText(/Absolute Batman v01/)).toBeVisible();
        expect(operations[0]).toMatchObject({ operation:'create', pilotId:'absolute-batman-the-zoo', idempotencyKey:'pilot-absolute-batman-the-zoo-v1' });
        fireEvent.click(screen.getByRole('button', { name:'Choose this release' }));
        const approve = await screen.findByRole('button', { name:'Approve staged download' });
        expect(approve).toBeDisabled();
        fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(approve);
        expect(await screen.findByText('Downloading to the review area')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name:'Check download' }));
        fireEvent.click(await screen.findByRole('button', { name:'Check archive and pages' }));
        expect(await screen.findByText('Archive checks passed; story contents still need review')).toBeVisible();
        expect(operations.map(x=>x.operation)).toEqual(['create','search','select','submit','reconcile','validate']);
        expect(operations[3]).toMatchObject({ authorizedSource:true });
    });
    it('does not expose transfer approval to a requesting member', async () => {
        rows = [{ id:'intent', target, state:'SELECTED', candidates:[], selection:candidate, receipt:null }];
        render(<Review admin={false} canRequest />);
        await screen.findByText('Awaiting administrator approval');
        expect(screen.queryByRole('button', { name:'Approve staged download' })).toBeNull();
        expect(operations).toEqual([]);
    });
    it('shows failed operations without claiming a download succeeded', async () => {
        vi.mocked(fetch).mockResolvedValue({ ok:false, json:async ()=>({ error:'Staging category is not configured' }) } as Response);
        render(<Review admin canRequest />);
        await waitFor(()=>expect(screen.getByRole('status')).toHaveTextContent('Staging category is not configured'));
        expect(screen.queryByText('Downloading to the review area')).toBeNull();
    });
    it('lets an administrator approve a held identity with a note, and hides it from members', async () => {
        rows = [{ id:'intent', target, state:'HELD', candidates:[], selection:candidate, receipt:{ pages:120, identityVerified:false } }];
        const view = render(<Review admin={false} canRequest publication />);
        await screen.findByText('Publication: Waiting for a review');
        expect(screen.getByText('Held because the archive has no edition details inside.')).toBeVisible();
        expect(screen.queryByRole('button', { name:'Approve identity' })).toBeNull();
        view.unmount();
        render(<Review admin canRequest publication />);
        const approve = await screen.findByRole('button', { name:'Approve identity' });
        expect(approve).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Approval note'), { target: { value:'Cover and stories checked' } });
        fireEvent.click(approve);
        await waitFor(()=>expect(operations).toEqual([{ operation:'approveIdentity', id:'intent', note:'Cover and stories checked' }]));
    });
});
