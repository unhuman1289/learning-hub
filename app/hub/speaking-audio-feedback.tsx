"use client";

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
  return <div className="lh-speaking-result-part" aria-labelledby="speaking-audio-feedback-heading">
    <h3 id="speaking-audio-feedback-heading">Nhận xét giọng nói</h3>
    <FeedbackResult state={state} />
  </div>;
}

function FeedbackResult({state}:{state:AudioFeedbackState|null}) {
  if (!state) return <p>Lượt này chưa có nhận xét giọng nói.</p>;
  if (state.state==="unavailable") return <p role="status">Chưa có đoạn nói đủ rõ để nhận xét giọng nói.</p>;
  if (state.state==="sending") return <p role="status">Đang nhận xét giọng nói…</p>;
  if (state.state==="error") return <p role="alert">Chưa nhận xét được giọng nói cho lượt này.</p>;
  const feedback=state.feedback;
  if (feedback.status==="pending") return <p role="status">Lượt gửi trước vẫn đang được xử lý. Chưa có nhận xét.</p>;
  if (feedback.status==="failed") return <p role="alert">Chưa nhận xét được giọng nói cho lượt này.</p>;
  if (feedback.status==="abstained") return <p role="status">
    {abstained[feedback.reason] ?? "Chưa đủ căn cứ để nhận xét giọng nói."}
  </p>;
  if (feedback.partnerEcho) return <p role="status">Đoạn ghi có thể lẫn tiếng Bột, nên chưa đủ căn cứ để góp ý về giọng bạn.</p>;
  return <div className="grid gap-2">
    {feedback.summary && <p role="status">{feedback.summary}</p>}
    {!!feedback.notes.length && <details className="lh-speaking-transcript">
      <summary>Gợi ý luyện thêm</summary>
      <ul>{feedback.notes.map((note,index)=><li key={index}>
        <b>{areas[note.area] ?? "Ghi chú"}</b>
        <p>{note.heard}</p>
        <p>{note.tip}</p>
      </li>)}</ul>
    </details>}
  </div>;
}
