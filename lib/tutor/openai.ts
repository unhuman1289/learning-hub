import { tutorAnswer } from '../contracts/tutor.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { capitalize, tutorInstructions } from './address.ts';
import { BLOCKED_SENTENCE, SentenceFilter } from './leak.ts';
import { tutorContext } from './context.ts';
import { tutorDeliverySql, tutorSlotSql } from './attempt-support.ts';

export const TUTOR_BUSY = 'Gia sư đang bận, câu trả lời sẽ có trong bài';
type Bindings = { ENVIRONMENT?:string; APP_ENV?:string; OPENAI_ENABLED?:string; OPENAI_API_KEY?:string; AI_QUEUE?:{send(body:unknown):Promise<unknown>} };
type Emit = (event:string, data:object) => void;
type Fetcher = typeof fetch;

// A provider can label a refusal as a hint. Check each filtered sentence before
// it can count as help, including refusals expressed in the usual tutor voices.
function isUsefulHint(text: string) {
  const sentence = text.normalize('NFC')
    .replace(/^[\s"'«“(]*(?:(?:con|em|cháu|mình|tôi|gia sư)\s+)?/iu, '');
  const social = /^(?:xin lỗi|cảm ơn|chào)(?![\p{L}\p{M}])/iu;
  const refusal = /^(?:(?:chưa(?: thể)?|không(?: thể| được)?|sẽ không)\s+(?:nói|cho|đưa|tiết lộ|bật mí|cung cấp|trả lời)|giữ lại)(?![\p{L}\p{M}])/iu;
  return /[\p{L}\p{N}]/u.test(sentence) && !social.test(sentence) && !refusal.test(sentence);
}

/** Permission is checked at creation and again immediately before every model call. */
export async function tutorEligible(db:EvidenceDb, id:string, env:Bindings) {
  if (env.OPENAI_ENABLED !== 'true') return false;
  const row = await db.prepare(`SELECT l.completed_at,coalesce(s.tutor_enabled,1) AS enabled,i.flag
    FROM tutor_turns t JOIN learning_lessons l ON l.id=t.lesson_id AND l.user_id=t.learner_id
    JOIN lesson_items i ON i.lesson_id=t.lesson_id AND i.item_id=t.item_id AND i.learner_id=t.learner_id
    JOIN subjects sub ON sub.id=l.subject_id
    LEFT JOIN learner_settings s ON s.user_id=t.learner_id WHERE t.id=? AND ${tutorSlotSql('t')}`).bind(id)
    .first<{completed_at:string|null;enabled:number;flag:string|null}>();
  // Children are included (owner decision 17/11/2026); they are sent by nickname only and guardians read every turn.
  return !!row && !row.completed_at && !!row.enabled && row.flag !== 'item_void';
}

export async function dispatchTutor(env:Bindings, id:string) {
  if (env.AI_QUEUE) await env.AI_QUEUE.send({tutorTurnId:id});
}

/** A single atomic claim fences duplicate Queue deliveries and late responses. */
async function claim(db:EvidenceDb, id:string, token:string, now:Date) {
  const lease = new Date(now.getTime()+90000).toISOString();
  const result = await db.prepare(`UPDATE tutor_turns SET status='streaming',attempt_token=?,lease_expires_at=?
    WHERE id=? AND (status='queued' OR (status='streaming' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?))`)
    .bind(token,lease,id,now.toISOString()).run();
  return !!result.meta.changes;
}

/** Read SSE as records, including events split across arbitrary UTF-8 chunks. */
async function* records(body:ReadableStream<Uint8Array>, signal:AbortSignal) {
  const reader=body.getReader(), decoder=new TextDecoder(); let buffer='';
  const cancel = () => reader.cancel().catch(()=>{});
  signal.addEventListener('abort',cancel,{once:true});
  try {
    while (true) {
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      buffer += decoder.decode(value, {stream:!done}).replace(/\r\n/g,'\n');
      let cut:number;
      while ((cut=buffer.indexOf('\n\n'))>=0) {
        const record=buffer.slice(0,cut); buffer=buffer.slice(cut+2);
        const data=record.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if (data && data!=='[DONE]') yield JSON.parse(data) as Record<string,unknown>;
      }
      if (done) break;
      if (buffer.length>131072) throw new Error('SSE record too large');
    }
  } finally {
    signal.removeEventListener('abort',cancel);
    await cancel();
    reader.releaseLock();
  }
}

export async function answerTutor(db:EvidenceDb, env:Bindings, id:string, prompt:string, stream:Emit | undefined, fetcher:Fetcher=fetch, timeoutMs=10000, startedAt=Date.now(), preTiming?: {body_ms:number;access_ms:number;notebook_ms:number;open_turn_ms:number}, clientSignal?:AbortSignal) {
  const emit = stream ?? (()=>{});
  const timing = {pre_answer_ms:Math.max(0,Date.now()-startedAt), eligibility_ms:0, recovery_ms:0, context_ms:0, claim_ms:0, recheck_ms:0, count_ms:0, openai_first_ms:0};
  let phase=Date.now();
  const eligible = await tutorEligible(db,id,env);
  timing.eligibility_ms=Date.now()-phase;
  if (env.OPENAI_ENABLED !== 'true') return 'ineligible' as const;
  // Context is built while queued; it excludes keys and other questions.
  phase=Date.now();
  await db.prepare(`UPDATE tutor_turns SET status=CASE WHEN help_delivered=1 THEN 'failed' ELSE 'queued' END,
    attempt_token=NULL,lease_expires_at=NULL WHERE id=? AND status='streaming' AND lease_expires_at<=?`).bind(id,new Date().toISOString()).run();
  timing.recovery_ms=Date.now()-phase;
  if (!eligible) {
    // Historical or overtaken turns cannot be attached to a later attempt.
    await db.prepare(`UPDATE tutor_turns SET status='blocked',attempt_token=NULL,lease_expires_at=NULL
      WHERE id=? AND status IN ('queued','streaming') AND coalesce((${tutorSlotSql('tutor_turns')}),0)=0`).bind(id).run();
    return 'ineligible' as const;
  }
  phase=Date.now();
  const data=await tutorContext(db,id);
  timing.context_ms=Date.now()-phase;
  if (!data) {
    const current=await db.prepare('SELECT status FROM tutor_turns WHERE id=?').bind(id).first<{status:string}>();
    if (current?.status==='streaming') { emit('turn',{id,status:'streaming',message:TUTOR_BUSY}); return 'claimed' as const; }
    return 'ineligible' as const;
  }
  const token=crypto.randomUUID(), started=startedAt;
  phase=Date.now();
  const claimed=await claim(db,id,token,new Date());
  timing.claim_ms=Date.now()-phase;
  if (!claimed) return 'claimed' as const;
  emit('turn',{id,status:'streaming'});
  const abort=new AbortController();
  const signal=clientSignal ? AbortSignal.any([clientSignal,abort.signal]) : abort.signal;
  let firstMs:number|undefined, answer='', rawLength=0, leakBlocked=false, inputTokens:number|undefined, outputTokens:number|undefined, cachedTokens:number|undefined, completed=false;
  let classification = '', offTopic: boolean | undefined, useful = false;
  let messages = '', hint = false;
  const question=data.context.question.toLocaleLowerCase('vi');
  const nameQuestion=/(?:tôi|mình|tên)\s+(?:là\s+ai|tên\s+gì|gì)|tên\s+(?:tôi|mình)\s+(?:là\s+)?gì/u.test(question);
  const itemQuestion=/\bcâu\s*(?:\d+|này|đó|kia)\b/iu.test(question);
  const answerQuestion=/(?:đáp án|lời giải|điền gì|cách làm)/iu.test(question);
  const { self, call } = data.address;
  const Self = capitalize(self);
  const formal = self === 'cháu';
  let substitute: string | undefined;
  const pending: {text:string; blocked:boolean}[] = [];
  const flush = () => {
    for (const part of pending) {
      if (part.blocked) emit('blocked',{});
      emit('delta',part);
    }
    pending.length=0;
  };
  let namePending = '';
  const personalize = (text:string, final=false) => {
    namePending += text;
    let cut = namePending.length;
    if (!final) for (let size=1;size<5;size++) {
      if (namePending.endsWith('{ten}'.slice(0,size))) { cut=namePending.length-size; break; }
    }
    const part = namePending.slice(0, cut);
    namePending = namePending.slice(cut);
    return part.replaceAll('{ten}', () => call);
  };
  const filter = new SentenceFilter(data.answerFragments, (text, blocked) => {
    const personalized = personalize(blocked ? text.replace(BLOCKED_SENTENCE, BLOCKED_SENTENCE.replace('con giữ lại nha', `${self} giữ lại ${formal ? 'ạ' : 'nha'}`)) : text);
    answer += personalized;
    if (blocked) leakBlocked=true;
    if (personalized) pending.push({text:personalized,blocked});
    useful ||= hint && !blocked && isUsefulHint(text);
  });
  const readMessages = (chunk: string, final = false) => {
    messages += chunk;
    const lines = messages.split('\n');
    messages = final ? '' : lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line) as {kind?: unknown; text?: unknown} | null;
      if (!message || (message.kind !== 'hint' && message.kind !== 'note') ||
          typeof message.text !== 'string' || !message.text.trim() || /[\r\n\0]/u.test(message.text)) {
        throw new Error('Invalid tutor message');
      }
      hint = message.kind === 'hint';
      filter.push((answer ? ' ' : '') + message.text.trim());
      filter.finish();
      hint = false;
    }
  };
  const blockedTurn = async () => {
    const result = await db.prepare(`UPDATE tutor_turns SET status='blocked',attempt_token=NULL,lease_expires_at=NULL
      WHERE id=? AND status='streaming' AND attempt_token=?`).bind(id,token).run();
    if (!result.meta.changes) return 'claimed' as const;
    emit('error',{message:'Câu hỏi không còn trong bài đang làm.'});
    return 'ineligible' as const;
  };
  let timer=setTimeout(()=>abort.abort(),Math.max(0,timeoutMs-(Date.now()-started)));
  try {
    phase=Date.now();
    signal.throwIfAborted();
    const stillEligible=await tutorEligible(db,id,env);
    timing.recheck_ms=Date.now()-phase;
    if (!stillEligible) return await blockedTurn();
    signal.throwIfAborted();
    if (!env.OPENAI_API_KEY || Date.now()-started>=timeoutMs) throw new Error('Unavailable');
    phase=Date.now();
    const counted=await db.prepare("UPDATE tutor_turns SET openai_calls=openai_calls+1 WHERE id=? AND status='streaming' AND attempt_token=? AND openai_calls<2 AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=tutor_turns.lesson_id)").bind(id,token).run();
    timing.count_ms=Date.now()-phase;
    if (!counted.meta.changes) throw new Error('Call limit');
    signal.throwIfAborted();
    const openaiStarted=Date.now();
    const response=await fetcher('https://api.openai.com/v1/responses', {method:'POST',
      headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({model:'gpt-6-luna',instructions:tutorInstructions(prompt, self),input:JSON.stringify(data.context),stream:true,store:false,
        reasoning:{effort:'none'},max_output_tokens:800}), signal,redirect:'manual'});
    if (!response.ok || !response.body) throw new Error('Unavailable');
    for await (const entry of records(response.body,signal)) {
      signal.throwIfAborted();
      if (entry.type==='response.output_text.delta' && typeof entry.delta==='string' && entry.delta) {
        if (firstMs===undefined) {
          firstMs=Date.now()-started;
          timing.openai_first_ms=Date.now()-openaiStarted;
          // Durations and the opaque turn ID only: never log prompts, learner data or credentials.
          console.info(JSON.stringify({component:'tutor-timing',turnId:id,first_token_ms:firstMs,...timing,...(preTiming ?? {})}));
          clearTimeout(timer); timer=setTimeout(()=>abort.abort(),60000);
        }
        rawLength += [...entry.delta].length;
        if (rawLength>2000 || entry.delta.includes('\0')) throw new Error('Response too long');
        if (offTopic === undefined) {
          classification += entry.delta;
          const newline=classification.indexOf('\n');
          if (newline < 0) { if (classification.length > 32) throw new Error('Missing scope classification'); continue; }
          const marker=classification.slice(0,newline).trim();
          if (marker !== 'CLUE' && marker !== 'OFF_TOPIC' && marker !== 'NO_HELP') throw new Error('Invalid tutor response type');
          offTopic=marker === 'OFF_TOPIC' && !nameQuestion && !itemQuestion && !answerQuestion;
          if (nameQuestion) substitute=call
            ? `${Self} gọi là {ten} ${formal ? 'ạ.' : 'nha!'} Mình quay lại bài nhé.`
            : `${Self} chưa biết tên ạ. Mình quay lại bài nhé.`;
          else if (marker === 'OFF_TOPIC' && (itemQuestion || answerQuestion)) substitute=`${Self} giữ lại đáp án ${formal ? 'ạ' : 'nha'}. Thử đọc lại đề xem câu hỏi yêu cầu gì nhé.`;
          else if (marker === 'NO_HELP') substitute=answerQuestion
            ? `${Self} giữ lại đáp án ${formal ? 'ạ' : 'nha'}.`
            : `Khi cần gợi ý cho câu đã chọn, cứ hỏi ${self} nhé.`;
          const rest=classification.slice(newline+1); classification='';
          if (!offTopic && !substitute) readMessages(rest);
        } else if (!offTopic && !substitute) readMessages(entry.delta);
      }
      if (entry.type==='response.completed') {
        const response=entry.response as {status?:string;usage?:{input_tokens?:number;output_tokens?:number;input_tokens_details?:{cached_tokens?:number}}}|undefined;
        inputTokens=response?.usage?.input_tokens; outputTokens=response?.usage?.output_tokens;
        const cached=response?.usage?.input_tokens_details?.cached_tokens;
        cachedTokens=Number.isSafeInteger(cached) && cached! >= 0 && cached! <= (inputTokens ?? -1) ? cached : undefined;
        completed=response?.status==='completed' && Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens) && inputTokens!>=0 && outputTokens!>=0;
      }
      if (entry.type==='response.failed' || entry.type==='error' || entry.type==='response.incomplete' || entry.type==='response.refusal.delta') throw new Error('Incomplete response');
    }
    signal.throwIfAborted();
    if (!completed || offTopic === undefined) throw new Error('Incomplete response');
    if (!offTopic && !substitute) readMessages('', true);
    if (substitute) filter.push(substitute);
    if (offTopic) filter.push(formal
      ? `${Self} chỉ giúp trong bài này thôi ạ. Mình quay lại câu đang mở nhé?`
      : `Chuyện đó để lúc khác nha, giờ ${self} chỉ giúp bài này thôi ạ. Quay lại câu đang mở nhé?`);
    filter.finish();
    const tail=personalize('',true); answer+=tail;
    if (tail) pending.push({text:tail,blocked:false});
    const parsed=tutorAnswer.safeParse(answer);
    if (!parsed.success || firstMs===undefined) throw new Error('Incomplete response');
    // A complete JSON line can still contain a truncated clue. Keep all text
    // private until the provider confirms completion and the attempt-slot write wins.
    const stamp = new Date().toISOString();
    const saved=await db.prepare(`UPDATE tutor_turns SET status='answered',answer=?,off_topic=?,leak_blocked=max(leak_blocked,?),first_token_ms=?,input_tokens=?,output_tokens=?,cached_tokens=?,answered_at=?,attempt_token=NULL,lease_expires_at=NULL,
      help_delivered=max(help_delivered,?)
      WHERE id=? AND status='streaming' AND attempt_token=? AND lease_expires_at>? AND ?=1 AND ${tutorDeliverySql}`)
      .bind(parsed.data,Number(offTopic),Number(leakBlocked),firstMs,inputTokens,outputTokens,cachedTokens ?? null,stamp,Number(useful),id,token,stamp,Number(env.OPENAI_ENABLED==='true')).run();
    if (!saved.meta.changes) return await blockedTurn();
    flush();
    emit('done',{id,status:'answered'}); return 'answered' as const;
  } catch {
    abort.abort();
    const saved=await db.prepare("UPDATE tutor_turns SET status=CASE WHEN ?=1 OR help_delivered=1 OR openai_calls>=2 THEN 'failed' ELSE 'queued' END,leak_blocked=max(leak_blocked,?),attempt_token=NULL,lease_expires_at=NULL WHERE id=? AND status='streaming' AND attempt_token=? RETURNING status,help_delivered").bind(Number(clientSignal?.aborted ?? false),Number(leakBlocked),id,token).first<{status:string;help_delivered:number}>();
    if (saved?.status==='failed') {
      emit('error',{id,status:'failed',message:saved.help_delivered ? 'Câu trả lời bị gián đoạn. Phần đã hiện được giữ lại.' : 'Đã thử 2 lần nhưng chưa nhận được câu trả lời.'});
      return 'failed' as const;
    }
    if (saved) { emit('queued',{id,status:'queued',message:TUTOR_BUSY}); return 'queued' as const; }
    return 'claimed' as const;
  } finally { clearTimeout(timer); }
}
