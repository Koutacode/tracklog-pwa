import { useEffect, useMemo, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { onDriverAuthStateChange } from '../../services/remoteAuth';
import { Link, useLocation } from 'react-router-dom';
import OwnerOperationPlanForm from './OwnerOperationPlanForm';
import { PreTripPlanPreview } from './PreTripPlanPreview';
import { derivePairs, type WorkEvent, type WorkKind, type WorkPair } from './model';
import {
  confirmStopLink,
  fetchConfirmedPlan,
  loadCachedPlan,
  localSnapshot,
  readOperationContext,
  readRemotePlan,
  recordOperation,
  registerDriverPlan,
  retryOfficialSync,
  verifyRemoteTarget,
  PlanTransportUnavailable,
  type StoredPlan,
} from './service';

type Context = Awaited<ReturnType<typeof readOperationContext>>;
const kindName = (kind: WorkKind) => kind === 'load' ? '積込' : '荷卸し';
const time = (value?: number) => value == null ? '未記録' : new Date(value).toLocaleString('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const errorText = (error: unknown) => error instanceof Error ? error.message : '処理に失敗しました。';
const actionStyle = { minHeight: 52, padding: '12px 14px', fontSize: 16, width: '100%' };
const gridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 };

function pairStatus(pair: WorkPair) {
  if (pair.complete) return pair.manual ? '完了（本人確認）' : '完了';
  if (pair.start && !pair.end && pair.reason === '終了待ち') return '作業中';
  return '確認待ち';
}

/** Loaded only by its explicit route. A server-read view never reads the local event store. */
export default function OperationPlanScreen() {
  const location = useLocation();
  const query = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const readOnly = query.get('read') === '1';
  const requestedPlanId = query.get('plan') ?? '';
  const [context, setContext] = useState<Context | null>(null);
  const [plan, setPlan] = useState<StoredPlan | null>(null);
  const [events, setEvents] = useState<WorkEvent[]>([]);
  const [pending, setPending] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(!readOnly);
  const [remoteReadAt, setRemoteReadAt] = useState<number | null>(null);
  const lock = useRef(false);
  const [parked, setParked] = useState(false);
  const parkedRef = useRef(false);
  const [identityVersion, setIdentityVersion] = useState(0);
  function confirmParked(value: boolean) { parkedRef.current = value; setParked(value); if (!value) setChoice(null); }

  const mounted = useRef(false);
  const viewGeneration = useRef(0);

  const [choice, setChoice] = useState<{ planId: string; pair: WorkPair; stopId: string } | null>(null);
  const pairs = useMemo(() => plan ? derivePairs(plan.body, events, plan.links) : [], [plan, events]);
  const unresolved = pairs.filter(pair => !pair.complete && pairStatus(pair) === '確認待ち');
  const active = pairs.find(pair => pair.start && !pair.end);
  const next = plan?.body.stops.find(stop => !pairs.some(pair => pair.stopId === stop.id && pair.complete)
    && stop.id !== active?.stopId);
  const current = active
    ? `${plan?.body.stops.find(stop => stop.id === active.stopId)?.label ?? '場所確認待ち'} · ${kindName(active.kind)}中`
    : unresolved.length ? '実績の確認待ち'
      : plan && plan.body.stops.every(stop => pairs.some(pair => pair.stopId === stop.id && pair.complete))
        ? '全工程完了' : plan ? '次の作業待ち' : '工程表の読込待ち';

  useEffect(() => {
    mounted.current = true;
    return () => { parkedRef.current = false; mounted.current = false; viewGeneration.current += 1; };
  }, []);

  useEffect(() => {
    const generation = ++viewGeneration.current;
    const currentView = () => mounted.current && viewGeneration.current === generation;
    setPlan(null);
    setEvents([]);
    setPending(0);
    setMessage('');
    setError('');
    setRemoteReadAt(null);
    setContext(null);
    setLoading(!readOnly);
    confirmParked(false);
    let previousScope = '';
    let active = true;
    const unsubscribe = onDriverAuthStateChange(event => {
      if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
      if (active) { confirmParked(false); setPlan(null); setEvents([]); setIdentityVersion(v => v + 1); }
    });
    const subscription = liveQuery(async () => {
      const latest = await readOperationContext();
      const cached = readOnly ? null : await loadCachedPlan(latest);
      const snapshot = cached ? await localSnapshot(cached) : { events: [], pending: 0 };
      return { latest, cached, snapshot };
    }).subscribe({
      next: ({ latest, cached, snapshot }) => {
        if (!currentView()) return;
        const scope = JSON.stringify(latest);
        if (previousScope && previousScope !== scope) {
          confirmParked(false); setPlan(null); setEvents([]); setRemoteReadAt(null);
          viewGeneration.current++; setIdentityVersion(v => v + 1); return;
        }
        previousScope = scope;
        if (!readOnly) { setPlan(cached); setEvents(snapshot.events); setPending(snapshot.pending); }
        setContext(latest); setLoading(false);
      },
      error: cause => {
        if (currentView()) { confirmParked(false); setPlan(null); setEvents([]); setContext(null); setLoading(false); setError(errorText(cause)); }
      },
    });
    const hidden = () => { if (document.visibilityState !== 'visible') confirmParked(false); };
    document.addEventListener('visibilitychange',hidden);
    return () => { active = false; subscription.unsubscribe(); unsubscribe(); document.removeEventListener('visibilitychange',hidden); };
  }, [readOnly, requestedPlanId, identityVersion]);

  // The application already resumes its durable outbox on reconnect and native resume.
  // Scoped retries join that same in-flight run; the plan has no sender of its own.
  const [visiblePlanId, setVisiblePlanId] = useState<string | null>(null);
  const retryTarget = useRef(plan);
  retryTarget.current = plan;
  const retryId = plan?.id;
  const hasPending = pending > 0;
  useEffect(() => {
    if (readOnly || !retryId) { setVisiblePlanId(null); return; }
    let attached = true;
    let running = false;
    let again = false;
    const current = () => attached && retryTarget.current?.id === retryId && document.visibilityState === 'visible';
    const refresh = async () => {
      if (!current()) { if (attached) setVisiblePlanId(null); return; }
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const target = retryTarget.current;
          if (!target || !current()) return;
          if (navigator.onLine !== false) {
            if (hasPending) await retryOfficialSync(target, current);
            else await verifyRemoteTarget(target);
          }
          if (current()) { setVisiblePlanId(target.id); setError(''); }
        } while (again && current());
      } catch (cause) {
        if (current()) { setVisiblePlanId(cause instanceof PlanTransportUnavailable ? retryId : null); setError(errorText(cause)); }
      }
      finally { running = false; }
    };
    void refresh();
    window.addEventListener('online',refresh);
    window.addEventListener('offline',refresh);
    document.addEventListener('visibilitychange',refresh);
    return () => {
      attached = false;
      window.removeEventListener('online',refresh); window.removeEventListener('offline',refresh);
      document.removeEventListener('visibilitychange',refresh);
    };
  }, [retryId, hasPending, readOnly, identityVersion]);

  async function updateLocal(selected: StoredPlan, generation: number) {
    const latest = await readOperationContext();
    if (latest.deviceId !== selected.deviceId || latest.ownerUserId !== selected.ownerUserId || latest.tripId !== selected.body.tripId) throw new Error('対象の運行が変わりました。');
    const snapshot = await localSnapshot(selected);
    if (!mounted.current || generation !== viewGeneration.current) return;
    setPlan(selected); setEvents(snapshot.events); setPending(snapshot.pending); setContext(latest);
  }

  async function run(phase: string, action: (generation: number) => Promise<void>) {
    if (lock.current) return;
    const generation = viewGeneration.current;
    lock.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try { await action(generation); }
    catch (cause) {
      if (mounted.current && generation === viewGeneration.current) setError(`${phase}: ${errorText(cause)}`);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  const load = () => run('計画の読込', async generation => {
    const latest = await readOperationContext();
    const selected = await fetchConfirmedPlan(latest);
    if (!mounted.current || generation !== viewGeneration.current) return;
    setContext(latest);
    if (!selected) {
      setPlan(null); setEvents([]); setPending(0);
      setMessage('この運行の確認済み工程表はまだ登録されていません。');
      return;
    }
    await updateLocal(selected, generation);
    if (mounted.current && generation === viewGeneration.current) setMessage('確認済みの工程表を読み込みました。');
  });

  const record = (kind: WorkKind, edge: 'start' | 'end') => {
    if (!plan) return;
    const selected = plan;
    void run(`${kindName(kind)}${edge === 'start' ? '開始' : '終了'}の保存`, async generation => {
      await recordOperation(selected, kind, edge, events, () => parkedRef.current && mounted.current && generation === viewGeneration.current && document.visibilityState === 'visible');
      try { await updateLocal(selected, generation); }
      catch (cause) { throw new Error(`記録は端末に保存済みです。表示の更新を確認できませんでした。${errorText(cause)}`); }
      if (mounted.current && generation === viewGeneration.current) {
        setMessage(`${kindName(kind)}${edge === 'start' ? '開始' : '終了'}を正式な運行記録に保存しました。`);
      }
    });
  };

  const sync = () => {
    if (!plan) return;
    const selected = plan;
    void run('同期', async generation => {
      let syncFailed = false;
      let syncError: unknown;
      try { await retryOfficialSync(selected); }
      catch (cause) { syncFailed = true; syncError = cause; }
      // Refresh the actual remaining queue even when a later event fails after earlier acknowledgements.
      try { await updateLocal(selected, generation); }
      catch (cause) {
        const detail = `未送信数の表示を更新できませんでした。${errorText(cause)}`;
        throw new Error(syncFailed ? `${errorText(syncError)} ${detail}` : `サーバーとの照合は終了しました。${detail}`);
      }
      if (syncFailed) throw syncError;
      if (mounted.current && generation === viewGeneration.current) setMessage('正式同期を実行しました。別画面で保存内容を確認できます。');
    });
  };

  const readServer = () => run('サーバーの読戻し', async generation => {
    setPlan(null); setEvents([]); setRemoteReadAt(null);
    if (!requestedPlanId) throw new Error('工程表から「別画面でサーバーを確認」を開いてください。');
    const result = await readRemotePlan(requestedPlanId);
    if (!mounted.current || generation !== viewGeneration.current) return;
    setPlan(result.plan); setEvents(result.events); setRemoteReadAt(Date.now());
    setMessage('サーバーから工程表と作業記録を取得しました。');
  });

  function saveChoice() {
    if (!plan || !choice || choice.planId !== plan.id) return;
    const selected = plan;
    void run('予定への紐付け', async generation => {
      const current = () => mounted.current && viewGeneration.current === generation && parkedRef.current && document.visibilityState === 'visible';
      await confirmStopLink(selected, choice.pair, choice.stopId, current);
      if (!current()) return;
      setChoice(null);
      const refreshed = await fetchConfirmedPlan(await readOperationContext());
      if (!refreshed || refreshed.id !== selected.id) throw new Error('保存後に対象便が変わりました。');
      await updateLocal(refreshed, generation);
      if (current()) setMessage('元の作業時刻を保持して予定に紐付けました。');
    });
  }

  const canRecord = parked && !!plan && !!context?.tripId && context.tripId === plan.body.tripId && !busy && !loading;
  const openKind = (kind: WorkKind) => pairs.some(pair => pair.kind === kind && pair.start && !pair.end);

  return (
    <div className="screen-shell">
      <div className="screen-card" style={{ display: 'grid', gap: 16, maxWidth: 850, width: '100%', boxSizing: 'border-box' }}>
        <div className="screen-card__header">
          <div>
            <div className="screen-card__eyebrow">TrackLog</div>
            <h1 className="screen-card__title">運行工程表{readOnly ? ' · サーバー確認' : ''}</h1>
          </div>
          <Link to="/" className="pill-link">ホームへ</Link>
        </div>
        <p className="settings-note" style={{ margin: 0 }}>停車中に操作してください。ここで押した開始・終了はホームと同じ運行記録と日報に載ります。</p>
        {readOnly ? (
          <>
            <p style={{ margin: 0 }}>この画面はサーバーに保存された内容を読み直します。</p>
            <button className="pill-link" type="button" style={actionStyle} disabled={busy} onClick={() => void readServer()}>
              {busy ? '読み直しています…' : 'サーバーから読み直す'}
            </button>
            <p className="settings-note" style={{ margin: 0 }}>{remoteReadAt ? `取得時刻 ${time(remoteReadAt)}` : 'サーバーの内容はまだ取得していません。'}</p>
          </>
        ) : (
          <>
            {loading ? <p role="status">端末と運行を確認しています…</p>
              : context?.noOpenTrip ? (
                <PreTripPlanPreview key={JSON.stringify([context.ownerUserId, context.deviceId])}
                  ownerUserId={context.ownerUserId} deviceId={context.deviceId} />
              ) : context && !context.tripId ? <p>進行中の運行をひとつに特定できません。ホームで現在の運行を確認してください。</p> : null}
            {context?.tripId && <details>
              <summary style={{ minHeight: 44, cursor: 'pointer' }}>運行係へ伝える運行ID</summary>
              <p className="settings-note">便番号とは別の、今回の運行を識別するIDです。</p>
              <code style={{ display: 'block', userSelect: 'all', overflowWrap: 'anywhere', padding: '8px 0' }}>{context.tripId}</code>
            </details>}
            {context?.tripId && !plan && !loading && <details key={context.tripId}>
              <summary style={{ minHeight: 44, cursor: 'pointer' }}>自分で工程表を登録</summary>
              <label><input type="checkbox" checked={parked} onChange={e => confirmParked(e.target.checked)} /> 現在、停車中です</label>
              <OwnerOperationPlanForm tripId={context.tripId} disabled={!parked || busy}
                onRegister={draft => void run('工程表の登録', async generation => {
                  const current = () => parkedRef.current && mounted.current && generation === viewGeneration.current && document.visibilityState === 'visible';
                  const saved = await registerDriverPlan(draft, current);
                  if (!current()) return;
                  await updateLocal(saved, generation);
                  if (current()) {
                    setMessage('この便の工程表を登録し、保存結果を確認しました。');
                    confirmParked(false);
                  }
                })} />
            </details>}
            {context?.tripId && <button className="pill-link" type="button" style={actionStyle} disabled={busy || loading} onClick={() => void load()}>
              {busy ? '処理しています…' : '計画を読み込む'}
            </button>}
          </>
        )}
        {!readOnly && plan && visiblePlanId !== plan.id && (
          <button className="pill-link" type="button" style={actionStyle} disabled={busy} onClick={() => setIdentityVersion(v => v + 1)}>対象便を再確認して同期する</button>
        )}
        {error && <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>{error}</p>}
        <output aria-live="polite" style={{ overflowWrap: 'anywhere' }}>{message}</output>
        {plan && (readOnly || visiblePlanId === plan.id) ? (
          <>
            <div>
              <h2 style={{ margin: '0 0 8px' }}>{plan.body.serviceNumber}</h2>
              {plan.body.verificationId && <p className="settings-note" style={{ margin: '0 0 8px' }}>検証識別子 {plan.body.verificationId}</p>}
              <p className="settings-note" style={{ margin: 0 }}>工程表の確認日時 {new Date(plan.body.confirmedAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</p>
            </div>
            <div style={gridStyle}>
              <section className="card" style={{ padding: 14 }}><h2 style={{ fontSize: 14, marginTop: 0 }}>現在の工程</h2><strong>{current}</strong></section>
              <section className="card" style={{ padding: 14 }}><h2 style={{ fontSize: 14, marginTop: 0 }}>次の行き先・指定時刻</h2><strong>{next ? `${next.label} · ${time(next.scheduledAt)}` : '次の指定なし'}</strong></section>
            </div>
            {!readOnly && (
              <>
                <p className="settings-note" style={{ margin: 0 }}>開始・終了を押したときだけ、その時の位置で予定と照合します。特定できない記録は確認待ちに残ります。</p>
                <label><input type="checkbox" checked={parked} onChange={e => confirmParked(e.target.checked)} /> 現在、停車中です</label>
                <div style={gridStyle}>
                  <button className="trip-btn" type="button" style={actionStyle} disabled={!canRecord || openKind('load')} onClick={() => record('load', 'start')}>積込開始</button>
                  <button className="trip-btn" type="button" style={actionStyle} disabled={!canRecord || !openKind('load')} onClick={() => record('load', 'end')}>積込終了</button>
                  <button className="trip-btn" type="button" style={actionStyle} disabled={!canRecord || openKind('unload')} onClick={() => record('unload', 'start')}>荷卸し開始</button>
                  <button className="trip-btn" type="button" style={actionStyle} disabled={!canRecord || !openKind('unload')} onClick={() => record('unload', 'end')}>荷卸し終了</button>
                </div>
                <div style={gridStyle}>
                  <button className="pill-link" type="button" style={actionStyle} disabled={busy || !pending} onClick={sync}>同期する · 未送信 {pending}件</button>
                  <Link className="pill-link" style={{ ...actionStyle, display: 'grid', placeItems: 'center', boxSizing: 'border-box', textAlign: 'center' }} to={`/operation-plan?read=1&plan=${encodeURIComponent(plan.id)}`}>別画面でサーバーを確認</Link>
                </div>
              </>
            )}
            <section aria-labelledby="operation-stops-title">
              <h2 id="operation-stops-title" style={{ fontSize: 18 }}>配車予定と作業実績</h2>
              <ol style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 10 }}>
                {plan.body.stops.map(stop => {
                  const related = pairs.filter(pair => pair.stopId === stop.id);
                  const status = related.length > 1 ? '確認待ち' : related.length ? pairStatus(related[0]) : '予定';
                  return <li className="card" key={stop.id} style={{ padding: 14, display: 'grid', gap: 8 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}><strong>{stop.label}</strong><span>{status}</span></div>
                    <span>{kindName(stop.kind)} · 指定 {time(stop.scheduledAt)}</span>
                    {related.map(pair => <span key={pair.pairId} className="settings-note">開始 {time(pair.start?.recordedAt)} → 終了 {time(pair.end?.recordedAt)}</span>)}
                  </li>;
                })}
              </ol>
            </section>
            <Link className="pill-link" to={'/trip/' + encodeURIComponent(plan.body.tripId) + '?operationPlan=1'}>この運行の日報で照合</Link>
            <details><summary>日報との照合 · 正式イベントIDと記録時刻</summary>
              <ul>{events.map(e => <li key={e.id}>{kindName(e.kind)}{e.edge === 'start' ? '開始' : '終了'} · {time(e.recordedAt)} · <code>{e.id}</code></li>)}</ul>
            </details>
            <section aria-labelledby="operation-pending-title">
              <h2 id="operation-pending-title" style={{ fontSize: 18 }}>確認待ち</h2>
              {unresolved.length ? <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 10 }}>{unresolved.map(pair => (
                <li className="card" key={pair.pairId} style={{ padding: 14, display: 'grid', gap: 8 }}>
                  <strong>{kindName(pair.kind)}</strong>
                  <span>開始 {time(pair.start?.recordedAt)} → 終了 {time(pair.end?.recordedAt)}</span>
                  <span>{pair.reason}</span>
                  {!readOnly && pair.canAssign && (
                    <label>紐付ける予定
                      <select disabled={!parked || busy} value={choice?.pair === pair && choice.planId === plan.id ? choice.stopId : ''}
                        onChange={e => setChoice(e.target.value ? {planId: plan.id, pair, stopId: e.target.value} : null)}>
                        <option value="">予定を選択</option>
                        {plan.body.stops.filter(s => s.kind === pair.kind && !pairs.some(p => p !== pair && p.stopId === s.id)).map(s =>
                          <option key={s.id} value={s.id}>{s.label} · {time(s.scheduledAt)}</option>)}
                      </select>
                    </label>
                  )}
                  {!readOnly && choice?.pair === pair && choice.planId === plan.id && (
                    <button type="button" disabled={!parked || busy} onClick={saveChoice}>
                      {plan.body.stops.find(s => s.id === choice.stopId)?.label}に紐付けて確定
                    </button>
                  )}
                </li>
              ))}</ul> : <p>確認待ちはありません。</p>}
            </section>
          </>
        ) : !loading && !readOnly && context?.tripId && !plan ? <p>まだ予定は表示されていません。「自分で工程表を登録」から入力するか、登録済みの計画を読み込んでください。</p> : null}
      </div>
    </div>
  );
}
