import { describe, expect, it } from 'vitest';
import { buildDashboard, safeMessage } from '@/lib/collected/dashboard';
import baseline from '@/lib/collected/invincible-registry.json';
const now = new Date('2026-11-22T12:00:00Z');
const target = Object.values(baseline.editions)[0];
const row = { id:'observation-1', state:'HELD', targetJson:JSON.stringify(target), candidatesJson:'[]',
    selectionJson: JSON.stringify({ title:'Release',size:1000,encryptedUrl:'private-test-url',key:'private-test-key' }),
    receiptJson: JSON.stringify({ archiveIntegrity:true,pagesDecoded:true,pages:124,identityVerified:false,coverageVerified:false,stagedPath:'/private-test-path' }),
    approvedAt:new Date('2026-11-22T01:00:00Z'), createdAt:now, updatedAt:now };
export const fixture = () => buildDashboard({ runs:[baseline], rows:[row], policy:{enabled:true,maxPerDay:25,dailyByteBudget:6442450944,minimumFreeBytes:10737418240},
    workerEnabled:true,transfersEnabled:true,quietSeries:2,lastCheck:{observedAt:now.toISOString(),message:'Daily acquisition limit reached'},activity:[],now });
describe('acquisition monitor semantics',()=>{
    it('separates archive readability from coverage, publication and unrequested catalog products',()=>{
        const data=fixture(); expect(data.totals).toMatchObject({catalog:25,archiveChecked:1,review:1,waiting:24,today:1,todayIndexedBytes:1000});
        expect(data.runs[0].editions[0]).toMatchObject({state:'HELD',archiveChecked:true,identityVerified:false,coverageVerified:false});
        expect(data.publication).toBe('manual_review_required'); expect(data.retirement).toBe('disabled');
        expect(JSON.stringify(data)).not.toMatch(/private-test|encryptedUrl|stagedPath/);
    });
    it('counts global UTC-day spending including editions outside the current catalog',()=>{
        const other={...row,id:'other',targetJson:JSON.stringify({...target,itemId:'12345678',parentId:'99999'}),approvedAt:new Date('2026-11-21T23:59:59Z')};
        const data=buildDashboard({runs:[baseline],rows:[other,row],policy:null,workerEnabled:false,transfersEnabled:false,quietSeries:null,lastCheck:null,activity:[],now});
        expect(data.totals.today).toBe(1);expect(data.otherEditions).toHaveLength(1);expect(data.automation).toMatchObject({enabled:false,policyValid:false,maxPerDay:null});
    });
    it('does not join a different product revision or match by title',()=>{
        const data=buildDashboard({runs:[baseline],rows:[{...row,targetJson:JSON.stringify({...target,revision:99})}],policy:null,workerEnabled:false,transfersEnabled:false,quietSeries:null,lastCheck:null,activity:[],now});
        expect(data.totals.waiting).toBe(25);expect(data.otherEditions).toHaveLength(1);
    });
    it('redacts unexpected job messages rather than leaking raw exception details',()=>{
        expect(safeMessage('failure https://example.test/?api_key=private-test')).not.toContain('private-test');
        expect(safeMessage('Volume 5: submitted once to isolated staging; originals retained')).toContain('Volume 5');
    });
    it('shows publication in plain words only when the publication switch is on',()=>{
        const off=fixture(); expect(off.runs[0].editions[0]).toMatchObject({publication:null,heldReason:'the archive has no edition details inside'});
        const base={runs:[baseline],rows:[row],policy:null,workerEnabled:true,transfersEnabled:true,quietSeries:null,lastCheck:null,activity:[],now};
        const waiting=buildDashboard({...base,publicationMode:'automatic'});
        expect(waiting.publication).toBe('automatic'); expect(waiting.runs[0].editions[0].publication).toBe('Waiting for a review');
        const held=buildDashboard({...base,publicationMode:'automatic',publications:[{acquisitionId:'observation-1',state:'WAITING',waitReason:'komga_unconfigured',holdReason:null,adoption:'copied',approvedAt:null}],
            publicationCheck:{observedAt:now.toISOString(),message:'Volume 269285: publication waiting (komga_unconfigured)'}});
        expect(held.runs[0].editions[0].publication).toBe('Waiting: Komga is not connected yet');
        expect(held.publicationCheck.message).toBe('Volume 269285: publication waiting (komga_unconfigured)');
        expect(buildDashboard({...base,publicationMode:'automatic',publicationCheck:{message:'raw /data/library/secret'}}).publicationCheck.message).toBe('Publication check recorded');
        expect(JSON.stringify(held)).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']'));
    });
    it('explains why automation kept several releases for review',()=>{
        const review={...row,state:'REVIEW',candidatesJson:JSON.stringify([{id:'a'},{id:'b'}])};
        const data=buildDashboard({runs:[baseline],rows:[review],policy:null,workerEnabled:false,transfersEnabled:false,quietSeries:null,lastCheck:null,activity:[],now,
            reviews:{[target.itemId]:{decision:'review',reason:'different_products'}}});
        expect(data.runs[0].editions[0].reviewReason).toBe('Releases look like different editions');
    });
});
