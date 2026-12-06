"use client";
import {useEffect,useRef,useState} from "react";
import type {readRequestedLanguagePlan} from "../../../lib/ai-jobs/request-language-plan";
import {apiJson} from "../api";
import {languageSkillLabels} from "../language-labels";
import {buttonClass} from "../ui";
import {useLiveRefresh} from "../use-live-refresh";

type Plan=Awaited<ReturnType<typeof readRequestedLanguagePlan>>;
const blockedCopy:Record<string,string> = {
  no_source:"chưa có nguồn phù hợp",audio_unavailable:"chưa có âm thanh phù hợp",call_unavailable:"chưa mở được gọi Bột",
};
const pending=(plan:Plan)=>plan?.status==="queued" || plan?.status==="leased";

export function SkillPlanRequest({subjectId,onSaved}:{subjectId:string;onSaved:()=>Promise<void>}) {
  const url="/api/subjects/"+subjectId+"/skill-plan";
  const [plan,setPlan]=useState<Plan>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [loaded,setLoaded]=useState(false);
  const seen=useRef("");
  const inflight=useRef(false);
  function confirm(next:Plan) {
    setPlan(next);
    if (next?.skills.length && seen.current!==next.id) {
      seen.current=next.id;
      void onSaved().catch(()=>{seen.current="";});
    }
  }
  async function check() {
    try {
      const result=await apiJson<{plan:Plan}>(url);
      confirm(result.plan);setLoaded(true);setError("");
    } catch (cause) {setError((cause as Error).message);}
  }
  useEffect(()=>{
    const controller=new AbortController();
    void apiJson<{plan:Plan}>(url,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted){setPlan(result.plan);setLoaded(true);}
    }).catch(cause=>{if(!controller.signal.aborted)setError((cause as Error).message);});
    return ()=>controller.abort();
  },[url]);
  useLiveRefresh(check,pending(plan),5000);
  async function send() {
    if(inflight.current)return;
    inflight.current=true;setBusy(true);setError("");
    try {confirm((await apiJson<{plan:Plan}>(url,{method:"POST"})).plan);}
    catch(cause){setError((cause as Error).message);setLoaded(false);}
    finally{inflight.current=false;setBusy(false);}
  }
  return <div className="space-y-2">
    {loaded && !plan && <button type="button" className={buttonClass("secondary","lh-cta")} disabled={busy}
      onClick={()=>void send()}>Xin bài theo kỹ năng</button>}
    {pending(plan) && <p role="status">Đang soạn bài theo kỹ năng…</p>}
    {!!plan?.skills.length && <p role="status">Đã giao: {plan.skills.map(skill=>languageSkillLabels[skill]).join(", ")}.</p>}
    {plan && !pending(plan) && !plan.skills.length && <p role="status">Lượt hôm nay chưa lưu được bài theo kỹ năng.</p>}
    {!!plan?.blocked.length && <p className="text-sm text-muted">{plan.blocked.map(({skill,reason})=>
      languageSkillLabels[skill]+": "+blockedCopy[reason]).join(" · ")}</p>}
    {error && <div><p role="alert">{error}</p><button type="button" className={buttonClass("secondary","lh-cta")}
      onClick={()=>void check()}>Kiểm tra lại</button></div>}
  </div>;
}
