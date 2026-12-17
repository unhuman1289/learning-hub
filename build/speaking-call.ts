import { FULL_AUDIO_GRANT } from '../lib/speaking/audio-packet.ts';
import { fullSpeakingAudioEnabled } from '../lib/speaking/profile-access.ts';
import { callControl, newCallControl, type CallControl } from '../lib/speaking/control.ts';
import { speakingAssessment, speakingCallId, speakingConsentVersion, type SpeakingScenario } from '../lib/speaking/contracts.ts';
import { addAudioWindow, captionFragments, DiscussionHistory, emptySpeakingEvidence, evidenceAtCheckpoint, readCaption, reflectedAudioWindow, speakingCheckpoint, type AudioWindow } from '../lib/speaking/evidence.ts';
import { LiveCreateError, confirmLiveSideband, liveProvider, type LiveProvider } from '../lib/speaking/live.ts';
import { claimExpiredSpeakingClose, finishExpiredSpeakingClose, finishSpeakingControl, readCall, readCallScope, recordSpeakingTransportTrace, resolveSpeakingNotebook, callScopeAllowed, scopedCallCredential, updateClosedEvidence, type StoredCall } from '../lib/speaking/store.ts';
import { deliverySummary, type DeliverySummary } from '../lib/speaking/delivery.ts';
import { TranscriptBuffer } from '../lib/speaking/transcript.ts';

type SealedEvidence={generation:number;at:number;checkpoint:ReturnType<typeof speakingCheckpoint>;playback:AudioWindow[]};
type Event=Parameters<typeof callControl>[1];
type CallScope=NonNullable<Awaited<ReturnType<typeof readCallScope>>>;
type RoomState={owner:string;id:string;control:CallControl;cleanup:string[];tries:number;
  finalUsage:Record<string,number>; proof:ReturnType<typeof emptySpeakingEvidence>;
  syncPending:boolean; ownerPermitHash?:string; confirmedClosed?:string[]; sealed?:SealedEvidence; closedAt?:number; proofExpired?:boolean; pendingUsage:Record<string,{generation:number;until:number}>;
  unresolvedTransports?:Record<string,number>;
  expiredClose?:'attempted'|'confirmed'|'abandoned';
  /** The page's delivery numbers for this call (lib/speaking/delivery.ts). Numbers only; never audio. */
  delivery?:DeliverySummary};
type PlaybackReport={generation?:number;fromMs?:number;toMs?:number};
type RequestBody=PlaybackReport & {learner:string;id:string;action:'connect'|'reconnect'|'end'|'status'|'captions'|'hint'|'playback'|'evidence'|'transcript'|'expired-close-status'|'expired-close';
  offer?:string;ownerPermit?:string;playback?:PlaybackReport[];delivery?:unknown};

const noCache={'Cache-Control':'private, no-store'};
const issue=(status:number,error:string)=>Response.json({error},{status,headers:noCache});
// The provider refused or failed the live session. The started call still counts toward today's cap.
const providerFailed='Dịch vụ giọng nói chưa kết nối được (lỗi phía nhà cung cấp). Lượt này vẫn tính vào hạn mức hôm nay.';
const maxCleanupTries=6;
const usageGraceMs=15_000;
const proofRetentionMs=300_000;
// The last connection's captions stay in this object's memory (never storage) this long after the close, for the
// page to show next to a saved result. Nothing writes them anywhere.
const transcriptMs=120_000;
const keptEvidence=(room:RoomState)=>JSON.stringify({proof:room.proof,delivery:room.delivery ?? null});

/** One room owns the connection generation and alarm for one admitted D1 call. */
export class SpeakingCallRoom {
  private readonly state:DurableObjectState;
  private readonly env:Cloudflare.Env;
  private readonly socketById=new Map<string,WebSocket>();
  private audibleWindows:AudioWindow[]=[];
  private outputWindows:AudioWindow[]=[];
  private sealedEvidence:SealedEvidence|undefined;
  private scenario:SpeakingScenario|null=null;
  private discussionHistory:DiscussionHistory|null=null;
  private fragments: Parameters<typeof captionFragments>[0] = [];
  private evidence=emptySpeakingEvidence();
  private evidenceGeneration=0;
  private evidenceDeadlineAt=0;
  // The post-call transcript: its own bounded memory-only buffer (lib/speaking/transcript.ts), not the 96-fragment
  // caption window, shown for about two minutes after the close and never written anywhere.
  private transcript=new TranscriptBuffer();
  private transcriptUntil=0;
  private readonly providerFactory:(key:string,fetcher?:typeof fetch,strictStatus?:boolean)=>LiveProvider;
  private readonly now:()=>number;

  constructor(state:DurableObjectState,env:Cloudflare.Env,
    providerFactory=liveProvider,now=()=>Date.now()) {
    this.state=state;
    this.env=env;
    this.providerFactory=providerFactory;
    this.now=now;
  }

  private async providerFor(call:StoredCall) {
    const key=call.owner_permit_hash ? await scopedCallCredential(this.env,call) : this.env.OPENAI_API_KEY;
    return key ? this.providerFactory(key,undefined,!!call.owner_permit_hash) : null;
  }

  private async roomProvider() {
    const room=await this.state.storage.get<RoomState>('call');
    const call=room && this.env.DB ? await readCall(this.env.DB,room.owner,room.id) : null;
    return call ? this.providerFor(call) : null;
  }

