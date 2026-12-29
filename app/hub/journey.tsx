"use client";

import { useEffect, useRef, useState } from "react";
import type { readJourney } from "../../lib/lesson-v2/journey";
import { apiJson, learnerQuery } from "./api";
import { Book } from "./notebook/book";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

type Journey = NonNullable<Awaited<ReturnType<typeof readJourney>>>;
type Step = Journey["steps"][number];
const status: Record<Step["state"],string> = {
  ready: "Sẵn sàng", draft: "Có bản nháp", submitted: "Đã nộp · đang chờ lời phê", feedback: "Xem bài đã nộp",
  completed: "Đã hoàn thành", deferred: "Đã để sau", unavailable: "Tạm thời chưa mở được",
};

function stepRoute(id: string, step: Step): Route {
  return step.lessonId
    ? {view:"lesson",id:step.lessonId,journey:id,...(step.correction && step.state!=="completed" ? {correction:true} : {})}
    : {view:"speaking",id:step.assignmentId,journey:id};
}

export function JourneyPage({id,learner,go}: {id:string;learner:string|null;go:(route:Route)=>void}) {
  const [journey,setJourney] = useState<Journey|null>(null);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [retry,setRetry] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const url = "/api/journeys/" + id + learnerQuery(learner);
  useEffect(()=>{
    const request = new AbortController();
    void apiJson<Journey>(url,{signal:request.signal}).then(value=>{
      if (!request.signal.aborted) setJourney(value);
    }).catch((cause:Error)=>{ if (!request.signal.aborted) setError(cause.message); });
    return ()=>request.abort();
  },[url,retry]);
  const subjectId = journey?.subjectId;
  useEffect(()=>{
    if (!subjectId) return;
    // Loading the scenario must not take focus back from a control outside the page.
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && !active.closest("main")) return;
    heading.current?.focus();
  },[subjectId]);

  async function defer(step:Step) {
    setBusy(true);
    setError("");
    try {
      setJourney(await apiJson<Journey>(url,{method:"PATCH",json:{ordinal:step.ordinal,revision:step.revision,deferred:step.state!=="deferred"}}));
    } catch (cause) {
      setError((cause as Error).message);
      setRetry(value=>value+1);
    } finally {setBusy(false);}
  }
  const problem = error && <p role="alert">{error} <button type="button" className="lh-text-button" onClick={()=>{setError("");setRetry(value=>value+1);}}>Tải lại</button></p>;
  if (!journey) return <div className="lh-book-shell">{problem || <p role="status">Đang mở tình huống…</p>}</div>;
  const next = journey.steps.find(step=>step.ordinal===journey.nextOrdinal);
  const optional = journey.steps.find(step=>step.optional);
  const canChange = !learner && journey.subjectStatus==="active";
  const past = journey.steps.filter(step=>!step.optional && step.ordinal!==next?.ordinal);
  return <Book id={journey.subjectId} title={journey.subjectTitle} page="hom-nay" go={go} returnTo={{view:"book",id:journey.subjectId}} paged compactNotebook>
    <article className="lh-notebook-page">
      <header className="lh-editorial-cover">
        <h1 className="lh-title" ref={heading} tabIndex={-1}>{journey.title}</h1>
        <p>{journey.situation}</p>
        <p>{journey.goal}</p>
      </header>
      <section className="lh-folio-work">
        {problem}
        {next ? <>
          <p className="text-sm text-muted-paper">Bước {next.ordinal+1}/{journey.steps.length}</p>
          <h2 className="font-print text-xl">{next.label}</h2>
          {next.state!=="ready" && <p role="status">{status[next.state]}</p>}
          <RouteLink className={buttonClass("primary","lh-cta")} route={stepRoute(id,next)} go={go}>
            {next.state==="submitted" ? "Xem bài đã nộp" : learner ? "Xem bài" : "Học tiếp"}
          </RouteLink>
        </> : <p role="status">{journey.completedAt ? "Đã hoàn thành" : "Đã xong phần chính · có thể luyện thêm"}</p>}
        {!next && optional && <div className="mt-4 border-t border-rule pt-3">
          <h2 className="font-print text-xl">{optional.label} <small>· Nếu muốn</small></h2>
          <p>{status[optional.state]}</p>
          {canChange && optional.state==="ready" &&
            <RouteLink className={buttonClass("primary","lh-cta")} route={stepRoute(id,optional)} go={go}>Luyện thêm</RouteLink>}
          {canChange && optional.state!=="completed" &&
            <button type="button" className="lh-text-button ml-2" disabled={busy} onClick={()=>void defer(optional)}>
              {optional.state==="deferred" ? "Đưa bước này trở lại" : "Để bước này sau"}
            </button>}
        </div>}
        {!!past.length && <details className="mt-4 border-t border-rule">
          <summary className="lh-text-button">Các bước trong bài</summary>
          <ol className="space-y-2">
            {past.map(step=><li key={step.ordinal}>{step.ordinal+1}. {step.label} · {status[step.state]}
              {step.state!=="ready" && <RouteLink className="lh-text-button ml-2" route={stepRoute(id,step)} go={go}>
                {step.correction && step.state!=="completed" ? "Sửa bài" : "Xem bài"}
              </RouteLink>}
            </li>)}
          </ol>
        </details>}
      </section>
    </article>
  </Book>;
}
