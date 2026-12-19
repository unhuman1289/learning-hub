import type { SpeakingFeedbackLevel, SpeakingLocale, SpeakingScenario } from './contracts.ts';

type Mode = NonNullable<SpeakingScenario['mode']>;

/**
 * Role-play fills the rescheduling fields. Discussion reuses them for "the partner asked" (requestedChange), "a heard
 * question got an answer" (replied) and counts heard-and-answered partner turns in `exchanges`.
 */
type LanguageForm = 'reason' | 'pastTime' | 'gehenAuxiliary';
export type SpeakingInteraction = {
  version:1;
  taskRelevance:'relevant'|'not-demonstrated'|'unobserved';
  heardReply:'replied'|'heard'|'unverified';
  clarification:'resolved'|'asked'|'unobserved';
};
export type SpeakingEvidence = { heard:boolean; requestedChange:boolean; replied:boolean; assisted:boolean; observed:boolean; playback:boolean; spoke?:boolean; exchanges?:number; givenAnswer?:boolean; languageForm?:LanguageForm; rubricVersion?:SpeakingScenario['rubricVersion']; interaction?:SpeakingInteraction };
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

export function captionFragments(current:readonly Fragment[],input:Fragment,beforeEviction?:(ordered:readonly Fragment[])=>void) {
  if (current.some(fragment=>fragment.id===input.id)) return current;
  const ordered=[...current,input].sort((a,b)=>a.at-b.at || a.end-b.end || a.id.localeCompare(b.id));
  if (ordered.length>maxFragments) beforeEviction?.(ordered);
  return ordered.slice(-maxFragments);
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

const requestReschedule:Record<SpeakingLocale,RegExp>={
  'de-DE':/(?:kann(?:\s+ich|st\s+du|\s+man)?|könn(?:en|ten)\s+(?:wir|Sie)|(?:ich\s+)?(?:möchte|würde))(?=.{0,70}(?:termin|uhrzeit))(?=.{0,90}(?:verschieben|verlegen|ändern))/iu,
  'zh-CN':/(?:我(?:想|希望|需要)|可以|能不能|能否)(?:.{0,12})(?:改(?:一下|到|期|时间)|换(?:个|一下|到)|重新安排|调整)(?:.{0,12})(?:预约|时间|那天|日期|见面)?/u,
};
const rejection:Record<SpeakingLocale,RegExp>={
  'de-DE':/\b(?:nicht|nein|leider|statt|falsch|oder|kein\w*|unmöglich|aber|doch)\b/iu,
  'zh-CN':/(?:不行|不可以|不能|不是|不对|或者|改成|还是|没空|没有空|不方便|来不了|有事|要改)/u,
};
const confirms:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:ja[, ]+|gut[, ]+)?(?:am\s+)?donnerstag\s+(?:um\s+)?(?:halb\s*elf|zehn\s*uhr\s*dreißig|10\s*[:.]\s*30)[, ]+(?:passt(?:\s+mir)?(?:\s+gut)?|geht(?:\s+bei\s+mir)?|bin\s+ich\s+da|ist\s+in\s+ordnung)[.!\s]*$/iu,
  'zh-CN':/^(?:好的[，, ]*|我确认[，, ]*)?(?:星期四|周四)(?:上午)?(?:十点半|十点三十分|10\s*[:：]\s*30)(?:[，, ]*(?:可以|我有空|没问题|行|就这么定))[。！!\s]*$/u,
};

const courtesy:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:(?:danke(?: schön| sehr)?|vielen dank|tschüss|auf wiedersehen)[,.!\s]*)+$/iu,
  'zh-CN':/^(?:(?:谢谢(?:你|您)?|再见|拜拜)[，,。！!\s]*)+$/u,
};

export type AudioWindow={fromMs:number;toMs:number};

export function addAudioWindow(windows:readonly AudioWindow[],input:AudioWindow,gap:number) {
  const merged:AudioWindow[]=[];
  for (const range of [...windows,input].sort((a,b)=>a.fromMs-b.fromMs)) {
    const latest=merged.at(-1);
    if (latest && range.fromMs-latest.toMs<=gap) latest.toMs=Math.max(latest.toMs,range.toMs);
    else merged.push({...range});
  }
  return merged.slice(-96);
}

