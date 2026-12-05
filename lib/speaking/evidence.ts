import type { SpeakingFeedbackLevel, SpeakingLocale } from './contracts.ts';

export type SpeakingEvidence = { heard:boolean; requestedChange:boolean; replied:boolean; assisted:boolean; observed:boolean; playback:boolean };
export const emptySpeakingEvidence = ():SpeakingEvidence =>
  ({heard:false,requestedChange:false,replied:false,assisted:false,observed:false,playback:false});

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
  const lines:{who:Fragment['who'];at:number;end:number;text:string;eventIds:string[]}[]=[];
  for (const fragment of fragments) {
    const previous=lines.at(-1);
    if (previous?.who===fragment.who && fragment.at-previous.end<800) {
      previous.end=Math.max(previous.end,fragment.end);
      previous.text=(previous.text+fragment.text).slice(-600);
      previous.eventIds.push(fragment.id);
    } else {
      lines.push({who:fragment.who,at:fragment.at,end:fragment.end,text:fragment.text,eventIds:[fragment.id]});
    }
  }
  return lines;
}

const anchor:Record<SpeakingLocale,RegExp> = {
  'de-DE':/donnerstag(?:.{0,30})(?:halb\s*elf|zehn\s*uhr\s*dreißig|10\s*[:.]\s*30)/iu,
  'zh-CN':/(?:星期四|周四)(?:.{0,12})(?:十点半|十点三十分|10\s*[:：]\s*30)/u,
};

const requestReschedule:Record<SpeakingLocale,RegExp>={
  'de-DE':/(?:kann(?:\s+ich|st\s+du|\s+man)?|könn(?:en|ten)\s+(?:wir|Sie)|(?:ich\s+)?(?:möchte|würde))(?=.{0,70}(?:termin|uhrzeit))(?=.{0,90}(?:verschieben|verlegen|ändern))/iu,
  'zh-CN':/(?:我(?:想|希望|需要)|可以|能不能|能否)(?:.{0,12})(?:改(?:一下|到|期|时间)|换(?:个|一下|到)|重新安排|调整)(?:.{0,12})(?:预约|时间|那天|日期|见面)?/u,
};
const rejection:Record<SpeakingLocale,RegExp>={
  'de-DE':/\b(?:nicht|nein|leider|statt|falsch|oder)\b/iu,
  'zh-CN':/(?:不行|不可以|不能|不是|不对|或者|改成|还是)/u,
};

const covered = (range:{at:number;end:number},observation?:{fromMs:number;toMs:number})=>
  !!observation && range.end-range.at>=120 && observation.fromMs<=range.at+60 && observation.toMs>=range.end-60;

export function coversSpeakingAudio(fragment:{at:number;end:number},start:number,end:number) {
  return covered(fragment,{fromMs:start,toMs:end});
}

/** These deltas have no completed-turn event. Require the next opposite turn and re-evaluate on corrections. */
export function markSpeakingEvidence(previous:SpeakingEvidence,fragments:readonly Fragment[],locale:SpeakingLocale,
  playbackEvents:ReadonlyMap<string,{fromMs:number;toMs:number}>=new Map()):SpeakingEvidence {
  const turns=captionLines(fragments);
  const prompts=turns.filter(turn=>turn.who==='bot' && anchor[locale].test(turn.text));
  const question=prompts.find(turn=>{
    const segments=fragments.filter(fragment=>turn.eventIds.includes(fragment.id));
    if (!segments.length || !segments.every(fragment=>covered(fragment,playbackEvents.get(fragment.id)))) return false;
    const index=turns.indexOf(turn);
    const request=turns[index-1];
    return request?.who==='learner' && request.end<=turn.at &&
      requestReschedule[locale].test(request.text) && !rejection[locale].test(request.text);
  });
  const reply=question && turns.find((turn,index)=>{
    const acknowledgment=turns[index+1];
    return turn.who==='learner' && turn.at>=question.end && anchor[locale].test(turn.text) &&
      !rejection[locale].test(turn.text) && acknowledgment?.who==='bot' && acknowledgment.at>=turn.end+150;
  });
  const repeatedPrompt=!!question && prompts.filter(turn=>turn.at<=(reply?.at ?? Infinity)).length>1;
  return {...previous,heard:!!question,requestedChange:!!question,replied:!!reply,playback:!!question,
    assisted:previous.assisted || repeatedPrompt};
}

export function classifySpeakingEvidence(evidence:SpeakingEvidence,answer:string|null):SpeakingFeedbackLevel {
  if (!evidence.observed || !evidence.playback || !evidence.heard || !evidence.requestedChange || !evidence.replied || answer!=='thu-5-1030')
    return 'insufficient';
  return evidence.assisted ? 'assisted' : 'independent';
}

export function speakingFeedback(level:SpeakingFeedbackLevel,locale:SpeakingLocale) {
  const suggestion=locale==='de-DE' ? 'Ví dụ: Passt Donnerstag um halb elf?' : 'Ví dụ: 星期四上午十点半可以吗？';
  if (level==='insufficient') return 'Chưa đủ dữ liệu để xác nhận lượt luyện này. Hãy hỏi lại và nhắc rõ ngày, giờ.';
  return (level==='assisted' ? 'Bạn đã đề nghị đổi giờ và xác nhận lịch khi có hỗ trợ. ' : 'Bạn đã tự đề nghị đổi giờ và xác nhận lịch. ')+suggestion;
}
