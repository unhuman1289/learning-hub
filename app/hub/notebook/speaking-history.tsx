"use client";

import { useState } from "react";
import { apiJson } from "../api";
import { pencilLink } from "../paper-bits";
import type { listSpeakingResults } from "../../../lib/speaking/results";

type Results=Awaited<ReturnType<typeof listSpeakingResults>>;
const formatDate=new Intl.DateTimeFormat("vi",{dateStyle:"medium",timeZone:"Europe/Berlin"});

export function SpeakingHistory({subjectId}:{subjectId:string}) {
  const [results,setResults]=useState<Results|null>(null);
  const [error,setError]=useState(false);
  const [loading,setLoading]=useState(false);
  async function load() {
    if (loading) return;
    setLoading(true);
    setError(false);
    try {
      const {history}=await apiJson<{history:Results}>("/api/speaking/calls?subject="+encodeURIComponent(subjectId));
      setResults(history);
    } catch {setError(true);}
    finally {setLoading(false);}
  }
  return <details className="mt-4 border-t border-rule" onToggle={event=>{if(event.currentTarget.open) void load();}}>
    <summary className="min-h-11 cursor-pointer content-center font-hand text-xl text-accent-paper">Nhận xét luyện nói</summary>
    {loading && <p role="status" className="text-sm text-muted">Đang mở nhận xét…</p>}
    {error && <p role="alert">Chưa tải được nhận xét. <button className={pencilLink} onClick={()=>void load()}>Thử lại</button></p>}
    {results?.length===0 && <p className="text-sm text-muted">Chưa có nhận xét luyện nói.</p>}
    {!!results?.length && <ul className="divide-y divide-rule">
      {results.map(result=><li key={result.id} className="space-y-1 py-3">
        <p className="font-medium">{result.title}</p>
        <p className="whitespace-pre-line text-sm leading-6">{result.feedback}</p>
        <time dateTime={result.finishedAt} className="text-sm text-muted">{formatDate.format(new Date(result.finishedAt))}</time>
      </li>)}
    </ul>}
  </details>;
}