/** Only trusted time offsets are retained. The reflected audio content is never decoded or saved. */
export function reflectedAudioWindow(raw:string):AudioWindow|null {
  if (raw.length>64_000 || !/"type"\s*:\s*"session\.output_audio\.delta"/.test(raw)) return null;
  const fromMs=Number(/"start_ms"\s*:\s*(\d+)/.exec(raw)?.[1]);
  const toMs=Number(/"end_ms"\s*:\s*(\d+)/.exec(raw)?.[1]);
  return Number.isInteger(fromMs) && Number.isInteger(toMs) && fromMs>=0 && toMs>fromMs && toMs<=300_000
    ? {fromMs,toMs} : null;
}

function covers(turn:{at:number;end:number},windows:readonly AudioWindow[],tolerance:number) {
  return windows.some(range=>range.fromMs<=turn.at+tolerance && range.toMs>=turn.end-tolerance);
}

const withdrawnRequest:Record<SpeakingLocale,RegExp>={
  'de-DE':/\b(?:unverändert|beim bisherigen termin bleiben|termin so lassen|doch beim alten termin)\b/iu,
  'zh-CN':/(?:按原来(?:的时间)?|不用改|不改了|还是原来|保持原来的时间|原时间不变)/u,
};
const repeatRequest:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:wie bitte|noch einmal(?: bitte)?|können sie das(?: bitte)? wiederholen|bitte wiederholen)[.!?\s]*$/iu,
  'zh-CN':/^(?:请(?:您|你)?再说一遍|可以再说一遍吗|请重复(?:一下)?|能再说一遍吗)[。！？!?\s]*$/u,
};
const availableOffer:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:ich kann (?:am )?donnerstag um halb elf anbieten|(?:am )?donnerstag um halb elf (?:ist frei|wäre möglich))[.!\s]*$/iu,
  'zh-CN':/^(?:(?:我们)?(?:可以安排|可以改到)(?:星期四|周四)上午十点半|(?:星期四|周四)上午十点半(?:有空|可以安排))[。！!\s]*$/u,
};
const echoedOffer:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:am )?donnerstag um halb elf[.!\s]*$/iu,
  'zh-CN':/^(?:星期四|周四)上午十点半[。！!\s]*$/u,
};
const asksToConfirm:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:passt das|passt das für sie|können sie das bestätigen)[?\s]+$/iu,
  'zh-CN':/^(?:可以吗|您看可以吗|请确认(?:一下)?)[？?。\s]+$/u,
};
const acceptsUpdate:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:einverstanden|in ordnung|ok(?:ay)?|ich bestätige(?: den termin)?|der termin ist bestätigt)[.!\s]*$/iu,
  'zh-CN':/^(?:好的|没问题|确认了|时间确认|就这么定|ok)[。！!\s]*$/iu,
};

function substantiveClauses(text:string,locale:SpeakingLocale) {
  return (text.match(/(?:[^.!?。！？]|\.(?=\d))+(?:[.!?。！？]+|$)/gu) ?? [])
    .map(clause=>{
      const parts=clause.split(/[,，]/u).map(part=>part.trim());
      while (parts.length && (!parts.at(-1) || courtesy[locale].test(parts.at(-1)!))) parts.pop();
      return parts.join(', ');
    }).filter(Boolean);
}

const confirmsSchedule=(text:string,locale:SpeakingLocale)=>
  !/[?？]/u.test(text) && !rejection[locale].test(text) && confirms[locale].test(text.trim());

