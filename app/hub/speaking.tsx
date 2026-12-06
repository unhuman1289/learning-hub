"use client";

import { lazy,Suspense,useEffect, useRef, useState } from "react";
import type { readSpeakingAssignment } from "../../lib/lesson-v2/language-assignments";
import { apiJson, learnerQuery } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

type Briefing = Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>, "scenario"> & {
  scenario: Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>["scenario"], "criteria">;
  callAvailable?:boolean;
  assessmentAvailable?:boolean;
};
const SpeakingPractice=lazy(()=>import("./speaking-practice").then(module=>({default:module.SpeakingPractice})));

export function SpeakingBriefing({ id, learner, go, returnTo, topic=false }: { id:string; learner:string|null; go:(route:Route)=>void; returnTo?:Route; topic?:boolean }) {
  const [briefing,setBriefing] = useState<Briefing|null>(null);
  const [error,setError] = useState("");
  const [reload,setReload] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const request = new AbortController();
    const url=topic ? "/api/speaking/topic?subject="+id : "/api/speaking/"+id+learnerQuery(learner);
    apiJson<Briefing>(url,{signal:request.signal})
      .then(saved=>{ if (!request.signal.aborted) setBriefing(saved); })
      .catch(cause=>{ if (!request.signal.aborted) setError(cause.message); });
    return () => request.abort();
  },[id,learner,reload,topic]);
  useEffect(()=>{ if (briefing) title.current?.focus(); },[briefing]);
  const back: Route = returnTo ?? (topic ? {view:"book",id} : briefing ? {view:"book",id:briefing.subjectId} : {view:"desk"});
  const task = briefing?.scenario;
  const language = task?.locale==="de-DE" ? "Tiếng Đức" : "Tiếng Trung";
  return <div className="lh-speaking-shell">
    <RouteLink route={back} go={go} className="lh-text-button lh-back">{back.view==="book" ? "Về sổ" : "Về Bàn học"}</RouteLink>
    {!task ? error ? <p role="alert">{error} <button type="button" className={buttonClass("secondary")} onClick={()=>{setError("");setReload(value=>value+1);}}>Thử lại</button></p>
      : <p role="status">Đang mở bài Nói…</p> : <>
      <header className="lh-hero lh-inner-hero">
        <p className="lh-kicker">{language} · Nói</p>
        <h1 ref={title} tabIndex={-1} className="lh-title">{topic ? "Gọi Bột" : task.title}</h1>
      </header>
      <div className="lh-spread">
        <section className="lh-panel lh-sheet">
          <p className="lh-kicker">{topic ? "Tự chọn" : "Bài Nói được giao"}</p>
          {topic && <h2>{task.title}</h2>}
          <p>{task.situation}</p>
          <p className="mt-2 text-sm text-muted">{language} · {task.maxSeconds/60} phút</p>
          {briefing.callAvailable && !briefing.completedAt && !learner
            ? <Suspense fallback={<p role="status">Đang mở điều khiển cuộc gọi…</p>}>
              <SpeakingPractice subjectId={briefing.subjectId} assignmentId={topic ? null : id}
                assessmentAvailable={!!briefing.assessmentAvailable} role={task.partnerRole} language={language} />
            </Suspense>
            : <p className="mt-3 text-sm text-muted">{briefing.completedAt ? "Đã hoàn thành." : learner ? "Đang xem bài của người học." : "Chưa thể bắt đầu cuộc gọi."}</p>}
        </section>
        <section className="lh-panel lh-sheet">
          <h2>Mục tiêu</h2>
          <p>{task.goal}</p>
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
            <dt className="font-semibold">Vai của bạn</dt><dd>{task.learnerRole}</dd>
            <dt className="font-semibold">Vai của Bột</dt><dd>{task.partnerRole}</dd>
          </dl>
        </section>
      </div>
    </>}
  </div>;
}
