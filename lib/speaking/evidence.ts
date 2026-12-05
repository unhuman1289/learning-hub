import type { SpeakingFeedbackLevel, SpeakingLocale } from './contracts.ts';

export type SpeakingEvidence = { heard:boolean; replied:boolean; assisted:boolean; observed:boolean; playback:boolean };
export const emptySpeakingEvidence = ():SpeakingEvidence =>
  ({heard:false,replied:false,assisted:false,observed:false,playback:false});

type Fragment = { id:string; who:'learner'|'bot'; at:number; end:number; text:string };
const maxFragments=96;
const maxEventChars=16_384;

/** Parse caption deltas only. Raw media events are discarded without retaining their payload. */
export function readCaption(data:unknown):Fragment|null {
  if (typeof data!=='string' || data.length>maxEventChars ||
    !data.includes('transcript.delta') || data.includes('audio.delta') || data.includes('audio.append')) return null;
  try {
    const body=JSON.parse(data);
    const who=body.type==='session.input_transcript.delta' ? 'learner' : body.type==='session.output_transcript.delta' ? 'bot' : null;
    if (!who || typeof body.event_id!=='string' || body.event_id.length>256 ||
      typeof body.delta!=='string' || !Number.isFinite(body.start_ms) || !Number.isFinite(body.end_ms) ||
      body.start_ms<0 || body.end_ms<body.start_ms || body.end_ms>300_000) return null;
    return {id:body.event_id,who,at:body.start_ms,end:body.end_ms,text:body.delta.slice(0,280)};
  } catch { return null; }
}

export function captionFragments(current:readonly Fragment[],input:Fragment) {
  if (current.some(fragment=>fragment.id===input.id)) return current;
  return [...current,input].sort((a,b)=>a.at-b.at || a.end-b.end || a.id.localeCompare(b.id)).slice(-maxFragments);
}

export function captionLines(fragments:readonly Fragment[]) {
  const lines:{who:Fragment['who'];at:number;end:number;text:string}[]=[];
  for (const who of ['bot','learner'] as const) {
    for (const fragment of fragments.filter(part=>part.who===who)) {
      const previous=lines.at(-1);
      if (previous?.who===who && fragment.at-previous.end<800) {
        previous.end=Math.max(previous.end,fragment.end);
        previous.text=(previous.text+fragment.text).slice(-600);
      } else lines.push({who,at:fragment.at,end:fragment.end,text:fragment.text});
    }
  }
  return lines.sort((a,b)=>a.at-b.at);
}

const anchor:Record<SpeakingLocale,RegExp> = {
  'de-DE':/donnerstag(?:.{0,30})(?:halb\s*elf|zehn\s*uhr\s*dreißig|10\s*[:.]\s*30)/iu,
  'zh-CN':/(?:星期四|周四)(?:.{0,12})(?:十点半|十点三十分|10\s*[:：]\s*30)/u,
};

/** Keep only bounded practice evidence. It does not estimate pronunciation or infer a missing reply. */
export function markSpeakingEvidence(previous:SpeakingEvidence,fragments:readonly Fragment[],locale:SpeakingLocale):SpeakingEvidence {
  const lines=captionLines(fragments);
  const question=lines.find(line=>line.who==='bot' && anchor[locale].test(line.text));
  const reply=question && lines.some(line=>line.who==='learner' && line.at>=question.end && anchor[locale].test(line.text));
  const repeatedPrompt=!!question && !previous.replied && lines.filter(line=>line.who==='bot' && anchor[locale].test(line.text)).length>1;
  return {...previous,heard:previous.heard || !!question,replied:previous.replied || !!reply,
    assisted:previous.assisted || repeatedPrompt};
}

export function classifySpeakingEvidence(evidence:SpeakingEvidence,answer:string|null):SpeakingFeedbackLevel {
  if (!evidence.observed || !evidence.playback || !evidence.heard || !evidence.replied || answer!=='thu-5-1030')
    return 'insufficient';
  return evidence.assisted ? 'assisted' : 'independent';
}

export function speakingFeedback(level:SpeakingFeedbackLevel,locale:SpeakingLocale) {
  const suggestion=locale==='de-DE' ? 'Ví dụ: Passt Donnerstag um halb elf?' : 'Ví dụ: 星期四上午十点半可以吗？';
  if (level==='insufficient') return 'Chưa đủ dữ liệu để xác nhận lượt luyện này. Hãy hỏi lại và nhắc rõ ngày, giờ.';
  return (level==='assisted' ? 'Bạn đã xác nhận lịch hẹn khi có hỗ trợ. ' : 'Bạn đã tự xác nhận lịch hẹn. ')+suggestion;
}
