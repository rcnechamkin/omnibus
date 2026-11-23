import {beforeEach,describe,expect,it,vi} from 'vitest';
import axios from 'axios';
import path from 'node:path';
vi.mock('axios',()=>({default:{get:vi.fn()}}));
vi.mock('@/lib/db',()=>({prisma:{customHeader:{findMany:vi.fn().mockResolvedValue([])}}}));
vi.mock('@/lib/encryption',()=>({decryptSecret:vi.fn().mockResolvedValue('test-only')}));
import {checkSabStage} from '@/lib/collected/sab';
const client={type:'sab',url:'http://127.0.0.1:1',apiKey:'test-only'};
const root=path.resolve('test-only-stage');
let sorterResponse:unknown;
let version:string;
let script:string;
beforeEach(()=>{
    sorterResponse={config:{}};version='4.2.2';script='None';
    vi.mocked(axios.get).mockImplementation(async(_url,options)=>{
        const p=options?.params;
        const data=p.mode==='version'?{version}:p.section==='categories'?{config:{categories:[{name:'trade-stage',dir:root,script:'None'}]}}:
            p.section==='misc'?{config:{misc:{pre_script:script}}}:sorterResponse;
        return {data};
    });
});
describe('verified SAB 4.2.2 configuration shapes',()=>{
    it('accepts its absent empty sorter section',async()=>{await expect(checkSabStage(client,'trade-stage',root)).resolves.toBeUndefined();});
    it('does not interpret an unknown version or malformed response as no sorting',async()=>{
        version='unknown';await expect(checkSabStage(client,'trade-stage',root)).rejects.toThrow(/sorting/);
        version='4.2.2';sorterResponse={error:'unavailable'};await expect(checkSabStage(client,'trade-stage',root)).rejects.toThrow(/sorting/);
    });
    it('uses the real is_active field, refusing enabled and unknown sorters',async()=>{
        for(const row of [{is_active:1},{is_active:true},{name:'unknown',enable:0}]){
            sorterResponse={config:{sorters:[row]}};await expect(checkSabStage(client,'trade-stage',root)).rejects.toThrow(/sorting/);
        }
        sorterResponse={config:{sorters:[{is_active:0}]}};await expect(checkSabStage(client,'trade-stage',root)).resolves.toBeUndefined();
    });
    it('refuses a global pre-queue script even when the category has no script',async()=>{
        script='external-hook.py';await expect(checkSabStage(client,'trade-stage',root)).rejects.toThrow(/pre-queue/);
    });
});
