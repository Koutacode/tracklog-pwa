import Dexie, { type Table } from 'dexie';
import { db } from '../../db/db';
import { startLoad, endLoad, startUnload, endUnload } from '../../db/repositories';
import type { AppEvent } from '../../domain/types';
import { driverSupabase, driverAuthSupabase, adminAccessSupabase } from '../../services/supabase';
import { runRemoteSync } from '../../services/remoteSync';
import { getDriverIdentity, getDriverStartupContext } from '../../services/remoteAuth';
import { getDriverAuthIntentGeneration } from '../../services/driverAuthMutationLock';
import { ROUTE_TRACKING_SYNC_EVENT } from '../../app/routeTrackingSignal';
import { parsePlan, derivePairs, type Plan, type Fix, type WorkEvent, type WorkPair, type StopLink } from './model';
import { equalContent } from './equal';

export type StoredPlan = { id: string; deviceId: string; ownerUserId: string; body: Plan; links?: StopLink[] };
type Context = { deviceId: string; ownerUserId: string; tripId: string | null; noOpenTrip: boolean };
class PlanCache extends Dexie {
  plans!: Table<StoredPlan, string>;
  constructor() {
    super('tracklog_confirmed_plans_v1');
    this.version(1).stores({ plans: 'id, [ownerUserId+deviceId]' });
  }
}
const store = new PlanCache();
const LINK_TABLE = 'tracklog_operation_links';
const PLAN_TABLE = 'tracklog_operation_plans';
const kinds = ['load_start', 'load_end', 'unload_start', 'unload_end'] as const;
function client() {
  if (!driverSupabase) throw new Error('同期先を確認してください。');
  return driverSupabase;
}
function planMatches(p: StoredPlan, c: Context) {
  return p.ownerUserId === c.ownerUserId && p.deviceId === c.deviceId && p.body.tripId === c.tripId;
}
async function activeTrip(owner: string, device: string) {
  const starts = await db.events.where('type').equals('trip_start').toArray();
  const ends = await db.events.where('type').equals('trip_end').toArray();
  const closed = new Set(ends.map(e => e.tripId));
  const open = starts.filter(e => !closed.has(e.tripId));
  const [start] = open;
  if (open.length !== 1 || (start.ownerUserId && start.ownerUserId !== owner)
      || (start.originDeviceId && start.originDeviceId !== device)) return { tripId: null, noOpenTrip: open.length === 0 };
  return { tripId: start.tripId, noOpenTrip: false };
}
async function localContext(owner: string, device: string): Promise<Context> {
  const [bound, registered, approved] = await db.meta.bulkGet(['remoteSyncBoundUserId', 'device_id', 'driver_approval_status']);
  if (bound?.value !== owner || registered?.value !== device || approved?.value !== 'approved') {
    throw new Error('正式同期の本人・承認端末を確認してください。');
  }
  return { ownerUserId: owner, deviceId: device, ...await activeTrip(owner, device) };
}
export async function readOperationContext(): Promise<Context> {
  const native = await getDriverStartupContext();
  const identity = native?.identity ?? await getDriverIdentity();
  // Android's SDK session can be hidden while offline; the installed credential retains its owner.
  const auth = native ? null : await driverAuthSupabase?.auth.getSession();
  const user = auth?.data.session?.user;
  const owner = native ? native.ownerId : !auth?.error && !user?.is_anonymous ? user?.id : null;
  const device = identity.deviceId;
  if (!identity.configured || !identity.authInitialized || !identity.profileComplete || identity.approvalStatus !== 'approved'
      || !device || !owner) throw new Error('本人と端末の承認を確認してください。');
  return db.transaction('r', db.events, db.meta, () => localContext(owner, device));
}
async function requireContext(plan: StoredPlan) {
  if (!planMatches(plan, await readOperationContext())) throw new Error('本人・端末・進行中の運行が変わりました。');
}
function fromPlanRow(row: any): StoredPlan {
  const body = parsePlan(row?.body);
  if (row.id !== body.id || row.trip_id !== body.tripId || !row.device_id || !row.owner_user_id) throw new Error('工程表の紐付けを確認してください。');
  return { id: row.id, deviceId: row.device_id, ownerUserId: row.owner_user_id, body };
}
export async function loadCachedPlan(c: Context) {
  const plans = (await store.plans.where('[ownerUserId+deviceId]').equals([c.ownerUserId, c.deviceId]).toArray()).filter(p => planMatches(p, c));
  if (plans.length > 1) throw new Error('工程表が複数あります。');
  return plans[0] ?? null;
}
export class PlanTransportUnavailable extends Error {}
function requireTransport(response: { error: unknown; status: number }) {
  if (response.error && response.status === 0) throw new PlanTransportUnavailable('通信できないため、端末で確認済みの工程表を表示します。');
}
async function serverActive(p: StoredPlan) {
  const header = await client().from('trip_headers').select('trip_id').eq('trip_id', p.body.tripId)
    .eq('owner_user_id', p.ownerUserId).eq('device_id', p.deviceId).eq('status','active').is('end_ts', null).maybeSingle();
  requireTransport(header);
  if (header.error) throw new Error('同期先で進行中の対象便を確認できません。');
  if (!header.data) {
    await store.plans.delete(p.id);
    throw new Error('同期先に進行中の対象便がありません。');
  }
}
export async function fetchConfirmedPlan(c: Context, cache = true) {
  if (!c.tripId) return null;
  const result = await client().from(PLAN_TABLE).select('*').eq('owner_user_id', c.ownerUserId)
    .eq('device_id', c.deviceId).eq('trip_id', c.tripId).limit(2);
  if (result.error || (result.data?.length ?? 0) > 1) throw new Error('確認済み工程表を特定できません。');
  if (!result.data?.length) {
    if (cache) {
      const cached = await loadCachedPlan(c);
      if (cached) await store.plans.delete(cached.id);
    }
    return null;
  }
  const plan = fromPlanRow(result.data[0]);
  if (!planMatches(plan, c)) throw new Error('対象が一致しません。');
  await serverActive(plan);
  const links = await client().from(LINK_TABLE)
    .select('pair_id,stop_id,start_id,end_id,start_at,end_at').eq('plan_id', plan.id);
  requireTransport(links);
  if (links.error) throw new Error('予定との紐付けを取得できません。');
  plan.links = links.data ?? [];
  await requireContext(plan);
  if (cache) await store.plans.put(plan);
  return plan;
}
type OfficialRow = Pick<AppEvent,'id'|'tripId'|'type'|'ts'|'extras'|'geo'|'ownerUserId'|'originDeviceId'>;
function project(p: StoredPlan, rows: OfficialRow[]): WorkEvent[] {
  return rows.filter(e => kinds.some(type => type === e.type)).map(e => {
    if (e.tripId !== p.body.tripId || (e.ownerUserId && e.ownerUserId !== p.ownerUserId)
        || (e.originDeviceId && e.originDeviceId !== p.deviceId)) throw new Error('正式イベントの所有者・端末・運行を確認してください。');
    const [kind, edge] = e.type.split('_') as [WorkEvent['kind'], WorkEvent['edge']];
    const session = e.extras?.[kind + 'SessionId'];
    const observedAt = e.extras?.fixObservedAt;
    const hasSession = typeof session === 'string' && !!session;
    const fix = hasSession && e.geo && typeof e.geo.accuracy === 'number' && typeof observedAt === 'number'
      ? { lat: e.geo.lat, lng: e.geo.lng, accuracy: e.geo.accuracy, observedAt } : null;
    return { id: e.id, tripId: e.tripId, deviceId: p.deviceId, ownerUserId: p.ownerUserId,
      planId: p.id, pairId: hasSession ? session : e.id, recordedAt: Date.parse(e.ts), kind, edge, fix };
  });
}
export async function localSnapshot(p: StoredPlan) {
  return db.transaction('r', db.events, db.meta, async () => {
    if (!planMatches(p, await localContext(p.ownerUserId, p.deviceId))) throw new Error('運行が変わりました。');
    const rows = (await db.events.where('tripId').equals(p.body.tripId).toArray()).filter(e => kinds.some(k => k === e.type));
    return { events: project(p, rows), pending: rows.filter(e => e.syncStatus !== 'synced').length };
  });
}
/** Called only by an explicit operation button, cancelled on trip change. */
async function captureButtonFix(tripId: string): Promise<Fix | null> {
  if (await readOperationContext().then(c => c.tripId) !== tripId || !navigator.geolocation) return null;
  return new Promise(resolve => {
    let finished = false;
    let watchId: number | null = null;
    const finish = (fix: Fix | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      window.removeEventListener(ROUTE_TRACKING_SYNC_EVENT, onTripChange);
      if (watchId != null) navigator.geolocation.clearWatch(watchId);
      resolve(fix);
    };
    const onTripChange = () => { void readOperationContext().then(c => c.tripId).then(active => { if (active !== tripId) finish(null); }).catch(() => finish(null)); };
    const timeout = setTimeout(() => finish(null), 8000);
    window.addEventListener(ROUTE_TRACKING_SYNC_EVENT, onTripChange);
    try {
      watchId = navigator.geolocation.watchPosition(position => {
        const { latitude: lat, longitude: lng, accuracy } = position.coords;
        const observedAt = Math.trunc(position.timestamp);
        const usable = [lat, lng, accuracy, observedAt].every(Number.isFinite)
          && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && accuracy > 0 && observedAt >= 0;
        void readOperationContext().then(c => c.tripId).then(active => finish(active === tripId && usable
          ? { lat, lng, accuracy, observedAt } : null)).catch(() => finish(null));
      }, () => finish(null), { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 });
      if (finished && watchId != null) navigator.geolocation.clearWatch(watchId);
    } catch { finish(null); }
  });
}


