"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { renderEmphasis } from '../inline-emphasis';
import { TUTOR_DAY_LIMIT } from '../../../lib/contracts/tutor-limits';
import type { TutorTurn } from '../../../lib/contracts/tutor';
import { capitalize, tutorGreeting, type TutorAddress } from '../../../lib/tutor/address';
import { ArrowUp } from 'lucide-react';
import { pencilLink } from '../paper-bits';

const blockedText = /(\(Chỗ này lộ đáp án mất, (?:con|em|cháu) giữ lại (?:nha|ạ)\.\))/u;
type Message = { id:string; itemId:string; question:string; answer:string; status:string; confirmable?:number; confirmed_at?:string|null };
type Data = { turns:TutorTurn[]; enabled:boolean; remaining:number; displayName:string } & TutorAddress;
async function readTutor(url:string, ownerId:string, signal?:AbortSignal): Promise<Data> {
  const response = await fetch(url,{cache:'no-store',headers:{'X-LH-Profile':ownerId},signal});
  if (!response.ok) throw new Error('Chưa đọc được các lượt hỏi Bột.');
  return response.json();
}

export default function Tutor({lessonId,ownerId,itemId,number,disabled,children,onActivity}: {lessonId:string;ownerId:string;itemId:string;number:number;disabled:boolean;children:ReactNode;onActivity?: (state: "think" | "nod" | "listen") => void}) {
  const [address,setAddress]=useState<TutorAddress>({self:'con',call:''});
  const {self, call}=address;
  const Self=capitalize(self), formal=self==='cháu';
  const busyText=`${Self} đang bận một chút. Câu trả lời sẽ có trong bài ${formal ? 'ạ' : 'nha'}.`;
  const [enabled,setEnabled]=useState<boolean>(), [remaining,setRemaining]=useState<number|null>(null);
  const [messages,setMessages]=useState<Message[]>([]), [question,setQuestion]=useState('');
  const [sending,setSending]=useState(false), [offline,setOffline]=useState(false), [notice,setNotice]=useState('');
  const [choice, setChoice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const input=useRef<HTMLTextAreaElement>(null);
  const log=useRef<HTMLDivElement>(null);
  const questionId=useId();
  const confirmation = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (choice) confirmation.current?.focus({preventScroll:true}); }, [choice]);
  useEffect(() => {
    if (sending && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages, sending]);
  const url = `/api/lessons/${lessonId}/tutor`;
  useEffect(()=>{
    const request = new AbortController();
    void readTutor(url,ownerId,request.signal).then(data => {
      if (request.signal.aborted) return;
      setEnabled(data.enabled); setRemaining(data.remaining);
      setAddress({self:data.self ?? 'con',call:data.call ?? data.displayName ?? ''});
      setMessages(data.turns.filter(t=>t.item_id===itemId).map(t=>({
        id:t.id, itemId:t.item_id, question:t.question, answer:t.answer ?? '', status:t.status,
        confirmable:t.confirmable, confirmed_at:t.confirmed_at,
      })));
    }).catch(()=>{ if (!request.signal.aborted) setOffline(true); });
    return ()=>request.abort();
  },[url,ownerId,itemId]);
  async function confirm(turnId:string) {
    if (saving || disabled) return;
    setSaving(true);
    setNotice('');
    try {
      const response = await fetch(url, {method:'POST',headers:{'Content-Type':'application/json','X-LH-Profile':ownerId},body:JSON.stringify({turnId})})
        .catch(()=>null);
      const data = await response?.json().catch(()=>null) as {confirmed_at?:string;error?:string} | null | undefined;
      if (response?.status === 409 && data?.error) {
        setNotice(data.error);
        return;
      }
      const receipt = response?.ok && data?.confirmed_at ? data.confirmed_at :
        await readTutor(url,ownerId).then(saved=>saved.turns.find(turn=>turn.id===turnId && turn.item_id===itemId)?.confirmed_at).catch(()=>null);
      if (!receipt) {
        setNotice('Chưa xác nhận được việc dùng gợi ý. Hãy thử ghi nhận lại.');
        return;
      }
      setMessages(previous=>previous.map(message=>message.id===turnId ? {...message,confirmed_at:receipt} : message));
      setChoice(undefined);
      requestAnimationFrame(() => document.getElementById(questionId + turnId)?.focus({preventScroll:true}));
    } finally { setSaving(false); }
  }
  async function ask() {
    const text=question.trim(); if(!text || sending || disabled || !enabled || remaining===0) return;
    const id=String(Date.now()); setQuestion(''); setSending(true); setOffline(false); setNotice('');
    setMessages(previous=>[...previous,{id,itemId,question:text,answer:'',status:'streaming'}]);
    onActivity?.('think');
    let answered = false;
    try {
      const response=await fetch('/api/tutor',{method:'POST',headers:{'Content-Type':'application/json','X-LH-Profile':ownerId},body:JSON.stringify({lessonId,itemId,question:text})}).catch(()=>{throw new Error('offline');});
      if(!response.ok || !response.body) {
        const body=await response.json().catch(()=>({})) as {error?:string};
        if (response.status === 409) {
          setRemaining(null);
          const current = await readTutor(url,ownerId).catch(()=>null);
          if (current) {
            setRemaining(current.remaining);
            if (current.remaining === 0) return;
          }
        }
        throw new Error(body.error || 'Chưa gửi được câu hỏi.');
      }
      setRemaining(n=>n===null ? null : Math.max(0,n-1));
      const reader=response.body.getReader(), decoder=new TextDecoder(); let buffer='', finished=false;
      while(true) {
        const {done,value}=await reader.read(); buffer+=decoder.decode(value,{stream:!done}).replace(/\r\n/g,'\n');
        let boundary:number;
        while((boundary=buffer.indexOf('\n\n'))>=0) {
          const record=buffer.slice(0,boundary); buffer=buffer.slice(boundary+2);
          const event=record.match(/^event: (.+)$/m)?.[1]; const raw=record.match(/^data: (.+)$/m)?.[1]; if(!raw) continue;
          const data=JSON.parse(raw) as {id?:string;text?:string;message?:string;blocked?:boolean;confirmable?:number};
          if(event==='delta' && data.text) { const part=data.text; setMessages(prev=>prev.map(m=>m.id===id?{...m,answer:m.answer+part}:m)); }
          if(event==='queued') { finished=true; setMessages(prev=>prev.map(m=>m.id===id?{...m,status:'queued'}:m)); }
          if(event==='done') { finished=true; answered=!data.blocked; setMessages(prev=>prev.map(m=>m.id===id?{...m,id:data.id ?? m.id,status:'answered',confirmable:data.confirmable}:m)); }
          if(event==='error') { finished=true; setNotice(data.message || 'Chưa nhận được câu trả lời.'); }
        }
        if(done) break;
      }
      if(!finished) throw new Error('offline');

    } catch(error) {
      if(error instanceof Error && error.message !== 'offline' && error.message !== 'Failed to fetch' && error.message !== 'Load failed') setNotice(error.message);
      else { setOffline(true); }
    } finally { setSending(false); onActivity?.(answered ? 'nod' : 'listen'); }
  }
  if (enabled === undefined) return <div role="status" className="tutor-messages">
    <p>{offline ? 'Chưa mở được Hỏi Bột. Đóng rồi mở lại để thử.' : 'Đang mở Hỏi Bột…'}</p>{children}
  </div>;
  if (!enabled) return <div className="tutor-messages"><p>Hỏi Bột hiện chưa khả dụng cho hồ sơ này.</p>{children}</div>;
  return <>
      <div ref={log} className="tutor-messages">
        <div aria-live="polite">
        {!messages.length && <div className="tutor-bot"><p>{tutorGreeting({self,call})} Mình đang ở câu {number}. Chỗ nào chưa hiểu cứ hỏi {self} nhé. {Self} sẽ gợi ý cách làm.</p></div>}
        {messages.map(m=><div key={m.id} className="tutor-message"><p className="tutor-question">{m.question}</p>{(m.answer || m.status==='queued' || (sending && m.status==='streaming')) && <div className="tutor-bot"><p>{m.answer ? m.answer.split(blockedText).map((part,i)=>i%2 ? <strong key={i}>{part}</strong> : <span key={i}>{renderEmphasis(part)}</span>) : m.status==='queued' ? busyText : `Để ${self} nghĩ ${formal ? 'một chút ạ' : 'xíu nha'}…`}</p></div>}
          {m.confirmed_at ? <p role="status" id={questionId + m.id} tabIndex={-1} className="tutor-confirmation">Đã ghi nhận dùng gợi ý.</p> :
            m.confirmable === 1 && !choice && <div className="tutor-confirmation">
              <button id={questionId + m.id} type="button" className={pencilLink} disabled={disabled}
                onClick={()=>{setNotice('');setChoice(m.id);}}>Tôi đã dùng gợi ý</button>
            </div>}
        </div>)}
        {offline && <p role="status">Mất kết nối. Mở lại để xem câu trả lời đã lưu. <button type="button" className="notebook-button notebook-secondary" onClick={()=>{setOffline(false);input.current?.focus();}}>Hỏi tiếp</button></p>}
        {!choice && notice && <p role="alert">{notice}</p>}
        {remaining===0 && <p>{`Hôm nay đã đủ ${TUTOR_DAY_LIMIT} lượt hỏi. Mai hỏi ${self} tiếp ${formal ? 'ạ' : 'nhé'}!`}</p>}
        </div>
        {children}
      </div>
      {choice ? <div className="tutor-confirmation-sheet">
        <p>Câu {number} sẽ được ghi là đã dùng gợi ý.</p>
        {notice && <p role="alert">{notice}</p>}
        <div className="flex flex-wrap gap-x-4">
          <button ref={confirmation} type="button" className={pencilLink} disabled={saving} onClick={()=>{
            setNotice('');
            setChoice(undefined);
            requestAnimationFrame(() => document.getElementById(questionId + choice)?.focus());
          }}>Huỷ</button>
          <button type="button" className={pencilLink} disabled={saving || disabled}
            onClick={()=>void confirm(choice)}>{saving ? 'Đang ghi nhận…' : 'Ghi nhận'}</button>
        </div>
      </div> : <form className="tutor-compose" onSubmit={event => { event.preventDefault(); void ask(); }}>
        <label htmlFor={questionId} className="sr-only">Câu hỏi cho Bột</label>
        <textarea ref={input} id={questionId} value={question} placeholder="Nhắn với Bột…" disabled={remaining===0}
          onChange={event => setQuestion(event.target.value)} maxLength={500} rows={1} />
        <button type="submit" aria-label="Gửi" disabled={sending || disabled || remaining===0 || !question.trim()}
          className="reader-tutor-send"><ArrowUp size={19} aria-hidden /></button>
        {remaining !== null && remaining > 0 && <small className="sr-only">Còn {remaining} lượt hỏi hôm nay</small>}
      </form>}
  </>;
}
