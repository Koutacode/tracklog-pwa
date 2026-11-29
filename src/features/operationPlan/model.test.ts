import assert from 'node:assert/strict';
import { test } from 'node:test';
import { derivePairs, matchStop, parsePlan } from './model.ts';
import type { Plan, PlanStop, WorkEvent } from './model.ts';

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const AT = Date.parse('2026-12-01T09:00:00+09:00');
function plan(): Plan {
  return { id: id(1), tripId: id(2), serviceNumber: 'TEST-001', confirmedBy: id(3), confirmedAt: '2026-11-29T03:00:00.000Z',
    stops: [
      { id: id(10), kind: 'load', label: '架空倉庫A', scheduledAt: AT, windowStart: AT - 3600000, windowEnd: AT + 3600000,
        lat: 35, lng: 139, radiusM: 100 },
      { id: id(11), kind: 'unload', label: '架空納品先C', scheduledAt: AT + 7200000, windowStart: AT + 3600001, windowEnd: AT + 10800000,
        lat: 36, lng: 140, radiusM: 100 },
    ] };
}
function event(overrides: Partial<WorkEvent> = {}): WorkEvent {
  return { id: id(20), ownerUserId: id(3), deviceId: 'approved-test-device', planId: id(1), tripId: id(2), pairId: id(30),
    kind: 'load', edge: 'start', recordedAt: AT,
    fix: { lat: 35, lng: 139, accuracy: 8, observedAt: AT }, ...overrides };
}
function loadPair(): WorkEvent[] {
  return [event(), event({ id: id(21), edge: 'end', recordedAt: AT + 1200000,
    fix: { lat: 35, lng: 139, accuracy: 8, observedAt: AT + 1200000 } })];
}
function unloadPair(): WorkEvent[] {
  return [event({ id: id(22), pairId: id(31), kind: 'unload', recordedAt: AT + 7200000,
    fix: { lat: 36, lng: 140, accuracy: 8, observedAt: AT + 7200000 } }),
    event({ id: id(23), pairId: id(31), kind: 'unload', edge: 'end', recordedAt: AT + 8400000,
      fix: { lat: 36, lng: 140, accuracy: 8, observedAt: AT + 8400000 } })];
}
const clone = <T>(v: T): T => structuredClone(v);

test('strict confirmed plan is detached and normalizes timestamp and UUID case', () => {
  const p = plan();
  p.id = p.id.toUpperCase(); p.confirmedAt = '2026-11-29T12:00:00+09:00';
  const parsed = parsePlan(p);
  assert.equal(parsed.confirmedAt, '2026-11-29T03:00:00.000Z');
  assert.equal(parsed.id, p.id.toLowerCase());
  assert.notEqual(parsed.stops, p.stops);
  parsed.stops[0].label = 'changed';
  assert.equal(p.stops[0].label, '架空倉庫A');
});

test('rejects missing confirmation, invalid IDs, unknown fields and duplicate stop IDs', () => {
  for (const change of [
    (p: any) => { p.confirmedBy = ''; },
    (p: any) => { delete p.confirmedAt; },
    (p: any) => { p.id = 'TEST-001'; },
    (p: any) => { p.tripId = 'not-a-uuid'; },
    (p: any) => { p.stops[0].id = 'a'; },
    (p: any) => { p.confirmed = true; },
    (p: any) => { p.stops[0].unexpected = true; },
    (p: any) => { p.stops[1].id = p.stops[0].id; },
    (p: any) => { p.serviceNumber = 'TEST\n001'; },
  ]) { const p = plan(); change(p); assert.throws(() => parsePlan(p)); }
});

test('rejects impossible calendar dates and timezone-free confirmation', () => {
  for (const value of ['2026-02-30T00:00:00Z', '2026-11-29', '2026-11-29T00:00:00', '2026-11-29T24:00:00Z', '2026-11-29T00:00:00+24:00']) {
    assert.throws(() => parsePlan({ ...plan(), confirmedAt: value }), value);
  }
});

