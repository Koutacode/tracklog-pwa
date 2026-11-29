/** Pure operation-plan validation and conservative matching. No persistence or location requests. */
export type WorkKind = 'load' | 'unload';
export type PlanStop = {
  id: string;
  kind: WorkKind;
  label: string;
  scheduledAt: number;
  windowStart: number;
  windowEnd: number;
  lat: number;
  lng: number;
  radiusM: number;
};
export type Plan = {
  id: string;
  tripId: string;
  serviceNumber: string;
  verificationId?: string;
  confirmedBy: string;
  confirmedAt: string;
  stops: PlanStop[];
};
export type Fix = { lat: number; lng: number; accuracy: number; observedAt: number };
export type WorkEvent = {
  id: string;
  ownerUserId: string;
  deviceId: string;
  planId: string;
  tripId: string;
  pairId: string;
  kind: WorkKind;
  edge: 'start' | 'end';
  recordedAt: number;
  fix: Fix | null;
};
export type StopMatch = { stopId: string | null; reason: string };
export type StopLink = {
  pair_id: string; stop_id: string; start_id: string; end_id: string;
  start_at: string; end_at: string;
};
export type WorkPair = {
  canAssign?: boolean;
  manual?: boolean;
  pairId: string;
  kind: WorkKind;
  start: WorkEvent | null;
  end: WorkEvent | null;
  stopId: string | null;
  complete: boolean;
  reason: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TIME = 253402300799999; // End of year 9999, in epoch milliseconds.
const PLAN_KEYS = ['id', 'tripId', 'serviceNumber', 'confirmedBy', 'confirmedAt', 'stops'];
const STOP_KEYS = ['id', 'kind', 'label', 'scheduledAt', 'windowStart', 'windowEnd', 'lat', 'lng', 'radiusM'];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIME;
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isKind = (v: unknown): v is WorkKind => v === 'load' || v === 'unload';
const sameUuid = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const validLatitude = (v: unknown): v is number => isFiniteNumber(v) && v >= -90 && v <= 90;
const validLongitude = (v: unknown): v is number => isFiniteNumber(v) && v >= -180 && v <= 180;
function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) {
    throw new Error(`${field}を確認してください`);
  }
  return v.trim();
}
function exactKeys(v: Record<string, unknown>, allowed: readonly string[], field: string) {
  if (Object.keys(v).some(key => !allowed.includes(key)) || allowed.some(key => !Object.prototype.hasOwnProperty.call(v, key))) {
    throw new Error(`${field}の項目が不正です`);
  }
}
function uuid(v: unknown, field: string): string {
  if (!isUuid(v)) throw new Error(`${field}はUUID形式で指定してください`);
  return v.toLowerCase();
}
function epoch(v: unknown, field: string): number {
  if (!isTime(v)) throw new Error(`${field}の時刻が不正です`);
  return v;
}
function confirmedTimestamp(value: unknown): string {
  const v = text(value, '確認日時', 40);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (!m) throw new Error('確認日時はタイムゾーン付きISO日時で指定してください');
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const offset = m[8] === 'Z' ? null : m[8].slice(1).split(':').map(Number);
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > lastDay || hour > 23 || minute > 59 || second > 59
      || (offset && (offset[0] > 23 || offset[1] > 59)) || !isTime(Date.parse(v))) {
    throw new Error('確認日時が不正です');
  }
  return new Date(v).toISOString();
}

/** Only a complete, explicitly confirmed plan is accepted. Returns a detached normalized value. */
export function parsePlan(value: unknown): Plan {
  if (!isRecord(value)) throw new Error('工程表はオブジェクトで指定してください');
  const { verificationId, ...required } = value;
  exactKeys(required, PLAN_KEYS, '工程表');
  const reference = verificationId === undefined ? undefined : text(verificationId, '検証識別子', 100);
  if (!Array.isArray(value.stops) || value.stops.length < 1 || value.stops.length > 30) {
    throw new Error('予定は1件以上30件以下で指定してください');
  }
  const seen = new Set<string>();
  const stops = value.stops.map((raw, index): PlanStop => {
    if (!isRecord(raw)) throw new Error(`予定${index + 1}が不正です`);
    exactKeys(raw, STOP_KEYS, `予定${index + 1}`);
    const id = uuid(raw.id, '予定ID');
    if (seen.has(id)) throw new Error('予定IDが重複しています');
    seen.add(id);
    if (!isKind(raw.kind)) throw new Error('作業種別が不正です');
    const scheduledAt = epoch(raw.scheduledAt, '指定');
    const windowStart = epoch(raw.windowStart, '許容開始');
    const windowEnd = epoch(raw.windowEnd, '許容終了');
    if (windowStart > scheduledAt || scheduledAt > windowEnd) throw new Error('指定時刻が許容時間内にありません');
    if (!validLatitude(raw.lat) || !validLongitude(raw.lng)) throw new Error('予定の座標が不正です');
    if (!isFiniteNumber(raw.radiusM) || raw.radiusM < 1 || raw.radiusM > 1000) {
      throw new Error('予定の半径は1m以上1000m以下で指定してください');
    }
    return { id, kind: raw.kind, label: text(raw.label, '場所名', 200), scheduledAt, windowStart, windowEnd,
      lat: raw.lat, lng: raw.lng, radiusM: raw.radiusM };
  });
  return { id: uuid(value.id, '工程表ID'), tripId: uuid(value.tripId, '運行ID'),
    serviceNumber: text(value.serviceNumber, '便番号', 100), ...(reference ? { verificationId: reference } : {}), confirmedBy: text(value.confirmedBy, '確認者', 200),
    confirmedAt: confirmedTimestamp(value.confirmedAt), stops };
}

