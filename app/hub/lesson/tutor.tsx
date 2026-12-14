"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { renderEmphasis } from '../inline-emphasis';
import { TUTOR_DAY_LIMIT } from '../../../lib/contracts/tutor-limits';
import type { TutorTurn } from '../../../lib/contracts/tutor';
import { capitalize, tutorGreeting, type TutorAddress } from '../../../lib/tutor/address';
import { TutorPet, type TutorPetState } from './tutor-pet';
import './tutor.css';

const blockedText = /(\(Chỗ này lộ đáp án mất, (?:con|em|cháu) giữ lại (?:nha|ạ)\.\))/u;
type Message = { id:string; question:string; answer:string; status:string };
type Data = { turns:TutorTurn[]; enabled:boolean; remaining:number; displayName:string } & TutorAddress;
const initialRequests = new Map<string, Promise<Data>>();
function readTutor(lessonId:string, fresh:boolean) {
  if (!fresh && initialRequests.has(lessonId)) return initialRequests.get(lessonId)!;
  const request=fetch(`/api/lessons/${lessonId}/tutor`,{cache:'no-store'}).then(async response=>{
    if (!response.ok) throw new Error('offline');
    return await response.json() as Data;
  });
  if (!fresh) { initialRequests.set(lessonId,request); void request.finally(()=>initialRequests.delete(lessonId)).catch(()=>{}); }
  return request;
}