const clarifiesOffer:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:(?:meinen sie|habe ich richtig verstanden[:,]?|war das) (?:am )?donnerstag(?: (?:oder freitag|um (?:halb elf|10[:.]30|11[:.]30)))?|(?:meinen sie(?: damit)?|heißt halb elf) (?:10[:.]30|11[:.]30|zehn uhr dreißig)(?: oder (?:10[:.]30|11[:.]30))?)[?\s]+$/iu,
  'zh-CN':/^(?:(?:您|你)(?:是说|指的是)(?:星期四|周四|上午十点半|十点半)(?:上午十点半)?(?:吗|对吗)|(?:星期四|周四)(?:上午)?(?:十点半|十点三十分)，?对吗)[？?\s]*$/u,
};
const addressesOffer:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:(?:ja|nein|leider)[, ]+)?(?:am )?(?:montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)(?: um (?:halb \p{L}+|\p{L}+ uhr(?: dreißig)?|\d{1,2}[:.]\d{2}))? (?:passt(?: mir)?|geht(?: bei mir)?)(?: gut| nicht)?[.!\s]*$/iu,
  'zh-CN':/^(?:(?:好的|不行)[，, ]*)?(?:星期[一二三四五六日]|周[一二三四五六日])(?:上午|下午)?(?:[一二三四五六七八九十]+点(?:半|三十分)?|\d{1,2}[:：]\d{2})?[，, ]*(?:我)?(?:可以|有空|没问题|没空|没有空|不方便|来不了)[。！!\s]*$/u,
};
const reopensSchedule:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:nein|leider nicht|doch nicht)\b|\b(?:(?:geht|passt|klappt) (?:leider |doch )?nicht|nicht möglich|schon vergeben)\b|\b(?:termin|uhr(?:zeit)?|halb (?:elf|zwölf)|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|absagen|storniert)\b|\b\d{1,2}[:.]\d{2}\b/iu,
  'zh-CN':/^(?:不行|不对|不是|不可以|不能|没空|抱歉)|(?:预约|时间|改期|取消|星期[一二三四五六日]|周[一二三四五六日]|[一二三四五六七八九十]+点|\d{1,2}[:：]\d{2})/u,
};

type InteractionWindow = {replied:boolean; clarification:boolean; repair?:AudioWindow};
type PromptWindow = AudioWindow & {confirmed:boolean; languageForm?:LanguageForm; replyEnd?:number; interaction?:InteractionWindow};
type HelpWindow=AudioWindow & {model:boolean};
type SettledDiscussion={exchanges:number; languageForm?:LanguageForm};
type SpeakingCheckpoint={offers:PromptWindow[]; assisted:boolean; observed:boolean; mode?:'discussion'; exchangesBefore?:number;
  taskRelevance?:SpeakingInteraction['taskRelevance'];
  help?:HelpWindow[]; givenBefore?:boolean; rubricVersion?:SpeakingScenario['rubricVersion']; settled?:SettledDiscussion};

/** A reply long enough to count as an answer, not a one-word acknowledgement. */
const answers:Record<SpeakingLocale,(text:string)=>boolean>={
  'de-DE':text=>(text.match(/\p{L}+/gu) ?? []).length>=3,
  'zh-CN':text=>(text.match(/\p{Script=Han}/gu) ?? []).length>=4,
};
export const discussionExchangesNeeded=3;

// The partner uses a spoken introduction when offering example wording. A normal question or the
// time offered by the receptionist is part of the task. Neither is itself a model answer.
const modelIntro:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:du (?:kannst|könntest) sagen|sie (?:können|könnten) sagen|sag(?:en sie)? zum beispiel|sprich(?: mir)? nach)\b[\s:,„"“]+/iu,
  'zh-CN':/^(?:(?:(?:你|您)可以说|(?:请)?跟我说)[：:，,、\s“「]+|(?:你|您)可以这样说[：:，,、\s“「]*)/u,
};
const hintIntro:Record<SpeakingLocale,RegExp>={'de-DE':/^(?:ein )?tipp\s*[:,]/iu,'zh-CN':/^提示[：:，,]/u};
const asksForHelp:Record<SpeakingLocale,RegExp>={
  'de-DE':/^(?:wie (?:sagt man das|sage ich das)|(?:kannst du|können sie) mir (?:bitte )?helfen)[?!.\s]*$/iu,
  'zh-CN':/^(?:怎么说|这(?:个|句)?怎么说|(?:你|您)?能帮我吗)[？?。\s]*$/u,
};
const wordsOnly=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function spokenCue(text:string,locale:SpeakingLocale,clauses:boolean) {
  const phrases=clauses ? [text.trim(),...substantiveClauses(text,locale)] : [text.trim()];
  if (phrases.some(phrase=>modelIntro[locale].test(phrase))) return 'model';
  return phrases.some(phrase=>hintIntro[locale].test(phrase)) ? 'hint' : null;
}

