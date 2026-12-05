"use client";

import { useCallback,useEffect,useRef,useState } from "react";
import { apiJson } from "./api";
import { captionFragments,captionLines,readCaption } from "../../lib/speaking/evidence";

export type CallSession={id:string;phase:string;generation:number;startedAt:number;deadlineAt:number;serverNow:number;answer?:string};
export type SpeakingResult={id:string;level:string;feedback:string;completedAssignment:number};
type CallPhase="ready"|"connecting"|"active"|"network"|"ending"|"review"|"result";
type Captions=Parameters<typeof captionFragments>[0];
const callUrl="/api/speaking/calls";

function gatherOffer(peer:RTCPeerConnection) {
  if (peer.iceGatheringState==="complete") return Promise.resolve();
  return new Promise<void>(resolve=>{
    const finish=()=>{clearTimeout(timer);peer.removeEventListener("icegatheringstatechange",check);resolve();};
    const check=()=>{if(peer.iceGatheringState==="complete") finish();};
    const timer=setTimeout(finish,2300);
    peer.addEventListener("icegatheringstatechange",check);
  });
}

export function useSpeakingCall(subjectId:string,assignmentId:string|null) {
  const [phase,setPhase]=useState<CallPhase>("ready");
  const [error,setError]=useState("");
  const [session,setSession]=useState<CallSession|null>(null);
  const [result,setResult]=useState<SpeakingResult|null>(null);
  const [remaining,setRemaining]=useState(300);
  const [muted,setMuted]=useState(false);
  const [allowAudio,setAllowAudio]=useState(false);
  const [talking,setTalking]=useState(false);
  const [cc,setCc]=useState(false);
  const [captions,setCaptions]=useState<Captions>([]);
  const [saving,setSaving]=useState(false);
  const audio=useRef<HTMLAudioElement>(null);
  const peer=useRef<RTCPeerConnection|null>(null);
  const mic=useRef<MediaStream|null>(null);
  const playback=useRef<{context:AudioContext;frame:number}|null>(null);
  const heard=useRef(false);
  const ccEnabled=useRef(false);
  const active=useRef<CallSession|null>(null);
  const timeout=useRef(0);
  const clock=useRef({remaining:300_000,started:0});
  const operation=useRef(0);
  const intent=useRef<string>(undefined);

  const dispose=useCallback(()=>{
    mic.current?.getTracks().forEach(track=>track.stop());
    mic.current=null;
    const before=peer.current;
    peer.current=null;
    before?.close();
    const player=audio.current;
    if (player) {player.pause();player.srcObject=null;}
    if (playback.current) {
      cancelAnimationFrame(playback.current.frame);
      void playback.current.context.close().catch(()=>{});
      playback.current=null;
    }
  },[]);

  const clearCaptions=useCallback(()=>{
    ccEnabled.current=false;
    setCc(false);
    setCaptions([]);
    clearTimeout(timeout.current);
  },[]);

  const close=useCallback(async (retainCaptions:boolean)=>{
    const id=active.current?.id;
    const turn=++operation.current;
    dispose();
    setTalking(false);
    if (!retainCaptions) clearCaptions();
    else {
      ccEnabled.current=false;
      timeout.current=window.setTimeout(clearCaptions,120_000);
    }
    if (!id) {setPhase("ready");return;}
    setPhase("ending");
    try {
      const saved=await apiJson<CallSession>(callUrl+"/"+id,{method:"POST",json:{action:"end"},keepalive:true});
      if (operation.current!==turn) return;
      setPhase(saved.phase==="closed" ? "review" : "ending");
    } catch {
      if (operation.current===turn) setError("Đã tắt mic. Đang chờ máy chủ xác nhận kết thúc.");
    }
  },[clearCaptions,dispose]);

  const record=useCallback(async (action:"playback"|"captions")=>{
    const current=active.current;
    if (!current) return false;
    const saved=await apiJson<{accepted:boolean}>(callUrl+"/"+current.id,{
      method:"POST",json:{action,generation:current.generation},
    }).catch(()=>null);
    return active.current===current && saved?.accepted===true;
  },[]);

  function monitorSpeech(stream:MediaStream) {
    try {
      const context=new AudioContext();
      const analyser=context.createAnalyser();
      analyser.fftSize=512;
      context.createMediaStreamSource(stream).connect(analyser);
      void context.resume().catch(()=>{});
      const samples=new Uint8Array(analyser.fftSize);
      let visiblySpeaking=false;
      const watch=()=>{
        const watching=playback.current;
        if (watching?.context!==context) return;
        analyser.getByteTimeDomainData(samples);
        const isSpeaking=audio.current?.paused===false && samples.some(sample=>Math.abs(sample-128)>5);
        if (isSpeaking!==visiblySpeaking) {
          visiblySpeaking=isSpeaking;
          setTalking(isSpeaking);
        }
        if (isSpeaking && !heard.current) {
          heard.current=true;
          void record("playback").then(ok=>{if (!ok) heard.current=false;});
        }
        watching.frame=requestAnimationFrame(watch);
      };
      playback.current={context,frame:requestAnimationFrame(watch)};
    } catch { /* Playback is available without an analyser. */ }
  }

  async function connect(reconnect=false) {
    const last=active.current;
    const turn=++operation.current;
    dispose();
    clearCaptions();
    setPhase("connecting");
    setError("");
    setMuted(false);
    setTalking(false);
    setAllowAudio(false);
    heard.current=false;
    let media:MediaStream;
    try {
      media=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
    } catch {
      if (operation.current===turn) {
        setPhase(reconnect ? "network" : "ready");
        setError("Chưa mở được mic. Hãy cho phép mic trong cài đặt trình duyệt rồi thử lại.");
      }
      return;
    }
    if (operation.current!==turn || document.hidden) {media.getTracks().forEach(track=>track.stop());return;}
    mic.current=media;
    try {
      const connection=new RTCPeerConnection();
      peer.current=connection;
      const events=connection.createDataChannel("oai-events");
      events.onmessage=event=>{
        if (peer.current!==connection || typeof event.data!=="string" || event.data.length>16_384) return;
        if (event.data.includes('"session.closed"') || event.data.includes('"error"')) {
          try {
            const {type}=JSON.parse(event.data);
            if (type==="session.closed" || type==="error") {void close(type==="session.closed");return;}
          } catch { return; }
        }
        if (!ccEnabled.current) return;
        const fragment=readCaption(event.data);
        if (fragment) setCaptions(current=>captionFragments(current,fragment));
      };
      connection.ontrack=event=>{
        if (peer.current!==connection || event.track.kind!=="audio") return;
        const stream=event.streams[0] ?? new MediaStream([event.track]);
        const player=audio.current;
        if (!player) return;
        player.srcObject=stream;
        void player.play().catch(()=>setAllowAudio(true));
        monitorSpeech(stream);
      };
      connection.onconnectionstatechange=()=>{
        if (peer.current!==connection || !["disconnected","failed","closed"].includes(connection.connectionState)) return;
        dispose();
        clearCaptions();
        setTalking(false);
        setPhase("network");
        setError("Đã mất kết nối. Có thể nối lại trong thời gian còn lại.");
      };
      media.getAudioTracks().forEach(track=>connection.addTrack(track,media));
      await connection.setLocalDescription(await connection.createOffer());
      await gatherOffer(connection);
      if (operation.current!==turn) return;
      const offer=connection.localDescription?.sdp;
      if (!offer) throw new Error("Chưa tạo được kết nối âm thanh.");
      intent.current ??= crypto.randomUUID();
      const requestedAt=performance.now();
      const saved=reconnect && last
        ? await apiJson<CallSession>(callUrl+"/"+last.id,{method:"POST",json:{action:"reconnect",generation:last.generation,offer}})
        : await apiJson<CallSession>(callUrl,{method:"POST",json:{requestId:intent.current,subjectId,assignmentId,consentVersion:1,offer}});
      if (operation.current!==turn) {
        void apiJson(callUrl+"/"+saved.id,{method:"POST",json:{action:"end"},keepalive:true}).catch(()=>{});
        return;
      }
      active.current=saved;
      setSession(saved);
      const receivedAt=performance.now();
      clock.current={started:receivedAt,remaining:Math.max(0,saved.deadlineAt-saved.serverNow-(receivedAt-requestedAt))};
      setRemaining(Math.max(0,Math.ceil(clock.current.remaining/1000)));
      if (!saved.answer || saved.phase!=="active") {
        dispose();
        if (saved.phase==="closed") setPhase("review");
        else if (saved.phase==="active") setPhase("network");
        else setPhase("ending");
        return;
      }
      if (!clock.current.remaining) {await close(false);return;}
      await connection.setRemoteDescription({type:"answer",sdp:saved.answer});
      if (operation.current===turn) {
        if (performance.now()-clock.current.started>=clock.current.remaining) await close(false);
        else setPhase("active");
      }
    } catch (cause) {
      if (operation.current!==turn) return;
      dispose();
      clearCaptions();
      setPhase(active.current ? "network" : "ready");
      setError((cause as Error).message);
    }
  }

  useEffect(()=>{
    if (!session || !["active","network","connecting"].includes(phase)) return;
    const tick=()=>{
      const left=Math.max(0,clock.current.remaining-(performance.now()-clock.current.started));
      setRemaining(Math.ceil(left/1000));
      if (!left) void close(false);
    };
    const timer=setInterval(tick,250);
    return ()=>clearInterval(timer);
  },[close,phase,session]);

  useEffect(()=>{
    if (phase!=="ending" || !session) return;
    let pending=false;
    let attempts=0;
    let live=true;
    const timer=setInterval(()=>{
      if (pending || attempts>=12) return;
      pending=true;
      attempts++;
      void apiJson<CallSession>(callUrl+"/"+session.id).then(state=>{
        if (live && state.phase==="closed") {setPhase("review");setError("");}
        if (live && state.phase==="uncertain") setError("Mic đã tắt. Máy chủ chưa xác nhận được phiên đã đóng.");
      }).catch(()=>{}).finally(()=>{pending=false;});
    },1800);
    return ()=>{live=false;clearInterval(timer);};
  },[phase,session]);

  useEffect(()=>{
    const hide=()=>{if (document.hidden && peer.current) void close(false);};
    const leave=()=>{
      operation.current++;
      const id=active.current?.id;
      dispose();
      if (id) void apiJson(callUrl+"/"+id,{method:"POST",json:{action:"end"},keepalive:true}).catch(()=>{});
      clearCaptions();
    };
    document.addEventListener("visibilitychange",hide);
    window.addEventListener("pagehide",leave);
    window.addEventListener("lh:profile-change",leave);
    return ()=>{
      document.removeEventListener("visibilitychange",hide);
      window.removeEventListener("pagehide",leave);
      window.removeEventListener("lh:profile-change",leave);
      leave();
    };
  },[clearCaptions,close,dispose]);

  async function save(answer:string|null,completeAssignment:boolean) {
    const id=active.current?.id;
    if (!id) return;
    setSaving(true);
    setError("");
    try {
      const saved=await apiJson<{result:SpeakingResult}>(callUrl+"/"+id,{method:"POST",json:{action:"result",answer,completeAssignment}});
      clearCaptions();
      setResult(saved.result);
      setPhase("result");
    } catch (cause) {setError((cause as Error).message);}
    finally {setSaving(false);}
  }

  function toggleMute() {
    const next=!muted;
    mic.current?.getAudioTracks().forEach(track=>{track.enabled=!next;});
    setMuted(next);
  }

  async function toggleCaptions() {
    if (ccEnabled.current) {clearCaptions();return;}
    if (await record("captions")) {ccEnabled.current=true;setCc(true);}
  }

  const ui={phase,error,session,result,remaining,muted,talking,allowAudio,cc,captions:captionLines(captions),saving,
    connect,close,save,toggleMute,toggleCaptions,
    startAudio:()=>void audio.current?.play().then(()=>setAllowAudio(false)).catch(()=>setAllowAudio(true)),
  };
  return {ui,audio};
}