export async function recordOperation(p: StoredPlan, kind: WorkEvent['kind'], edge: WorkEvent['edge'], displayed: WorkEvent[], stillParked: () => boolean) {
  const occurredAt = new Date(Date.now()).toISOString();
  const intent = getDriverAuthIntentGeneration();
  await requireContext(p);
  if (!stillParked()) throw new Error('停車中に操作してください。');
  const fix = await captureButtonFix(p.body.tripId);
  await requireContext(p);
  const cached = await store.plans.get(p.id);
  if (!cached || !equalContent(cached, p)) throw new Error('有効な工程表を再度読み込んでください。');
  const write = kind === 'load' ? (edge === 'start' ? startLoad : endLoad) : (edge === 'start' ? startUnload : endUnload);
  await db.transaction('rw', db.events, db.meta, db.routePoints, async () => {
    const latest = await localSnapshot(p);
    const sorted = (events: WorkEvent[]) => [...events].sort((a,b) => a.id.localeCompare(b.id));
    if (intent !== getDriverAuthIntentGeneration() || !stillParked() || !equalContent(sorted(latest.events), sorted(displayed))) {
      throw new Error('記録または画面が変わりました。正式な履歴を確認してください。');
    }
    await write({ tripId: p.body.tripId, occurredAt, source: { ownerUserId: p.ownerUserId, originDeviceId: p.deviceId }, ...(fix ? {
      geo: { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy }, fixObservedAt: fix.observedAt,
    } : {}) });
    if (intent !== getDriverAuthIntentGeneration() || !stillParked()) {
      throw new Error('確定前に操作条件が変わりました。');
    }
  });
}
export async function verifyRemoteTarget(p: StoredPlan) {
  await requireContext(p);
  if (navigator.onLine === false) throw new Error('圏外です。正式記録は端末に保存されています。');
  await serverActive(p);
  const approved = await client().from(PLAN_TABLE).select('id').eq('id', p.id)
    .eq('owner_user_id',p.ownerUserId).eq('device_id',p.deviceId).eq('trip_id',p.body.tripId).maybeSingle();
  const profile = await client().from('device_profiles').select('device_id').eq('device_id',p.deviceId)
    .eq('auth_user_id',p.ownerUserId).eq('approval_status','approved').maybeSingle();
  requireTransport(approved); requireTransport(profile);
  if (approved.error || profile.error) throw new Error('運行と端末の承認を再確認できません。');
  if (!approved.data || !profile.data) {
    await store.plans.delete(p.id);
    throw new Error('運行または端末の承認が取り消されています。');
  }
  await requireContext(p);
}
export async function retryOfficialSync(p: StoredPlan, current: () => boolean = () => true) {
  await verifyRemoteTarget(p);
  if (!current()) return;
  const state = await runRemoteSync('operation-plan-retry');
  if (state.lastError || !state.authInitialized || state.approvalStatus !== 'approved' || state.deviceId !== p.deviceId) {
    throw new Error('正式同期が完了していません。');
  }
}
export async function readRemotePlan(id: string) {
  const c = await readOperationContext();
  if (!c.tripId) throw new Error('進行中の運行を確認してください。');
  const plan = await fetchConfirmedPlan(c, false);
  if (!plan || plan.id !== id) throw new Error('運行と工程表が一致しません。');
  const rows: OfficialRow[] = [];
  let lastId = '';
  for (;;) {
    let query = client().from('trip_events').select('id,trip_id,device_id,owner_user_id,type,ts,extras,geo')
      .eq('trip_id', c.tripId).eq('owner_user_id', c.ownerUserId).eq('device_id', c.deviceId).in('type', kinds)
      .order('id').limit(200);
    if (lastId) query = query.gt('id',lastId);
    const { data, error } = await query;
    if (error) throw new Error('正式な作業記録を取得できません。');
    for (const r of data ?? []) rows.push({ id: r.id, tripId: r.trip_id, ownerUserId: r.owner_user_id, originDeviceId: r.device_id,
      type: r.type, ts: r.ts, extras: r.extras, geo: r.geo });
    if (!data?.length || data.length < 200) break;
    lastId = data[data.length-1].id;
  }
  await requireContext(plan);
  return { plan, events: project(plan, rows) };
}
/** Uses the installed driver's existing session, never a separate admin credential. */
export async function registerDriverPlan(
  draft: Pick<Plan, 'id' | 'tripId' | 'serviceNumber' | 'stops'>,
  stillParked: () => boolean,
) {
  const generation = getDriverAuthIntentGeneration();
  const c = await readOperationContext();
  if (!c.tripId || draft.tripId !== c.tripId) throw new Error('進行中の運行を確認してください。');
  const { confirmedBy: _by, confirmedAt: _at, ...body } = parsePlan({
    ...draft, confirmedBy: c.ownerUserId, confirmedAt: new Date().toISOString(),
  });
  const expected: StoredPlan = { id: body.id, ownerUserId: c.ownerUserId, deviceId: c.deviceId,
    body: { ...body, confirmedBy: c.ownerUserId, confirmedAt: new Date().toISOString() } };
  await serverActive(expected);
  await requireContext(expected);
  if (generation !== getDriverAuthIntentGeneration() || !stillParked()) {
    throw new Error('停車状態または本人・対象便が変わりました。');
  }
  const submitted = await client().from(PLAN_TABLE).upsert({
    id: body.id, owner_user_id: c.ownerUserId, device_id: c.deviceId, trip_id: c.tripId, body,
  }, { onConflict: 'id', ignoreDuplicates: true });
  // A dropped response can mean the request committed. Read back the same record,
  // including the full contents, before calling it a success or permitting a retry.
  const saved = await fetchConfirmedPlan(c, false);
  if (!saved) {
    if (submitted.error) throw new Error('登録を確認できません。通信、端末承認、運行開始の同期を確認してください。');
    throw new Error('保存結果を確認できません。「計画を読み込む」で確認してください。');
  }
  const { confirmedAt: _savedAt, confirmedBy, ...savedBody } = saved.body;
  if (confirmedBy !== c.ownerUserId || !equalContent(savedBody, body)) {
    throw new Error('この便には別の工程表が登録済みです。上書きせず「計画を読み込む」で確認してください。');
  }
  await requireContext(saved);
  if (generation !== getDriverAuthIntentGeneration()) throw new Error('本人・対象便を確認できません。');
  await store.plans.put(saved);
  return saved;
}

