"use client";

import { useCallback,useEffect,useRef,useState } from "react";
import { apiJson } from "./api";
import { OWNER_SETUP_CODE, SPEAKING_SETUP_CHANGED, speakingBlockMessage, speakingConsentVersion, type SpeakingBlock } from "../../lib/speaking/contracts";
import { captionLines, type AudioWindow, type readCaption } from "../../lib/speaking/evidence";
import { canMeasure, DeliveryMeter, type DeliverySummary } from "../../lib/speaking/delivery";
import type { TranscriptCoverage, TranscriptLine } from "../../lib/speaking/transcript";
import { AUDIO_UPLOAD_TIMEOUT_MS, AUDIO_RESPONSE_TIMEOUT_MS } from "../../lib/speaking/audio-packet";
import { speakingDeadlineMs } from "../../lib/speaking/control";
import { ClipRecorder } from "../../lib/speaking/audio-clip";
import type { AudioFeedback } from "../../lib/speaking/audio-feedback";

const ownerStepUpCode="owner_step_up";

export type CallSession={id:string;phase:string;generation:number;startedAt:number;deadlineAt:number;serverNow:number;answer?:string;fullAudioFeedback?:boolean;fullAudioUploadAllowed?:boolean;closeOnly?:boolean;rubricVersion?:2};
export type SpeakingResult={id:string;level:string;feedback:string;completedAssignment:number;subjectId:string;assignmentId:string|null;locale:string;title:string;delivery?:DeliverySummary|null};
type OwnerPreflight={steppedUp:boolean;signedIn?:boolean;consent?:boolean;ready?:boolean;fullAudioFeedback?:boolean;startScope?:string};
export type AudioFeedbackState={state:"unavailable"}|{state:"sending"}|{state:"done";feedback:AudioFeedback}|{state:"error";message:string};
/** Bột's voice can still be in the room (echo, trailing syllable) just after the level drops: keep skipping this long. */
const botTailMs=300;
type CallPhase="ready"|"connecting"|"active"|"network"|"ending"|"review"|"result";
type Captions=readonly NonNullable<ReturnType<typeof readCaption>>[];
/** The post-call transcript from the room's memory, with what it may be missing. Empty lines: no longer available. */
export type Transcript={lines:readonly TranscriptLine[];coverage:TranscriptCoverage|null};
const callUrl="/api/speaking/calls";
// A provider answer is not media. Show the call as live only after ICE/DTLS connects and remote audio exists.
const connectTimeoutMs=12_000;
// WebRTC "disconnected" often recovers by itself (Safari network handover); "failed"/"closed" do not.
const disconnectGraceMs=5_000;
const clipCloseWaitMs=30_000;

function gatherOffer(peer:RTCPeerConnection) {
  if (peer.iceGatheringState==="complete") return Promise.resolve();
  return new Promise<void>(resolve=>{
    const finish=()=>{clearTimeout(timer);peer.removeEventListener("icegatheringstatechange",check);resolve();};
    const check=()=>{if(peer.iceGatheringState==="complete") finish();};
    const timer=setTimeout(finish,2300);
    peer.addEventListener("icegatheringstatechange",check);
  });
}

/**
 * `onSetupNeeded` is set only on the owner-only pilot path. Start then renews this browser's permit from its sign-in
 * when needed (before any microphone), and reports missing Settings (consent or sign-in) instead of opening the mic.
 */