  async fetch(request:Request) {
    const body=await request.json() as RequestBody;
    const db=this.env.DB;
    if (!db || !speakingCallId.test(body.id)) return issue(404,'Không tìm thấy cuộc gọi.');
    if (body.action==='expired-close-status' || body.action==='expired-close') {
      const call=await readCallScope(db,body.learner,body.id);
      if (!call || call.abandoned_at!=null) return issue(404,'Không tìm thấy cuộc gọi.');
      if (this.now()<call.deadline_at) return issue(409,'Lượt gọi chưa hết thời gian.');
      return this.expiredClose(call,body.action==='expired-close');
    }
    const call=await readCall(db,body.learner,body.id);
    if (!call) return issue(404,'Không tìm thấy cuộc gọi.');
    if (call.abandoned_at!=null) return issue(410,'Lượt gọi cũ đã được bỏ theo dõi.');
    const room=await this.room(call);
    if (room.owner!==body.learner || room.id!==body.id) return issue(404,'Không tìm thấy cuộc gọi.');
    if (room.syncPending) await this.syncStatus();
    if (room.expiredClose || call.close_only) {
      if (body.action!=='status' && body.action!=='end') return issue(410,'Lượt này chỉ được đóng.');
      return Response.json({...this.publicState(await this.room(call)),closeOnly:true},{headers:noCache});
    }
    const at=this.now();
    if (at>=room.control.deadlineAt && !['closed','uncertain'].includes(room.control.phase))
      await this.end('deadline');
    const scopeAllowed=() => callScopeAllowed(db,this.env,call,body.ownerPermit,this.now());
    if (body.action!=='end' && !await scopeAllowed())
      return issue(403,'Quyền mở cuộc gọi đã thay đổi.');
    switch (body.action) {
      case 'connect':
      case 'reconnect':
        return body.offer && body.generation!==undefined ? this.connect(call,body.offer,body.generation,body.ownerPermit) : issue(400,'Thiếu kết nối âm thanh.');
      case 'end': {
        const reporting=['active','closed'].includes(room.control.phase) && await scopeAllowed();
        if (reporting && body.playback?.length)
          await this.mergeFinalPlayback(body.playback.filter(interval=>!this.addPlayback(room,interval)));
        if (reporting && body.delivery!==undefined) await this.keepDelivery(body.delivery);
        await this.end('end');
        const ended=await this.room(call);
        // A close confirmed earlier (timeout, provider) already wrote its evidence; add what arrived with this request.
        if (this.reviewable(ended) && !ended.syncPending && ended.closedAt!==undefined)
          await updateClosedEvidence(db,ended.owner,ended.id,keptEvidence(ended)).catch(()=>{});
        return Response.json(this.publicState(ended),{headers:noCache});
      }
      case 'transcript': {
        const current=await this.room(call);
        const now=this.now();
        if (this.transcriptUntil && now>=this.transcriptUntil) this.transcript.clear();
        if (!this.reviewable(current) || !this.transcriptUntil || now>=this.transcriptUntil || this.transcript.empty)
          return issue(409,'Bản chép lời không còn.');
        return Response.json({lines:this.transcript.lines(),coverage:this.transcript.coverage(now)},{headers:noCache});
      }
      case 'hint':
      case 'captions': {
        const current=await this.room(call);
        if (current.control.generation!==body.generation) return issue(409,'Lượt gọi đã thay đổi.');
        const hint=body.action==='hint';
        if (hint && this.scenario?.rubricVersion!==2) return issue(409,'Lượt gọi đã thay đổi.');
        if (!hint && current.control.phase==='closed') {
          return await this.allowReviewCaptions(body.generation!) ? Response.json({accepted:true},{headers:noCache})
            : issue(409,'Phụ đề tạm thời đã hết hạn.');
        }
        if (current.control.phase!=='active' || this.evidenceGeneration!==body.generation ||
            this.now()>=current.control.deadlineAt || !this.evidenceDeadlineAt) return issue(409,'Lượt gọi đã thay đổi.');
        this.evidence.assisted=true;
        await this.persistEvidence();
        if (call.owner_permit_hash && !await scopeAllowed()) return issue(403,'Quyền mở cuộc gọi đã thay đổi.');
        return Response.json({accepted:true,...(!hint && {captions:this.fragments})},{headers:noCache});
      }
      case 'playback': {
        const current=await this.room(call);
        if (current.control.phase!=='active' || current.control.generation!==body.generation || this.now()>=current.control.deadlineAt)
          return issue(409,'Lượt gọi đã thay đổi.');
        if (this.addPlayback(current,body)) {
          await this.refreshEvidence();
          return Response.json({accepted:true},{headers:noCache});
        }
        return await this.mergeFinalPlayback([body]) ? Response.json({accepted:true},{headers:noCache})
          : issue(400,'Khoảng phát âm thanh chưa hợp lệ.');
      }
      case 'evidence': {
        const saved=await this.room(call);
        if (saved.expiredClose || saved.proofExpired || (saved.closedAt!==undefined && this.now()>=saved.closedAt+proofRetentionMs))
          return issue(410,'Đã hết thời gian lưu lượt luyện.');
        return this.reviewable(saved) && !saved.syncPending
          ? Response.json({evidence:saved.proof},{headers:noCache}) : issue(409,'Lượt gọi chưa xác nhận bằng chứng.');
      }
      case 'status':
        return Response.json(this.publicState(await this.room(call)),{headers:noCache});
      default:
        return issue(400,'Thao tác gọi chưa được hỗ trợ.');
    }
  }

