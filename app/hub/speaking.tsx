"use client";

import { lazy,Suspense,useEffect, useRef, useState } from "react";
import type { readSpeakingAssignment } from "../../lib/lesson-v2/language-assignments";
import { apiJson, learnerQuery } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";
import { speakingUnavailable } from "../../lib/speaking/contracts";

type Briefing = Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>, "scenario"> & {
  scenario: Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>["scenario"], "criteria">;
  callAvailable?:boolean;
  assessmentAvailable?:boolean;
  completable?:boolean;
  mode?:"roleplay"|"discussion";
  owner?:{steppedUp:boolean};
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
    <RouteLink route={back} go={go} className="lh-text-button lh-back">{back.view==="journey" ? "Về tình huống" : back.view==="book" ? "Về sổ" : "Về Bàn học"}</RouteLink>
    {!task ? error ? <p role="alert">{error} <button type="button" className={buttonClass("secondary")} onClick={()=>{setError("");setReload(value=>value+1);}}>Thử lại</button></p>
      : <p role="status">Đang mở bài Nói…</p> : <>
      <section className="lh-panel lh-sheet lh-call-brief">
        <header className="lh-call-brief-title">
          <h1 ref={title} tabIndex={-1} className="lh-title">{topic ? "Luyện nói" : task.title}</h1>
          <p>{language} · {briefing.mode==="discussion" ? "Trò chuyện" : "Nhập vai"} · {task.maxSeconds/60} phút</p>
        </header>
        {topic && <h2>{task.title}</h2>}
        <p>{task.situation}</p>
        <details className="lh-call-roles">
          <summary className="lh-text-button">{briefing.mode==="discussion" ? "Chủ đề và mục tiêu" : "Vai trò và mục tiêu"}</summary>
          <p>{task.goal}</p>
          <ul>
            <li><b>Bạn:</b> {task.learnerRole}</li>
            <li><b>Bột:</b> {task.partnerRole}</li>
          </ul>
        </details>
        {briefing.callAvailable && !briefing.completedAt && !learner
          ? <Suspense fallback={<p role="status">Đang tải…</p>}>
            <SpeakingPractice subjectId={briefing.subjectId} assignmentId={topic ? null : id} owner={briefing.owner}
              assessmentAvailable={!!briefing.assessmentAvailable} completable={!!briefing.completable} role={task.partnerRole} language={language} />
          </Suspense>
          : <p className="mt-3 text-sm text-muted">{briefing.completedAt ? "Đã hoàn thành." : learner ? "Chỉ xem." : speakingUnavailable + "."}</p>}
      </section>
    </>}
  </div>;
}
