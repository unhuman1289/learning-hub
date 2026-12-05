"use client";

import { lazy,Suspense,useEffect, useRef, useState } from "react";
import { RuledPage } from "../../components/notebook/paper";
import type { readSpeakingAssignment } from "../../lib/lesson-v2/language-assignments";
import { apiJson, learnerQuery } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

type Briefing = Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>, "scenario"> & {
  scenario: Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>["scenario"], "criteria">;
  callAvailable?:boolean;
  assessmentAvailable?:boolean;
  pinRequired?:boolean;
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
  const back: Route = returnTo ?? (briefing ? {view:"book",id:briefing.subjectId} : {view:"desk"});
  const task = briefing?.scenario;
  return <RuledPage className="mx-auto max-w-2xl">
    <RouteLink route={back} go={go} className={buttonClass("secondary","lh-glass-control mb-5")}>{back.view==="book" ? "Về sổ" : "Về Bàn học"}</RouteLink>
    {!task ? error ? <p role="alert">{error} <button type="button" className={buttonClass("secondary")} onClick={()=>{setError("");setReload(value=>value+1);}}>Thử lại</button></p>
      : <p role="status">Đang mở bài Nói…</p> : <>
      <h1 ref={title} tabIndex={-1} className="break-words font-print text-4xl leading-tight">{task.title}</h1>
      <p className="mt-2 text-sm text-muted">{briefing.subjectTitle && briefing.subjectTitle+" · "}{task.locale==="de-DE" ? "Tiếng Đức" : "Tiếng Trung"} · {task.maxSeconds/60} phút</p>
      <p className="mt-5 max-w-[65ch] leading-7">{task.situation}</p>
      <dl className="my-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 leading-6">
        <dt className="font-medium">Vai của bạn</dt><dd>{task.learnerRole}</dd>
        <dt className="font-medium">Vai của Bột</dt><dd>{task.partnerRole}</dd>
        <dt className="font-medium">Mục tiêu</dt><dd>{task.goal}</dd>
      </dl>
      {briefing.callAvailable && !briefing.completedAt && !learner
        ? <Suspense fallback={<p role="status">Đang mở điều khiển cuộc gọi…</p>}>
          <SpeakingPractice subjectId={briefing.subjectId} assignmentId={topic ? null : id} pinRequired={!!briefing.pinRequired} assessmentAvailable={!!briefing.assessmentAvailable} />
        </Suspense>
        : <p className="text-sm text-muted">{briefing.completedAt ? "Đã hoàn thành." : learner ? "Đang xem bài của người học." : "Chưa thể bắt đầu cuộc gọi."}</p>}
    </>}
  </RuledPage>;
}