export async function registerConfirmedPlan(json: string, expectedTripId: string): Promise<string> {
  if (!adminAccessSupabase) throw new Error('管理者の認証を確認してください。');
  const input = JSON.parse(json);
  const body = parsePlan({ ...input.plan, id: input.plan?.id, confirmedBy: 'pending-server-confirmation', confirmedAt: new Date().toISOString() });
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidPattern.test(input.ownerUserId) || typeof input.deviceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,179}$/.test(input.deviceId)) throw new Error('所有者と端末を確認してください。');
  if (expectedTripId.trim() !== body.tripId) throw new Error('運転者から受け取った運行IDと一致しません。');
  const { confirmedBy: _by, confirmedAt: _at, ...unconfirmed } = body;
  const { error } = await adminAccessSupabase.from(PLAN_TABLE).upsert({ id: body.id, owner_user_id: input.ownerUserId, device_id: input.deviceId, trip_id: body.tripId, body: unconfirmed }, { onConflict: 'id', ignoreDuplicates: true });
  if (error) throw new Error('計画を登録できません。運行・所有者・管理者権限を確認してください。');
  const saved = await adminAccessSupabase.from(PLAN_TABLE).select('*').eq('id', body.id).single();
  if (saved.error || !saved.data) throw new Error('計画の保存結果を読み戻せません。同じ工程表IDで再確認してください。');
  const checked = fromPlanRow(saved.data);
  const { confirmedBy: _savedBy, confirmedAt: _savedAt, ...savedBody } = checked.body;
  if (checked.ownerUserId !== input.ownerUserId || checked.deviceId !== input.deviceId || !equalContent(savedBody, unconfirmed)) throw new Error('同じ工程表IDに異なる計画が保存されています。運行係の確認が必要です。');
  return checked.id;
}

