/** Real plan screen, official IndexedDB writer/outbox, home work controls, and daily report.
 * The fixture supplies identity, location, and a synthetic transport. No live requests.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const repoRoot = process.cwd();
const require = createRequire(join(repoRoot, 'package.json'));
const { build } = require('esbuild');
const React = require('react');
const { create, act } = require('react-test-renderer');
const { MemoryRouter, Routes, Route } = require('react-router-dom');
require('fake-indexeddb/auto');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const eventTarget = new EventTarget();
globalThis.window = eventTarget;
globalThis.document = Object.assign(new EventTarget(),{visibilityState:'visible'});

const actualNow = Date.now;
const qa = JSON.parse(readFileSync(join(repoRoot, 'docs/proposals/operation-plan-qa.fixture.json'), 'utf8'));
assert.equal(qa.syntheticOnly, true);
const { ownerUserId: ownerId, deviceId, plan: planBody } = qa;
const adminId = planBody.confirmedBy;
const planId = planBody.id;
const tripId = planBody.tripId;
const jst = clock => Date.parse(`2026-11-29T${clock}:00+09:00`);
const clone = value => structuredClone(value);
const storedPlan = { id: planId, deviceId, ownerUserId: ownerId, body: planBody };
const asServerPlan = () => ({ id: planId, trip_id: tripId, device_id: deviceId, owner_user_id: ownerId, body: clone(planBody) });

const fixture = {
  now: jst('09:00'), offline: false, loseResponse: false, plans: new Map(), events: new Map(), calls: [],
  links: [], watchCalls: 0, clearCalls: 0, position: { lat: 0, lng: 0, accuracy: 8 }, deferPosition: false, queuedPositions: [],
  identity: { configured: true, deviceId, displayName: '架空運転者', vehicleLabel: '架空車', email: null, phone: '', authInitialized: true, profileComplete: true, approvalStatus: 'approved' },
};
Date.now = () => fixture.now;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  get onLine() { return !fixture.offline; },
  geolocation: {
    watchPosition(success, failure) {
      const id = ++fixture.watchCalls;
      const deliver = () => fixture.position
        ? success({ coords: { latitude: fixture.position.lat, longitude: fixture.position.lng, accuracy: fixture.position.accuracy }, timestamp: fixture.now })
        : failure({ code: 2, message: 'synthetic no position' });
      if (fixture.deferPosition) fixture.queuedPositions.push(deliver);
      else setImmediate(deliver);
      return id;
    },
    clearWatch() { fixture.clearCalls += 1; },
  },
} });

class Query {
  constructor(table) { this.table = table; this.mode = 'select'; this.filters = []; this.bounds = null; this.max = null; this.shape = 'many'; }
  select() { return this; }
  eq(field, value) { this.filters.push([field, value]); return this; }
  limit(value) { this.max = value; return this; }
  order() { return this; }
  range(from, to) { this.bounds = [from, to]; return this; }
  in(field, list) { this.inFilter = [field,list]; return this; }
  is(field,value) { return this.eq(field,value); }
  gt(field,value) { this.after=value; return this; }
  single() { this.shape = 'single'; return this; }
  maybeSingle() { this.shape = 'optional'; return this; }
  insert(row) { this.mode = 'insert'; this.row = row; return this; }
  upsert(row) { this.mode = 'upsert'; this.row = row; return this; }
  then(resolve, reject) { return Promise.resolve().then(() => this.execute()).then(resolve, reject); }
  execute() {
    fixture.calls.push({ table: this.table, mode: this.mode, filters: clone(this.filters) });
    if (fixture.offline || fixture.unreachable) return { data: null, status: 0, error: { message: 'synthetic offline' } };
    if (this.table === 'device_profiles' || this.table === 'trip_headers') {
      const row = this.table === 'device_profiles' ? {device_id:deviceId,auth_user_id:ownerId,approval_status:fixture.approval}
        : {trip_id:tripId,device_id:deviceId,owner_user_id:ownerId,status:fixture.active?'active':'closed',end_ts:null};
      return { data:this.filters.every(([field,value]) => row[field] === value) ? row : null,error:null };
    }
    if (this.table === 'tracklog_operation_links') {
      if (this.mode === 'select') return { data: clone(fixture.links.filter(row => this.filters.every(([k,v]) => row[k] === v))), error: null };
      assert.equal(this.mode,'insert');
      if (fixture.links.some(row => row.plan_id === this.row.plan_id && (row.pair_id === this.row.pair_id || row.stop_id === this.row.stop_id))) {
        return { data:null, error:{message:'synthetic conflict'} };
      }
      fixture.links.push(clone(this.row));
      return {data:null,error:null};
    }
    assert.ok(['tracklog_operation_plans','trip_events'].includes(this.table));
    if (this.table === 'trip_events') assert.equal(this.mode,'select');
    const map = this.table === 'tracklog_operation_plans' ? fixture.plans : fixture.events;
    if (this.mode !== 'select') {
      let row = clone(this.row);
      if (this.table === 'tracklog_operation_plans') {
        row.body = { ...row.body, confirmedBy: fixture.ownerRegistration ? ownerId : adminId, confirmedAt: '2026-11-28T23:00:00.000Z' };
      }
      if (this.mode === 'insert' && map.has(row.id)) return { data: null, error: { message: 'synthetic conflict' } };
      if (!map.has(row.id)) map.set(row.id, row);
      if (fixture.loseResponse) { fixture.loseResponse = false; return { data: null, error: { message: 'synthetic lost response after commit' } }; }
      return { data: this.shape === 'many' ? [clone(map.get(row.id))] : clone(map.get(row.id)), error: null };
    }
    let rows = [...map.values()].filter(row => this.filters.every(([field, value]) => row[field] === value));
    if (this.inFilter) rows=rows.filter(row=>this.inFilter[1].includes(row[this.inFilter[0]]));
    if (this.after) rows=rows.filter(row=>row.id>this.after);
    rows = rows.sort((a, b) => a.id.localeCompare(b.id));
    if (this.bounds) rows = rows.slice(this.bounds[0], this.bounds[1] + 1);
    if (this.max != null) rows = rows.slice(0, this.max);
    if (this.shape === 'single' && rows.length !== 1) return { data: null, error: { message: 'synthetic missing row' } };
    return { data: this.shape === 'many' ? clone(rows) : clone(rows[0] ?? null), error: null };
  }
}
fixture.client = { from: table => new Query(table) };
globalThis.__operationFixture = fixture;

const temporary = mkdtempSync(join(tmpdir(), 'tracklog-operation-ui-'));
const feature = join(repoRoot, 'src/features/operationPlan');
const dbFile = join(repoRoot, 'src/db/db.ts');
const originalFixtureEntry = [
  ['src/services/remoteSyncV2.ts','synchronizeRemoteOutbox'],
  ['src/ui/screens/tripHistoryReport.ts','buildTripHistoryDays'],
  ['src/ui/screens/TripDayReport.tsx','TripDayReport'],
  ['src/ui/screens/tripDetailReportSnapshot.ts','buildTripDetailReportSnapshot'],
  ['src/db/repositories.ts','startLoad, endLoad, startUnload, endUnload'],
  ['src/ui/screens/HomeScreen/StoppedView.tsx','StoppedView'],
  ['src/hooks/useTripManager.ts','useTripManager'],
].map(([path,names]) => 'export {'+names+'} from '+JSON.stringify(join(repoRoot,path))+';').join('\n');
let app;
try {
await build({
  stdin: { contents: originalFixtureEntry + '\n' + `export {default as OperationPlanScreen} from ${JSON.stringify(join(feature, 'OperationPlanScreen.tsx'))};\nexport {default as AdminOperationPlanScreen} from ${JSON.stringify(join(feature, 'AdminOperationPlanScreen.tsx'))};\nexport * from ${JSON.stringify(join(feature, 'service.ts'))};\nexport * from ${JSON.stringify(join(feature, 'model.ts'))};\nexport {db} from ${JSON.stringify(dbFile)};`, loader: 'ts', resolveDir: repoRoot },
  bundle: true, platform: 'node', target: 'node22', format: 'cjs', jsx: 'automatic', outfile: join(temporary, 'fixture.cjs'),
  define: {'import.meta.env': '{}','__APP_VERSION__':'"test"','__BUILD_DATE__':'"test"'}, nodePaths: [join(repoRoot, 'node_modules')], logLevel: 'silent',
  plugins: [{ name: 'test-boundary', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/\.\.\/services\/(remoteAuth|remoteSync|supabase)$/ }, args => ({ path: args.path.split('/').pop(), namespace: 'fixture-boundary' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture-boundary' }, args => ({
      contents: args.path === 'remoteAuth'
        ? 'export function onDriverAuthStateChange(fn){globalThis.__operationFixture.authEvent=fn;return ()=>{}} export async function getDriverStartupContext(){const f=globalThis.__operationFixture;return f.native ? {identity:f.identity,ownerId:f.user} : null;} export async function getDriverIdentity(){return globalThis.__operationFixture.identity;}'
        : args.path === 'remoteSync' ? 'export const runRemoteSync=()=>globalThis.__operationFixture.sync();' : 'export const driverAuthSupabase={auth:{getSession:async()=>({data:{session:{user:{id:globalThis.__operationFixture.sdkUser === false ? null : globalThis.__operationFixture.user}}}})}}; export const driverSupabase=globalThis.__operationFixture.client; export const adminAccessSupabase=globalThis.__operationFixture.client;', loader: 'js',
    }));
    builder.onResolve({ filter: /^\.\.\/\.\.\/db\/db$/ }, () => ({ path: dbFile }));
    builder.onResolve({ filter: /^\.\.\/\.\.\/app\/routeTrackingSignal$/ }, () => ({ path: join(repoRoot, 'src/app/routeTrackingSignal.ts') }));
    builder.onResolve({ filter: /^(react|react\/jsx-runtime|react-router-dom|dexie)$/ }, args => ({ path: require.resolve(args.path), external: true }));
  } }],
});
app = require(join(temporary, 'fixture.cjs'));
} catch (error) {
  rmSync(temporary, { recursive: true, force: true });
  throw error;
}
const cache = new (require('dexie'))('tracklog_confirmed_plans_v1');
cache.version(1).stores({plans:'id, [ownerUserId+deviceId]'});
const posted = new Map();
let callsToSender = 0;
let sent = [];
fixture.sync = async () => {
  callsToSender++;
  await app.synchronizeRemoteOutbox(fixture.user,async req => {
    const acks=[];
    for (const m of req.mutations) {
      sent.push(clone(m));
      const already=posted.get(m.mutationId);
      if (already) { assert.deepEqual(already.m,m); acks.push(already.ack); continue; }
      const ack={mutationId:m.mutationId,entityId:m.entityId,entityType:m.entityType,status:'applied',revision:1,changeSeq:posted.size+1};
      posted.set(m.mutationId,{m:clone(m),ack}); acks.push(ack);
      if (m.entityType==='event') {
        assert.ok(!fixture.events.has(m.entityId));
        fixture.events.set(m.entityId,{id:m.entityId,owner_user_id:ownerId,device_id:deviceId,...m.payload});
      }
    }
    if (fixture.dropAfterCommit && req.mutations.length) { fixture.dropAfterCommit=false; throw Error('synthetic response lost'); }
    return {protocolVersion:2,cursor:Math.max(req.cursor,posted.size),acks,changes:{},hasMore:false};
  });
  return {approvalStatus:'approved',authInitialized:true,deviceId,lastError:null};
};
function HomeControls() {
  const manager=app.useTripManager();
  const count=type=>manager.events.filter(e=>e.type===type).length;
  return React.createElement(app.StoppedView,{disabled:!!manager.activeOperation,loadActive:count('load_start')>count('load_end'),
    unloadActive:count('unload_start')>count('unload_end'),canStartLoad:true,canStartUnload:true,onToggle:manager.handleToggleEvent});
}

let rendered = null;

const flatten = node => node == null ? '' : typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(flatten).join('') : flatten(node.children ?? node.props?.children);
const screenText = () => flatten(rendered.toJSON());
const buttons = () => rendered.root.findAllByType('button');
function button(label) {
  const matches = buttons().filter(node => flatten(node.children).includes(label));
  assert.equal(matches.length, 1, `Expected one button containing ${label}; found ${matches.length}`);
  return matches[0];
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function drain() { for (let i = 0; i < 12; i++) await sleep(2); }
async function settle() {
  for (let i=0;i<3;i++) await act(async()=>{await drain();});
}
async function click(label) {
  await act(async () => { button(label).props.onClick(); await drain(); }); await settle();
}
async function unmount() {
  if (rendered) await act(async () => { rendered.unmount(); rendered = null; await drain(); });
}
async function mount(entry = '/operation-plan') {
  await unmount();
  await act(async () => {
    rendered = create(React.createElement(MemoryRouter, { initialEntries: [entry] },
      React.createElement(Routes, null,
        React.createElement(Route, { path: '/', element: React.createElement(HomeControls) }),
        React.createElement(Route, { path: '/operation-plan', element: React.createElement(app.OperationPlanScreen) }),
        React.createElement(Route, { path: '/admin/operation-plan', element: React.createElement(app.AdminOperationPlanScreen) }),
      )));
    await drain();
  });
  await settle();
}
async function reset({ cached = false } = {}) {
  await unmount();
  fixture.ownerRegistration=false; fixture.unreachable=false; fixture.offline = false; fixture.loseResponse = false; fixture.calls.length = 0; fixture.watchCalls = 0; fixture.clearCalls = 0;
  fixture.failEventId = null; fixture.now = jst('09:00'); fixture.position = { lat: 0, lng: 0, accuracy: 8 }; fixture.deferPosition = false; fixture.queuedPositions.length = 0;
  fixture.links.length=0; fixture.plans.clear(); fixture.plans.set(planId, asServerPlan()); fixture.events.clear();
  callsToSender=0; sent=[]; posted.clear(); fixture.dropAfterCommit=false; fixture.user=ownerId; fixture.native=true; fixture.sdkUser=false; fixture.approval='approved'; fixture.active=true;
  fixture.identity.deviceId=deviceId; fixture.identity.approvalStatus='approved';
  await cache.plans.clear();
  await app.db.events.clear(); await app.db.meta.clear();
  await app.db.events.add({ id: '77777777-7777-4777-8777-777777777777', tripId, type: 'trip_start', ts: new Date(jst('08:00')).toISOString(), extras: { odoKm: 1000 }, syncStatus: 'synced', __remoteSyncApply:true, originDeviceId:deviceId, ownerUserId: ownerId });
  await app.db.meta.put({ key: 'ui-existing-record-sentinel', value: 'must-stay', updatedAt: '2026-11-28T23:00:00.000Z' });
  for (const [key,value] of Object.entries({device_id:deviceId,driver_approval_status:'approved',activeTripId:tripId,
    remoteSyncBoundUserId:ownerId,['remoteSyncProtocolVersion:'+ownerId]:'2',['remoteSyncV2TripRevision:'+ownerId+':'+tripId]:'1'})) {
    await app.db.meta.put({key,value,updatedAt:new Date().toISOString()});
  }
  if (cached) await cache.plans.put(clone(storedPlan));
}
after(async () => {
  await unmount();
  await cache.close(); await app.db.close();
  Date.now = actualNow;
  delete globalThis.__operationFixture;
  rmSync(temporary, { recursive: true, force: true });
});


async function parked() {
  await act(async()=>{rendered.root.findByType('input').props.onChange({target:{checked:true}}); await drain();});
}
const rows=()=>app.db.events.where('tripId').equals(tripId).toArray();
const works=async()=>(await rows()).filter(e=>/^(un)?load_(start|end)$/.test(e.type));
async function wake(target=window, name='online') {
  await act(async()=>{target.dispatchEvent(new Event(name)); await drain(); await drain();});
}
test('出発前メモは圏外で保存・再表示でき、正式記録と混ざらない', async () => {
  await reset();
  await app.db.events.clear();
  const data = new Map();
  window.localStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  try {
    fixture.offline = true;
    await mount();
    assert.ok(screenText().includes('出発前の予定メモ'));
    const note = '架空倉庫A 09:00 積込\n架空倉庫B 10:00 荷卸し';
    await act(async () => { rendered.root.findByType('textarea').props.onChange({target:{value:note}}); });
    await click('この端末に保存');
    await mount();
    assert.ok(screenText().includes(note));
    assert.equal(rendered.root.findAllByType('button').some(b => /積込開始|計画を読み込む/.test(flatten(b.children))), false);
    assert.equal(fixture.watchCalls, 0);
    assert.equal(fixture.calls.length, 0);
    assert.equal(await app.db.events.count(), 0);

    await app.db.events.bulkAdd(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',tripId].map((id,i) =>
      ({id,tripId:id,type:'trip_start',ts:new Date(jst(i ? '08:00':'07:00')).toISOString(),extras:{odoKm:1000}})));
    await settle();
    assert.ok(screenText().includes('進行中の運行をひとつに特定できません'));
    assert.ok(!screenText().includes(note));
    await app.db.events.clear();
    await settle();
    assert.ok(screenText().includes(note));
    await click('このメモを消す');
    await mount();
    assert.ok(!screenText().includes(note));
    assert.equal(data.size, 0);
  } finally {
    delete window.localStorage;
  }
});

test('official work, route, report and scoped reconnect', async t => {
  await t.test('explicit entry loads verified plan, parked confirmation gates buttons',async()=>{
    await reset(); await mount();
    assert.ok(screenText().includes(tripId)); assert.equal(fixture.watchCalls,0);
    await click('計画を読み込む'); assert.ok(screenText().includes('架空倉庫A'),screenText());
    assert.ok(button('積込開始').props.disabled); assert.equal((await works()).length,0);
    await parked(); assert.equal(button('積込開始').props.disabled,false);
  });
  await t.test('offline persisted end, response lost after server commit, restart and automatic resume preserve IDs and daily report',async()=>{
    await reset({cached:true}); fixture.offline=true; await mount(); await parked();
    await click('積込開始'); fixture.now=jst('09:15'); await click('積込終了');
    assert.equal((await works()).length,2,screenText());
    const local=await works(), end=local.find(e=>e.type==='load_end');
    assert.equal(end.ownerUserId,ownerId); assert.equal(end.originDeviceId,deviceId);
    assert.equal(end.ts,new Date(jst('09:15')).toISOString()); assert.equal(fixture.watchCalls,2);
    await unmount(); app.db.close(); await app.db.open(); await mount();
    assert.ok(screenText().includes('架空倉庫B')); assert.ok(button('荷卸し開始').props.disabled);
    fixture.dropAfterCommit=true; fixture.offline=false; await wake();
    assert.equal(fixture.events.size,2); assert.ok((await works()).every(e=>e.syncStatus==='pending'));
    await unmount(); app.db.close(); await app.db.open(); fixture.offline=true; await mount(); fixture.offline=false;
    await wake(document,'visibilitychange');
    assert.ok((await works()).every(e=>e.syncStatus==='synced'),screenText());
    const copies=sent.filter(m=>m.entityId===end.id);
    assert.equal(copies.length,2); assert.deepEqual(copies[0],copies[1]); assert.equal(fixture.events.size,2);
    await parked(); fixture.now=jst('10:00'); fixture.position={lat:0,lng:.02,accuracy:8}; await click('荷卸し開始');
    fixture.now=jst('10:15'); await click('荷卸し終了'); await wake(); assert.equal(fixture.events.size,4);
    const report=app.buildTripDetailReportSnapshot({tripId,events:await rows(),dayRuns:[],fallbackLabel:'TEST-001'},'',new Date(jst('10:30')).toISOString());
    const daily=report.days.flatMap(d=>d.events);
    const day=app.buildTripHistoryDays(await rows(),new Date(jst('10:30')).toISOString(),tripId)[0];
    const html=require('react-dom/server').renderToStaticMarkup(React.createElement(app.TripDayReport,{day,km:0}));
    const detailed=require('react-dom/server').renderToStaticMarkup(React.createElement(app.TripDayReport,{day,km:0,showOperationIds:true}));
    assert.ok(!html.includes('正式イベントID'));
    assert.equal(rendered.root.findAllByType('a').find(a=>flatten(a.children).includes('この運行の日報')).props.href,'/trip/'+tripId+'?operationPlan=1');
    for (const row of await works()) {
      assert.ok(detailed.includes('<code>'+row.id+'</code>'));
      assert.equal(daily.filter(e=>e.type===row.type && e.ts===row.ts).length,1);
      assert.equal(JSON.parse(report.rawJson).sourceEvents.filter(e=>e.id===row.id && e.ts===row.ts).length,1);
      assert.ok(html.includes('data-event-id="'+row.id+'"')); assert.ok(html.includes(row.ts));
    }
    const fixes=fixture.watchCalls;
    await mount('/operation-plan?read=1&plan='+planId); await click('サーバーから読み直す');
    for(const e of await works()) assert.ok(screenText().includes(e.id),screenText());
    assert.match(screenText(),/QA-20261129-01/); assert.match(screenText(),/09:15/); assert.match(screenText(),/全工程完了/);
    assert.equal(fixture.watchCalls,fixes); fixture.events.delete(end.id);
    await click('サーバーから読み直す'); assert.ok(!screenText().includes(end.id));
    assert.equal((await works()).length,4);
  });
  await t.test('Wi-Fi with unreachable server retains verified cache and official timestamps',async()=>{
    await reset({cached:true}); fixture.unreachable=true; await mount();
    assert.match(screenText(),/端末で確認済み/);
    await parked(); await click('積込開始'); assert.equal((await works()).length,1);
    assert.equal(callsToSender,0); fixture.unreachable=false; await wake();
    assert.equal(fixture.events.size,1);
  });
  await t.test('failed anchor transaction rolls back the new official event, then records once',async()=>{
    await reset({cached:true}); fixture.offline=true; await mount(); await parked();
    const fail=()=>{throw Error('synthetic local storage failure');};
    app.db.routePoints.hook('creating',fail);
    try { await click('積込開始'); assert.equal((await works()).length,0); }
    finally {app.db.routePoints.hook('creating').unsubscribe(fail);}
    await click('積込開始'); assert.equal((await works()).length,1);
  });
  await t.test('home alone records all four work events with its original shape and no plan calls', async () => {
    await reset(); fixture.offline=true;
    const provider=navigator.geolocation; navigator.geolocation=null;
    try {
      await mount('/');
      for (const label of ['積込開始','積込終了','荷卸開始','荷卸終了']) await click(label);
      const saved=await works();
      assert.deepEqual(saved.map(e=>e.type).sort(), ['load_end','load_start','unload_end','unload_start']);
      for (const kind of ['load','unload']) {
        const pair=saved.filter(e=>e.type.startsWith(kind+'_'));
        assert.ok(pair[0].extras[kind+'SessionId']);
        assert.equal(pair[0].extras[kind+'SessionId'],pair[1].extras[kind+'SessionId']);
      }
      assert.equal(new Set(saved.map(e=>e.id)).size,4);
      assert.ok(saved.every(e=>e.syncStatus==='pending' && !e.originDeviceId && !e.extras?.fixObservedAt));
      assert.equal(fixture.calls.length,0);
    } finally {navigator.geolocation=provider;}
  });
  await t.test('actual parked home control and plan share official session; unknown position preserves times',async()=>{
    await reset({cached:true}); fixture.offline=true; fixture.position=null;
    // The home one-shot uses its normal missing-provider fallback; no real positions are requested.
    const provider=navigator.geolocation; navigator.geolocation=null;
    try {
      await mount('/'); await click('積込開始');
      assert.equal((await works()).length,1);
      await mount(); await parked(); fixture.now=Date.parse((await works())[0].ts)+900000; await click('積込終了');
      const saved=await works(); assert.equal(saved.length,2);
      assert.equal(saved[0].extras.loadSessionId,saved[1].extras.loadSessionId);
      assert.ok(saved.every(e=>!e.geo));
      assert.match(screenText(),/位置を取得できていません/);
      assert.ok(saved.every(e=>screenText().includes(e.id)));
    } finally { navigator.geolocation=provider; }
  });
  await t.test('ambiguous stop leaves two official work timestamps intact',async()=>{
    await reset({cached:true}); fixture.offline=true;
    const p=clone(storedPlan); p.body.stops.push({...p.body.stops[0],id:crypto.randomUUID(),label:'架空倉庫C'}); await cache.plans.put(p);
    await mount(); await parked(); await click('積込開始'); fixture.now=jst('09:15'); await click('積込終了');
    assert.equal((await works()).length,2); assert.match(screenText(),/候補が複数/);
    assert.ok(!(await app.localSnapshot(p)).events.some(e=>!e.id));
    assert.ok(app.derivePairs(p.body,(await app.localSnapshot(p)).events).every(x=>!x.complete));
  });
  await t.test('driver explicitly assigns a synced pending pair and reads it on another screen without changing formal events', async () => {
    await reset({cached:true}); fixture.position=null;
    await mount(); await parked(); await click('積込開始'); fixture.now=jst('09:15'); await click('積込終了');
    await wake(); await settle();
    const saved=clone(await works()), serverRows=clone([...fixture.events.values()]);
    assert.equal(saved.length,2); assert.equal(serverRows.length,2);
    const choose=()=>rendered.root.findByType('select');
    await act(async()=>{choose().props.onChange({target:{value:planBody.stops[0].id}});});
    assert.equal(fixture.links.length,0);
    await click('に紐付けて確定');
    assert.equal(fixture.links.length,1,screenText());
    assert.deepEqual(await works(),saved); assert.deepEqual([...fixture.events.values()],serverRows);
    assert.ok(screenText().includes('完了（本人確認）'),screenText());
    await mount('/operation-plan?read=1&plan='+planId); await click('サーバーから読み直す');
    assert.ok(screenText().includes('完了（本人確認）')); assert.equal(rendered.root.findAllByType('select').length,0);
    assert.ok(saved.every(e=>screenText().includes(e.id)));
  });
  await t.test('unplanned and ambiguous synced pairs require an explicit choice; competing confirmations save one link', async () => {
    for (const ambiguous of [false,true]) {
      await reset({cached:true});
      const selected=clone(storedPlan);
      if (ambiguous) selected.body.stops.push({...selected.body.stops[0],id:crypto.randomUUID(),label:'架空倉庫C'});
      else fixture.position={lat:5,lng:5,accuracy:4};
      fixture.plans.set(planId,{...asServerPlan(),body:selected.body});
      await cache.plans.put(selected);
      await mount(); await parked(); await click('積込開始'); fixture.now=jst('09:15'); await click('積込終了');
      await wake(); await settle();
      const server=await app.readRemotePlan(planId);
      const [pair]=app.derivePairs(server.plan.body,server.events,server.plan.links);
      assert.equal(pair.canAssign,true); assert.match(pair.reason,ambiguous?/候補が複数/:/予定外/);
      assert.equal(fixture.links.length,0);
      const attempts=await Promise.allSettled([0,1].map(()=>app.confirmStopLink(server.plan,pair,planBody.stops[0].id,()=>true)));
      assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
      assert.equal(fixture.links.length,1); assert.equal(fixture.events.size,2);
    }
  });
  await t.test('stale home action, tab race, provider pause or scope switch cannot append unexpected events',async()=>{
    await reset({cached:true}); fixture.offline=true; await mount(); await parked();
    const prior=(await app.localSnapshot(storedPlan)).events;
    const action=()=>app.recordOperation(storedPlan,'load','start',prior,()=>true);
    const both=await Promise.allSettled([action(),action()]);
    assert.equal(both.filter(r=>r.status==='fulfilled').length,1); assert.equal((await works()).length,1);
    for (const change of ['device','owner','trip','hidden']) {
      await reset({cached:true}); fixture.offline=true; await mount(); await parked(); fixture.deferPosition=true;
      await act(async()=>{button('積込開始').props.onClick();await drain();});
      assert.equal(fixture.queuedPositions.length,1);
      if(change==='device') fixture.identity.deviceId='fixture-other-device';
      if(change==='owner') fixture.user=crypto.randomUUID();
      if(change==='trip') await app.db.events.add({id:crypto.randomUUID(),type:'trip_end',tripId,ts:new Date().toISOString(),syncStatus:'pending'});
      if(change==='hidden') {document.visibilityState='hidden'; await wake(document,'visibilitychange');}
      await act(async()=>{fixture.queuedPositions.shift()();await drain();}); assert.equal((await works()).length,0,change);
      document.visibilityState='visible';
    }
  });
  await t.test('reconnect requires matching server and local approval, device and trip',async()=>{
    await reset({cached:true}); fixture.offline=true; await mount(); await parked(); await click('積込開始');
    fixture.offline=false; fixture.active=false; await wake(); assert.equal(callsToSender,0);
    fixture.active=true; fixture.approval='rejected'; await click('計画を読み込む'); await wake(); assert.equal(callsToSender,0);
    fixture.approval='approved'; fixture.offline=true; await cache.plans.put(clone(storedPlan)); await mount(); fixture.user=crypto.randomUUID(); fixture.offline=false; await wake(); assert.equal(callsToSender,0);
    fixture.user=ownerId; fixture.identity.deviceId='another'; await wake(); assert.equal(callsToSender,0);
    fixture.identity.deviceId=deviceId; await click('同期する'); await settle(); assert.equal(fixture.events.size,1,screenText());
    assert.equal(fixture.watchCalls,1);
  });
  await t.test('formal writer refuses an event UUID collision without overwriting the original',async()=>{
    await reset({cached:true}); fixture.offline=true;
    const original=(await rows())[0];
    const saved=crypto.randomUUID;
    try {
      crypto.randomUUID=()=>original.id;
      await assert.rejects(()=>app.startLoad({tripId,occurredAt:new Date(fixture.now).toISOString()}));
    } finally {crypto.randomUUID=saved;}
    assert.deepEqual((await rows())[0],original); assert.equal((await works()).length,0);
  });
  await t.test('closed or ambiguous local trip never becomes initial target',async()=>{
    await reset({cached:true});
    await app.db.events.add({id:crypto.randomUUID(),type:'trip_end',tripId,ts:new Date().toISOString(),syncStatus:'pending'});
    await mount(); assert.ok(!screenText().includes('架空倉庫A'));
    assert.ok(screenText().includes('出発前の予定メモ'));
    assert.equal(buttons().some(b => flatten(b.children).includes('計画を読み込む')), false);
    await reset({cached:true});
    await app.db.events.add({id:crypto.randomUUID(),type:'trip_start',tripId:crypto.randomUUID(),ts:new Date().toISOString(),syncStatus:'pending'});
    await mount(); assert.ok(!screenText().includes('架空倉庫A'));
    assert.ok(screenText().includes('進行中の運行をひとつに特定できません'));
    assert.equal(buttons().some(b => flatten(b.children).includes('計画を読み込む')), false);
  });
  await t.test('browser has its own session; native offline authorization cannot be borrowed',async()=>{
    await reset({cached:true}); fixture.native=false; fixture.sdkUser=false;
    await mount(); assert.ok(!screenText().includes(planBody.serviceNumber));
    await assert.rejects(()=>app.readOperationContext());
    fixture.sdkUser=true; await mount(); assert.ok(screenText().includes(planBody.serviceNumber),screenText());
  });
  await t.test('driver registers own active trip from the normal screen; lost response reads back once', async () => {
    await reset(); fixture.plans.clear(); fixture.ownerRegistration=true;
    await mount();
    assert.match(screenText(), /自分で工程表を登録/);
    const form = () => rendered.root.findByType('form');
    assert.equal(form().findAllByType('fieldset')[0].props.disabled,true);
    await act(async () => {
      const [confirm] = rendered.root.findAllByType('input').filter(el => el.props.type === 'checkbox');
      confirm.props.onChange({target:{checked:true}});
    });
    await act(async () => {
      const values = ['架空便', '架空倉庫A', '2026-11-29T09:00', '2026-11-29T08:45', '2026-11-29T09:15', '0, 0'];
      form().findAllByType('input').forEach((input,i) => input.props.onChange({target:{value:values[i]}}));
    });
    fixture.loseResponse=true;
    await act(async () => { form().props.onSubmit({preventDefault(){}}); await drain(); });
    await settle();
    assert.match(screenText(), /保存結果を確認しました/);
    assert.equal(fixture.plans.size,1);
    const [saved]=fixture.plans.values();
    assert.equal(saved.trip_id,tripId); assert.equal(saved.device_id,deviceId); assert.equal(saved.body.confirmedBy,ownerId);
    assert.equal(saved.body.stops[0].scheduledAt,jst('09:00'));
    assert.equal(fixture.watchCalls,0);
    assert.equal(fixture.calls.filter(x=>x.table==='tracklog_operation_plans' && x.mode==='upsert').length,1);
    assert.equal((await works()).length,0);
    assert.equal((await cache.plans.get(saved.id)).body.serviceNumber,'架空便');
  });
  await t.test('registration requires independently supplied trip ID and administrator confirmation',async()=>{
    await reset(); fixture.plans.clear(); await mount('/admin/operation-plan');
    const {confirmedAt,confirmedBy,...draft}=planBody;
    await act(async()=>{rendered.root.findByType('textarea').props.onChange({target:{value:JSON.stringify({ownerUserId:ownerId,deviceId,plan:draft})}});});
    const inputs=rendered.root.findAllByType('input'), check=inputs.find(x=>x.props.type==='checkbox'), field=inputs.find(x=>x!==check);
    assert.ok(button('運行係として確認し登録').props.disabled);
    for(const id of [crypto.randomUUID(),tripId]){
      await act(async()=>field.props.onChange({target:{value:id}})); await act(async()=>check.props.onChange({target:{checked:true}}));
      await click('運行係として確認し登録'); assert.equal(fixture.plans.size,id===tripId?1:0);
    }
  });
});