/** Match explicit modelling or a whole answer copied from a preceding example. Keep only the playback interval. */
function helpWindows(turns:ReturnType<typeof captionLines>,locale:SpeakingLocale,providerAudio:readonly AudioWindow[],final:boolean,clauses=false) {
  const windows:HelpWindow[]=[];
  for (const [index,turn] of turns.entries()) {
    if (turn.who!=='bot' || turn.end-turn.at<120 || !covers(turn,providerAudio,40)) continue;
    const reply=turns[index+1];
    if (reply?.who!=='learner' || reply.at<Math.max(turn.at,turn.end-200) || !reply.text.trim()) continue;
    const words=wordsOnly(reply.text);
    const copied=(final || turns[index+2]?.who==='bot') && answers[locale](words) &&
      substantiveClauses(turn.text,locale).some(clause=>!/[?？]/u.test(clause) && wordsOnly(clause)===words);
    const cue=spokenCue(turn.text,locale,clauses);
    const model=cue==='model' || copied;
    if (model || cue==='hint') windows.push({fromMs:turn.at,toMs:turn.end,model});
  }
  return windows;
}

// Bounded observations on the learner side of the transcript, not a general grammar grader.
const reasonLink:Record<SpeakingLocale,RegExp>={
  'de-DE':/\p{L}.+\b(?:weil|denn)\s+\p{L}+\s+\p{L}+/iu,
  'zh-CN':/因为\s*\p{Script=Han}{2,}/u,
};
function observedLanguageForm(text:string,locale:SpeakingLocale):LanguageForm|undefined {
  if (locale==='de-DE' && /^ich habe (?:gestern |heute )?(?:nach hause|in den park|zur schule) gegangen[.!\s]*$/iu.test(text.trim())) return 'gehenAuxiliary';
  if (reasonLink[locale].test(text)) return 'reason';
  const pastTime=locale==='de-DE' ? /\b(?:gestern|letzte[ns]? (?:woche|wochenende|monat))\b/iu : /(?:昨天|上周|上个星期|上个周末)/u;
  return pastTime.test(text) ? 'pastTime' : undefined;
}

/**
 * Discussion: each partner turn that the provider voiced is a prompt; the next learner turn that starts after it and
 * is a real answer confirms it. Only prompts the browser also played count (evidenceAtCheckpoint).
 */
function discussionCheckpoint(previous:SpeakingEvidence,turns:ReturnType<typeof captionLines>,locale:SpeakingLocale,
  providerAudio:readonly AudioWindow[],final:boolean,rubricVersion:SpeakingScenario['rubricVersion']):SpeakingCheckpoint {
  const offers:PromptWindow[]=[];
  let assisted=previous.assisted;
  let open:PromptWindow|null=null;
  for (const [index,turn] of turns.entries()) {
    if (turn.who==='bot') {
      open=null;
      const prompt=rubricVersion===2
        ? (turns[index-1]?.end ?? 0)<=turn.at && /[?？]\s*$/u.test(turn.text) && !spokenCue(turn.text,locale,true)
        : substantiveClauses(turn.text,locale).length>0;
      if (prompt && turn.end-turn.at>=120 && covers(turn,providerAudio,rubricVersion===2 ? 20 : 40)) {
        open={fromMs:turn.at,toMs:turn.end,confirmed:false};
        offers.push(open);
      }
      continue;
    }
    if (repeatRequest[locale].test(turn.text.trim()) || asksForHelp[locale].test(turn.text.trim())) { assisted=true; continue; }
    const next=turns[index+1];
    const settled=rubricVersion!==2 || (turn.end-turn.at>=120 &&
      (next ? next.who==='bot' && next.at>=turn.end : final));
    const echoesQuestion=rubricVersion===2 && wordsOnly(turn.text)===wordsOnly(turns[index-1]?.text ?? '');
    if (open && settled && !echoesQuestion && turn.at>=open.toMs-(rubricVersion===2 ? 0 : 200) &&
      answers[locale](substantiveClauses(turn.text,locale).join(' '))) {
      open.confirmed=true;
      open.languageForm=observedLanguageForm(turn.text,locale);
      if (rubricVersion===2) open.replyEnd=turn.end;
      open=null;
    }
  }
  return {offers:rubricVersion===2 ? offers : offers.slice(-24),assisted,observed:previous.observed,mode:'discussion',
    ...(rubricVersion===2 ? {rubricVersion} : {exchangesBefore:previous.exchanges ?? 0}),
    help:helpWindows(turns,locale,providerAudio,final,rubricVersion===2),givenBefore:previous.givenAnswer};
}

