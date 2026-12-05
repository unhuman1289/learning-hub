import { callControl, newCallControl, type CallControl } from '../lib/speaking/control.ts';
import { speakingCallId, type SpeakingScenario } from '../lib/speaking/contracts.ts';
import { captionFragments, emptySpeakingEvidence, markSpeakingEvidence, readCaption } from '../lib/speaking/evidence.ts';
import { LiveCreateError, liveProvider, type LiveProvider } from '../lib/speaking/live.ts';
import { finishSpeakingControl, readCall, resolveSpeakingNotebook, speakingQuota, type StoredCall } from '../lib/speaking/store.ts';

type Event=Parameters<typeof callControl>[1];
type RoomState={owner:string;id:string;control:CallControl;cleanup:string[];tries:number;
  finalUsage:Record<string,number>};
type RequestBody={learner:string;id:string;action:'connect'|'reconnect'|'end'|'status'|'captions'|'playback'|'evidence';
  generation?:number;offer?:string};

const noCache={'Cache-Control':'private, no-store'};
const issue=(status:number,error:string)=>Response.json({error},{status,headers:noCache});
const maxCleanupTries=6;

/** One room owns the connection generation and alarm for one admitted D1 call. */
export class SpeakingCallRoom {
  private readonly state:DurableObjectState;
  private readonly env:Cloudflare.Env;
  private readonly socketById=new Map<string,WebSocket>();
  private fragments: Parameters<typeof captionFragments>[0] = [];
  private evidence=emptySpeakingEvidence();
  private evidenceGeneration=0;
  private evidenceDeadlineAt=0;
  private readonly providerFactory:(key:string)=>LiveProvider;
  private readonly now:()=>number;

  constructor(state:DurableObjectState,env:Cloudflare.Env,
    providerFactory=liveProvider,now=()=>Date.now()) {
    this.state=state;
    this.env=env;
    this.providerFactory=providerFactory;
    this.now=now;
  }

  private get provider() {
    return this.providerFactory(this.env.OPENAI_API_KEY ?? '');
  }

  async fetch(request:Request) {
    const body=await request.json() as RequestBody;
    const db=this.env.DB;
    if (!db || !speakingCallId.test(body.id)) return issue(404,'Không tìm thấy cuộc gọi.');
    const call=await readCall(db,body.learner,body.id);
    if (!call) return issue(404,'Không tìm thấy cuộc gọi.');
    const room=await this.room(call);
    if (room.owner!==body.learner || room.id!==body.id) return issue(404,'Không tìm thấy cuộc gọi.');
    const at=this.now();
    if (at>=room.control.deadlineAt && !['closed','uncertain'].includes(room.control.phase))
      await this.end(call,'deadline');
    switch (body.action) {
      case 'connect':
      case 'reconnect':
        return body.offer && body.generation!==undefined ? this.connect(call,body.offer,body.generation) : issue(400,'Thiếu kết nối âm thanh.');
      case 'end':
        await this.end(call,'end');
        return Response.json(this.publicState(await this.room(call)),{headers:noCache});
      case 'captions':
      case 'playback': {
        const current=await this.room(call);
        if (current.control.phase!=='active' || current.control.generation!==body.generation ||
            this.evidenceGeneration!==body.generation || this.now()>=current.control.deadlineAt) return issue(409,'Lượt gọi đã thay đổi.');
        if (body.action==='captions') {
          if (!this.evidence.replied) this.evidence.assisted=true;
        } else this.evidence.playback=true;
        return Response.json({accepted:true},{headers:noCache});
      }
      case 'evidence':
        return Response.json({status:(await this.room(call)).control.phase,evidence:this.evidence},{headers:noCache});
      case 'status':
        return Response.json(this.publicState(await this.room(call)),{headers:noCache});
      default:
        return issue(400,'Thao tác gọi chưa được hỗ trợ.');
    }
  }

  private publicState(room:RoomState) {
    const {phase,generation,deadlineAt,startedAt}=room.control;
    return {id:room.id,phase,generation,deadlineAt,startedAt,serverNow:this.now(),
      usageSeconds:Object.values(room.finalUsage).reduce((sum,value)=>sum+value,0),
      usageConfirmed:Object.keys(room.finalUsage).length===generation && generation>0};
  }