  private cleanupExhausted(room:RoomState) {
    return this.now()>=room.control.deadlineAt && room.tries>=maxCleanupTries;
  }

  private unresolvedTransports(room:RoomState) {
    // Older rooms kept the generation alongside the usage deadline.
    return room.unresolvedTransports ??= Object.fromEntries(Object.entries(room.pendingUsage)
      .filter(([id])=>!room.confirmedClosed?.includes(id)).map(([id,pending])=>[id,pending.generation]));
  }

  private hasUnresolvedTransport(room:RoomState,except?:string) {
    return [room.control.providerId,...room.cleanup,...Object.keys(this.unresolvedTransports(room))]
      .some(id=>id!==null && id!==except && !room.confirmedClosed?.includes(id));
  }

  private reviewable(room:RoomState) {
    return room.control.phase==='closed' && !room.expiredClose && !this.cleanupExhausted(room) &&
      !this.hasUnresolvedTransport(room);
  }

  private confirmTransportClosed(room:RoomState,id:string) {
    delete this.unresolvedTransports(room)[id];
    room.confirmedClosed=[...new Set([...(room.confirmedClosed ?? []),id])];
  }

  private expiredHandle(room:RoomState|undefined) {
    if (!room || !this.cleanupExhausted(room) || !['uncertain','closing'].includes(room.control.phase)) return null;
    const {providerId}=room.control;
    // Let the regular cleanup finish first and require a single unambiguous transport.
    return providerId && !this.hasUnresolvedTransport(room,providerId) ? providerId : null;
  }

  private async expiredClose(call:CallScope,retry:boolean) {
    const state=(pending:boolean,canRetryClose=false)=>Response.json({pending,uncertain:pending,canRetryClose},{headers:noCache});
    if (call.status==='closed') return state(false);
    const savedRoom=await this.state.storage.get<RoomState>('call');
    const room=savedRoom?.owner===call.learner_id && savedRoom.id===call.id ? savedRoom : undefined;
    const handle=this.expiredHandle(room);
    const stillPending=async()=>{
      const saved=await readCallScope(this.env.DB!,call.learner_id,call.id);
      return !!saved && saved.abandoned_at==null && saved.status!=='closed';
    };
    if (room?.expiredClose==='confirmed') {
      if (retry) await this.syncStatus();
      return state(await stillPending());
    }
    // Both the project and key must still match the original call, including on legacy rows.
    const key=handle && !room?.expiredClose && !call.close_only ? await scopedCallCredential(this.env,call) : null;
    if (!retry) return state(true,!!key);
    if (!handle || !key) {
      console.warn('Speaking expired close',{reason:room?.expiredClose ? 'already_attempted' : handle ? 'credential_unavailable' : 'handle_unavailable'});
      return state(true);
    }
    const claimed=await this.state.blockConcurrencyWhile(async()=>{
      const current=await this.state.storage.get<RoomState>('call');
      if (!current || current.owner!==call.learner_id || current.id!==call.id ||
          current.expiredClose || this.expiredHandle(current)!==handle) return false;
      if (!await claimExpiredSpeakingClose(this.env.DB!,call.learner_id,call.id,this.now())) return false;
      current.expiredClose='attempted';
      current.syncPending=false;
      await this.state.storage.put('call',current);
      await this.alarmFor(current);
      return true;
    });
    if (!claimed) return state(await stillPending());

    let confirmed=room?.confirmedClosed?.includes(handle) ?? false;
    let socket:WebSocket|null=null;
    try {
      if (!confirmed) {
        const provider=this.providerFactory(key,undefined,true);
        // This socket receives only the close acknowledgement; it has no media or evidence handlers.
        socket=await provider.attach(handle,AbortSignal.timeout(1800));
        if (socket) {
          socket.accept?.();
          confirmed=await provider.hangup(handle,AbortSignal.timeout(2500),socket);
        }
      }
    } catch { /* Transport failure is not proof of closure. */ }
    finally { try { socket?.close(); } catch { /* Socket may already be closed. */ } }
    if (!confirmed) {
      console.warn('Speaking expired close',{reason:socket ? 'closure_unconfirmed' : 'sideband_unavailable'});
      return state(await stillPending());
    }
    const recorded=await this.state.blockConcurrencyWhile(async()=>{
      const current=await this.state.storage.get<RoomState>('call');
      return !!current && this.recordExpiredClosure(current,handle);
    });
    if (recorded) await this.syncStatus();
    return state(await stillPending());
  }

  // Both the existing sideband and the recovery socket use the same durable transition.
  private async recordExpiredClosure(room:RoomState,handle:string) {
    if (room.expiredClose!=='attempted' || this.expiredHandle(room)!==handle) return false;
    room.control={...room.control,phase:'closed',providerId:null};
    room.cleanup=[];
    room.pendingUsage={};
    room.unresolvedTransports={};
    room.expiredClose='confirmed';
    room.syncPending=true;
    await this.state.storage.setAlarm(this.now()+2500);
    await this.state.storage.put('call',room);
    return true;
  }

