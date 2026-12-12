"use client";

import { useState } from "react";
import { buttonClass } from "./ui";
import type { AudioFeedbackState } from "./use-speaking-call";

const decimal=new Intl.NumberFormat("vi-VN",{maximumFractionDigits:0});
const areas:Record<string,string>={sounds:"Âm",word_stress:"Trọng âm từ",melody:"Ngữ điệu câu",rhythm:"Nhịp và ngắt nghỉ"};
const abstained:Record<string,string>={
  no_learner_speech:"Không nghe rõ giọng bạn trong đoạn ghi, nên chưa nhận xét.",
  insufficient_quality:"Đoạn ghi chưa đủ rõ (ồn, nhỏ hoặc quá ngắn), nên chưa nhận xét.",
  overlap:"Đoạn ghi có nhiều giọng chồng nhau, nên chưa nhận xét.",
  other_language:"Đoạn ghi chủ yếu không phải ngôn ngữ của bài, nên chưa nhận xét.",
  unclear_speaker:"Không chắc phần nào là giọng bạn (có thể lẫn tiếng Bột), nên chưa nhận xét.",
};

/**
 * "Nhận xét phát âm (thử nghiệm)" on the result screen of the owner pilot. Shown only while the page holds a clip or a
 * request was made. Nothing is sent before the person taps it AND confirms the separate disclosure; declining forgets
 * the clip. Silence, overlap and failures say so and show no feedback; there is never a score.
 */
export function SpeakingAudioFeedback({clipMs,state,onSend,onDiscard}:{
  clipMs:number|null;state:AudioFeedbackState|null;onSend:()=>void;onDiscard:()=>void;
}) {
  const [confirming,setConfirming]=useState(false);
  if (clipMs===null && !state) return null;
  const seconds=decimal.format(Math.max(1,Math.round((clipMs ?? 0)/1000)));
  return <div className="lh-speaking-result-part" aria-labelledby="speaking-audio-feedback-heading">
    <h3 id="speaking-audio-feedback-heading">Nhận xét phát âm (thử nghiệm)</h3>
    {state ? <FeedbackResult state={state} />
      : confirming ? <div className="grid gap-2">
        <p>Gửi đoạn ghi khoảng {seconds} giây từ mic của bạn (chỉ lúc Bột im lặng) cùng thời điểm của từng câu tới OpenAI, riêng và sau cuộc gọi, để nhận xét âm, trọng âm, ngữ điệu và nhịp nói.</p>
        <ul className="lh-speaking-notice">
          <li>OpenAI giữ nhật ký giám sát lạm dụng tối đa 30 ngày theo mặc định (không phải chế độ không lưu dữ liệu).</li>
          <li>Đoạn ghi không được lưu lại; chỉ nhận xét ngắn nhận được mới được lưu.</li>
          <li>Đoạn ghi vẫn có thể lẫn tiếng vọng của Bột hoặc tiếng người khác trong phòng. Nếu máy không chắc phần nào là giọng bạn, sẽ không có nhận xét.</li>
          <li>Nhận xét thử nghiệm, không phải điểm thi; kết quả bài ở trên không đổi. Mỗi cuộc gọi gửi một lần.</li>
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={buttonClass("primary","lh-cta")} onClick={()=>{setConfirming(false);onSend();}}>Gửi đoạn ghi</button>
          <button type="button" className={buttonClass("secondary","lh-cta")} onClick={()=>{setConfirming(false);onDiscard();}}>Không gửi, xoá đoạn ghi</button>
        </div>
      </div>
      : <div className="grid gap-2">
        <p className="lh-speaking-source">Trang đang giữ tạm khoảng {seconds} giây giọng của bạn, chỉ trong bộ nhớ. Chưa gửi đi đâu; tự xoá sau 10 phút hoặc khi rời trang.</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={buttonClass("secondary","lh-cta")} onClick={()=>setConfirming(true)}>Nhận xét phát âm (thử nghiệm)</button>
          <button type="button" className="lh-text-button min-h-11" onClick={onDiscard}>Xoá đoạn ghi</button>
        </div>
      </div>}
  </div>;
}

function FeedbackResult({state}:{state:AudioFeedbackState}) {
  if (state.state==="sending") return <p role="status">Đã gửi đoạn ghi, đang chờ nhận xét…</p>;
  if (state.state==="error") return <p role="alert">Chưa có nhận xét. {state.message} Đoạn ghi đã được xoá khỏi trang.</p>;
  const feedback=state.feedback;
  if (feedback.status==="pending") return <p role="status">Lượt gửi trước vẫn đang được xử lý. Chưa có nhận xét.</p>;
  if (feedback.status==="failed") return <p role="status">Chưa có nhận xét cho lượt này. Mỗi cuộc gọi chỉ gửi một lần; đoạn ghi đã được xoá khỏi trang.</p>;
  if (feedback.status==="abstained") return <p role="status">{abstained[feedback.reason] ?? "Chưa nhận xét được đoạn ghi này."}</p>;
  return <div role="status" className="grid gap-2">
    {feedback.summary && <p>{feedback.summary}</p>}
    {!!feedback.notes.length && <ul>{feedback.notes.map((note,index)=><li key={index}>
      <b>{areas[note.area] ?? "Ghi chú"}: </b>{note.heard} <span>Thử: {note.tip}</span>
    </li>)}</ul>}
    {feedback.partnerEcho && <p className="lh-speaking-source">Đoạn ghi có lẫn tiếng giống Bột; nhận xét chỉ dựa trên phần máy cho là giọng bạn.</p>}
    <p className="lh-speaking-source">Nhận xét thử nghiệm từ một đoạn ngắn do máy nghe; không phải điểm thi và không đổi kết quả bài.</p>
  </div>;
}