  private room(call:StoredCall) {
    return this.state.blockConcurrencyWhile(async()=>{
      const saved=await this.state.storage.get<RoomState>('call');
      if (saved) return saved;
      const room:RoomState={owner:call.learner_id,id:call.id,control:newCallControl(call.started_at),cleanup:[],tries:0,
        finalUsage:{}};
      if (call.status!=='open') room.control.phase=call.status==='closed' ? 'closed' : 'uncertain';
      await this.state.storage.put('call',room);
      if (room.control.phase==='reserved') await this.state.storage.setAlarm(room.control.deadlineAt);
      return room;
    });
  }

  private transition(event:Event) {
    return this.state.blockConcurrencyWhile(async()=>{
      const room=await this.state.storage.get<RoomState>('call');
      if (!room) throw new Error('Missing durable call record');
      const next=callControl(room.control,event,this.now());
      const cleanup=new Set(room.cleanup);
      for (const effect of next.effects) if (effect.type==='stop') cleanup.add(effect.providerId);
      if (event.type==='stopped') cleanup.delete(event.providerId);
      room.control=next.state;
      room.cleanup=[...cleanup];
      await this.state.storage.put('call',room);
      // Re-arm persisted state before the returned effects can make an outbound request.
      if (room.cleanup.length) await this.state.storage.setAlarm(Math.min(
        room.control.deadlineAt>this.now() ? room.control.deadlineAt : Infinity,this.now()+2500));
      else if ((['reserved','connecting','active','replacing'].includes(room.control.phase) ||
               (room.control.phase==='closing' && !room.control.providerId)))
        await this.state.storage.setAlarm(room.control.deadlineAt);
      else await this.state.storage.deleteAlarm();
      return {room,effects:next.effects};
    });
  }

  private async connect(call:StoredCall,offer:string,generation:number) {
    const db=this.env.DB!;
    if (!speakingQuota(this.env)) return issue(503,'Cuộc gọi đang tạm tắt.');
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
    if (remaining<=0 || !speakingQuota(this.env)) {
      await this.transition({type:'createFailed',generation:create.generation,uncertain:false});
      await finishSpeakingControl(db,call.learner_id,call.id,'closed');
      return issue(409,'Lượt gọi đã hết giờ.');
    }
    this.evidence=emptySpeakingEvidence();
    this.evidenceGeneration=create.generation;
    this.evidenceDeadlineAt=call.deadline_at;
    this.fragments=[];
    const scenario=JSON.parse(call.scenario) as SpeakingScenario;
    let answer:Awaited<ReturnType<LiveProvider['create']>>;
    try {
      answer=await this.provider.create(scenario,offer,AbortSignal.timeout(Math.max(1,Math.min(8000,remaining))));
    } catch (error) {
      if (error instanceof LiveCreateError && error.providerId) {
        // A malformed answer can still include a live provider handle.
        await this.transition({type:'rejectTransport',generation:create.generation,providerId:error.providerId});
        await this.stopTransport(error.providerId);
      } else {
        const uncertain=!(error instanceof LiveCreateError) || error.uncertain;
        const {room}=await this.transition({type:'createFailed',generation:create.generation,uncertain});
        if (room.control.phase==='closed' || room.control.phase==='uncertain')
          await finishSpeakingControl(db,call.learner_id,call.id,room.control.phase);
      }
      return issue(503,'Chưa kết nối được cuộc gọi.');
    }
    const result=await this.transition({type:'created',generation:create.generation,providerId:answer.id});
    if (result.effects.some(effect=>effect.type==='stop')) {
      await this.stopTransport(answer.id);
      return issue(409,'Lượt gọi đã hết giờ.');
    }
    const socket=await this.provider.attach(answer.id,AbortSignal.timeout(2500));
    const current=await this.room(call);
    if (!socket || current.control.phase!=='active' || current.control.generation!==create.generation ||
        current.control.providerId!==answer.id || this.now()>=current.control.deadlineAt) {
      socket?.close();
      const alreadyReplacing=current.control.phase==='replacing' && current.control.providerId===answer.id;
      if (!alreadyReplacing) {
        await this.transition({type:'rejectTransport',generation:create.generation,providerId:answer.id});
        await this.stopTransport(answer.id);
      }
      return issue(503,'Chưa xác nhận được đường điều khiển cuộc gọi.');
    }
    this.socketById.set(answer.id,socket);
    socket.addEventListener('message',event=>this.liveEvent(answer.id,create.generation,scenario,event.data));
    socket.addEventListener('close',()=>{ this.socketById.delete(answer.id); });
    return Response.json({...this.publicState(current),answer:answer.answer},{headers:noCache});
  }