function preferredLanguageForm(forms:readonly (LanguageForm|undefined)[]) {
  return forms.includes('gehenAuxiliary') ? 'gehenAuxiliary' : forms.includes('reason') ? 'reason' : forms.find(Boolean);
}

/**
 * Per connection. When a question would be truncated, keep only timings and the language signal of a
 * settled exchange. Playback still has to cover the question. Earlier prompts cannot also be scored
 * from the remaining fragments.
 */
export class DiscussionHistory {
  private throughMs=0;
  private settled:(AudioWindow & {replyEnd:number;played:boolean;languageForm?:LanguageForm})[]=[];
  private help:HelpWindow[]=[];

  append(current:readonly Fragment[],input:Fragment,locale:SpeakingLocale,
    provider:readonly AudioWindow[],playback:readonly AudioWindow[]) {
    if (current.some(fragment=>fragment.id===input.id)) return current;
    // A late fragment can change a retired question or reply. Its original words are gone, so
    // withdraw only the affected exchange. An unidentified replay is treated as an ambiguous correction.
    if (input.at<(this.settled.at(-1)?.replyEnd ?? 0))
      this.settled=this.settled.filter(exchange=>input.at>=exchange.replyEnd || input.end<=exchange.fromMs);
    return captionFragments(current,input,ordered=>{
      const turns=captionLines(ordered);
      const cutoff=Math.max(this.throughMs,turns[0].end);
      const retiring=discussionCheckpoint(emptySpeakingEvidence(),turns.filter(turn=>turn.at>=this.throughMs),
        locale,provider,false,2);
      for (const offer of retiring.offers) {
        if (offer.fromMs<cutoff && offer.replyEnd!==undefined) {
          this.settled.push({fromMs:offer.fromMs,toMs:offer.toMs,replyEnd:offer.replyEnd,
            played:covers({at:offer.fromMs,end:offer.toMs},playback,20),languageForm:offer.languageForm});
        }
      }
      // Retain numeric cue windows so a late playback report still marks support.
      this.help.push(...(retiring.help ?? []).filter(window=>window.fromMs<cutoff));
      this.throughMs=cutoff;
    });
  }

  recordPlayback(playback:readonly AudioWindow[]) {
    for (const exchange of this.settled) {
      if (!exchange.played && covers({at:exchange.fromMs,end:exchange.toMs},playback,20)) exchange.played=true;
    }
  }

  checkpoint(previous:SpeakingEvidence,fragments:readonly Fragment[],locale:SpeakingLocale,
    provider:readonly AudioWindow[],final:boolean):SpeakingCheckpoint {
    const turns=captionLines(fragments).filter(turn=>turn.at>=this.throughMs);
    const checkpoint=discussionCheckpoint(previous,turns,locale,provider,final,2);
    const played=this.settled.filter(exchange=>exchange.played);
    const pending=this.settled.filter(exchange=>!exchange.played).map(({fromMs,toMs,languageForm})=>({
      fromMs,toMs,languageForm,confirmed:true,
    }));
    return {...checkpoint,offers:[...pending,...checkpoint.offers],help:[...this.help,...(checkpoint.help ?? [])],settled:{
      exchanges:played.length,languageForm:preferredLanguageForm(played.map(exchange=>exchange.languageForm)),
    }};
  }
}

