import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { registerConfirmedPlan } from './service';

/** Existing RequireAdminAccess and database authorization own the registration boundary. */
export default function AdminOperationPlanScreen() {
  const [tripId, setTripId] = useState('');
  const [json, setJson] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const lock = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function register() {
    if (lock.current || !confirmed || !tripId.trim() || !json.trim()) return;
    lock.current = true;
    setBusy(true); setMessage(''); setError('');
    try {
      await registerConfirmedPlan(json, tripId);
      if (mounted.current) {
        setMessage('確認済みの工程表を登録しました。対象端末の工程表で「計画を読み込む」を押してください。');
        setConfirmed(false);
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '登録に失敗しました。');
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div className="screen-shell">
      <div className="screen-card" style={{ display: 'grid', gap: 16, maxWidth: 850, width: '100%', boxSizing: 'border-box' }}>
        <div className="screen-card__header">
          <div><div className="screen-card__eyebrow">TrackLog 管理画面</div><h1 className="screen-card__title">工程表の登録</h1></div>
          <Link to="/admin" className="pill-link">管理画面へ</Link>
        </div>
        <p style={{ margin: 0 }}>運行係が確認した便だけを登録します。運行開始後に発行された運行IDと、対象端末・本人に紐付けてください。</p>
        <p className="settings-note" style={{ margin: 0 }}>通常の運行記録や日報は変更しません。停車中に対象便と指定時刻を確認してください。</p>
        <label style={{ display: 'grid', gap: 8 }}>
          確認した計画データ（JSON）
          <textarea aria-label="確認した計画データ（JSON）" value={json} disabled={busy} spellCheck={false}
            onChange={event => { setJson(event.target.value); setConfirmed(false); setMessage(''); }}
            style={{ width: '100%', minHeight: 280, boxSizing: 'border-box', padding: 12, fontSize: 16, resize: 'vertical' }}
            placeholder={'{\n  "ownerUserId": "本人のID",\n  "deviceId": "対象端末のID",\n  "plan": {\n    "id": "工程表のUUID",\n    "tripId": "運行開始後の運行ID",\n    "serviceNumber": "便番号",\n    "stops": []\n  }\n}'} />
        </label>
        <label>運転者の画面で確認した運行ID
          <input value={tripId} disabled={busy} onChange={e => { setTripId(e.target.value); setConfirmed(false); }} />
        </label>
        <details>
          <summary style={{ minHeight: 44, cursor: 'pointer' }}>計画データの項目を確認する</summary>
          <p className="settings-note">工程表IDは再確認や再送でも同じUUIDを使用してください。予定には予定ID・積込または荷卸し・場所名・指定時刻・照合可能な開始と終了時刻・場所・半径が必要です。確認者と確認日時は登録時に保存されます。</p>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13 }}>{'{ "id": "予定のUUID", "kind": "load または unload", "label": "場所名", "scheduledAt": 0, "windowStart": 0, "windowEnd": 0, "lat": 0, "lng": 0, "radiusM": 100 }'}</pre>
          <p className="settings-note">時刻はミリ秒の値です。場所・時刻は、運行係で確認した内容を使用してください。</p>
        </details>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 0', minHeight: 44 }}>
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} style={{ width: 22, height: 22, flexShrink: 0 }} />
          <span>対象の本人・端末・運行ID、便番号と各予定を運行係として確認しました。</span>
        </label>
        <button className="pill-link" type="button" disabled={busy || !confirmed || !tripId.trim() || !json.trim()} onClick={() => void register()}
          style={{ minHeight: 52, padding: '12px 14px', fontSize: 16 }}>{busy ? '登録しています…' : '運行係として確認し登録'}</button>
        {error && <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>{error}</p>}
        <output aria-live="polite" style={{ overflowWrap: 'anywhere' }}>{message}</output>
      </div>
    </div>
  );
}
