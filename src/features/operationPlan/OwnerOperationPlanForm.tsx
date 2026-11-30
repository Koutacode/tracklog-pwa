import { useState, type FormEvent } from 'react';
import type { Plan, WorkKind } from './model';

type StopInput = {
  id: string; kind: WorkKind; label: string; scheduled: string; from: string; until: string; pin: string;
};
type Draft = Pick<Plan, 'id' | 'tripId' | 'serviceNumber' | 'stops'>;
const emptyStop = (): StopInput => ({ id: crypto.randomUUID(), kind: 'load', label: '', scheduled: '', from: '', until: '', pin: '' });
const jst = (s: string) => Date.parse(`${s}:00+09:00`);
const field = { minHeight: 44, fontSize: 16, width: '100%' } as const;

export default function OwnerOperationPlanForm({ tripId, disabled, onRegister }: {
  tripId: string; disabled: boolean; onRegister: (draft: Draft) => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [serviceNumber, setServiceNumber] = useState('');
  const [stops, setStops] = useState(() => [emptyStop()]);
  const [error, setError] = useState('');
  function edit(i: number, patch: Partial<StopInput>) {
    setError('');
    setStops(v => v.map((stop, index) => index === i ? { ...stop, ...patch } : stop));
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    try {
      const planStops = stops.map((s, i) => {
        const pin = /^\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s.pin);
        if (!pin) throw new Error(`工程${i + 1}の緯度・経度を確認してください。`);
        return { id: s.id, kind: s.kind, label: s.label, scheduledAt: jst(s.scheduled),
          windowStart: jst(s.from), windowEnd: jst(s.until), lat: Number(pin[1]), lng: Number(pin[2]), radiusM: 100 };
      });
      setError('');
      onRegister({ id, tripId, serviceNumber, stops: planStops });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '入力内容を確認してください。');
    }
  }
  return <form onSubmit={submit} style={{ display: 'grid', gap: 12, padding: '8px 0' }}>
    <p className="settings-note">停車中にこの便の予定を入力してください。時刻は日本時間です。登録後の上書きはできません。</p>
    <fieldset disabled={disabled} style={{ display: 'grid', gap: 12, minWidth: 0 }}>
      <label>便の名前 <input required maxLength={100} value={serviceNumber} onChange={e => setServiceNumber(e.target.value)} style={field} /></label>
      {stops.map((s, i) => <fieldset key={s.id} style={{ display: 'grid', gap: 8, minWidth: 0 }}>
        <legend>工程 {i + 1}</legend>
        <label>作業 <select value={s.kind} onChange={e => edit(i, { kind: e.target.value === 'unload' ? 'unload' : 'load' })} style={field}>
          <option value="load">積込</option><option value="unload">荷卸し</option>
        </select></label>
        <label>行き先 <input required maxLength={200} value={s.label} onChange={e => edit(i, { label: e.target.value })} style={field} /></label>
        <label>指定日時 <input required type="datetime-local" value={s.scheduled} onChange={e => edit(i, { scheduled: e.target.value })} style={field} /></label>
        <label>照合できる開始日時 <input required type="datetime-local" value={s.from} onChange={e => edit(i, { from: e.target.value })} style={field} /></label>
        <label>照合できる終了日時 <input required type="datetime-local" value={s.until} onChange={e => edit(i, { until: e.target.value })} style={field} /></label>
        <label>現場の緯度, 経度 <input required maxLength={60} value={s.pin} onChange={e => edit(i, { pin: e.target.value })} style={field} /></label>
        {stops.length > 1 && <button type="button" style={field} onClick={() => setStops(v => v.filter(stop => stop.id !== s.id))}>工程 {i + 1}を外す</button>}
      </fieldset>)}
      <button type="button" style={field} disabled={stops.length >= 30} onClick={() => setStops(v => [...v, emptyStop()])}>工程を追加</button>
      <button type="submit" className="pill-link" style={field}>この便の工程表を登録</button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </form>;
}