export async function confirmStopLink(plan: StoredPlan, displayed: WorkPair, stopId: string, stillParked: () => boolean) {
  const generation = getDriverAuthIntentGeneration();
  await requireContext(plan);
  const server = await readRemotePlan(plan.id);
  const pairs = derivePairs(server.plan.body, server.events, server.plan.links);
  const pair = pairs.find(p => p.pairId === displayed.pairId);
  const stop = plan.body.stops.find(s => s.id === stopId);
  if (!pair?.canAssign || !pair.start || !pair.end || !stop || stop.kind !== pair.kind ||
      !equalContent(pair.start, displayed.start) || !equalContent(pair.end, displayed.end) ||
      pairs.some(p => p !== pair && p.stopId === stopId)) {
    throw new Error('正式記録が未同期、変更済み、または予定が使用済みです。読み直してください。');
  }
  await requireContext(plan);
  if (generation !== getDriverAuthIntentGeneration() || !stillParked()) throw new Error('停車状態と本人・対象便を確認してください。');
  const { error } = await client().from(LINK_TABLE).insert({
    plan_id: plan.id, pair_id: pair.pairId, stop_id: stopId, start_id: pair.start.id, end_id: pair.end.id,
    start_at: new Date(pair.start.recordedAt).toISOString(), end_at: new Date(pair.end.recordedAt).toISOString(),
  });
  if (error) throw new Error('紐付けを確認できません。同じ操作を繰り返す前に計画を読み直してください。');
}