/** A repair holds only through an agreed final exchange. Ignore later talk outside the scheduling task. */
function confirmsRepair(turns:ReturnType<typeof captionLines>,from:number,locale:SpeakingLocale) {
  let confirmedAt:number|undefined;
  let acknowledged=false;
  for (const turn of turns.slice(from)) {
    for (const clause of substantiveClauses(turn.text,locale)) {
      if (turn.who==='learner' && confirmsSchedule(clause,locale)) {
        confirmedAt=turn.end;
        acknowledged=false;
      } else if (turn.who==='bot' && acceptsUpdate[locale].test(clause)) {
        if (confirmedAt!==undefined && turn.at>=confirmedAt) acknowledged=true;
      } else if (withdrawnRequest[locale].test(clause) || reopensSchedule[locale].test(clause)) {
        return false;
      }
    }
  }
  return acknowledged;
}

/** Score the reply to a recognizable offer from a finalized turn pair. Preserve only labels and timing. */
function reschedulingInteraction(turns:ReturnType<typeof captionLines>,locale:SpeakingLocale,providerAudio:readonly AudioWindow[]) {
  const isOffer=(turn:typeof turns[number]|undefined)=>{
    if (turn?.who!=='bot' || turn.end-turn.at<120) return false;
    const offer=substantiveClauses(turn.text,locale).filter(clause=>!asksToConfirm[locale].test(clause) && !courtesy[locale].test(clause));
    return offer.length===1 && availableOffer[locale].test(offer[0]);
  };
  const follows=(reply:typeof turns[number]|undefined,prompt:typeof turns[number])=>
    reply?.who==='learner' && reply.at>=prompt.end && reply.end-reply.at>=120 ? reply : undefined;
  const voiced=({fromMs,toMs}:AudioWindow)=>covers({at:fromMs,end:toMs},providerAudio,20);
  const offers:PromptWindow[]=[];
  let taskRelevance:SpeakingInteraction['taskRelevance']='unobserved';
  for (const [index,prompt] of turns.entries()) {
    if (!isOffer(prompt)) continue;
    const reply=follows(turns[index+1],prompt);
    const clauses=reply ? substantiveClauses(reply.text,locale).filter(clause=>!courtesy[locale].test(clause)) : [];
    const clarification=clauses.some(clause=>clarifiesOffer[locale].test(clause));
    const relevant=clarification || clauses.some(clause=>confirmsSchedule(clause,locale) || addressesOffer[locale].test(clause));
    const replied=relevant || clauses.some(clause=>answers[locale](clause) &&
      !repeatRequest[locale].test(clause) && !asksForHelp[locale].test(clause) &&
      !echoedOffer[locale].test(clause) && wordsOnly(clause)!==wordsOnly(prompt.text));
    if (relevant) taskRelevance='relevant';
    else if (replied && taskRelevance==='unobserved') taskRelevance='not-demonstrated';
    const range={fromMs:prompt.at,toMs:prompt.end};
    if (!voiced(range)) continue;
    const repair=turns[index+2];
    const confirmation=repair && follows(turns[index+3],repair);
    const repairRange=repair && {fromMs:repair.at,toMs:repair.end};
    const repairConfirmed=clarification && reply && repair && repair.at>=reply.end && isOffer(repair) &&
      repairRange && voiced(repairRange) && confirmation &&
      substantiveClauses(confirmation.text,locale).some(clause=>confirmsSchedule(clause,locale)) &&
      confirmsRepair(turns,index+3,locale);
    offers.push({...range,confirmed:false,interaction:{replied,clarification,...(repairConfirmed && {repair:repairRange})}});
  }
  return {offers,taskRelevance};
}