export function useSpeakingCall(subjectId:string,assignmentId:string|null,locale:string,onSetupNeeded?:()=>void) {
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
  const [reviewCaptions,setReviewCaptions]=useState<Captions>([]);
  const [reviewAvailable,setReviewAvailable]=useState(false);
  const [transcript,setTranscript]=useState<Transcript|null>(null);
  const [saving,setSaving]=useState(false);
  const matchesResult=useCallback((saved:SpeakingResult,id:string)=>
    saved.id===id && saved.subjectId===subjectId && saved.assignmentId===assignmentId && saved.locale===locale,
  [subjectId,assignmentId,locale]);
  const meter=useRef<DeliveryMeter|null>(null);
  const micTap=useRef<{stream:MediaStream;source:MediaStreamAudioSourceNode}|null>(null);
  const [unstable,setUnstable]=useState(false);
  const audio=useRef<HTMLAudioElement>(null);
  const remoteLevel=useRef(0);
  const peer=useRef<RTCPeerConnection|null>(null);
  const mic=useRef<MediaStream|null>(null);
  const playback=useRef<{
    context:AudioContext; frame:number; stream:MediaStream; source:MediaStreamAudioSourceNode;
    analyser:AnalyserNode; resume:()=>void;
  }|null>(null);
  const currentCaptions=useRef<Captions>([]);
  const reviewBuffer=useRef<Captions>([]);
  const captionEpoch=useRef(0);
  const mediaOrigin=useRef<number|null>(null);
  const audibleWindow=useRef<AudioWindow|null>(null);
  const lastReport=useRef(-Infinity);
  const sentAudio=useRef<AudioWindow|null>(null);
  const outstandingPlayback=useRef(new Set<AudioWindow>());
  const ccEnabled=useRef(false);
  const active=useRef<CallSession|null>(null);
  const timeout=useRef(0);
  const linkTimers=useRef({connect:0,grace:0});
  const clock=useRef({remaining:300_000,started:0});
  const operation=useRef(0);
  const opening=useRef(false);
  const started=useRef(false);
  const intent=useRef<string>(undefined);
  const pendingStart=useRef<Readonly<{turn:number;requestId:string}>|null>(null);
  // A bounded clip of the learner microphone, held only in page memory.
  const clip=useRef<ClipRecorder|null>(null);
  const clipTap=useRef<{node:ScriptProcessorNode;sink:GainNode}|null>(null);
  const clipWatchAt=useRef(-Infinity);
  const botHeardAt=useRef(-Infinity);
  const clipTimer=useRef(0);
  const clipReady=useRef<string|null>(null);
  const audioUpload=useRef<AbortController|null>(null);
  const collectAudio=useRef(false);
  const clipOrigin=useRef<number|null>(null);
  const clipCallMs=useRef(0);
  const [audioFeedback,setAudioFeedback]=useState<AudioFeedbackState|null>(null);

  /** Forgets the clip: zeroed and dropped. Called on every exit, timeout, new call, Settings change and after sending. */
  const dropClip=useCallback(()=>{
    clearTimeout(clipTimer.current);
    clip.current?.clear();
    clip.current=null;
    clipReady.current=null;
    clipOrigin.current=null;
    collectAudio.current=false;
  },[]);

  const cancelAudio=useCallback(()=>{
    if (audioUpload.current) {audioUpload.current.abort();setAudioFeedback(null);}
    audioUpload.current=null;
    dropClip();
  },[dropClip]);

  const sendAudioFeedback=useCallback(async (id:string)=>{
    const recorder=clip.current;
    if (clipReady.current!==id || !recorder || active.current?.id!==id || document.hidden) return;
    const callMs=clipCallMs.current;
    clip.current=null;
    dropClip();
    const controller=new AbortController();
    audioUpload.current=controller;
    setAudioFeedback({state:"sending"});
    // Upload allowance plus the bounded wait for the provider response.
    const expiry=window.setTimeout(()=>controller.abort(),AUDIO_UPLOAD_TIMEOUT_MS+AUDIO_RESPONSE_TIMEOUT_MS+15_000);
    try {
      const body=recorder.take(crypto.randomUUID(),callMs);
      if (!body) { setAudioFeedback({state:"unavailable"}); return; }
      const {feedback}=await apiJson<{feedback:AudioFeedback|null}>(callUrl+"/"+id+"/audio-feedback",{
        method:"POST",body,signal:controller.signal,
      });
      if (!controller.signal.aborted && active.current?.id===id) setAudioFeedback(feedback ? {state:"done",feedback} : null);
    } catch (cause) {
      if (audioUpload.current===controller && active.current?.id===id)
        setAudioFeedback({state:"error",message:controller.signal.aborted ? "Đã quá thời gian gửi và nhận xét." : (cause as Error).message});
    } finally {
      clearTimeout(expiry);
      if (audioUpload.current===controller) audioUpload.current=null;
    }
  },[dropClip]);

  const dispose=useCallback(()=>{
    opening.current=false;
    remoteLevel.current=0;
    micTap.current?.source.disconnect?.();
    micTap.current=null;
    const tap=clipTap.current;
    clipTap.current=null;
    if (tap) {tap.node.onaudioprocess=null;tap.node.disconnect();tap.sink.disconnect();}
    clip.current?.skipBlock("local");
    clipWatchAt.current=-Infinity;
    collectAudio.current=false;
    clearTimeout(linkTimers.current.connect);
    clearTimeout(linkTimers.current.grace);
    setUnstable(false);
    mic.current?.getTracks().forEach(track=>track.stop());
    mic.current=null;
    const before=peer.current;
    peer.current=null;
    before?.close();
    const player=audio.current;
    if (player) {player.pause();player.srcObject=null;}
    const sound=playback.current;
    playback.current=null;
    if (sound) {
      cancelAnimationFrame(sound.frame);
      sound.context.onstatechange=null;
      sound.source.disconnect?.();
      void sound.context.close().catch(()=>{});
    }
  },[]);

  const clearCaptions=useCallback(()=>{
    captionEpoch.current++;
    ccEnabled.current=false;
    currentCaptions.current=[];
    reviewBuffer.current=[];
    mediaOrigin.current=null;
    audibleWindow.current=null;
    lastReport.current=-Infinity;
    sentAudio.current=null;
    outstandingPlayback.current.clear();
    setCc(false);
    setCaptions([]);
    setReviewCaptions([]);
    setReviewAvailable(false);
    clearTimeout(timeout.current);
  },[]);

  const leaveCloseOnly=useCallback(()=>{
    dispose();
    dropClip();
    clearCaptions();
    active.current=null;
    intent.current=undefined;
    setSession(null);
    setError("");
    setPhase("ready");
  },[clearCaptions,dispose,dropClip]);

  const close=useCallback(async (retainCaptions:boolean)=>{
    const current=active.current;
    const id=current?.id;
    const observed=audibleWindow.current;
    const windows=[...outstandingPlayback.current];
    if (observed && observed.toMs-observed.fromMs>=150 &&
        !windows.some(window=>window.fromMs===observed.fromMs && window.toMs>=observed.toMs)) windows.push(observed);
    const playback=current && windows.length ? windows.map(window=>({...window,generation:current.generation})) : undefined;
    // Numbers only, computed from the microphone in this page; every frame is forgotten here.
    const delivery=meter.current?.summary() ?? undefined;
    meter.current=null;
    const turn=++operation.current;
    dispose();
    // The clip waits in RAM only until a confirmed close or the local timeout.
    const recorder=clip.current;
    if (recorder && id && recorder.usable && !document.hidden) {
      clearTimeout(clipTimer.current);
      clipTimer.current=window.setTimeout(dropClip,clipCloseWaitMs);
      if (clipReady.current!==id && clipOrigin.current!==null)
        clipCallMs.current=Math.min(speakingDeadlineMs,Math.max(0,performance.now()-clipOrigin.current));
      clipReady.current=id;
    } else {
      dropClip();
      if (current?.fullAudioFeedback && !document.hidden)
        setAudioFeedback(previous=>previous ?? {state:"unavailable"});
    }
    setTalking(false);
    const snapshot=retainCaptions && !document.hidden ? currentCaptions.current : [];
    clearCaptions();
    if (snapshot.length) {
      reviewBuffer.current=snapshot;
      setReviewAvailable(true);
      timeout.current=window.setTimeout(clearCaptions,120_000);
    }
    if (!id) {setPhase("ready");return;}
    setPhase("ending");
    try {
      const saved=await apiJson<CallSession>(callUrl+"/"+id,{method:"POST",json:{action:"end",...(playback && {playback}),...(delivery && {delivery})},keepalive:true});
      if (operation.current!==turn) return;
      if (saved.closeOnly) {
        leaveCloseOnly();
        return;
      }
      setPhase(saved.phase==="closed" ? "review" : "ending");
      if (saved.phase==="closed") {
        if (saved.fullAudioUploadAllowed===true) void sendAudioFeedback(id);
        else dropClip();
      }
      if (saved.phase==="uncertain") dropClip();
    } catch {
      if (operation.current===turn) setError("Đã tắt mic. Đang chờ máy chủ xác nhận kết thúc.");
    }
  },[clearCaptions,dispose,dropClip,leaveCloseOnly,sendAudioFeedback]);

  const record=useCallback(async (action:"playback"|"captions"|"hint",observation?:AudioWindow)=>{
    const current=active.current;
    const turn=operation.current;
    if (!current) return null;
    const saved=await apiJson<{accepted:boolean;captions?:Captions}>(callUrl+"/"+current.id,{
      method:"POST",json:{action,generation:current.generation,...observation},
    }).catch(()=>null);
    return active.current===current && operation.current===turn && saved?.accepted===true ? saved : null;
  },[]);

  function reportPlayback(window:AudioWindow,now:number,final=false) {
    const sent=sentAudio.current;
    if (window.toMs-window.fromMs<150 || (!final && now-lastReport.current<500) ||
        (sent?.fromMs===window.fromMs && sent.toMs>=window.toMs)) return;
    const interval={...window};
    sentAudio.current=interval;
    lastReport.current=now;
    const outstanding=outstandingPlayback.current;
    outstanding.add(interval);
    if (outstanding.size>7) outstanding.delete(outstanding.values().next().value!);
    void record("playback",interval).then(accepted=>{if (accepted) outstanding.delete(interval);});
  }

  /** Taps the microphone in the same audio context for the delivery meter. Never records; never plays it back. */
  function tapMicrophone(context:AudioContext) {
    const stream=mic.current;
    if (!stream || micTap.current?.stream===stream) return;
    // Only a real Web Audio graph can be measured; otherwise add no node at all and report "not measured".
    if (typeof BaseAudioContext==="undefined" || !(context instanceof BaseAudioContext)) return;
    try {
      const analyser=context.createAnalyser();
      if (!canMeasure(analyser,context.sampleRate)) return;
      analyser.fftSize=2048;
      const source=context.createMediaStreamSource(stream);
      source.connect(analyser);
      micTap.current?.source.disconnect?.();
      micTap.current={stream,source};
      (meter.current ??= new DeliveryMeter()).attach(analyser,context.sampleRate);
      tapClip(context,source);
    } catch { /* The call works without delivery measures; the result then says they could not be measured. */ }
  }

  /**
   * Only with audio allowed by the confirmed call. Feeds the in-memory clip from the same microphone source;
   * a block is skipped unless the watch loop confirmed within 250 ms that Bột is silent and the mic is live. Each block
   * also carries how long ago Bột was last audible, recorded with every kept phrase as evidence for the feedback.
   */
  function tapClip(context:AudioContext,source:MediaStreamAudioSourceNode) {
    if (!clip.current || typeof context.createScriptProcessor!=="function") return;
    try {
      const node=context.createScriptProcessor(4096,1,1);
      const sink=context.createGain();
      sink.gain.value=0;
      node.onaudioprocess=event=>{
        const recorder=clip.current, origin=clipOrigin.current;
        if (!recorder || origin===null) return;
        const now=performance.now(), own=mic.current?.getAudioTracks()[0];
        const watching=clipWatchAt.current;
        if (now-botHeardAt.current<botTailMs || context.state!=="running" ||
            (watching!==-Infinity && now-watching>250)) {
          recorder.skipBlock("echo");
          return;
        }
        if (!collectAudio.current || peer.current?.connectionState!=="connected" ||
            !own?.enabled || own.muted || own.readyState==="ended" || document.hidden || watching===-Infinity) {
          recorder.skipBlock("local");
          return;
        }
        recorder.push(event.inputBuffer.getChannelData(0),context.sampleRate,
          Number.isFinite(botHeardAt.current) ? now-botHeardAt.current : null,now-origin);
      };
      source.connect(node);
      node.connect(sink);
      sink.connect(context.destination);
      clipTap.current={node,sink};
    } catch { /* No clip: the result then simply offers no pronunciation feedback. */ }
  }

  function monitorSpeech(stream:MediaStream) {
    const existing=playback.current;
    let created:AudioContext|undefined;
    try {
      if (existing) {
        tapMicrophone(existing.context);
        if (existing.stream===stream) return;
        const source=existing.context.createMediaStreamSource(stream);
        source.connect(existing.analyser);
        existing.source.disconnect?.();
        existing.source=source;
        existing.stream=stream;
        return;
      }
      const context=created=new AudioContext();
      const analyser=context.createAnalyser();
      analyser.fftSize=512;
      const source=context.createMediaStreamSource(stream);
      source.connect(analyser);
      let resuming=false;
      const resume=()=>{
        if (document.hidden || resuming || playback.current?.context!==context || context.state==='running' || context.state==='closed') return;
        resuming=true;
        void context.resume().catch(()=>{
          if (playback.current?.context===context && !document.hidden) setAllowAudio(true);
        }).finally(()=>{resuming=false;});
      };
      const samples=new Uint8Array(analyser.fftSize);
      let visiblySpeaking=false;
      let lastPlayhead=-1;
      const watch=()=>{
        const watching=playback.current;
        if (watching?.context!==context) return;
        analyser.getByteTimeDomainData(samples);
        const player=audio.current;
        const isSpeaking=context.state==="running" && player?.paused===false &&
          !player.muted && player.volume>0 && samples.some(sample=>Math.abs(sample-128)>5);
        if (isSpeaking && !document.hidden) {
          let sum=0;
          for (const sample of samples) sum+=Math.abs(sample-128);
          const level=Math.min(1,sum/(128*samples.length)) * player.volume;
          remoteLevel.current+=(level-remoteLevel.current)*0.32;
        } else remoteLevel.current=0;
        if (isSpeaking!==visiblySpeaking) {
          visiblySpeaking=isSpeaking;
          setTalking(isSpeaking);
        }
        // Leave out frames while Bột is audible or the learner muted the mic: only the learner's own voice is measured.
        const own=mic.current?.getAudioTracks()[0];
        const micOff=context.state!=="running" || !own || !own.enabled || own.muted || own.readyState==="ended" || document.hidden;
        meter.current?.sample(performance.now(),isSpeaking,micOff);
        const now=performance.now();
        if (isSpeaking) {
          botHeardAt.current=now;
          clip.current?.skipBlock("echo");
        }
        clipWatchAt.current=now;
        const playhead=audio.current?.currentTime ?? 0;
        if (mediaOrigin.current!==null) {
          const at=Math.floor(performance.now()-mediaOrigin.current);
          const previous=audibleWindow.current;
          if (at>=0 && at<=300_000 && isSpeaking && playhead>lastPlayhead) {
            if (previous && at-previous.toMs<=120 && at-previous.fromMs<=6000) previous.toMs=at;
            else {
              if (previous) reportPlayback(previous,at,true);
              audibleWindow.current={fromMs:at,toMs:at};
            }
            if (at-lastReport.current>=750 && audibleWindow.current) reportPlayback(audibleWindow.current,at);
          } else if (previous && at-previous.toMs>120) {
            reportPlayback(previous,at,true);
            audibleWindow.current=null;
          }
        }
        lastPlayhead=playhead;
        watching.frame=requestAnimationFrame(watch);
      };
      playback.current={context,source,stream,analyser,resume,frame:requestAnimationFrame(watch)};
      tapMicrophone(context);
      context.onstatechange=()=>{
        if (context.state!=='running') remoteLevel.current=0;
        resume();
      };
      resume();
    } catch {
      // Playback remains available if the browser cannot create an analyser.
      if (created) void created.close().catch(()=>{});
    }
  }

  async function connect(reconnect=false) {
    const last=active.current;
    const turn=++operation.current;
    started.current=true;
    if (reconnect) meter.current?.gap(performance.now());
    else {meter.current=null;cancelAudio();setAudioFeedback(null);}
    dispose();
    clearCaptions();
    setTranscript(null);
    setPhase("connecting");
    setError("");
    setMuted(false);
    setTalking(false);
    setAllowAudio(false);
    if (operation.current!==turn) return;
    if (document.hidden) {setPhase(reconnect ? "network" : "ready");return;}
    const pending=pendingStart.current;
    // A canceled start can still return a call to close. Give the new tap its own request ID.
    if (!reconnect && pending && pending.turn!==turn && pending.requestId===intent.current) intent.current=undefined;
    const requestId=intent.current ??= crypto.randomUUID();
    opening.current=true;
    let startScope:string|undefined;
    const preflightUrl = reconnect ? last && callUrl+"/"+last.id+"?preflight=1&generation="+last.generation
      : assignmentId ? "/api/speaking/"+assignmentId+"?preflight=1"
      : "/api/speaking/topic?subject="+subjectId+"&preflight=1";
    try {
      const brief = preflightUrl ? await apiJson<{callAvailable:boolean;callBlocked?:SpeakingBlock;owner?:OwnerPreflight}>(preflightUrl) : null;
      if (operation.current!==turn) return;
      if (!brief?.callAvailable || document.hidden) {
        opening.current=false;
        setPhase(reconnect ? "network" : "ready");
        // Setup, today's cap or an open call is not "turned off": say which one, and what opens it again.
        if (!brief?.callAvailable) setError(speakingBlockMessage(brief?.callBlocked));
        if (brief?.callBlocked?.reason==="setup") onSetupNeeded?.();
        return;
      }
      startScope=brief.owner?.startScope;
      // A signed-in browser renews its short permit here, before the mic; it never asks for a code on the lesson page.
      if (!reconnect && brief.owner && !brief.owner.steppedUp) {
        try {
          await apiJson<{steppedUp:boolean}>("/api/speaking/owner",{method:"POST",json:{action:"resume"}});
        } catch {
          if (operation.current!==turn) return;
          opening.current=false;
          setPhase("ready");
          setError(speakingBlockMessage({reason:"setup"}));
          onSetupNeeded?.();
          return;
        }
        if (operation.current!==turn || document.hidden) {
          if (operation.current===turn) {opening.current=false;setPhase("ready");}
          return;
        }
      }
      if (!reconnect && brief.owner?.fullAudioFeedback) {
        clip.current?.clear();
        clip.current=new ClipRecorder();
        botHeardAt.current=-Infinity;
      }
    } catch (cause) {
      if (operation.current!==turn) return;
      opening.current=false;
      setPhase(reconnect ? "network" : "ready");
      setError((cause as Error).message);
      return;
    }
    let media:MediaStream;
    try {
      media=await navigator.mediaDevices.getUserMedia({audio:clip.current ? {echoCancellation:true,noiseSuppression:true} : true,video:false});
    } catch {
      if (operation.current===turn) {
        if (!reconnect) dropClip();
        opening.current=false;
        setPhase(reconnect ? "network" : "ready");
        setError("Chưa mở được mic. Hãy cho phép mic trong cài đặt trình duyệt rồi thử lại.");
      }
      return;
    }
    if (operation.current!==turn || document.hidden) {
      media.getTracks().forEach(track=>track.stop());
      if (operation.current===turn) {
        opening.current=false;
        setPhase(reconnect ? "network" : "ready");
      }
      return;
    }
    mic.current=media;
    try {
      const connection=new RTCPeerConnection();
      peer.current=connection;
      const current=()=>peer.current===connection && operation.current===turn;
      let answered=false, remoteAudio=false, live=false;
      const lost=()=>{
        dispose();
        clearCaptions();
        setTalking(false);
        setPhase("network");
        setError("Đã mất kết nối. Có thể nối lại trong thời gian còn lại.");
      };
      let savedAudio=false;
      const promote=()=>{
        if (!current() || !answered || live || !remoteAudio || connection.connectionState!=="connected") return;
        live=true;
        opening.current=false;
        clearTimeout(linkTimers.current.connect);
        collectAudio.current=savedAudio && connection.connectionState==="connected";
        setPhase("active");
      };
      const events=connection.createDataChannel("oai-events");
      events.onmessage=event=>{
        if (peer.current!==connection || typeof event.data!=="string" || event.data.length>16_384) return;
        if (event.data.includes('"session.started"') || event.data.includes('"session.closed"') || event.data.includes('"error"')) {
          try {
            const {type}=JSON.parse(event.data);
            if (type==="error") {dropClip();void close(false);return;}
            if (type==="session.closed") {void close(false);return;}
            if (type==="session.started" && mediaOrigin.current===null && (audio.current?.currentTime ?? 0)<0.1)
              mediaOrigin.current=performance.now();
          } catch { return; }
        }
      };
      connection.ontrack=event=>{
        if (peer.current!==connection || event.track.kind!=="audio") return;
        const stream=event.streams[0] ?? new MediaStream([event.track]);
        const player=audio.current;
        if (!player) return;
        player.srcObject=stream;
        void player.play().catch(()=>setAllowAudio(true));
        monitorSpeech(stream);
        remoteAudio=true;
        promote();
      };
      connection.onconnectionstatechange=()=>{
        if (!current()) return;
        const state=connection.connectionState;
        if (state==="connected") {
          clearTimeout(linkTimers.current.grace);
          setUnstable(false);
          promote();
        } else if (state==="disconnected") {
          // Keep mic and provider generation; only a lasting outage needs an explicit reconnect.
          clip.current?.skipBlock("local");
          setUnstable(true);
          clearTimeout(linkTimers.current.grace);
          linkTimers.current.grace=window.setTimeout(()=>{
            if (current() && connection.connectionState!=="connected") lost();
          },disconnectGraceMs);
        } else if (state==="failed" || state==="closed") lost();
      };
      media.getAudioTracks().forEach(track=>connection.addTrack(track,media));
      const description=await connection.createOffer();
      if (!current()) return;
      await connection.setLocalDescription(description);
      if (!current()) return;
      await gatherOffer(connection);
      if (!current()) return;
      if (document.hidden) {await close(false);return;}
      const offer=connection.localDescription?.sdp;
      if (!offer) throw new Error("Chưa tạo được kết nối âm thanh.");
      const requestedAt=performance.now();
      let saved:CallSession;
      if (reconnect && last) {
        saved=await apiJson<CallSession>(callUrl+"/"+last.id,{method:"POST",json:{action:"reconnect",generation:last.generation,offer}});
      } else {
        const dispatched={turn,requestId};
        pendingStart.current=dispatched;
        try {
          saved=await apiJson<CallSession>(callUrl,{method:"POST",json:{requestId,subjectId,assignmentId,consentVersion:speakingConsentVersion,offer,...(startScope && {scope:startScope})}});
        } finally {
          if (pendingStart.current===dispatched) pendingStart.current=null;
        }
      }
      if (operation.current!==turn) {
        // If no new tap has replaced this key, retire it before closing the canceled call.
        if (!reconnect && intent.current===requestId) intent.current=undefined;
        void apiJson(callUrl+"/"+saved.id,{method:"POST",json:{action:"end"},keepalive:true}).catch(()=>{});
        return;
      }
      // This is an exact replay of a failed earlier start, not a new conversation.
      // Let the next explicit tap use a new key only after the server confirms the old one closed.
      if (saved.closeOnly) {
        leaveCloseOnly();
        return;
      }
      if (!reconnect && !last && saved.phase==="closed") {
        intent.current=undefined;
        dispose();
        setPhase("ready");
        setError("Lượt gọi trước đã đóng. Bấm Bắt đầu gọi để thử lại.");
        return;
      }
      savedAudio=saved.fullAudioFeedback===true;
      if (!savedAudio) dropClip();
      active.current=saved;
      setSession(saved);
      const receivedAt=performance.now();
      if (savedAudio && clipOrigin.current===null) clipOrigin.current=receivedAt-Math.max(0,saved.serverNow-saved.startedAt);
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
        if (performance.now()-clock.current.started>=clock.current.remaining) {await close(false);return;}
        answered=true;
        promote();
        if (!live) linkTimers.current.connect=window.setTimeout(()=>{if (current() && !live) lost();},connectTimeoutMs);
      }
    } catch (cause) {
      if (operation.current!==turn) return;
      dispose();
      clearCaptions();
      setPhase(active.current ? "network" : "ready");
      const code=(cause as {code?:string}).code;
      if ((code===ownerStepUpCode || code===OWNER_SETUP_CODE) && onSetupNeeded) {
        // Refused before any provider session (permit or consent changed meanwhile); the same request ID stays safe.
        setError(speakingBlockMessage({reason:"setup"}));
        onSetupNeeded();
        return;
      }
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
        if (live && state.closeOnly) {
          leaveCloseOnly();
          return;
        }
        if (live && state.phase==="closed") {
          setPhase("review");setError("");
          if (state.fullAudioUploadAllowed===true) void sendAudioFeedback(session.id);
          else dropClip();
        }
        if (live && state.phase==="uncertain") {dropClip();setError("Mic đã tắt. Máy chủ chưa xác nhận được phiên đã đóng.");}
      }).catch(()=>{}).finally(()=>{pending=false;});
    },1800);
    return ()=>{live=false;clearInterval(timer);};
  },[dropClip,leaveCloseOnly,phase,sendAudioFeedback,session]);

  useEffect(()=>{
    const hide=()=>{
      if (!document.hidden) {
        playback.current?.resume();
        return;
      }
      if (peer.current || opening.current) void close(false);
      else clearCaptions();
      cancelAudio();
    };
    const leave=()=>{
      operation.current++;
      const id=active.current?.id;
      const delivery=meter.current?.summary() ?? undefined;
      meter.current=null;
      dispose();
      // Leaving or closing the page ends the call; it still counts as today's attempt, and its result stays available.
      if (id) void apiJson(callUrl+"/"+id,{method:"POST",json:{action:"end",...(delivery && {delivery})},keepalive:true}).catch(()=>{});
      clearCaptions();
      cancelAudio();
    };
    const pageHide=()=>{
      if (opening.current) void close(false);
      else leave();
    };
    document.addEventListener("visibilitychange",hide);
    window.addEventListener("pagehide",pageHide);
    window.addEventListener("lh:profile-change",leave);
    // Consent changed in Settings (for example the audio feedback switched off): the kept clip is forgotten.
    window.addEventListener(SPEAKING_SETUP_CHANGED,cancelAudio);
    return ()=>{
      window.removeEventListener(SPEAKING_SETUP_CHANGED,cancelAudio);
      document.removeEventListener("visibilitychange",hide);
      window.removeEventListener("pagehide",pageHide);
      window.removeEventListener("lh:profile-change",leave);
      leave();
    };
  },[cancelAudio,clearCaptions,close,dispose]);

  /** Saves and shows the result of the finished call. Never completes the assignment; that is `complete()`. */
  async function save(answer:string|null) {
    const id=active.current?.id;
    if (!id) return;
    const turn=operation.current;
    setSaving(true);
    setError("");
    try {
      const saved=await apiJson<{result:SpeakingResult}>(callUrl+"/"+id,{method:"POST",json:{action:"result",answer,completeAssignment:false}});
      if (operation.current!==turn) return;
      if (!matchesResult(saved.result,id)) throw new Error("Chưa mở được kết quả của lượt này.");
      clearCaptions();
      setResult(saved.result);
      setPhase("result");
      // Captions of this call, if the room still holds them (memory only, about 2 minutes). Shown after the result.
      const kept=await apiJson<Transcript>(callUrl+"/"+id,{method:"POST",json:{action:"transcript"}}).catch(()=>null);
      if (operation.current===turn && active.current?.id===id) setTranscript(kept?.lines ? kept : {lines:[],coverage:null});
    } catch (cause) {if (operation.current===turn) setError((cause as Error).message);}
    finally {if (operation.current===turn) setSaving(false);}
  }

  /** "Xong bài": an explicit tap after the result is shown. */
  async function complete() {
    const id=result?.id;
    if (!id) return;
    const turn=operation.current;
    setSaving(true);
    setError("");
    try {
      const saved=await apiJson<{result:SpeakingResult}>(callUrl+"/"+id,{method:"POST",json:{action:"complete"}});
      if (operation.current!==turn) return;
      if (!matchesResult(saved.result,id)) throw new Error("Chưa mở được kết quả của lượt này.");
      setResult(saved.result);
    } catch (cause) {if (operation.current===turn) setError((cause as Error).message);}
    finally {if (operation.current===turn) setSaving(false);}
  }

  /**
   * Reopening the exercise: show the latest call's saved result, or let it be evaluated from what D1 kept. On the owner
   * path a signed-in browser renews its permit first (no microphone); without one the page sends the person to Settings.
   */
  const openPrevious=useCallback(async (id:string,renew:boolean)=>{
    if (active.current || started.current) return "busy" as const;
    const turn=operation.current;
    const read=()=>apiJson<{phase:string;result?:SpeakingResult;closeOnly?:boolean}>(callUrl+"/"+id);
    let state;
    try { state=await read(); }
    catch (cause) {
      if (operation.current!==turn) return "busy" as const;
      if (!renew) return "locked" as const;
      try {
        await apiJson("/api/speaking/owner",{method:"POST",json:{action:"resume"}});
        if (operation.current!==turn) return "busy" as const;
        state=await read();
      } catch {
        if (operation.current!==turn) return "busy" as const;
        setError((cause as Error).message);
        return "locked" as const;
      }
    }
    if (operation.current!==turn || active.current || started.current) return "busy" as const;
    if (state.result) {
      if (!matchesResult(state.result,id)) {
        setError("Chưa mở được kết quả của lượt này.");
        return "none" as const;
      }
      active.current={id,phase:"closed",generation:0,startedAt:0,deadlineAt:0,serverNow:0};
      setError("");
      setResult(state.result);
      setTranscript({lines:[],coverage:null});
      setPhase("result");
      // Reopened within about two minutes of the close: the room may still hold the transcript in memory.
      void apiJson<Transcript>(callUrl+"/"+id,{method:"POST",json:{action:"transcript"}})
        .then(kept=>{if (operation.current===turn && active.current?.id===id && kept?.lines) setTranscript(kept);}).catch(()=>undefined);
      return "shown" as const;
    }
    if (state.phase==="closed" && !state.closeOnly) {
      active.current={id,phase:"closed",generation:0,startedAt:0,deadlineAt:0,serverNow:0};
      setPhase("review");
      return "shown" as const;
    }
    return "none" as const;
  },[matchesResult]);

  const readFeedback=!audioFeedback || (audioFeedback.state==="done" && audioFeedback.feedback.status==="pending");
  const resultId=phase==="result" ? result?.id : undefined;
  useEffect(()=>{
    if (!resultId || !readFeedback) return;
    const controller=new AbortController();
    let failures=0;
    let timer:number;
    const read=()=>{
      void apiJson<{feedback:AudioFeedback|null}>(callUrl+"/"+resultId+"/audio-feedback",{signal:controller.signal})
        .then(({feedback})=>{
          if (controller.signal.aborted) return;
          failures=0;
          setAudioFeedback(feedback ? {state:"done",feedback} : null);
          if (feedback?.status==="pending") timer=window.setTimeout(read,2500);
        }).catch(()=>{
          if (!controller.signal.aborted && ++failures<=3) timer=window.setTimeout(read,2500);
        });
    };
    read();
    return ()=>{clearTimeout(timer);controller.abort();};
  },[readFeedback,resultId]);

  /** After a saved result, back to the start screen for a new call: nothing of the old call stays, the mic stays off. */
  function startOver() {
    if (phase!=="result") return;
    operation.current++;
    dispose();
    clearCaptions();
    cancelAudio();
    setAudioFeedback(null);
    active.current=null;
    intent.current=undefined;
    setSession(null);
    setSaving(false);
    setResult(null);
    setTranscript(null);
    setError("");
    setRemaining(300);
    setPhase("ready");
  }

  function toggleMute() {
    const next=!muted;
    if (next) clip.current?.skipBlock("local");
    mic.current?.getAudioTracks().forEach(track=>{track.enabled=!next;});
    setMuted(next);
  }

  function startAudio() {
    void audio.current?.play().then(()=>setAllowAudio(false)).catch(()=>setAllowAudio(true));
    playback.current?.resume();
  }

  const updateCaptions=useCallback(async (epoch:number)=>{
    const connection=peer.current;
    const saved=await record("captions");
    if (!saved || captionEpoch.current!==epoch || peer.current!==connection || !connection || document.hidden) return false;
    currentCaptions.current=saved.captions ?? [];
    setCaptions(currentCaptions.current);
    return true;
  },[record]);

  useEffect(()=>{
    if (!cc || phase!=="active") return;
    const epoch=captionEpoch.current;
    let pending=false;
    const timer=setInterval(()=>{
      if (pending) return;
      pending=true;
      void updateCaptions(epoch).finally(()=>{pending=false;});
    },1000);
    return ()=>clearInterval(timer);
  },[cc,phase,updateCaptions]);

  async function toggleCaptions() {
    const epoch=++captionEpoch.current;
    if (ccEnabled.current) {
      ccEnabled.current=false;
      currentCaptions.current=[];
      setCaptions([]);
      setCc(false);
      return;
    }
    if (await updateCaptions(epoch)) {
      ccEnabled.current=true;
      setCc(true);
    }
  }

  async function showReviewCaptions() {
    const epoch=captionEpoch.current;
    if (reviewBuffer.current.length && await record("captions") && captionEpoch.current===epoch && !document.hidden)
      setReviewCaptions(reviewBuffer.current);
  }

  async function recordHint() {
    const turn=operation.current;
    const message="Chưa mở được gợi ý. Hãy thử lại.";
    const accepted=!!await record("hint");
    if (operation.current===turn) {
      if (accepted) setError(error=>error===message ? "" : error);
      else setError(message);
    }
    return accepted;
  }

  const ui={phase,error,session,result,remaining,muted,talking,unstable,allowAudio,cc,captions:captionLines(captions),
    reviewCaptions:captionLines(reviewCaptions),reviewAvailable,transcript,saving,
    audioFeedback,
    connect,close,save,complete,openPrevious,startOver,toggleMute,toggleCaptions,recordHint,showReviewCaptions,startAudio};
  return {ui,audio,remoteLevel};
}