  private publicState(room:RoomState) {
    const {phase,generation,deadlineAt,startedAt}=room.control;
    const visiblePhase=phase==='closed' && (room.syncPending || this.hasUnresolvedTransport(room))
      ? 'closing' : phase;
    return {id:room.id,phase:visiblePhase,generation,deadlineAt,startedAt,serverNow:this.now(),
      ...(room.expiredClose && {closeOnly:true}),
      usageSeconds:Object.values(room.finalUsage).reduce((sum,value)=>sum+value,0),
      canClose:!room.expiredClose && !!room.control.providerId && visiblePhase!=='closed',
      usageConfirmed:Object.keys(room.finalUsage).length===generation && generation>0};
  }

  private room(call:StoredCall) {
    return this.state.blockConcurrencyWhile(async()=>{
      const saved=await this.state.storage.get<RoomState>('call');
      if (saved && !(saved.control.generation===0 && !saved.control.providerId &&
          call.status!=='closed' && call.transport_trace_id)) return saved;
      const room:RoomState={owner:call.learner_id,id:call.id,control:newCallControl(call.started_at),cleanup:[],tries:0,
        finalUsage:{},pendingUsage:{},proof:emptySpeakingEvidence(),syncPending:false,...(call.owner_permit_hash && {ownerPermitHash:call.owner_permit_hash})};
      if (call.status!=='open' || call.transport_trace_id)
        room.control.phase=call.status==='closed' ? 'closed' : 'uncertain';
      await this.state.storage.put('call',room);
      if (room.control.phase==='reserved') await this.state.storage.setAlarm(room.control.deadlineAt);
      return room;
    });
  }

  private alarmFor(room:RoomState) {
    const now=this.now();
    const phase=room.control.phase;
    const tracksDeadline=['reserved','connecting','active','replacing'].includes(phase) ||
      (phase==='closing' && !room.control.providerId);
    const mediaDeadline=tracksDeadline ? room.control.deadlineAt : Infinity;
    const needsUsageCheck=Object.entries(room.pendingUsage).some(([id,pending])=>
      !this.socketById.has(id) || pending.until<room.control.deadlineAt+usageGraceMs || now>=room.control.deadlineAt);
    const recoveryAt=room.syncPending || (!room.expiredClose && !this.cleanupExhausted(room) &&
      (needsUsageCheck || (room.cleanup.length && room.tries<maxCleanupTries))) ? now+2500 : Infinity;
    const proofExpiry=!room.expiredClose && room.closedAt!==undefined && !room.proofExpired ? room.closedAt+proofRetentionMs : Infinity;
    const permitCheck=room.ownerPermitHash && ['reserved','connecting','active','replacing'].includes(phase) ? now+2500 : Infinity;
    const next=Math.min(mediaDeadline,recoveryAt,proofExpiry,permitCheck);
    return Number.isFinite(next) ? this.state.storage.setAlarm(next) : this.state.storage.deleteAlarm();
  }

