"use client";

import type { ReactNode } from "react";
import { deliveryRemark, minSpeechMs, type DeliverySummary } from "../../lib/speaking/delivery";
import type { SpeakingResult, Transcript } from "./use-speaking-call";

const levels:Record<string,string>={independent:"Độc lập",assisted:"Có hỗ trợ",insufficient:"Chưa đủ dữ liệu"};
const decimal=new Intl.NumberFormat("vi-VN",{maximumFractionDigits:1});
const seconds=(ms:number)=>decimal.format(Math.round(ms/100)/10)+" giây";
function duration(ms:number) {
  const total=Math.round(ms/1000);
  return total<60 ? total+" giây" : Math.floor(total/60)+" phút"+(total%60 ? " "+total%60+" giây" : "");
}

/** One line per measure, in plain words. Descriptions only: no score, no accent judgement. */
function deliveryRows(delivery:DeliverySummary) {
  const rows:[string,ReactNode][]=[["Thời gian bạn nói",duration(delivery.speechMs)+(delivery.turns ? ` trong ${delivery.turns} lượt` : "")]];
  if (delivery.latencyMs!==null) rows.push(["Bắt đầu trả lời","khoảng "+seconds(delivery.latencyMs)+" sau khi Bột nói xong (trung vị)"]);
  rows.push(["Ngắt nghỉ",delivery.pauses
    ? `${delivery.pauses} khoảng nghỉ từ 1 đến 8 giây trong lượt nói, dài nhất ${seconds(delivery.longestPauseMs ?? 0)}`
    : "Chưa ghi nhận khoảng nghỉ từ 1 đến 8 giây trong lượt nói"]);
  if (delivery.pitchRangeSt!==null) rows.push(["Cao độ",`Giọng lên xuống trong khoảng ${decimal.format(delivery.pitchRangeSt)} bán cung`]);
  rows.push(["Ngữ điệu cuối cụm",delivery.ends
    ? `Trước chỗ nghỉ, máy ghi nhận ${delivery.ends.fall} lần hạ giọng, ${delivery.ends.rise} lần lên giọng và ${delivery.ends.level} lần giữ ngang.`
    : "Chưa đủ tín hiệu cao độ ở cuối cụm để nhận xét."]);
  rows.push(["Nhịp nói",delivery.syllablesPerSecond
    ? `Khoảng ${decimal.format(delivery.syllablesPerSecond)} âm tiết mỗi giây khi nói (ước lượng theo nhịp âm lượng).`
    : "Chưa đo được nhịp nói."]);
  return rows;
}

/** Says what the automatic transcript may be missing; null only when nothing is known to be missing. */
function coverageNote(coverage:Transcript["coverage"]) {
  if (!coverage) return null;
  const parts=[
    coverage.truncated && "cuộc gọi dài hơn giới hạn bản chép lời nên phần cuối bị bỏ",
    coverage.gaps>0 && "kết nối bị nối lại nên có thể thiếu vài câu lúc chuyển",
    coverage.settling && "vài từ cuối có thể chưa kịp vào",
  ].filter(Boolean);
  return parts.length ? "Bản chép lời chưa đủ: "+parts.join("; ")+"." : null;
}

/**
 * The result of one call: the transcript-based check and the microphone-based delivery measures are kept apart and
 * each says where it comes from. Missing evidence is said as such, never filled with a score.
 */
export function SpeakingResultView({result,transcript,actions,audio}:{
  result:SpeakingResult;transcript:Transcript|null;actions:ReactNode;
  /** Owner pilot only: the trial pronunciation feedback, kept apart from both parts above. */
  audio?:ReactNode;
}) {
  const content=result.feedback.split("\n").filter(Boolean).map(line=>{
    const at=line.indexOf(" · ");
    return at>0 ? [line.slice(0,at),line.slice(at+3)] as const : ["",line] as const;
  });
  const delivery=result.delivery;
  return <section className="lh-speaking-result" aria-labelledby="speaking-result-heading">
    <h2 id="speaking-result-heading" tabIndex={-1}>Kết quả: {levels[result.level] ?? "Nhận xét"}</h2>
    <div className="lh-speaking-result-part">
      <h3>Nội dung</h3>
      <p className="lh-speaking-source">Dựa trên bản chép lời tự động, lượt nghe và câu trả lời trong bài.</p>
      <ul>{content.map(([label,text],index)=><li key={index}>{label && <b>{label}: </b>}{text}</li>)}</ul>
    </div>
    <div className="lh-speaking-result-part">
      <h3>Cách nói</h3>
      <p className="lh-speaking-source">Trình duyệt đo từ mic khi Bột im lặng. Bạn có thể dùng các số đo để thử cách ngắt ý và lên xuống giọng.</p>
      {delivery?.enough && <p>{deliveryRemark(delivery)}</p>}
      {!delivery ? <p>Không có số đo cách nói cho lượt này (trình duyệt không đo được, hoặc lượt từ trước khi có tính năng này).</p>
        : !delivery.enough ? <p>Chưa đủ âm thanh rõ để nhận xét nhịp, khoảng nghỉ và ngữ điệu. Cần ít nhất {minSpeechMs/1000} giây tiếng nói đo được.</p>
        : <dl>{deliveryRows(delivery).map(([term,value])=><div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>}
      <p className="lh-speaking-source">Các số đo trên máy mô tả nhịp và cao độ. Nhận xét giọng nói, khi có đủ bằng chứng, dựa trên đoạn mic của lượt gọi.</p>
    </div>
    {audio}
    {transcript && (transcript.lines.length
      ? <details className="lh-speaking-transcript">
        <summary>Bản chép lời (không lưu)</summary>
        {coverageNote(transcript.coverage) && <p className="lh-speaking-source">{coverageNote(transcript.coverage)}</p>}
        <ol aria-label="Bản chép lời sau cuộc gọi">{transcript.lines.map((line,index)=><li key={index}><b>{line.who==="bot" ? "Bột" : "Bạn"}: </b>{line.text}</li>)}</ol>
      </details>
      : <p className="lh-speaking-source">Bản chép lời không còn: nó chỉ ở trong bộ nhớ khoảng 2 phút sau cuộc gọi và không được lưu.</p>)}
    <div className="flex flex-wrap items-center gap-2">{actions}</div>
  </section>;
}