test('rejects unsafe time, invalid coordinates, radius and stop counts', () => {
  for (const [field, values] of Object.entries({
    scheduledAt: [NaN, Infinity, -1, AT + 0.5, 253402300800000],
    windowStart: [AT + 1], windowEnd: [AT - 1],
    lat: [-90.1, 90.1, NaN], lng: [-180.1, 180.1, Infinity],
    radiusM: [0, -1, 1000.1, NaN], kind: ['drive'], label: [''],
  })) for (const value of values) {
    const p = plan(); (p.stops[0] as any)[field] = value;
    assert.throws(() => parsePlan(p), `${field}=${value}`);
  }
  assert.throws(() => parsePlan({ ...plan(), stops: [] }));
  assert.throws(() => parsePlan({ ...plan(), stops: Array.from({ length: 31 }, (_, i) => ({ ...plan().stops[0], id: id(100 + i) })) }));
  assert.equal(parsePlan({ ...plan(), stops: Array.from({ length: 30 }, (_, i) => ({ ...plan().stops[0], id: id(100 + i) })) }).stops.length, 30);
});

test('four offline facts yield exactly two completed work pairs without modifying inputs', () => {
  const p = plan(), events = [...loadPair(), ...unloadPair()], before = clone({ p, events });
  const pairs = derivePairs(p, events);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs.map(q => [q.kind, q.stopId, q.complete]), [['load', id(10), true], ['unload', id(11), true]]);
  assert.deepEqual({ p, events }, before);
});

test('stable-ID replay produces no extra work pair or completion', () => {
  const p = plan(), facts = loadPair();
  assert.deepEqual(derivePairs(p, [...facts, ...clone(facts)]), derivePairs(p, facts));
});

test('conflicting same ID is never completed even when the events would otherwise match', () => {
  const facts = loadPair();
  const conflict = clone(facts[0]); conflict.recordedAt += 1;
  const pair = derivePairs(plan(), [...facts, conflict])[0];
  assert.equal(pair.complete, false);
  assert.match(pair.reason, /内容衝突/);
});

test('unmatched or stale positions remain as uncompleted facts', () => {
  for (const fix of [null, { lat: 0, lng: 0, accuracy: 8, observedAt: AT },
    { lat: 35, lng: 139, accuracy: 51, observedAt: AT },
    { lat: 35, lng: 139, accuracy: 8, observedAt: AT - 30001 },
    { lat: 35, lng: 139, accuracy: 8, observedAt: AT + 30001 }]) {
    const facts = loadPair(); facts[0].fix = fix;
    assert.equal(matchStop(plan(), facts[0]).stopId, null);
    const pairs = derivePairs(plan(), facts);
    assert.equal(pairs.length, 1); assert.equal(pairs[0].complete, false);
    assert.equal(pairs[0].start, facts[0]); assert.equal(pairs[0].end, facts[1]);
  }
});

test('precision and freshness boundaries are inclusive', () => {
  const e = event({ fix: { lat: 35, lng: 139, accuracy: 50, observedAt: AT - 30000 } });
  assert.equal(matchStop(plan(), e).stopId, id(10));
});

test('inside center range but uncertain boundary remains pending', () => {
  const p = plan(); p.stops[0].lat = 0; p.stops[0].lng = 0;
  const e = event({ fix: { lat: 0, lng: 0.00085, accuracy: 8, observedAt: AT } });
  assert.equal(matchStop(p, e).stopId, null);
  assert.match(matchStop(p, e).reason, /位置精度/);
});

test('overlapping possible stops never auto-select a candidate', () => {
  const p = plan(); p.stops.push({ ...p.stops[0], id: id(12), label: '重複候補' });
  assert.equal(matchStop(p, event()).stopId, null);
  assert.match(matchStop(p, event()).reason, /複数/);
  assert.equal(derivePairs(p, loadPair())[0].complete, false);
});

test('outside time window or wrong operation kind does not match', () => {
  assert.equal(matchStop(plan(), event({ recordedAt: AT - 3600001, fix: { lat: 35, lng: 139, accuracy: 8, observedAt: AT - 3600001 } })).stopId, null);
  assert.equal(matchStop(plan(), event({ kind: 'unload' })).stopId, null);
});

