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
  // A second reading panel or a viewport change can resize the list without changing its text.
  useLayoutEffect(()=>{
    const box=list.current;
    if (!box) return;
    const observer=new ResizeObserver(()=>{ if (following.current) toEnd(); });
    observer.observe(box);
    return ()=>observer.disconnect();
  },[toEnd]);
  return <section className="speaking-captions" aria-labelledby="speaking-caption-title">
    <header>
      <h3 id="speaking-caption-title">Phụ đề tạm thời</h3>
      {behind && <button type="button" className="speaking-captions-latest" onClick={()=>{
        following.current=true;
        toEnd();
        list.current?.focus({preventScroll:true});
        setBehind(false);
      }}>Mới nhất ↓</button>}
    </header>
    <ol ref={list} onScroll={onScroll} tabIndex={0} aria-label="Phụ đề đang chạy">
      {captions.map(({who,at,text},index)=><li key={who+at+index}><strong>{who==="bot" ? "Bột" : "Bạn"}</strong> {text}</li>)}
    </ol>
    {!captions.length && <p>Đang chờ lời thoại…</p>}
  </section>;
}
