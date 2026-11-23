// @vitest-environment jsdom
import { beforeEach,afterEach,describe,expect,it,vi } from 'vitest';
import {render,screen,fireEvent,cleanup,waitFor} from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import Monitor from '@/app/collected-monitor/monitor';
import { buildDashboard } from '@/lib/collected/dashboard';
import baseline from '@/lib/collected/invincible-registry.json';
const snapshot=()=>buildDashboard({runs:[baseline],rows:[],policy:{enabled:true,maxPerDay:25,dailyByteBudget:6442450944,minimumFreeBytes:10737418240},workerEnabled:true,transfersEnabled:true,quietSeries:2,lastCheck:null,activity:[]});
beforeEach(()=>vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>snapshot()})));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
describe('transition observation UI',()=>{
    it('shows real stages, supports filtering and exposes no mutation controls',async()=>{
        render(<Monitor/>);expect(await screen.findByText('25',{selector:'strong'})).toBeVisible();
        expect(screen.getByText('Acquisition enabled')).toBeVisible();
        fireEvent.change(screen.getByRole('combobox',{name:'Filter editions'}),{target:{value:'active'}});
        expect(screen.getByText(/No editions match/)).toBeVisible();
        expect(screen.queryByRole('button',{name:/Approve|Delete|Download|Publish/})).toBeNull();
        expect(vi.mocked(fetch).mock.calls.every(([,opts])=>!opts?.method)).toBe(true);
    });
    it('keeps the last successful snapshot visible on refresh failure',async()=>{
        render(<Monitor/>);await screen.findByText('Acquisition enabled');
        await waitFor(()=>expect(screen.getByRole('button',{name:'Refresh'})).toBeEnabled());
        vi.mocked(fetch).mockResolvedValue({ok:false,json:async()=>({error:'Monitoring is temporarily unavailable'})} as Response);
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}));
        expect(await screen.findByRole('alert')).toHaveTextContent('These values may be out of date');
        expect(screen.getByText('25',{selector:'strong'})).toBeVisible();
    });
});