test('start and end need the same unique stop', () => {
  const p = plan(); p.stops.push({ ...p.stops[0], id: id(12), lat: 37, lng: 141, label: '架空倉庫B' });
  const facts = loadPair(); facts[1].fix = { lat: 37, lng: 141, accuracy: 8, observedAt: facts[1].recordedAt };
  const pair = derivePairs(p, facts)[0]; assert.equal(pair.complete, false); assert.equal(pair.stopId, null);
  assert.match(pair.reason, /予定が一致/);
});

test('missing start or end is kept for confirmation and is never completed', () => {
  const [start, end] = loadPair();
  const open = derivePairs(plan(), [start])[0]; assert.equal(open.start, start); assert.equal(open.end, null); assert.equal(open.complete, false);
  const orphan = derivePairs(plan(), [end])[0]; assert.equal(orphan.start, null); assert.equal(orphan.end, end); assert.equal(orphan.complete, false);
  assert.match(orphan.reason, /開始記録/);
});

test('reverse time, duplicate edges, and cross-kind pairs are rejected conservatively', () => {
  const facts = loadPair();
  const back = clone(facts); back[1].recordedAt = AT - 1; back[1].fix!.observedAt = AT - 1;
  assert.equal(derivePairs(plan(), back)[0].complete, false);
  for (const edge of ['start', 'end'] as const) {
    const extra = clone(facts.find(e => e.edge === edge)!); extra.id = id(24);
    assert.equal(derivePairs(plan(), [...facts, extra])[0].complete, false);
  }
  const mixed = clone(facts); mixed[1].kind = 'unload';
  assert.equal(derivePairs(plan(), mixed)[0].complete, false);
});

test('owner, device, trip and plan mismatches cannot be hidden by filtering', () => {
  for (const change of [{ ownerUserId: id(9) }, { deviceId: 'other-approved-device' }, { tripId: id(9) }, { planId: id(9) }]) {
    const facts = loadPair(); Object.assign(facts[1], change);
    const pair = derivePairs(plan(), facts)[0]; assert.equal(pair.complete, false); assert.match(pair.reason, /本人・端末・運行/);
  }
});

test('multiple work pairs claiming one planned stop all remain pending', () => {
  const facts = loadPair();
  const second = facts.map((e, i) => ({ ...clone(e), id: id(40 + i), pairId: id(32) }));
  const pairs = derivePairs(plan(), [...facts, ...second]);
  assert.equal(pairs.length, 2); assert.ok(pairs.every(p => !p.complete));
  assert.ok(pairs.every(p => /複数の作業/.test(p.reason)));
});

test('a broken end event cannot complete an otherwise valid start', () => {
  for (const change of [{ recordedAt: NaN }, { id: 'broken' }, { fix: { lat: NaN, lng: 139, accuracy: 8, observedAt: AT } }, { edge: 'invalid' }]) {
    const facts = loadPair(); Object.assign(facts[1], change);
    const pair = derivePairs(plan(), facts)[0]; assert.equal(pair.complete, false); assert.match(pair.reason, /不正/);
  }
});

test('Haversine matching works across the date line', () => {
  const p = plan(); p.stops[0] = { ...p.stops[0], lat: 0, lng: 179.999, radiusM: 1000 };
  assert.equal(matchStop(p, event({ fix: { lat: 0, lng: -179.999, accuracy: 8, observedAt: AT } })).stopId, id(10));
});

test('invalid plan or unknown collections never produce completion', () => {
  assert.deepEqual(derivePairs({ ...plan(), confirmedBy: '' }, loadPair()), []);
  assert.deepEqual(derivePairs(plan(), null as any), []);
  assert.equal(matchStop(plan(), null as any).stopId, null);
  assert.equal(matchStop({ ...plan(), stops: [] }, event()).stopId, null);
});

test('identifiable corrupt records remain visible as pending without invented facts', () => {
  const facts = loadPair(); facts[0].id = 'broken-start'; facts[1].id = 'broken-end';
  const pairs = derivePairs(plan(), facts);
  assert.equal(pairs.length, 1); assert.equal(pairs[0].complete, false);
  assert.equal(pairs[0].start, null); assert.equal(pairs[0].end, null);
  assert.match(pairs[0].reason, /不正/);
});
