import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m=vi.hoisted(()=>({token:vi.fn(),user:vi.fn(),rows:vi.fn(),policy:vi.fn(),jobs:vi.fn(),setting:vi.fn()}));
vi.mock('next-auth/jwt',()=>({getToken:m.token}));
vi.mock('@/lib/db',()=>({prisma:{user:{findUnique:m.user},collectedAcquisition:{findMany:m.rows},systemSetting:{findUnique:m.setting},jobLog:{findMany:m.jobs}}}));
vi.mock('@/lib/collected/automation',()=>({readAutomationPolicy:m.policy}));
import {GET} from '@/app/api/collected-monitor/route';
const request=(headers={})=>new NextRequest('https://request.example.test/api/collected-monitor',{headers});
beforeEach(()=>{vi.stubEnv('OMNIBUS_COLLECTED_ACQUISITIONS','on');vi.stubEnv('OMNIBUS_COLLECTED_CATALOG_FILE','');m.token.mockResolvedValue({id:'test-admin'});m.user.mockResolvedValue({role:'ADMIN'});m.rows.mockResolvedValue([]);m.jobs.mockResolvedValue([]);m.setting.mockResolvedValue(null);m.policy.mockResolvedValue(null);});
describe('read-only monitor boundary',()=>{
    it('requires a current administrator session',async()=>{
        m.token.mockResolvedValue(null);expect((await GET(request())).status).toBe(401);expect(m.rows).not.toHaveBeenCalled();
        m.token.mockResolvedValue({id:'test-user',role:'ADMIN'});m.user.mockResolvedValue({role:'USER'});expect((await GET(request())).status).toBe(403);
    });
    it('rejects delegated and API-key access',async()=>{
        expect((await GET(request({'x-api-key':'test-only'}))).status).toBe(401);
        expect((await GET(request({'x-omnibus-user':'test-only'}))).status).toBe(401);expect(m.rows).not.toHaveBeenCalled();
    });
    it('returns private non-cached observations without triggering acquisition',async()=>{
        const response=await GET(request());expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('private, no-store');
        const body=await response.json();expect(body.totals).toMatchObject({catalog:25,waiting:25,today:0});expect(body.automation.enabled).toBe(false);
        expect(body.publication).toBe('manual_review_required');
    });
    it('fails explicitly rather than showing incomplete history as zero',async()=>{
        m.rows.mockResolvedValue(new Array(2001).fill({}));expect((await GET(request())).status).toBe(503);
        m.rows.mockRejectedValue(new Error('private-test-error'));const response=await GET(request());expect(response.status).toBe(503);expect(JSON.stringify(await response.json())).not.toContain('private-test');
    });
});
