// Opt-in only: the Python sandbox starts the real pinned SAB daemon and a synthetic
// loopback NNTP source. This test cannot consume normal production configuration.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

vi.mock('@/lib/metadata/metadata-cache',()=>({cachedCvGet:vi.fn().mockResolvedValue({cached:false,data:{status_code:1,results:{id:1136229,volume:{id:167340},issue_number:'1'}}})}));

const enabled=Boolean(process.env.OMNIBUS_REAL_SAB_SANDBOX);
describe.skipIf(!enabled)('real SAB 4.2.2 synthetic NNTP acquisition',()=>{
    let db:PrismaClient;
    let server:http.Server;
    let fixture:{kind:string;version:string;root:string;stage:string;url:string;apiKey:string;nzb:string;expectedSha256:string};
    let service:typeof import('@/lib/collected/service');
    let validate:typeof import('@/lib/collected/validate');
    beforeAll(async()=>{
        fixture=JSON.parse(await fs.readFile(process.env.OMNIBUS_REAL_SAB_SANDBOX!,'utf8'));
        const scratch=await fs.realpath(path.join(process.cwd(),'.test-tmp'));
        const root=await fs.realpath(fixture.root);
        if(fixture.kind!=='avrana-synthetic-loopback-sab'||fixture.version!=='4.2.2'||!root.startsWith(scratch+path.sep)||new URL(fixture.url).hostname!=='127.0.0.1')throw new Error('Only the explicitly generated local synthetic sandbox is allowed');
        const stage=await fs.realpath(fixture.stage);
        if(!stage.startsWith(root+path.sep))throw new Error('Stage escapes sandbox');
        const url='file:'+path.join(root,'omnibus-test.db').replaceAll('\\','/');
        execFileSync(process.execPath,['node_modules/prisma/build/index.js','db','push','--skip-generate'],{env:{...process.env,DATABASE_URL:url,RUST_LOG:'info'},stdio:'pipe',timeout:30000});
        db=new PrismaClient({datasources:{db:{url}}});
        vi.doMock('@/lib/db',()=>({prisma:db}));
        for(const folder of ['library','watched','unmatched'])await fs.mkdir(path.join(root,folder));
        await fs.writeFile(path.join(root,'library','original-single.cbz'),'synthetic-original-unchanged');
        vi.stubEnv('NEXTAUTH_SECRET','test-only-real-sab-encryption');
        vi.stubEnv('OMNIBUS_WATCHED_DIR',path.join(root,'watched'));
        vi.stubEnv('OMNIBUS_AWAITING_MATCH_DIR',path.join(root,'unmatched'));
        vi.stubEnv('OMNIBUS_COLLECTED_STAGE_ROOT',stage);
        vi.stubEnv('OMNIBUS_COLLECTED_SAB_CATEGORY','trade-stage');
        vi.stubEnv('OMNIBUS_COLLECTED_SAB_CLIENT','real-sab-fixture');
        vi.stubEnv('OMNIBUS_COLLECTED_TRANSFERS','on');
        await db.user.create({data:{id:'fixture-reader',username:'fixture-reader',email:'fixture@example.test',password:'test-only',canRequest:true}});
        await db.library.create({data:{name:'Synthetic originals',path:path.join(root,'library')}});
        await db.downloadClient.create({data:{id:'real-sab-fixture',name:'Real sandbox SAB',type:'sab',protocol:'Usenet',url:fixture.url,apiKey:fixture.apiKey,category:'ordinary-comics'}});
        let origin='';
        server=http.createServer(async(req,res)=>{
            if(req.url?.startsWith('/api/v1/search')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify([{title:'Absolute Batman v01 The Zoo [synthetic sandbox]',size:1000000,protocol:'usenet',indexerId:7,guid:'synthetic-fixture',downloadUrl:origin+'/synthetic.nzb'}]));}
            else if(req.url==='/synthetic.nzb'){res.setHeader('Content-Type','application/x-nzb');res.end(await fs.readFile(fixture.nzb));}
            else{res.statusCode=404;res.end();}
        });
        await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
        origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
        for(const[key,value]of Object.entries({prowlarr_url:origin,prowlarr_key:'test-only',prowlarr_categories:'7030',cv_api_key:'test-only'}))await db.systemSetting.create({data:{key,value}});
        await db.indexer.create({data:{id:7,name:'Synthetic indexer',protocol:'usenet'}});
        service=await import('@/lib/collected/service');validate=await import('@/lib/collected/validate');
    },60000);
    afterAll(async()=>{
        await db?.$disconnect();
        if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
        vi.unstubAllEnvs();
    });
    it('transfers synthetic bytes through real SAB and validates the exact staged archive',async()=>{
        let row=await service.createIntent('fixture-reader',crypto.randomUUID(),'absolute-batman-the-zoo');
        row=await service.discover(row);
        const candidates=service.publicIntent(row).candidates;
        expect(candidates).toHaveLength(1);
        row=await service.selectCandidate(row,candidates[0].id);
        row=await service.submit(row,'fixture-admin',true);
        expect(row.jobId).toMatch(/^SABnzbd_nzo_/);
        const jobId=row.jobId;
        for(let i=0;i<90&&row.state==='DOWNLOADING';i++){
            await new Promise(resolve=>setTimeout(resolve,500));
            row=await service.reconcile(row);
        }
        expect(row.state).toBe('STAGED');
        expect(row.jobId).toBe(jobId);
        row=await validate.validateIntent(row);
        expect(row.state).toBe('VALIDATED');
        const receipt=JSON.parse(row.receiptJson!);
        expect(receipt).toMatchObject({sha256:fixture.expectedSha256,pages:2,pagesDecoded:true,coverageVerified:false,retirement:'disabled'});
        const repeated=await service.submit(row,'fixture-admin',true);
        expect(repeated.jobId).toBe(jobId);
        expect(await db.request.count()).toBe(0);expect(await db.issue.count()).toBe(0);
        expect(await fs.readFile(path.join(fixture.root,'library','original-single.cbz'),'utf8')).toBe('synthetic-original-unchanged');
        await fs.writeFile(path.join(fixture.root,'omnibus-public-receipt.json'),JSON.stringify({state:row.state,jobId,receipt},null,2));
    },90000);
});
