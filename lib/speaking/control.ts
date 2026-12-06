export const speakingDeadlineMs = 300_000;
export const maxSpeakingConnections = 2;

export type CallControl = {
  phase:'reserved'|'connecting'|'active'|'replacing'|'closing'|'uncertain'|'closed';
  startedAt:number;
  deadlineAt:number;
  generation:number;
  providerId:string|null;
  dispatchedGeneration?:number;
};

type Event =
  | {type:'connect'|'dispatch';generation:number}
  | {type:'created';generation:number;providerId:string}
  | {type:'createFailed';generation:number;uncertain:boolean}
  | {type:'stopped';providerId:string}
  | {type:'deadline'|'end'}
  | {type:'rejectTransport';generation:number;providerId:string};

type Effect = {type:'create';generation:number}|{type:'stop';providerId:string};

export function newCallControl(startedAt:number):CallControl {
  return {phase:'reserved',startedAt,deadlineAt:startedAt+speakingDeadlineMs,generation:0,providerId:null};
}

export function callControl(state:CallControl,event:Event,now:number) {
  const decision = (next:CallControl=state,effects:Effect[]=[]) => ({state:next,effects});
  const stop = (providerId:string):Effect => ({type:'stop',providerId});
  const create = (generation:number):Effect => ({type:'create',generation});
  if (event.type==='dispatch') {
    if (event.generation!==state.generation || state.phase!=='connecting' || now>=state.deadlineAt ||
        state.dispatchedGeneration===event.generation) return decision();
    return decision({...state,dispatchedGeneration:event.generation});
  }
  if (event.type==='rejectTransport') {
    const ownsTransport=event.generation===state.generation &&
      (state.providerId===event.providerId || (!state.providerId && ['connecting','closing','uncertain'].includes(state.phase)));
    return decision(ownsTransport ? {...state,phase:'closing',providerId:event.providerId} : state,[stop(event.providerId)]);
  }
  if (event.type==='created') {
    if (event.generation===state.generation && state.phase==='connecting' && now<state.deadlineAt)
      return decision({...state,phase:'active',providerId:event.providerId});
    if (state.providerId===event.providerId && state.phase==='active') return decision();
    const sameGeneration = event.generation===state.generation && !state.providerId;
    return decision(sameGeneration ? {...state,phase:'closing',providerId:event.providerId} : state,[stop(event.providerId)]);
  }
  if (event.type==='createFailed') {
    if (event.generation!==state.generation || !['connecting','closing','uncertain'].includes(state.phase) || state.providerId) return decision();
    return decision({...state,phase:event.uncertain ? 'uncertain' : 'closed'});
  }
  if (event.type==='stopped') {
    if (state.providerId!==event.providerId) return decision();
    if (state.phase==='replacing' && now<state.deadlineAt)
      return decision({...state,phase:'connecting',providerId:null},[create(state.generation)]);
    return decision({...state,phase:'closed',providerId:null});
  }
  if (event.type==='deadline' || event.type==='end') {
    if (event.type==='deadline' && now<state.deadlineAt) return decision();
    if (state.providerId) return decision({...state,phase:'closing'},[stop(state.providerId)]);
    if (['connecting','closing'].includes(state.phase) && state.dispatchedGeneration!==state.generation)
      return decision({...state,phase:'closed'});
    if (event.type==='deadline' && ['connecting','closing'].includes(state.phase)) return decision({...state,phase:'uncertain'});
    if (state.phase==='connecting') return decision({...state,phase:'closing'});
    if (state.phase==='reserved') return decision({...state,phase:'closed'});
    return decision();
  }
  if (event.type==='connect' && event.generation===state.generation && now<state.deadlineAt &&
      state.generation<maxSpeakingConnections && (state.phase==='reserved' || state.phase==='active')) {
    const generation = state.generation+1;
    return state.providerId
      ? decision({...state,phase:'replacing',generation},[stop(state.providerId)])
      : decision({...state,phase:'connecting',generation},[create(generation)]);
  }
  return decision();
}
