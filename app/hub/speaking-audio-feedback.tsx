"use client";

import type { ClipCoverage } from "../../lib/speaking/audio-packet";
import type { AudioFeedbackState } from "./use-speaking-call";

const areas:Record<string,string>={sounds:"Âm",word_stress:"Trọng âm từ",melody:"Ngữ điệu câu",rhythm:"Nhịp và ngắt nghỉ"};
const abstained:Record<string,string>={
  no_learner_speech:"Không nghe rõ giọng bạn trong đoạn ghi, nên chưa nhận xét.",
  insufficient_quality:"Đoạn ghi chưa đủ rõ (ồn, nhỏ hoặc quá ngắn), nên chưa nhận xét.",
  overlap:"Đoạn ghi có nhiều giọng chồng nhau, nên chưa nhận xét.",
  other_language:"Đoạn ghi chủ yếu không phải ngôn ngữ của bài, nên chưa nhận xét.",
  unclear_speaker:"Không chắc phần nào là giọng bạn (có thể lẫn tiếng Bột), nên chưa nhận xét.",
};

export function SpeakingAudioFeedback({state}:{state:AudioFeedbackState|null}) {
  if (!state) return null;
  return <div className="lh-speaking-result-part" aria-labelledby="speaking-audio-feedback-heading">
    <h3 id="speaking-audio-feedback-heading">Nhận xét giọng nói</h3>
    <FeedbackResult state={state} />
  </div>;
}

function FeedbackResult({state}:{state:AudioFeedbackState}) {
  if (state.state==="unavailable") return <p>Chưa có đoạn nói đủ rõ để nhận xét giọng nói.</p>;
  if (state.state==="sending") return <p role="status">Đang nhận xét giọng nói…</p>;
  if (state.state==="error") return <p role="alert">Chưa có nhận xét. {state.message} Đoạn ghi đã được xoá khỏi trang.</p>;
  const feedback=state.feedback;
  if (feedback.status==="pending") return <p role="status">Lượt gửi trước vẫn đang được xử lý. Chưa có nhận xét.</p>;
  if (feedback.status==="failed") return <p role="status">Chưa có nhận xét cho lượt này. Mỗi cuộc gọi chỉ gửi một lần; đoạn ghi đã được xoá khỏi trang.</p>;
  if (feedback.status==="abstained") return <div role="status">
    <p>{abstained[feedback.reason] ?? "Chưa nhận xét được đoạn ghi này."}</p>
    <Coverage coverage={feedback.coverage} />
  </div>;
  return <div role="status" className="grid gap-2">
    {feedback.summary && <p>{feedback.summary}</p>}
    {!!feedback.notes.length && <ul>{feedback.notes.map((note,index)=><li key={index}>
      <b>{areas[note.area] ?? "Ghi chú"}: </b>{note.heard} <span>Thử: {note.tip}</span>
    </li>)}</ul>}
    {feedback.partnerEcho && <p className="lh-speaking-source">Đoạn ghi có lẫn tiếng giống Bột; nhận xét chỉ dựa trên phần máy cho là giọng bạn.</p>}
    <Coverage coverage={feedback.coverage} />
    <p className="lh-speaking-source">Nhận xét của máy chỉ dựa vào phần nghe rõ và không đổi kết quả bài.</p>
  </div>;
}

function Coverage({coverage}:{coverage?:ClipCoverage}) {
  if (!coverage) return null;
  const seconds=(ms:number)=>new Intl.NumberFormat("vi-VN",{maximumFractionDigits:1}).format(ms/1000);
  return <p className="lh-speaking-source">Đã gửi {seconds(coverage.retainedMs)} giây âm thanh trong {seconds(coverage.callMs)} giây gọi. Bỏ qua {seconds(coverage.callMs-coverage.retainedMs)} giây. Số đo có thể gồm khoảng nghỉ hoặc âm thanh lẫn vào.</p>;
}