  private persistEvidence() {
    const generation=this.evidenceGeneration;
    const proof={...this.evidence};
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room || generation!==room.control.generation || room.control.phase!=='active') return;
      room.proof=proof;
      await this.state.storage.put('call',room);
    });
  }

  private playbackFrom(room:RoomState,body:PlaybackReport):AudioWindow|null {
    if (room.control.generation!==body.generation || body.fromMs===undefined || body.toMs===undefined ||
        body.toMs<=body.fromMs || body.toMs-body.fromMs>8000 || body.toMs>this.now()-room.control.startedAt+100) return null;
    return {fromMs:body.fromMs,toMs:body.toMs};
  }

  private addPlayback(room:RoomState,body:PlaybackReport) {
    const interval=this.playbackFrom(room,body);
    if (!interval || this.evidenceGeneration!==body.generation || !this.evidenceDeadlineAt) return false;
    this.audibleWindows=addAudioWindow(this.audibleWindows,interval,this.discussionHistory ? 0 : 100);
    this.discussionHistory?.recordPlayback(this.audibleWindows);
    return true;
  }

  private mergeFinalPlayback(played:readonly PlaybackReport[]) {
    if (!played.length) return Promise.resolve(false);
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room || (room.control.phase!=='active' && !this.reviewable(room))) return false;
      const sealed=room.sealed;
      if (!sealed || this.now()-sealed.at>2500) return false;
      const windows=played.filter(item=>item.generation===sealed.generation)
        .map(item=>this.playbackFrom(room,item)).filter(interval=>interval!==null);
      if (!windows.length) return false;
      const gap=sealed.checkpoint.settled ? 0 : 100;
      sealed.playback=windows.reduce((prior,interval)=>addAudioWindow(prior,interval,gap),sealed.playback);
      room.proof=evidenceAtCheckpoint(sealed.checkpoint,sealed.playback);
      await this.state.storage.put('call',room);
      if (room.control.phase==='closed' && !room.syncPending && this.env.DB)
        await updateClosedEvidence(this.env.DB,room.owner,room.id,keptEvidence(room)).catch(()=>{});
      return true;
    });
  }

  /** Accepts the page's delivery summary once, while the call is live or within the final-report window after it. */
  private keepDelivery(raw:unknown) {
    const parsed=deliverySummary.safeParse(raw);
    if (!parsed.success) return Promise.resolve(false);
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room || room.delivery || (room.control.phase!=='active' && !this.reviewable(room)) ||
          (room.control.phase==='closed' && (room.closedAt===undefined || this.now()-room.closedAt>15_000))) return false;
      room.delivery=parsed.data;
      await this.state.storage.put('call',room);
      return true;
    });
  }

  private finalizeEvidence(generation:number) {
    if (this.evidenceGeneration===generation && this.evidenceDeadlineAt) {
      this.transcript.seal(this.now());
      this.transcriptUntil=this.now()+transcriptMs;
    }
    if (this.evidenceGeneration!==generation || !this.evidenceDeadlineAt) return null;
    let sealed:SealedEvidence|undefined;
    const checkpoint=this.checkpoint(true);
    if (checkpoint) {
      const relevant=[...checkpoint.offers,...(checkpoint.help ?? [])];
      const playback=this.audibleWindows.filter(window=>
        relevant.some(range=>window.toMs>=range.fromMs && window.fromMs<=range.toMs));
      this.evidence=evidenceAtCheckpoint(checkpoint,playback);
      sealed={generation,checkpoint,playback,at:this.now()};
    }
    this.evidenceDeadlineAt=0;
    this.fragments=[];
    this.discussionHistory=null;
    this.audibleWindows=[];
    this.outputWindows=[];
    this.sealedEvidence=sealed;
    return {proof:{...this.evidence},sealed};
  }

  private checkpoint(final:boolean) {
    const scenario=this.scenario;
    const assessment=scenario && speakingAssessment(scenario);
    if (!scenario || !assessment) return null;
    if (this.discussionHistory) return this.discussionHistory.checkpoint(this.evidence,this.fragments,scenario.locale,this.outputWindows,final);
    return speakingCheckpoint(this.evidence,this.fragments,scenario.locale,this.outputWindows,
      assessment==='discussion' ? 'discussion' : 'roleplay',final,scenario.rubricVersion);
  }

  private refreshEvidence() {
    const checkpoint=this.checkpoint(false);
    if (!checkpoint) return Promise.resolve();
    const next=evidenceAtCheckpoint(checkpoint,this.audibleWindows);
    if (!Object.keys(next).some(key=>next[key as keyof typeof next]!==this.evidence[key as keyof typeof next]))
      return Promise.resolve();
    this.evidence=next;
    return this.persistEvidence();
  }

  private allowReviewCaptions(generation:number) {
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room || !this.reviewable(room) || room.control.generation!==generation ||
          room.closedAt===undefined || this.now()>=room.closedAt+120_000) return false;
      room.proof.assisted=true;
      if (room.sealed?.checkpoint.rubricVersion===2) room.sealed.checkpoint.assisted=true;
      await this.state.storage.put('call',room);
      if (!room.syncPending && this.env.DB) await updateClosedEvidence(this.env.DB,room.owner,room.id,keptEvidence(room)).catch(()=>{});
      return true;
    });
  }

  private syncStatus() {
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room?.syncPending || !this.env.DB) return;
      try {
        if (room.control.phase==='closed' && room.control.generation===0) {
          const row=await readCallScope(this.env.DB,room.owner,room.id);
          if (row?.status!=='closed' && row?.transport_trace_id) room.control.phase='uncertain';
        }
        const status=room.control.phase==='closed' && !this.hasUnresolvedTransport(room) ? 'closed' : 'uncertain';
        if (room.expiredClose==='confirmed') {
          const outcome=await finishExpiredSpeakingClose(this.env.DB,room.owner,room.id,this.now());
          if (outcome==='pending') throw new Error('D1 did not confirm the expired speaking close');
          if (outcome==='abandoned') room.expiredClose='abandoned';
        } else if (room.expiredClose) {
          return;
        } else {
          const evidence=status==='closed' && !this.cleanupExhausted(room) ? keptEvidence(room) : null;
          await finishSpeakingControl(this.env.DB,room.owner,room.id,status,evidence);
        }
        room.syncPending=false;
        await this.state.storage.put('call',room);
      } catch {
        // Keep the repair alarm until D1 acknowledges this terminal state.
        if (room.expiredClose==='confirmed') console.warn('Speaking expired close',{reason:'sync_unconfirmed'});
      }
      await this.alarmFor(room);
    });
  }

  private transition(event:Event) {
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room) throw new Error('Missing durable call record');
      if (room.expiredClose) return {room,effects:[],dispatchAllowed:false};
      const next=callControl(room.control,event,this.now());
      const cleanup=new Set(room.cleanup);
      const unresolved=this.unresolvedTransports(room);
      for (const effect of next.effects) if (effect.type==='stop') cleanup.add(effect.providerId);
      if (event.type==='stopped') {
        this.confirmTransportClosed(room,event.providerId);
        cleanup.delete(event.providerId);
      }
      if ((event.type==='created' || event.type==='rejectTransport') && !room.confirmedClosed?.includes(event.providerId))
        unresolved[event.providerId]=event.generation;
      if ((event.type==='created' || event.type==='rejectTransport') &&
          room.finalUsage[String(event.generation)]===undefined)
        room.pendingUsage[event.providerId] ??= {generation:event.generation,until:room.control.deadlineAt+usageGraceMs};
      for (const effect of next.effects) {
        if (effect.type==='stop' && room.pendingUsage[effect.providerId]) {
          const pending=room.pendingUsage[effect.providerId];
          pending.until=Math.min(pending.until,this.now()+usageGraceMs);
        }
      }
      if (next.state.generation!==room.control.generation) {
        const latest=room.control.generation===this.evidenceGeneration ? this.evidence : room.proof;
        room.proof={...emptySpeakingEvidence(),assisted:room.proof.assisted || latest.assisted,
          givenAnswer:room.proof.givenAnswer || latest.givenAnswer};
        delete room.sealed;
      }
      if ((event.type==='end' || event.type==='deadline') && room.control.phase==='active') {
        if (room.sealed?.generation!==room.control.generation) {
          room.proof=room.control.generation===this.evidenceGeneration ? {...this.evidence}
            : {...emptySpeakingEvidence(),assisted:room.proof.assisted,givenAnswer:room.proof.givenAnswer};
          if (this.sealedEvidence?.generation===room.control.generation) room.sealed=this.sealedEvidence;
        }
      }
      const phaseChanged=next.state.phase!==room.control.phase;
      if ((phaseChanged && ['closed','uncertain'].includes(next.state.phase)) ||
          (event.type==='stopped' && next.state.phase==='closed')) room.syncPending=true;
      if (phaseChanged && next.state.phase==='closed') {
        room.closedAt=this.now();
        delete room.sealed;
      }
      const dispatchAllowed=event.type==='dispatch' && room.control.dispatchedGeneration!==event.generation &&
        next.state.dispatchedGeneration===event.generation;
      room.control=next.state;
      room.cleanup=[...cleanup];
      await this.state.storage.put('call',room);
      await this.alarmFor(room);
      return {room,effects:next.effects,dispatchAllowed};
    });
  }

  private async connect(call:StoredCall,offer:string,generation:number,permit?:string) {
    const db=this.env.DB!;
    // Re-read access for this call's own learner: the owner-only pilot admits nobody else.
    const allowed=()=>callScopeAllowed(db,this.env,call,permit,this.now());
    if (!await allowed()) return issue(503,'Cuộc gọi đang tạm tắt.');
    if (call.consent_version!==speakingConsentVersion) return issue(403,'Cần đồng ý với thông báo quyền riêng tư hiện tại.');
    try { await resolveSpeakingNotebook(db,call.learner_id,call.subject_id); }
    catch { return issue(404,'Sổ này chưa có cuộc gọi.'); }
    const step=await this.transition({type:'connect',generation});
    let active=step;
    if (step.effects[0]?.type==='stop') {
      const stopped=await this.stopTransport(step.effects[0].providerId,true);
      if (!stopped) return issue(503,'Đang đóng kết nối cũ. Hãy đợi trước khi gọi lại.');
      active=stopped;
    }
    const create=active.effects.find(effect=>effect.type==='create');
    if (!create) return issue(409,'Lượt gọi đã đổi hoặc đã hết giờ.');
    const remaining=call.deadline_at-this.now();
    if (remaining<=0 || !await allowed()) {
      await this.transition({type:'createFailed',generation:create.generation,uncertain:false});
      await this.syncStatus();
      return issue(409,'Lượt gọi đã hết giờ.');
    }
    this.evidence={...emptySpeakingEvidence(),assisted:active.room.proof.assisted,givenAnswer:active.room.proof.givenAnswer};
    this.transcript.begin(create.generation);
    this.transcriptUntil=0;
    this.evidenceGeneration=create.generation;
    this.evidenceDeadlineAt=call.deadline_at;
    this.fragments=[];
    this.audibleWindows=[];
    this.outputWindows=[];
    const scenario=JSON.parse(call.scenario) as SpeakingScenario;
    this.scenario=scenario;
    this.discussionHistory=scenario.rubricVersion===2 && speakingAssessment(scenario)==='discussion' ? new DiscussionHistory() : null;
    this.sealedEvidence=undefined;
    const traceId='lh-voice-'+call.id+'-'+create.generation;
    let recorded=false;
    try { recorded=await recordSpeakingTransportTrace(db,call.learner_id,call.id,traceId); } catch { /* No outbound call without a trace. */ }
    const provider=await this.providerFor(call);
    const authorized=!!provider && recorded && (await this.transition({type:'dispatch',generation:create.generation})).dispatchAllowed;
    if (!provider || !authorized || !await allowed() || this.now()>=call.deadline_at) {
      await this.transition({type:'createFailed',generation:create.generation,uncertain:false});
      await this.syncStatus();
      return issue(503,'Chưa đặt được kết nối cuộc gọi.');
    }
    let answer:Awaited<ReturnType<LiveProvider['create']>>;
    const createBegan=performance.now();
    try {
      answer=await provider.create(scenario,offer,AbortSignal.timeout(Math.max(1,Math.min(20_000,call.deadline_at-this.now()))),traceId);
    } catch (error) {
      // Record only deterministic error categories/status, never credentials, SDP or transcripts.
      console.warn('Speaking provider setup failed',error instanceof LiveCreateError
        ? {kind:error.kind,status:error.status,uncertain:error.uncertain,providerHandle:!!error.providerId,elapsedMs:Math.round(performance.now()-createBegan)}
        : {kind:'unexpected',elapsedMs:Math.round(performance.now()-createBegan)});
      if (error instanceof LiveCreateError && error.providerId) {
        // A malformed answer can still include a live provider handle.
        await this.transition({type:'rejectTransport',generation:create.generation,providerId:error.providerId});
        await this.stopTransport(error.providerId);
      } else {
        const uncertain=!(error instanceof LiveCreateError) || error.uncertain;
        await this.transition({type:'createFailed',generation:create.generation,uncertain});
        await this.syncStatus();
      }
      return issue(503,providerFailed);
    }
    const result=await this.transition({type:'created',generation:create.generation,providerId:answer.id});
    if (result.effects.some(effect=>effect.type==='stop')) {
      await this.stopTransport(answer.id);
      return issue(409,'Lượt gọi đã hết giờ.');
    }
    const socket=await this.ensureSideband(answer.id,create.generation);
    const controllable=socket && (!call.owner_permit_hash || await confirmLiveSideband(socket,AbortSignal.timeout(2200)));
    const authorizedNow=await allowed();
    const current=await this.room(call);
    if (!controllable || !authorizedNow || (call.owner_permit_hash && this.socketById.get(answer.id)!==socket) || current.control.phase!=='active' || current.control.generation!==create.generation ||
        current.control.providerId!==answer.id || this.now()>=current.control.deadlineAt) {
      console.warn('Speaking call rejected after create',{
        kind:socket ? 'state_changed' : 'sideband_unavailable',phase:current.control.phase,
      });
      const alreadyReplacing=current.control.phase==='replacing' && current.control.providerId===answer.id;
      if (!alreadyReplacing) {
        await this.transition({type:'rejectTransport',generation:create.generation,providerId:answer.id});
        await this.stopTransport(answer.id);
      }
      return issue(503,'Chưa xác nhận được đường điều khiển cuộc gọi.');
    }
    return Response.json({...this.publicState(current),answer:answer.answer,...(scenario.rubricVersion===2 && {rubricVersion:2}),
      fullAudioFeedback:call.profile_audio===FULL_AUDIO_GRANT && fullSpeakingAudioEnabled(this.env,call.learner_id)},{headers:noCache});
  }

  private async ensureSideband(id:string,generation:number) {
    const existing=this.socketById.get(id);
    if (existing) return existing;
    const provider=await this.roomProvider();
    const socket=provider ? await provider.attach(id,AbortSignal.timeout(1800)) : null;
    if (!socket) return null;
    const latest=this.socketById.get(id);
    if (latest) {socket.close();return latest;}
    this.socketById.set(id,socket);
    socket.addEventListener('message',event=>this.liveEvent(id,generation,event.data));
    socket.addEventListener('close',()=>{
      if (this.socketById.get(id)!==socket) return;
      this.socketById.delete(id);
      this.state.waitUntil(this.state.blockConcurrencyWhile(async()=>{
        const room=await this.state.storage.get<RoomState>('call');
        if (room?.pendingUsage[id]) await this.alarmFor(room);
      }));
    });
    socket.accept?.();
    return socket;
  }

  private liveEvent(id:string,generation:number,data:unknown) {
    if (typeof data!=='string') return;
    if (data.includes('audio.delta') || data.includes('audio.append')) {
      if (this.evidenceGeneration===generation && this.now()<this.evidenceDeadlineAt) {
        const offsets=reflectedAudioWindow(data);
        if (offsets) this.outputWindows=addAudioWindow(this.outputWindows,offsets,this.discussionHistory ? 0 : 80);
      }
      return;
    }
    if (data.length>16_384) return;
    const fragment=readCaption(data);
    // The transcript takes every delta of this session, including the last words arriving just after Hang Up.
    if (fragment && this.evidenceGeneration===generation) this.transcript.add(generation,fragment,this.now());
    if (fragment && this.evidenceGeneration===generation && this.now()<this.evidenceDeadlineAt) {
      this.fragments=this.discussionHistory && this.scenario
        ? this.discussionHistory.append(this.fragments,fragment,this.scenario.locale,this.outputWindows,this.audibleWindows)
        : captionFragments(this.fragments,fragment);
      const firstObserved=!this.evidence.observed;
      this.evidence.observed=true;
      this.state.waitUntil(firstObserved ? this.persistEvidence().then(()=>this.refreshEvidence()) : this.refreshEvidence());
      return;
    }
    try {
      const event=JSON.parse(data);
      if (event.type==='session.started' && this.evidenceGeneration===generation && this.now()<this.evidenceDeadlineAt) {
        this.evidence.observed=true;
        this.state.waitUntil(this.persistEvidence());
      }
      if (event.type==='session.closed' && event.session?.id===id) {
        const seconds=Number.isFinite(event.usage?.seconds) && event.usage.seconds>=0 ? Number(event.usage.seconds) : null;
        this.state.waitUntil(this.state.blockConcurrencyWhile(async()=>{
          const room=await this.state.storage.get<RoomState>('call');
          if (!room) return false;
          const current=room.control.providerId===id;
          const knownGeneration=this.unresolvedTransports(room)[id] ?? room.pendingUsage[id]?.generation ??
            (current ? room.control.generation : undefined);
          if (knownGeneration!==generation) return false;
          if (room.expiredClose)
            return await this.recordExpiredClosure(room,id) && {syncNow:true};
          // An explicit WebRTC close request already owns its D1 acknowledgement.
          // An unsolicited closure or a terminal failure is reconciled here.
          const syncNow=room.control.phase==='active' || room.control.phase==='uncertain' || room.control.phase==='closed';
          const replacing=current && room.control.phase==='replacing';
          this.confirmTransportClosed(room,id);
          if (!replacing) room.cleanup=room.cleanup.filter(handle=>handle!==id);
          if (seconds!==null && room.finalUsage[String(generation)]===undefined)
            room.finalUsage[String(generation)]=seconds;
          delete room.pendingUsage[id];
          if (current && !replacing) {
            const evidence=this.finalizeEvidence(generation);
            if (evidence) {
              room.proof=evidence.proof;
              if (evidence.sealed) room.sealed=evidence.sealed;
            }
            room.control=callControl(room.control,{type:'stopped',providerId:id},this.now()).state;
            room.closedAt ??= this.now();
            room.syncPending=true;
          } else if (room.control.phase==='closed') room.syncPending=true;
          await this.state.storage.put('call',room);
          await this.alarmFor(room);
          return {syncNow};
        }).then(async checked=>{
          if (!checked) return;
          const socket=this.socketById.get(id);
          this.socketById.delete(id);
          socket?.close();
          if (checked.syncNow) await this.syncStatus();
        }));
      }
    } catch { /* Event may be incomplete. Never log provider payloads. */ }
  }

  private async recoverUsage(room:RoomState) {
    for (const [id,pending] of Object.entries(room.pendingUsage)) {
      if (pending.until<=this.now()) {
        this.socketById.get(id)?.close();
        await this.state.blockConcurrencyWhile(async()=>{
          const latest=await this.state.storage.get<RoomState>('call');
          if (!latest?.pendingUsage[id] || latest.expiredClose || this.cleanupExhausted(latest) ||
              latest.pendingUsage[id].until>this.now()) return;
          // Ending usage collection cannot acknowledge closure.
          this.unresolvedTransports(latest);
          delete latest.pendingUsage[id];
          await this.state.storage.put('call',latest);
          await this.alarmFor(latest);
        });
      } else {
        await this.ensureSideband(id,pending.generation);
      }
    }
  }

  private async stopTransport(id:string,canCreate=false) {
    const before=await this.state.storage.get<RoomState>('call');
    if (before && (before.expiredClose || (this.cleanupExhausted(before) && !before.confirmedClosed?.includes(id)))) return null;
    const provider=await this.roomProvider();
    if (!provider) return null;
    const pending=before?.pendingUsage[id];
    let confirmed=before?.confirmedClosed?.includes(id) ?? false;
    if (!confirmed) {
      const generation=pending?.generation ?? (before?.control.providerId===id ? before.control.generation : undefined);
      const socket=this.socketById.get(id) ?? (generation===undefined ? null : await this.ensureSideband(id,generation));
      const afterAttach=await this.state.storage.get<RoomState>('call');
      if (afterAttach?.expiredClose) return null;
      confirmed=afterAttach?.confirmedClosed?.includes(id) ?? false;
      if (!confirmed) confirmed=await provider.hangup(id,AbortSignal.timeout(2500),socket);
      if (!confirmed) confirmed=(await this.state.storage.get<RoomState>('call'))?.confirmedClosed?.includes(id) ?? false;
    }
    if (!confirmed) return null;
    const stoppedState=await this.transition({type:'stopped',providerId:id});
    const replacement=stoppedState.effects.find(effect=>effect.type==='create');
    const state=!canCreate && replacement
      ? await this.transition({type:'createFailed',generation:replacement.generation,uncertain:false}) : stoppedState;
    if (state.room.syncPending) await this.syncStatus();
    return state;
  }

  private async end(reason:'end'|'deadline',stopImmediately=true) {
    this.finalizeEvidence(this.evidenceGeneration);
    const transition=await this.transition({type:reason});
    if (stopImmediately)
      for (const effect of transition.effects) if (effect.type==='stop') await this.stopTransport(effect.providerId);
    if (transition.room.syncPending) await this.syncStatus();
  }

  async alarm() {
    const room=await this.state.storage.get<RoomState>('call');
    if (!room || !this.env.DB) return;
    if (room.syncPending) await this.syncStatus();
    if (room.expiredClose) return;
    const call=await readCall(this.env.DB,room.owner,room.id);
    if (call && ['reserved','connecting','active','replacing'].includes(room.control.phase)
        && !await callScopeAllowed(this.env.DB,this.env,call,call.owner_permit_hash,this.now()))
      await this.end('end',false);
    if (this.now()>=room.control.deadlineAt && !['closed','uncertain'].includes(room.control.phase))
      await this.end('deadline',false);
    const pending=await this.state.storage.get<RoomState>('call');
    if (!pending || pending.expiredClose) return;
    if (!this.cleanupExhausted(pending)) {
      await Promise.all(pending.tries<maxCleanupTries
        ? [this.recoverUsage(pending),...pending.cleanup.map(id=>this.stopTransport(id))]
        : [this.recoverUsage(pending)]);
    }
    await this.state.blockConcurrencyWhile(async()=>{
      const latest=await this.state.storage.get<RoomState>('call');
      if (!latest || latest.expiredClose) return;
      if (latest.closedAt!==undefined && !latest.proofExpired && this.now()>=latest.closedAt+proofRetentionMs) {
        latest.proof=emptySpeakingEvidence();
        latest.proofExpired=true;
        await this.state.storage.put('call',latest);
      }
      if (!latest.cleanup.length || latest.tries>=maxCleanupTries) {await this.alarmFor(latest);return;}
      latest.tries++;
      if (latest.tries>=maxCleanupTries) {
        console.warn('Speaking cleanup unconfirmed',{reason:'cleanup_exhausted'});
        if (latest.control.phase!=='closed') latest.control.phase='uncertain';
        latest.syncPending=true;
      }
      await this.state.storage.put('call',latest);
      await this.alarmFor(latest);
    });
    await this.syncStatus();
  }
}
