"use client";
import { useEffect, useState } from 'react';
type Row={id:string;title:string;learner_name:string;tts_enabled:number};
export function AiControls() {
  const [rows,setRows]=useState<Row[]|null>(null), [error,setError]=useState(''), [busy,setBusy]=useState(false);
  useEffect(()=>{ fetch('/api/admin/ai-controls',{cache:'no-store'}).then(async r=>{if(!r.ok) throw Error(); return r.json() as Promise<{controls:Row[]}>;}).then(x=>setRows(x.controls)).catch(()=>setError('Chưa tải được cài đặt.')); },[]);
  async function save(row:Row, value:boolean) {
    setBusy(true); setError('');
    try {
      const response=await fetch('/api/admin/ai-controls',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({subjectId:row.id,ttsEnabled:value})});
      const body=await response.json() as {controls:Row[];error?:string}; if (!response.ok) throw Error(body.error); setRows(body.controls);
    } catch {setError('Chưa lưu được. Hãy thử lại.');} finally {setBusy(false);}
  }
  return <div className="grid gap-3">{error && <p role="alert">{error}</p>}{!rows && !error && <p>Đang tải…</p>}{rows?.map(row=><div key={row.id} className="rounded-md border border-line bg-paper p-3">
    <p className="font-semibold">{row.title} · {row.learner_name}</p>
    <label className="inline-flex min-h-11 items-center gap-2"><input type="checkbox" checked={!!row.tts_enabled} disabled={busy} onChange={e=>void save(row,e.target.checked)}/>Giọng đọc TTS</label>
  </div>)}</div>;
}