  private liveEvent(id:string,generation:number,scenario:SpeakingScenario,data:unknown) {
    if (typeof data!=='string' || data.length>16_384 || data.includes('audio.delta') || data.includes('audio.append')) return;
    const fragment=readCaption(data);
    if (fragment && this.evidenceGeneration===generation && this.now()<this.evidenceDeadlineAt) {
      this.fragments=captionFragments(this.fragments,fragment);
      this.evidence=markSpeakingEvidence(this.evidence,this.fragments,scenario.locale);
      return;
    }
    try {
      const event=JSON.parse(data);
      if (event.type==='session.started' && this.evidenceGeneration===generation && this.now()<this.evidenceDeadlineAt) this.evidence.observed=true;
      if (event.type==='session.closed' && Number.isFinite(event.usage?.seconds) && event.usage.seconds>=0) {
        const seconds=Number(event.usage.seconds);
        void this.state.blockConcurrencyWhile(async()=>{
          const room=await this.state.storage.get<RoomState>('call');
          if (!room) return;
          room.finalUsage[String(generation)]=seconds;
          await this.state.storage.put('call',room);
        });
        this.socketById.get(id)?.close();
        if (this.evidenceGeneration===generation) this.fragments=[];
      }
    } catch { /* Event may be incomplete. Never log provider payloads. */ }
  }

  private async stopTransport(id:string,canCreate=false) {
    if (!this.env.OPENAI_API_KEY) return null;
    const socket=this.socketById.get(id);
    try { socket?.send(JSON.stringify({type:'session.close'})); }
    catch { /* The HTTP hangup can still close the media leg. */ }
    const stopped=await this.provider.hangup(id,AbortSignal.timeout(2000));
    if (!stopped) return null;
    if (socket && this.socketById.has(id)) {
      this.state.waitUntil(new Promise<void>(resolve=>{
        const timer=setTimeout(()=>{ try { socket.close(); } finally { resolve(); } },4000);
        socket.addEventListener('close',()=>{clearTimeout(timer);resolve();},{once:true});
      }));
    }
    const stoppedState=await this.transition({type:'stopped',providerId:id});
    const replacement=stoppedState.effects.find(effect=>effect.type==='create');
    const state=!canCreate && replacement
      ? await this.transition({type:'createFailed',generation:replacement.generation,uncertain:false}) : stoppedState;
    if (state.room.control.phase==='closed' && this.env.DB)
      await finishSpeakingControl(this.env.DB,state.room.owner,state.room.id,'closed');
    return state;
  }

  private async end(call:StoredCall,reason:'end'|'deadline',stopImmediately=true) {
    const transition=await this.transition({type:reason});
    this.evidenceDeadlineAt=0;
    this.fragments=[];
    if (stopImmediately)
      for (const effect of transition.effects) if (effect.type==='stop') await this.stopTransport(effect.providerId);
    const {phase}=transition.room.control;
    if ((phase==='closed' || phase==='uncertain') && this.env.DB)
      await finishSpeakingControl(this.env.DB,call.learner_id,call.id,phase);
  }

  async alarm() {
    const room=await this.state.storage.get<RoomState>('call');
    if (!room || !this.env.DB) return;
    if (this.now()>=room.control.deadlineAt) {
      const call=await readCall(this.env.DB,room.owner,room.id);
      if (call) await this.end(call,'deadline',false);
    }
    const pending=await this.state.storage.get<RoomState>('call');
    if (!pending?.cleanup.length) return;
    for (const id of pending.cleanup) await this.stopTransport(id);
    await this.state.blockConcurrencyWhile(async()=>{
      const latest=await this.state.storage.get<RoomState>('call');
      if (!latest || !latest.cleanup.length) return;
      latest.tries++;
      await this.state.storage.put('call',latest);
      if (latest.tries<maxCleanupTries) await this.state.storage.setAlarm(this.now()+2500);
      else {
        await this.state.storage.deleteAlarm();
        await finishSpeakingControl(this.env.DB!,latest.owner,latest.id,'uncertain');
      }
    });
  }
}
