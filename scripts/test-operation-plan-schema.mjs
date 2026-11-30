import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Memory-only contract tests. The auth and existing-table RLS definitions below
// are deliberately small fixtures, not a copy or proof of production policies.
const here = dirname(fileURLToPath(import.meta.url));
const localPackage = resolve(here, '../validation/package.json');
const require = createRequire(existsSync(localPackage) ? localPackage : resolve(process.cwd(), 'package.json'));
const { PGlite } = require('@electric-sql/pglite');
const standaloneSchema = resolve(here, 'operation-plan-schema.sql');
const schema = readFileSync(existsSync(standaloneSchema) ? standaloneSchema : resolve(process.cwd(), 'docs/proposals/operation-plan-schema.sql'), 'utf8');
const ADMIN = '00000000-0000-4000-8000-000000000001';
const OWNER = '00000000-0000-4000-8000-000000000002';
const OTHER = '00000000-0000-4000-8000-000000000003';
const TRIP = '00000000-0000-4000-8000-000000000100';
const PLAN = '00000000-0000-4000-8000-000000000200';
const STOP = '00000000-0000-4000-8000-000000000300';
let next = 500;
const id = () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`;
const device = 'fixture-approved-device';
const planBody = () => ({ id: PLAN, tripId: TRIP, serviceNumber: 'TEST-001', stops: [{
  id: STOP, kind: 'load', label: '架空倉庫A', scheduledAt: 1_800_000_000_000,
  windowStart: 1_799_999_000_000, windowEnd: 1_800_001_000_000,
  lat: 0, lng: 0, radiusM: 100,
}] });
await test('operation-plan SQL proposal / isolated PGlite contract', async t => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role authenticated nologin;
      create role anon nologin;
      create role service_role nologin bypassrls;
      create schema auth;
      create schema tracklog_private;
      create function auth.jwt() returns jsonb language sql stable as
        $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as
        $$ select nullif(auth.jwt()->>'sub', '')::uuid $$;
      create function tracklog_private.is_tracklog_admin() returns boolean
        language sql stable security definer set search_path=pg_catalog as
        $$ select coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
      revoke all on function tracklog_private.is_tracklog_admin() from public;
      grant usage on schema auth, tracklog_private to authenticated;
      grant execute on function auth.jwt(), auth.uid(), tracklog_private.is_tracklog_admin() to authenticated;
      create table public.device_profiles(device_id text primary key, auth_user_id uuid, approval_status text not null, latest_trip_id text);
      create table public.trip_headers(trip_id text primary key, device_id text not null, owner_user_id uuid not null, status text default 'active', end_ts timestamptz);
      create table public.trip_events(id text primary key, trip_id text, owner_user_id uuid, device_id text, type text, ts timestamptz, extras jsonb);
      grant select on public.trip_events to authenticated;
      insert into public.device_profiles values
        ('${device}','${OWNER}','approved','${TRIP}'),
        ('fixture-pending-device','${OWNER}','pending',null),
        ('fixture-other-device','${OTHER}','approved',null);
      insert into public.trip_headers values ('${TRIP}','${device}','${OWNER}');
      alter table public.device_profiles enable row level security;
      alter table public.trip_headers enable row level security;
      grant select on public.device_profiles, public.trip_headers to authenticated;
      create policy fixture_device_read on public.device_profiles for select to authenticated
        using (auth_user_id=auth.uid() or tracklog_private.is_tracklog_admin());
      create policy fixture_trip_read on public.trip_headers for select to authenticated
        using (owner_user_id=auth.uid() or tracklog_private.is_tracklog_admin());
    `);
    const signIn = async (user = OWNER, anonymous = false, role = 'authenticated') => {
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: user, is_anonymous: anonymous })]);
      await db.exec(`set role ${role}`);
    };
    const snapshot = async () => {
      await db.exec('reset role');
      const result = await db.query(`select jsonb_build_object(
        'device_profiles', (select jsonb_agg(to_jsonb(p) order by p.device_id) from public.device_profiles p),
        'trip_headers', (select jsonb_agg(to_jsonb(t) order by t.trip_id) from public.trip_headers t)
      ) as data`);
      return JSON.stringify(result.rows[0].data);
    };
    const initial = await snapshot();
    const insertPlan = (body = planBody(), extra = {}) => db.query(`
      insert into public.tracklog_operation_plans (id, owner_user_id, device_id, trip_id, body${extra.confirmedBy ? ', confirmed_by' : ''})
      values ($1, $2, $3, $4, $5::jsonb${extra.confirmedBy ? ', $6' : ''}) returning *`,
      [extra.id ?? body.id, extra.owner ?? OWNER, extra.device ?? device, extra.trip ?? body.tripId, JSON.stringify(body), ...(extra.confirmedBy ? [extra.confirmedBy] : [])]);
    const denied = async action => assert.rejects(action, error => ['42501', '22023', '23505', '23514'].includes(error.code));

    await t.test('new plan and link tables have RLS; validation runs with caller privileges', async () => {
      await db.exec(schema);
      assert.deepEqual((await db.query("select relname,relrowsecurity from pg_class where relname in ('tracklog_operation_plans','tracklog_operation_links','tracklog_operation_events') order by relname")).rows,[{relname:'tracklog_operation_links',relrowsecurity:true},{relname:'tracklog_operation_plans',relrowsecurity:true}]);
      assert.equal((await db.query("select prosecdef from pg_proc where proname='tracklog_operation_plan_validate_insert'")).rows[0].prosecdef,false);
    });
    await t.test('administrator approves, server attributes and dates, immutable per trip', async () => {
      await signIn(ADMIN);
      const row=(await insertPlan()).rows[0];
      assert.equal(row.body.confirmedBy, ADMIN);
      assert.ok(Number.isFinite(Date.parse(row.body.confirmedAt)));
      await denied(() => insertPlan({...planBody(),id:id()}));
      await denied(() => db.query('update tracklog_operation_plans set body=body'));
      await denied(() => db.query('delete from tracklog_operation_plans'));
    });
    await t.test('approved driver read only, other owner or anonymous denied', async () => {
      for (const [user,anonymous,count] of [[OWNER,false,1],[OTHER,false,0],[OWNER,true,0]]) {
        await signIn(user,anonymous);
        assert.equal((await db.query('select * from tracklog_operation_plans')).rows.length,count);
        await denied(() => insertPlan({...planBody(),id:id()}));
      }
      for (const role of ['anon','service_role']) {
        await signIn(OWNER,false,role); await denied(() => db.query('select * from tracklog_operation_plans'));
      }
    });
    await t.test('revocation and owner transfer remove driver visibility', async () => {
      for (const [user,status] of [[OWNER,'pending'],[OWNER,'rejected'],[OTHER,'approved']]) {
        await db.exec('reset role');
        await db.query('update device_profiles set auth_user_id=$1,approval_status=$2 where device_id=$3',[user,status,device]);
        await signIn(OWNER); assert.equal((await db.query('select * from tracklog_operation_plans')).rows.length,0);
      }
      await db.exec('reset role'); await db.query("update device_profiles set auth_user_id=$1,approval_status='approved' where device_id=$2",[OWNER,device]);
    });
    await t.test('completed or inconsistent header hides an existing plan on direct SELECT', async () => {
      for (const [status, end] of [['closed', null], ['active', '2026-11-29T03:00:00Z']]) {
        await db.exec('reset role');
        await db.query('update trip_headers set status=$1, end_ts=$2 where trip_id=$3', [status, end, TRIP]);
        for (const viewer of [OWNER, ADMIN]) {
          await signIn(viewer);
          assert.equal((await db.query('select id from tracklog_operation_plans where id=$1', [PLAN])).rows.length, 0);
        }
      }
      await db.exec('reset role');
      await db.query("update trip_headers set status='active', end_ts=null where trip_id=$1", [TRIP]);
      await signIn(OWNER);
      assert.equal((await db.query('select id from tracklog_operation_plans where id=$1', [PLAN])).rows.length, 1);
    });
    await t.test('completed trip, inconsistent end, wrong owner/device, invalid stop rejected before any write', async () => {
      for (const [status,end] of [['closed',null],['active','2026-11-29T03:00:00Z']]) {
        const trip=id();
        await db.exec('reset role');
        await db.query('insert into trip_headers values ($1,$2,$3,$4,$5)',[trip,device,OWNER,status,end]);
        await signIn(ADMIN); const body={...planBody(),id:id(),tripId:trip};
        await assert.rejects(() => insertPlan(body),{code:'42501'});
        await db.exec('reset role'); await db.query('delete from trip_headers where trip_id=$1',[trip]);
      }
      await signIn(ADMIN);
      await assert.rejects(() => insertPlan({...planBody(),id:id()},{owner:OTHER}),{code:'42501'});
      await assert.rejects(() => insertPlan({...planBody(),id:id()},{device:'fixture-other-device'}),{code:'42501'});
      const invalid=planBody(); invalid.stops[0].radiusM=-1;
      await assert.rejects(() => insertPlan(invalid),{code:'22023'});
    });
    await t.test('manual link is owner-only, scoped to an active plan, and insert-only on both pair and stop', async () => {
      const pair = id(), otherPair = id();
      const start = '2026-11-29T00:00:00Z', end = '2026-11-29T00:15:00Z';
      const [a,b,c,d] = [id(),id(),id(),id()];
      await db.exec('reset role');
      for (const [event,session,type,at] of [[a,pair,'load_start',start],[b,pair,'load_end',end],[c,otherPair,'load_start',start],[d,otherPair,'load_end',end]]) {
        await db.query('insert into trip_events values ($1,$2,$3,$4,$5,$6,$7)',[event,TRIP,OWNER,device,type,at,JSON.stringify({loadSessionId:session})]);
      }
      const insert = (p=pair, stop=STOP, first=a, last=b, at=end) => db.query(
        'insert into tracklog_operation_links(plan_id,pair_id,stop_id,start_id,end_id,start_at,end_at) values ($1,$2,$3,$4,$5,$6,$7)',
        [PLAN,p,stop,first,last,start,at]);
      for (const [user,anonymous] of [[OTHER,false],[ADMIN,false],[OWNER,true]]) {
        await signIn(user,anonymous); await denied(() => insert());
      }
      await signIn(OWNER);
      await denied(() => insert(pair,id()));
      await denied(() => insert(pair,STOP,a,d));
      await denied(() => insert(pair,STOP,a,b,'2026-11-29T00:14:00Z'));
      await db.exec('reset role'); await db.query('update trip_events set trip_id=$1 where id=$2',[id(),b]);
      await signIn(OWNER); await denied(() => insert());
      await db.exec('reset role'); await db.query('update trip_events set trip_id=$1 where id=$2',[TRIP,b]);
      const originals = (await db.query('select * from trip_events order by id')).rows;
      await signIn(OWNER); await insert();
      await denied(() => insert()); await denied(() => insert(otherPair,STOP,c,d));
      await denied(() => db.exec('delete from tracklog_operation_links')); await denied(() => db.exec('update tracklog_operation_links set stop_id=stop_id'));
      assert.equal((await db.query('select * from tracklog_operation_links')).rows.length,1);
      await signIn(OTHER); assert.equal((await db.query('select * from tracklog_operation_links')).rows.length,0);
      await db.exec('reset role'); await db.query("update trip_headers set status='closed' where trip_id=$1",[TRIP]);
      await signIn(OWNER); await denied(() => insert());
      assert.equal((await db.query('select * from tracklog_operation_links')).rows.length,0);
      await db.exec('reset role'); assert.deepEqual((await db.query('select * from trip_events order by id')).rows,originals);
      await db.query("update trip_headers set status='active' where trip_id=$1",[TRIP]);
      await db.query('delete from tracklog_operation_links where plan_id=$1',[PLAN]);
      await db.query('delete from trip_events where trip_id=$1',[TRIP]);
    });
    await t.test('existing fixture rows unchanged and synthetic clean-up scoped', async () => {
      assert.equal(await snapshot(),initial);
      assert.equal((await db.query('select count(*)::int as n from trip_events')).rows[0].n,0);
      await db.query('delete from tracklog_operation_plans where id=$1 and trip_id=$2',[PLAN,TRIP]);
      assert.equal((await db.query('select id from tracklog_operation_plans')).rows.length,0);
    });
    await t.test('owner-only registration uses existing session, consent attribution and active approved target', async () => {
      const candidate = resolve(here, '../docs/proposals/operation-plan-owner-registration.sql');
      if (!existsSync(candidate)) return;
      await db.exec(readFileSync(candidate, 'utf8'));
      for (const [user, anonymous] of [[OTHER,false],[OWNER,true]]) {
        await signIn(user, anonymous);
        await denied(() => insertPlan());
      }
      await signIn(OWNER);
      await denied(() => insertPlan(planBody(), {device:'fixture-pending-device'}));
      await denied(() => insertPlan(planBody(), {confirmedBy:ADMIN}));
      for (const query of [
        "update device_profiles set latest_trip_id=null where device_id=$1",
        "update device_profiles set approval_status='pending' where device_id=$1",
      ]) {
        await db.exec('reset role'); await db.query(query,[device]);
        await signIn(OWNER); await denied(() => insertPlan());
        await db.exec('reset role'); await db.query("update device_profiles set latest_trip_id=$1, approval_status='approved' where device_id=$2",[TRIP,device]);
      }
      await db.exec('reset role'); await db.query("update trip_headers set status='closed' where trip_id=$1",[TRIP]);
      await signIn(OWNER); await denied(() => insertPlan());
      await db.exec('reset role'); await db.query("update trip_headers set status='active' where trip_id=$1",[TRIP]);
      await signIn(OWNER);
      const row = (await insertPlan()).rows[0];
      assert.equal(row.body.confirmedBy,OWNER);
      await denied(() => insertPlan({...planBody(),id:id()}));
      await denied(() => db.query('update tracklog_operation_plans set body=body'));
      await denied(() => db.query('delete from tracklog_operation_plans'));
      await signIn(OTHER); assert.equal((await db.query('select * from tracklog_operation_plans')).rows.length,0);
      assert.equal(await snapshot(),initial);
    });
  } finally { await db.close(); }
});
