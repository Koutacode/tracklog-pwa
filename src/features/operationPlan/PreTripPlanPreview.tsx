import { useEffect, useState } from 'react';

const maxLength = 4000;
const maxAgeMs = 48 * 60 * 60 * 1000;
type Note = { text: string; savedAt: number };

function load(key: string): Note | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const value: Partial<Note> | null = JSON.parse(raw);
    if (!value || typeof value.text !== 'string' || !value.text.trim() || value.text.length > maxLength
      || typeof value.savedAt !== 'number' || value.savedAt > Date.now() || Date.now() - value.savedAt >= maxAgeMs) return null;
    return { text: value.text, savedAt: value.savedAt };
  } catch { return null; }
}

export function PreTripPlanPreview({ ownerUserId, deviceId }: { ownerUserId: string; deviceId: string }) {
  const key = 'tracklog.pretrip-note.v1:' + JSON.stringify([ownerUserId, deviceId]);
  const [note, setNote] = useState(() => load(key));
  const [draft, setDraft] = useState(() => note?.text ?? '');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => {
      setNote(null);
      setDraft(current => current === note.text ? '' : current);
      setFeedback('保存から48時間が経過したため、予定メモの表示を終了しました。');
    }, Math.max(0, note.savedAt + maxAgeMs - Date.now()));
    return () => clearTimeout(timer);
  }, [note]);

  function save() {
    const text = draft.trim();
    if (!text || text.length > maxLength) return;
    try {
      const next = { text, savedAt: Date.now() };
      window.localStorage.setItem(key, JSON.stringify(next));
      setDraft(text);
      setNote(next);
      setError('');
      setFeedback('この端末に保存しました。圏外でも確認できます。');
    } catch {
      setFeedback('');
      setError('端末に保存できませんでした。入力した内容は残っています。');
    }
  }

  function clear() {
    try {
      window.localStorage.removeItem(key);
      setDraft('');
      setNote(null);
      setError('');
      setFeedback('出発前のメモを消しました。');
    } catch {
      setFeedback('');
      setError('メモを消せませんでした。');
    }
  }

  return <section className="card" aria-labelledby="pretrip-note-title" style={{ padding: 14, display: 'grid', gap: 12 }}>
    <h2 id="pretrip-note-title" style={{ margin: 0, fontSize: 18 }}>出発前の予定メモ</h2>
    <p className="settings-note" style={{ margin: 0 }}>運行係の便メモを貼り付けると、運行開始前にこの端末で確認できます。正式な工程表には転記・同期されません。配車が変わったら貼り直してください。</p>
    {note && <div>
      <p className="settings-note">保存済みの予定 · {new Date(note.savedAt).toLocaleString('ja-JP', {timeZone:'Asia/Tokyo'})}（日本時間）</p>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{note.text}</p>
    </div>}
    <label style={{ display: 'grid', gap: 6 }}>配車予定（行き先・指定時刻など）
      <textarea rows={5} value={draft} maxLength={maxLength} onChange={e => setDraft(e.target.value)}
        style={{ width: '100%', boxSizing: 'border-box', fontSize: 16 }} />
    </label>
    <button className="pill-link" type="button" style={{minHeight: 48}}
      disabled={!draft.trim() || draft.trim() === note?.text} onClick={save}>この端末に保存</button>
    {note && <button className="pill-link" type="button" style={{minHeight: 44}} onClick={clear}>このメモを消す</button>}
    <p className="settings-note" style={{ margin: 0 }}>保存したメモを表示するのは48時間です。運行開始後は、その便に登録された正式な工程表を読み込んでください。</p>
    {feedback && <p role="status">{feedback}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