function validEvent(raw: unknown): raw is WorkEvent {
  if (!isRecord(raw) || ![raw.id, raw.ownerUserId, raw.planId, raw.tripId, raw.pairId].every(isUuid)
      || typeof raw.deviceId !== 'string' || !raw.deviceId.trim() || raw.deviceId.length > 180
      || raw.deviceId !== raw.deviceId.trim() || /[\u0000-\u001f\u007f]/.test(raw.deviceId)
      || !isKind(raw.kind) || !(raw.edge === 'start' || raw.edge === 'end') || !isTime(raw.recordedAt)) return false;
  if (raw.fix === null) return true;
  const f = raw.fix;
  return isRecord(f) && validLatitude(f.lat) && validLongitude(f.lng) && isFiniteNumber(f.accuracy)
    && f.accuracy > 0 && isTime(f.observedAt);
}
function distanceM(a: Pick<Fix, 'lat' | 'lng'>, b: Pick<Fix, 'lat' | 'lng'>): number {
  const radians = (n: number) => n * Math.PI / 180;
  const dLat = radians(b.lat - a.lat), dLng = radians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(Math.max(0, h)), Math.sqrt(Math.max(0, 1 - h)));
}
function matchValidated(plan: Plan, event: WorkEvent): StopMatch {
  if (!validEvent(event)) return { stopId: null, reason: '不正な記録です' };
  if (!sameUuid(event.planId, plan.id) || !sameUuid(event.tripId, plan.tripId)) {
    return { stopId: null, reason: '工程表と運行が一致しません' };
  }
  const fix = event.fix;
  if (!fix) return { stopId: null, reason: '位置を取得できていません' };
  if (fix.accuracy > 50) return { stopId: null, reason: '位置の精度が不足しています' };
  if (Math.abs(fix.observedAt - event.recordedAt) > 30000) return { stopId: null, reason: '位置の時刻が古いか離れています' };
  const candidates = plan.stops.filter(stop => stop.kind === event.kind
    && event.recordedAt >= stop.windowStart && event.recordedAt <= stop.windowEnd
    && distanceM(stop, fix) <= stop.radiusM + fix.accuracy);
  if (candidates.length !== 1) return { stopId: null, reason: candidates.length ? '候補が複数あります' : '予定外の場所または時刻です' };
  const stop = candidates[0];
  if (distanceM(stop, fix) + fix.accuracy > stop.radiusM) return { stopId: null, reason: '位置精度では予定を特定できません' };
  return { stopId: stop.id, reason: '一致' };
}
export function matchStop(plan: Plan, event: WorkEvent): StopMatch {
  try { return matchValidated(parsePlan(plan), event); }
  catch { return { stopId: null, reason: '工程表が不正です' }; }
}
function fingerprint(e: WorkEvent): string {
  return JSON.stringify([e.id.toLowerCase(), e.ownerUserId.toLowerCase(), e.deviceId, e.planId.toLowerCase(),
    e.tripId.toLowerCase(), e.pairId.toLowerCase(), e.kind, e.edge, e.recordedAt,
    e.fix ? [e.fix.lat, e.fix.lng, e.fix.accuracy, e.fix.observedAt] : null]);
}