export function speakingCheckpoint(previous:SpeakingEvidence,fragments:readonly Fragment[],locale:SpeakingLocale,
  providerAudio:readonly AudioWindow[],mode:Mode='roleplay',final=false,
  rubricVersion?:SpeakingScenario['rubricVersion']):SpeakingCheckpoint {
  const turns=captionLines(fragments);
  if (mode==='discussion') return discussionCheckpoint(previous,turns,locale,providerAudio,final,rubricVersion);
  const reply=turns.findLast(turn=>turn.who==='learner' && substantiveClauses(turn.text,locale).length>0);
  const acknowledgments=reply ? turns.slice(turns.indexOf(reply)+1)
    .filter(turn=>turn.who==='bot')
    .map(turn=>({at:turn.at,clauses:substantiveClauses(turn.text,locale)}))
    .filter(turn=>turn.clauses.length>0) : [];
  const confirmed=!!reply && confirmsSchedule(substantiveClauses(reply.text,locale).at(-1) ?? '',locale) &&
    acknowledgments.length>0 && acknowledgments[0].at>=reply.end+150 &&
    acknowledgments.every(turn=>turn.clauses.every(clause=>acceptsUpdate[locale].test(clause)));
  let requestOpen=false;
  let awaitingRepeat=false;
  let askedForHelp=false;
  let candidates:typeof turns=[];
  let repetitions=0;
  for (const turn of turns) {
    if (turn.who==='learner') {
      for (const phrase of substantiveClauses(turn.text,locale)) {
        const help=repeatRequest[locale].test(phrase) || asksForHelp[locale].test(phrase);
        if (help) askedForHelp=true;
        if (withdrawnRequest[locale].test(phrase)) {
          requestOpen=false;
          awaitingRepeat=false;
          candidates=[];
          repetitions=0;
        } else if (requestReschedule[locale].test(phrase) && !rejection[locale].test(phrase)) {
          requestOpen=true;
          awaitingRepeat=false;
          candidates=[];
          repetitions=0;
        } else if (requestOpen && help) {
          awaitingRepeat=repetitions>0;
        } else {
          requestOpen=false;
          awaitingRepeat=false;
          if (!confirmsSchedule(phrase,locale)) candidates=[];
        }
      }
    } else if (requestOpen) {
      // Giving a confirmation formula after a genuine offer is help. It cannot provide the offer itself.
      const introduction=modelIntro[locale].exec(turn.text.trim());
      if (introduction && confirmsSchedule(turn.text.trim().slice(introduction[0].length).replace(/[„“”"「」]/gu,''),locale)) continue;
      const statements=substantiveClauses(turn.text,locale).filter(clause=>!asksToConfirm[locale].test(clause));
      if (!statements.length) continue;
      const valid=statements.every(clause=>availableOffer[locale].test(clause) ||
        (awaitingRepeat && echoedOffer[locale].test(clause)));
      if (!valid) {
        candidates=[];
        repetitions=0;
        awaitingRepeat=false;
        continue;
      }
      awaitingRepeat=false;
      repetitions++;
      if (turn.end-turn.at>=120 && covers(turn,providerAudio,rubricVersion===2 ? 20 : 40)) candidates.push(turn);
    }
  }
  const offers=candidates.slice(-8).map(turn=>({fromMs:turn.at,toMs:turn.end,confirmed:confirmed && !!reply && reply.at>=turn.end}));
  const interaction=rubricVersion===2 && final ? reschedulingInteraction(turns,locale,providerAudio) : undefined;
  const repeatedPrompt=repetitions>1;
  // The room seals playback for offer windows. Interaction windows travel with them and are excluded from the legacy grade.
  return {offers:interaction ? [...offers,...interaction.offers] : offers,
    taskRelevance:interaction?.taskRelevance,assisted:previous.assisted || repeatedPrompt || askedForHelp,observed:previous.observed,
    ...(rubricVersion===2 && {rubricVersion}),
    help:helpWindows(turns,locale,providerAudio,final),givenBefore:previous.givenAnswer};
}

export function evidenceAtCheckpoint(checkpoint:SpeakingCheckpoint,playback:readonly AudioWindow[]):SpeakingEvidence {
  const {offers,observed,rubricVersion}=checkpoint;
  const help=checkpoint.help?.filter(window=>covers({at:window.fromMs,end:window.toMs},playback,60)) ?? [];
  const givenAnswer=checkpoint.givenBefore || help.some(window=>window.model);
  const assisted=checkpoint.assisted || givenAnswer || help.length>0;
  const legacyOffers=offers.filter(offer=>!offer.interaction);
  const played=legacyOffers.filter(offer=>covers({at:offer.fromMs,end:offer.toMs},playback,rubricVersion===2 ? 20 : 60));
  const version=rubricVersion===2 ? {rubricVersion} : {};
  if (checkpoint.mode==='discussion') {
    const answered=played.filter(offer=>offer.confirmed);
    const retired=checkpoint.settled?.exchanges ?? 0;
    const exchanges=retired+Math.max(checkpoint.exchangesBefore ?? 0,answered.length);
    const languageForm=preferredLanguageForm([...answered.map(offer=>offer.languageForm),checkpoint.settled?.languageForm]);
    return {...version,assisted,observed,givenAnswer,languageForm,
      heard:retired>0 || !!played.length,requestedChange:retired>0 || !!offers.length,replied:exchanges>0,
      playback:retired>0 || !!played.length,spoke:retired>0 || offers.some(offer=>offer.confirmed),exchanges};
  }
  const interaction:SpeakingInteraction|undefined=checkpoint.taskRelevance===undefined ? undefined : {
    version:1,taskRelevance:observed ? checkpoint.taskRelevance : 'unobserved',heardReply:'unverified',clarification:'unobserved',
  };
  if (interaction && observed) {
    for (const offer of offers) {
      if (!offer.interaction || !covers({at:offer.fromMs,end:offer.toMs},playback,20)) continue;
      if (offer.interaction.replied) interaction.heardReply='replied';
      else if (interaction.heardReply==='unverified') interaction.heardReply='heard';
      const {clarification,repair}=offer.interaction;
      if (repair && covers({at:repair.fromMs,end:repair.toMs},playback,20)) interaction.clarification='resolved';
      else if (clarification && interaction.clarification==='unobserved') interaction.clarification='asked';
    }
  }
  return {...version,assisted,observed,givenAnswer,heard:!!played.length,requestedChange:!!legacyOffers.length,
    replied:played.some(offer=>offer.confirmed),playback:!!played.length,spoke:legacyOffers.some(offer=>offer.confirmed),
    ...(interaction && {interaction})};
}

/** Deltas have no completed-turn event. Require the next opposite turn and re-evaluate on corrections. */
export function markSpeakingEvidence(previous:SpeakingEvidence,fragments:readonly Fragment[],locale:SpeakingLocale,
  playback:readonly AudioWindow[]=[],providerAudio:readonly AudioWindow[]=[],mode:Mode='roleplay',
  rubricVersion?:SpeakingScenario['rubricVersion']):SpeakingEvidence {
  return evidenceAtCheckpoint(speakingCheckpoint(previous,fragments,locale,providerAudio,mode,false,rubricVersion),playback);
}

export function classifySpeakingEvidence(evidence:SpeakingEvidence,answer:string|null):SpeakingFeedbackLevel {
  if (!evidence.observed || !evidence.playback || !evidence.heard || !evidence.requestedChange || !evidence.replied || answer!=='thu-5-1030')
    return 'insufficient';
  return evidence.assisted || evidence.givenAnswer ? 'assisted' : 'independent';
}

/** Participation only: heard partner turns that got a real answer. It does not grade grammar or pronunciation. */
export function classifyDiscussionEvidence(evidence:SpeakingEvidence):SpeakingFeedbackLevel {
  if (!evidence.observed || !evidence.playback || !evidence.heard || (evidence.exchanges ?? 0)<discussionExchangesNeeded)
    return 'insufficient';
  return evidence.assisted || evidence.givenAnswer ? 'assisted' : 'independent';
}
