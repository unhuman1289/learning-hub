"use client";

import { lazy,Suspense,useEffect, useRef, useState } from "react";
import type { readSpeakingAssignment } from "../../lib/lesson-v2/language-assignments";
import { apiJson, learnerQuery } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";
import { SPEAKING_SETUP_CHANGED, speakingBlockMessage, speakingUnavailable, type SpeakingBlock, type SpeakingPracticeAid } from "../../lib/speaking/contracts";
import type { LatestCall, OwnerSetup } from "./speaking-practice";

type Briefing = Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>, "scenario"> & {
  scenario: Omit<NonNullable<Awaited<ReturnType<typeof readSpeakingAssignment>>>["scenario"], "criteria"> & {hints?:string[];aid?:SpeakingPracticeAid};
  callAvailable?:boolean;
  callBlocked?:SpeakingBlock;
  assessmentAvailable?:boolean;
  completable?:boolean;
  mode?:"roleplay"|"discussion";
  owner?:OwnerSetup;
  latestCall?:LatestCall;
};
const SpeakingPractice=lazy(()=>import("./speaking-practice").then(module=>({default:module.SpeakingPractice})));

export function SpeakingBriefing({ id, learner, profileId, onStudyAttempt, go, returnTo, topic=false }: { id:string; learner:string|null; profileId:string; onStudyAttempt?:(key:string,subject:string|null)=>void; go:(route:Route)=>void; returnTo?:Route; topic?:boolean }) {
  const studyKey=(topic?"practice-speaking:":"speaking:")+id;
  const key=JSON.stringify([id,learner,topic]);
  const [loaded,setLoaded]=useState<{key:string;briefing?:Briefing;error?:string}|null>(null);
  const briefing=loaded?.key===key ? loaded.briefing : undefined;
  const error=loaded?.key===key ? loaded.error : undefined;
  const [reload,setReload] = useState(0);
  const [profileLeaving,setProfileLeaving]=useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const change=(event:Event)=>{
      if ((event as CustomEvent<string>).detail!==profileId) setProfileLeaving(true);
    };
    window.addEventListener("lh:profile-change",change);
    return ()=>window.removeEventListener("lh:profile-change",change);
  },[profileId]);
  useEffect(() => {
    const request = new AbortController();
    const url=topic ? "/api/speaking/topic?subject="+id : "/api/speaking/"+id+learnerQuery(learner);
    apiJson<Briefing>(url,{signal:request.signal})
      .then(saved=>{ if (!request.signal.aborted) setLoaded({key,briefing:saved}); })
      .catch(cause=>{ if (!request.signal.aborted) setLoaded({key,error:cause.message}); });
    return () => request.abort();
  },[id,key,learner,reload,topic]);
  // Settings (consent, sign-in) changed in the profile dialog: read the exercise again. No microphone is involved.
  useEffect(()=>{
    const again=()=>setReload(value=>value+1);
    window.addEventListener(SPEAKING_SETUP_CHANGED,again);
    return ()=>window.removeEventListener(SPEAKING_SETUP_CHANGED,again);
  },[]);
  const shown=!!briefing;
  useEffect(()=>{ if (shown) title.current?.focus(); },[shown]);
  const back: Route = returnTo ?? (topic ? {view:"book",id} : briefing ? {view:"book",id:briefing.subjectId} : {view:"desk"});
  const task = briefing?.scenario;
  const language = task?.locale==="de-DE" ? "Tiếng Đức" : task?.locale==="zh-CN" ? "Tiếng Trung" : "Tiếng Anh";
  return <div className="lh-speaking-shell">
    <RouteLink route={back} go={go} className="lh-text-button lh-back">{back.view==="journey" ? "Về tình huống" : back.view==="book" ? "Về sổ" : "Về Bàn học"}</RouteLink>
    {!task ? error ? <p role="alert">{error} <button type="button" className={buttonClass("secondary")} onClick={()=>{setLoaded(null);setReload(value=>value+1);}}>Thử lại</button></p>
      : <p role="status">Đang mở bài Nói…</p> : <>
      <section className="lh-panel lh-sheet lh-call-brief">
        <header className="lh-call-brief-title">
          <h1 ref={title} tabIndex={-1} className="lh-title">{task.title}</h1>
          <p>{language} · {briefing.mode==="discussion" ? "Trò chuyện" : "Nhập vai"} với Bột · {task.maxSeconds/60} phút</p>
        </header>
        <p>{task.situation}</p>
        <p className="lh-call-roles-line">Bạn là {task.learnerRole}. Bột là {task.partnerRole}.</p>
        <h2 className="lh-call-label">Mục tiêu</h2>
        <p>{task.goal}</p>
        {!!task.hints?.length && <details className="lh-call-brief-hints">
          <summary>Xem gợi ý trước khi gọi</summary>
          <ul className="lh-call-hints">{task.hints.map(hint=><li key={hint}>{hint}</li>)}</ul>
        </details>}
        {(briefing.callAvailable || briefing.callBlocked?.reason==="setup") && !briefing.completedAt && !learner
          ? <Suspense fallback={<p role="status">Đang tải…</p>}>
            <SpeakingPractice key={JSON.stringify([key,briefing.subjectId,task.locale,task.goal])} subjectId={briefing.subjectId} assignmentId={topic ? null : id} owner={briefing.owner} latestCall={briefing.latestCall}
              profileLeaving={profileLeaving} studyKey={studyKey} onStudyAttempt={onStudyAttempt}
              assessmentAvailable={!!briefing.assessmentAvailable} completable={!!briefing.completable}
              brief={{title:task.title,goal:task.goal,locale:task.locale,language,aid:task.aid}} />
          </Suspense>
          : <p className="mt-3 text-sm text-muted">{briefing.completedAt ? "Đã hoàn thành." : learner ? "Chỉ xem."
            : briefing.callBlocked && briefing.callBlocked.reason!=="off" ? speakingBlockMessage(briefing.callBlocked) : speakingUnavailable + "."}</p>}
      </section>
    </>}
  </div>;
}