/** Repeated identical IDs are one fact; any ambiguity leaves the group incomplete. Never mutates input. */
export function derivePairs(plan: Plan, events: readonly WorkEvent[], links: readonly StopLink[] = []): WorkPair[] {
  let checked: Plan;
  try { checked = parsePlan(plan); } catch { return []; }
  if (!Array.isArray(events)) return [];
  const groups = new Map<string, unknown[]>();
  const ids = new Map<string, string>();
  const conflictingIds = new Set<string>();
  for (const raw of events) {
    if (!isRecord(raw) || typeof raw.pairId !== 'string' || !raw.pairId) continue;
    const pairId = raw.pairId.toLowerCase();
    groups.set(pairId, [...(groups.get(pairId) ?? []), raw]);
    if (!validEvent(raw)) continue;
    const id = raw.id.toLowerCase(), print = fingerprint(raw);
    if (ids.has(id) && ids.get(id) !== print) conflictingIds.add(id);
    ids.set(id, print);
  }
  const pairs: WorkPair[] = [];
  for (const [pairId, rawGroup] of groups) {
    // Also examine same-pair foreign records; filtering first could hide an owner/device conflict.
    if (!rawGroup.some(v => isRecord(v) && typeof v.planId === 'string' && sameUuid(v.planId, checked.id))) continue;
    const group: WorkEvent[] = [];
    const seen = new Set<string>();
    let broken = false;
    for (const raw of rawGroup) {
      if (!validEvent(raw)) { broken = true; continue; }
      const id = raw.id.toLowerCase();
      if (conflictingIds.has(id)) broken = true;
      if (!seen.has(id)) { group.push(raw); seen.add(id); }
    }
    const starts = group.filter(e => e.edge === 'start');
    const ends = group.filter(e => e.edge === 'end');
    const start = starts[0] ?? null, end = ends[0] ?? null;
    const anchor = start ?? end;
    // Keep an identifiable corrupt pair visible, without inventing its start/end facts.
    const fallbackKind = rawGroup.find((v): v is Record<string, unknown> & { kind: WorkKind } => isRecord(v) && isKind(v.kind))?.kind;
    if (!anchor) {
      if (fallbackKind) pairs.push({ pairId, kind: fallbackKind, start: null, end: null, stopId: null, complete: false,
        reason: '不正な記録があります。開始・終了を確認してください' });
      continue;
    }
    const result: WorkPair = { pairId, kind: anchor.kind, start, end, stopId: null, complete: false, reason: '' };
    if (broken) result.reason = '不正な記録または同じIDの内容衝突があります';
    else if (group.some(e => !sameUuid(e.planId, checked.id) || !sameUuid(e.tripId, checked.tripId)
      || !sameUuid(e.ownerUserId, anchor.ownerUserId) || e.deviceId !== anchor.deviceId)) {
      result.reason = '記録の本人・端末・運行が一致しません';
    } else if (group.some(e => e.kind !== anchor.kind)) result.reason = '開始と終了の作業種別が一致しません';
    else if (starts.length > 1 || ends.length > 1) result.reason = '開始または終了が重複しています';
    else if (!start) result.reason = '開始記録がありません';
    else {
      const first = matchValidated(checked, start);
      result.stopId = first.stopId;
      if (!end) result.reason = first.stopId ? '終了待ち' : first.reason;
      else if (end.recordedAt < start.recordedAt) result.reason = '終了時刻が開始より前です';
      else {
        const last = matchValidated(checked, end);
        if (!first.stopId) result.reason = `開始時: ${first.reason}`;
        else if (!last.stopId) result.reason = `終了時: ${last.reason}`;
        else if (first.stopId !== last.stopId) { result.stopId = null; result.reason = '開始と終了の予定が一致しません'; }
        else { result.complete = true; result.reason = '一致'; }
        const link = links.find(row => row.pair_id === pairId);
        if (link) {
          const stop = checked.stops.find(s => s.id === link.stop_id && s.kind === result.kind);
          if (stop && link.start_id === start.id && link.end_id === end.id &&
              Date.parse(link.start_at) === start.recordedAt && Date.parse(link.end_at) === end.recordedAt) {
            result.stopId = stop.id;
            result.complete = true;
            result.manual = true;
            result.reason = '本人確認済み';
          } else {
            result.complete = false;
            result.reason = '紐付け時の正式記録と一致しません';
          }
        } else {
          result.canAssign = !result.complete;
        }
      }
    }
    pairs.push(result);
  }
  // Never report a planned stop completed twice, including another open pair claiming the same stop.
  const claims = new Map<string, WorkPair[]>();
  for (const pair of pairs) if (pair.stopId) claims.set(pair.stopId, [...(claims.get(pair.stopId) ?? []), pair]);
  for (const duplicates of claims.values()) if (duplicates.length > 1) for (const pair of duplicates) {
    pair.complete = false;
    pair.reason = '同じ予定に複数の作業記録があります';
  }
  return pairs.sort((a, b) => (a.start?.recordedAt ?? a.end?.recordedAt ?? 0) - (b.start?.recordedAt ?? b.end?.recordedAt ?? 0)
    || a.pairId.localeCompare(b.pairId));
}