export default function Tutor({lessonId,items,number}:{lessonId:string;items:string[];number:number}) {
  const [choice,setChoice]=useState({page:number, value:number}), [address,setAddress]=useState<TutorAddress>({self:'con',call:''});
  const {self, call}=address;
  const Self=capitalize(self), formal=self==='cháu';
  const busyText=`${Self} đang bận một chút. Câu trả lời sẽ có trong bài ${formal ? 'ạ' : 'nha'}.`;
  const selected=choice.page===number ? choice.value : number;
  const itemId=items[selected-1] ?? items[0];
  const [enabled,setEnabled]=useState(false), [open,setOpen]=useState(false), [remaining,setRemaining]=useState(TUTOR_DAY_LIMIT);
  const [messages,setMessages]=useState<Message[]>([]), [question,setQuestion]=useState(''), [state,setState]=useState<TutorPetState>('idle');
  const [sending,setSending]=useState(false), [offline,setOffline]=useState(false), [notice,setNotice]=useState('');
  const trigger=useRef<HTMLButtonElement>(null), input=useRef<HTMLTextAreaElement>(null);
  const dialog=useRef<HTMLDialogElement>(null), dismiss=useRef<HTMLButtonElement>(null);
  const panelId=useId();
  const load=useCallback(async (fresh=false) => {
    const data=await readTutor(lessonId,fresh);
    setEnabled(data.enabled); setRemaining(data.remaining); setAddress({self:data.self ?? 'con',call:data.call ?? data.displayName ?? ''});
    setMessages(previous => {
      const saved=data.turns.map(t=> {
        const partial=previous.find(m=>m.id===t.id || (m.question===t.question && m.status==='streaming'));
        return {id:t.id,question:t.question,answer:t.answer ?? partial?.answer ?? '',status:t.status};
      });
      return [...saved,...previous.filter(m=>m.status==='streaming' && !saved.some(t=>t.question===m.question))];
    });
    return data;
  },[lessonId]);
  useEffect(()=>{
    // Loading permission and history is synchronization with the server.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load().catch(()=>{});
  },[load]);
  useLayoutEffect(()=>{
    const panel=dialog.current;
    if (!open || !enabled || !panel) return;
    if (!panel.open) panel.showModal();
    dismiss.current?.focus({preventScroll:true});
    const viewport=window.visualViewport;
    if (!viewport) return;
    const fit=()=>{
      panel.style.setProperty('--tutor-viewport-height',`${viewport.height}px`);
      panel.style.setProperty('--tutor-viewport-bottom',`${Math.max(0,innerHeight-viewport.height-viewport.offsetTop)}px`);
    };
    fit();
    viewport.addEventListener('resize',fit);
    viewport.addEventListener('scroll',fit);
    return ()=>{
      viewport.removeEventListener('resize',fit);
      viewport.removeEventListener('scroll',fit);
    };
  },[open,enabled]);
  useEffect(()=>{
    if (state !== 'greet' && state !== 'point') return;
    const timer=setTimeout(()=>setState(current=>current === 'greet' ? 'point' : current === 'point' ? 'listen' : current), state === 'greet' ? 480 : 720);
    return ()=>clearTimeout(timer);
  },[state]);
  function close() {
    dialog.current?.close();
    setOpen(false);
    setState('idle');
    trigger.current?.focus({preventScroll:true});
  }
  async function ask() {
    const text=question.trim(); if(!text || sending || remaining<=0) return;
    const id=String(Date.now()); setQuestion(''); setSending(true); setOffline(false); setNotice(''); setState('think');
    setMessages(previous=>[...previous,{id,question:text,answer:'',status:'streaming'}]);
    try {
      const response=await fetch('/api/tutor',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lessonId,itemId,question:text})}).catch(()=>{throw new Error('offline');});
      if(!response.ok || !response.body) { const body=await response.json().catch(()=>({})) as {error?:string}; throw new Error(body.error || 'Chưa gửi được câu hỏi.'); }
      setRemaining(n=>Math.max(0,n-1));
      const reader=response.body.getReader(), decoder=new TextDecoder(); let buffer='', finished=false;
      while(true) {
        const {done,value}=await reader.read(); buffer+=decoder.decode(value,{stream:!done}).replace(/\r\n/g,'\n');
        let boundary:number;
        while((boundary=buffer.indexOf('\n\n'))>=0) {
          const record=buffer.slice(0,boundary); buffer=buffer.slice(boundary+2);
          const event=record.match(/^event: (.+)$/m)?.[1]; const raw=record.match(/^data: (.+)$/m)?.[1]; if(!raw) continue;
          const data=JSON.parse(raw) as {text?:string;message?:string;blocked?:boolean};
          if(event==='blocked') setState('blocked');
          if(event==='delta' && data.text) { const part=data.text; setMessages(prev=>prev.map(m=>m.id===id?{...m,answer:m.answer+part}:m)); if(!data.blocked) setState('talk'); }
          if(event==='queued') { finished=true; setState('busy'); setMessages(prev=>prev.map(m=>m.id===id?{...m,status:'queued'}:m)); }
          if(event==='done') { finished=true; setMessages(prev=>prev.map(m=>m.id===id?{...m,status:'answered'}:m)); }
          if(event==='error') { finished=true; setNotice(data.message || 'Chưa nhận được câu trả lời.'); }
        }
        if(done) break;
      }
      if(!finished) throw new Error('offline');

    } catch(error) {
      if(error instanceof Error && error.message !== 'offline' && error.message !== 'Failed to fetch' && error.message !== 'Load failed') setNotice(error.message);
      else { setOffline(true); setState('offline'); }
    } finally { setSending(false); }
  }
  if(!enabled) return null;
  return <div className="tutor-whole">
    <button ref={trigger} type="button" aria-label="Hỏi Bột" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={event=>{
        event.currentTarget.focus({preventScroll:true});
        setChoice({page:number,value:number});setOpen(true);setState('greet');
        void load(true).catch(()=>{setOffline(true);setState('offline');});
      }} className="tutor-trigger">
      <TutorPet size="corner" state="idle" /><span>Hỏi Bột</span>
    </button>
    {open && <dialog ref={dialog} id={panelId} aria-label="Trò chuyện với Bột" className="tutor-sheet"
      onCancel={event=>{event.preventDefault();close();}}
      onClick={event=>{
        if(event.target!==event.currentTarget) return;
        const {left,right,top,bottom}=event.currentTarget.getBoundingClientRect();
        if(event.clientX<left || event.clientX>right || event.clientY<top || event.clientY>bottom) close();
      }}
      onKeyDown={event=>{
        if (event.key!=='Tab') return;
        const buttons=event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), textarea');
        const edge=event.shiftKey ? buttons[0] : buttons[buttons.length-1];
        if (event.target!==edge) return;
        event.preventDefault();
        (event.shiftKey ? buttons[buttons.length-1] : buttons[0])?.focus();
      }}>
      <div className="tutor-chips"><div role="group" aria-label="Hỏi về câu nào">{items.map((id,index)=><button key={id} type="button" aria-pressed={selected===index+1} className="notebook-button notebook-choice" onClick={()=>setChoice({page:number,value:index+1})}>Câu {index+1}{number===index+1?' · đang mở':''}</button>)}</div><button ref={dismiss} type="button" className="notebook-button" aria-label="Đóng, Bột về chỗ ngồi" onClick={close}>×</button></div>
      <div className="tutor-messages" aria-live="polite">
        {!messages.length && <div className="tutor-bot"><TutorPet size="panel" state={state}/><p>{tutorGreeting({self,call})} Bài này có {items.length} câu, đang ở câu {number}{formal ? '.' : ' nè.'} Chỗ nào chưa hiểu cứ hỏi {self} nhé. {Self} sẽ gợi ý cách làm.</p></div>}
        {messages.map((m,index)=><div key={m.id} className="tutor-message"><p className="tutor-question">{m.question}</p>{(m.answer || m.status==='queued' || (sending && m.status==='streaming')) && <div className="tutor-bot">{index===messages.length-1 && <TutorPet size="panel" state={remaining===0?'limit':state}/>}<p>{m.answer ? m.answer.split(blockedText).map((part,i)=>i%2 ? <strong key={i}>{part}</strong> : <span key={i}>{renderEmphasis(part)}</span>) : m.status==='queued' ? busyText : `Để ${self} nghĩ ${formal ? 'một chút ạ' : 'xíu nha'}…`}</p></div>}</div>)}
        {offline && <p role="status">Mất kết nối. Mở lại để xem câu trả lời đã lưu. <button type="button" className="notebook-button notebook-secondary" onClick={()=>{setOffline(false);setState('listen');input.current?.focus();}}>Hỏi tiếp</button></p>}
        {notice && <p role="alert">{notice}</p>}
        {remaining===0 && <p>{`Hôm nay đã đủ ${TUTOR_DAY_LIMIT} lượt hỏi. Mai hỏi ${self} tiếp ${formal ? 'ạ' : 'nhé'}!`}</p>}
      </div>
      {remaining>0 && <div className="tutor-compose"><label htmlFor="tutor-question" className="sr-only">Câu hỏi cho Bột</label><textarea ref={input} id="tutor-question" value={question} onFocus={()=>setState('listen')} onChange={e=>{setState('listen');setQuestion(e.target.value);}} maxLength={500} rows={2}/><button type="button" disabled={sending || !question.trim()} onClick={()=>void ask()} className="notebook-button notebook-primary">{sending?'Chờ chút':'Gửi'}</button><small>Còn {remaining} lượt hỏi hôm nay</small></div>}
    </dialog>}
  </div>;
}
