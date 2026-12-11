"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

type Line={who:"bot"|"learner";at:number;text:string};
// Within this many pixels of the end counts as "at the newest line" (sub-pixel rounding on mobile zoom).
const followSlack=8;

/**
 * Live captions that keep the newest line in view inside their own box, never by scrolling the page. Following stops
 * when the learner scrolls back to read, and resumes when they return to the end or tap "Mới nhất".
 */
export function LiveCaptions({captions}:{captions:readonly Line[]}) {
  const list=useRef<HTMLOListElement>(null);
  const following=useRef(true);
  const [behind,setBehind]=useState(false);
  const toEnd=useCallback(()=>{
    const box=list.current;
    if (box) box.scrollTop=box.scrollHeight;
  },[]);
  // Runs after every caption change, including a longer last line with the same line count, and on first show.
  useLayoutEffect(()=>{ if (following.current) toEnd(); },[captions,toEnd]);
  const onScroll=()=>{
    const box=list.current;
    if (!box) return;
    const atEnd=box.scrollHeight-box.scrollTop-box.clientHeight<=followSlack;
    following.current=atEnd;
    setBehind(!atEnd);
  };
  return <details className="speaking-captions" open onToggle={event=>{ if (event.currentTarget.open && following.current) toEnd(); }}>
    <summary className="min-h-11 cursor-pointer content-center font-medium">Phụ đề tạm thời</summary>
    <ol ref={list} onScroll={onScroll} className="space-y-1 break-words text-sm leading-6" aria-label="Phụ đề đang chạy">
      {captions.map(({who,at,text},index)=><li key={who+at+index}><strong>{who==="bot" ? "Bột" : "Bạn"}</strong> {text}</li>)}
    </ol>
    {behind && <button type="button" className="speaking-captions-latest min-h-11" onClick={()=>{
      following.current=true;
      setBehind(false);
      toEnd();
    }}>Mới nhất ↓</button>}
  </details>;
}
