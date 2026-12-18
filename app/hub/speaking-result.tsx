"use client";

import { useId, useState, type ReactNode } from "react";
import type { CallBrief } from "./speaking-call-screen";
import type { SpeakingResult, Transcript } from "./use-speaking-call";
import { buttonClass } from "./ui";

export function SpeakingFollowUp({brief}:{brief:CallBrief}) {
  const [open,setOpen]=useState(false);
  const heading=useId();
  const task=useId();
  return <section className="lh-speaking-result-part break-words" aria-labelledby={heading}>
    <h3 id={heading}>Luyện tiếp một điểm</h3>
    <p className="lh-speaking-source">Gợi ý luyện chung · Không ghi âm, không chấm điểm</p>
    <p>{brief.goal}</p>
    <div>
      <button type="button" className={buttonClass("secondary","lh-cta")} aria-expanded={open} aria-controls={task}
        onClick={()=>setOpen(!open)}>{open ? "Thu gọn" : brief.aid?.frame ? "Nói lại câu này" : "Luyện ngay"}</button>
    </div>
    <div id={task} hidden={!open}>
      <p>{brief.aid?.frame ? "Điền ý của bạn vào chỗ trống rồi tự nói một câu mới."
        : brief.aid?.intent ?? "Tự nói một câu mới theo mục tiêu của bài."}</p>
      {brief.aid?.frame && <p className="mt-1">Câu mẫu để luyện · <span lang={brief.locale}>{brief.aid.frame}</span></p>}
    </div>
  </section>;
}

function contentObservation(feedback: string) {
  // Saved rubric observations have fixed labels. Only render recognized task evidence.
  const lines=feedback.split("\n");
  const task=lines.find(line=>line.startsWith("Nhiệm vụ · "))?.slice("Nhiệm vụ · ".length);
  if (task?.startsWith("Chưa ghi nhận đã phát lời đề nghị giờ mới.")) return "Chưa ghi nhận đã phát lời đề nghị giờ mới.";
  if (task?.startsWith("Bạn đã nói lời xác nhận. Giờ bạn chọn chưa khớp.")) return "Bạn đã nói lời xác nhận. Giờ bạn chọn chưa khớp.";
  if (task?.startsWith("Đủ số lượt trao đổi.")) return "Bạn đã nghe và đáp lại Bột trong cuộc trò chuyện.";
  if (task?.startsWith("Bạn đã đề nghị đổi lịch và chọn đúng giờ vừa nghe.")) return "Bạn đã đề nghị đổi lịch và chọn đúng giờ vừa nghe.";
  if (task?.startsWith("Bạn chọn đúng giờ vừa nghe.")) return "Bạn chọn đúng giờ vừa nghe.";
  if (task?.startsWith("Đã ghi nhận lời xác nhận.")) return "Bản chép lời có lời xác nhận lịch.";
  if (lines.some(line=>/^Tương tác · Đã ghi nhận [1-9]\d* lượt nghe và đáp\.$/.test(line))) return "Đã ghi nhận bạn nghe và đáp lại Bột.";
  return null;
}

export function SpeakingResultView({result,transcript,actions,audio,followUp,topic}:{
  result:SpeakingResult;transcript:Transcript|null;actions:ReactNode;audio?:ReactNode;followUp?:ReactNode;topic:string;
}) {
  const observation=contentObservation(result.feedback);
  return <section className="lh-speaking-result" aria-labelledby="speaking-result-heading">
    <h2 id="speaking-result-heading" tabIndex={-1}>Kết quả bài Nói</h2>
    <p className="lh-speaking-source">{topic}</p>
    <div className="lh-speaking-result-part">
      <h3>Nội dung cuộc gọi</h3>
      {observation && <p>{observation}</p>}
      {result.level==="insufficient" ? <p>Chưa đủ căn cứ để nhận xét đầy đủ mục tiêu của lượt này.</p>
        : !observation && <p>Chưa có nhận xét về mục tiêu của lượt này.</p>}
    </div>
    {audio}
    {followUp}
    {transcript && (transcript.lines.length
      ? <details className="lh-speaking-transcript">
        <summary>Bản chép lời tạm thời</summary>
        {transcript.coverage && (transcript.coverage.gaps>0 || transcript.coverage.truncated || transcript.coverage.settling) &&
          <p className="lh-speaking-source">Bản chép lời tự động có thể thiếu vài câu.</p>}
        <ol aria-label="Bản chép lời sau cuộc gọi">{transcript.lines.map((line,index)=><li key={index}><b>{line.who==="bot" ? "Bột" : "Bạn"}: </b>{line.text}</li>)}</ol>
      </details>
      : <p className="lh-speaking-source">Bản chép lời tạm thời hiện không còn.</p>)}
    <div className="flex flex-wrap items-center gap-2">{actions}</div>
  </section>;
}
