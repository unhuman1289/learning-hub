import { AUDIO_HASH, audioVariantInput } from './hash.mjs';

export const LESSON_AUDIO_ID=/^les_[a-f0-9]{20}$/;
const slotKey=/^[A-Za-z0-9_-]{1,128}$/;
const formats=Object.freeze({'audio/wav':'wav','audio/aac':'aac','audio/mp4':'m4a'});

async function digest(input){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input))),
    byte=>byte.toString(16).padStart(2,'0')).join('');
}

/** The server must supply an admitted destination, not a model ID or array index. */
export async function plannedAudioLessonId(jobId,target){
  if(typeof jobId!=='string'||!slotKey.test(jobId)||!target)throw Error('invalid lesson audio scope');
  if(target.kind==='language'&&['listen','read','write'].includes(target.skill))
    return 'les_'+(await digest(jobId+':'+target.skill)).slice(0,20);
  if(target.kind==='subject'&&slotKey.test(target.subjectId??'')&&['primary','review'].includes(target.slot))
    return 'les_'+(await digest(JSON.stringify(['lesson-audio-v1',jobId,target.kind,target.subjectId,target.slot]))).slice(0,20);
  if(target.kind==='request'&&slotKey.test(target.requestId??''))
    return 'les_'+(await digest(JSON.stringify(['lesson-audio-v1',jobId,target.kind,target.requestId]))).slice(0,20);
  throw Error('invalid lesson audio scope');
}

export function lessonAudioVariantInput(lessonId,audio,pair,variant){
  if(!LESSON_AUDIO_ID.test(lessonId)||!['f','m'].includes(variant))throw Error('invalid lesson audio scope');
  const {input,voices}=audioVariantInput(audio,pair,variant);
  return {input:JSON.stringify(['lesson-audio-v1',lessonId,input]),voices};
}

export async function lessonAudioVariant(lessonId,audio,pair,variant){
  const {input,voices}=lessonAudioVariantInput(lessonId,audio,pair,variant);
  return {hash:await digest(input),voices};
}

export function audioObjectKey(hash,mime,lessonId){
  if(!AUDIO_HASH.test(hash)||!Object.hasOwn(formats,mime))throw Error('invalid audio key');
  if(lessonId!==undefined&&!LESSON_AUDIO_ID.test(lessonId))throw Error('invalid audio scope');
  return `audio/${lessonId===undefined?'':lessonId+'/'}${hash}.${formats[mime]}`;
}

/** Keep all existing untouched pointers; only the new scoped path opts in to
 * exact matching. Don't interpret a corrupt new path as legacy. */
export function matchesScopedAudioObject(hash,key,lessonId){
  if(typeof key!=='string')return false;
  if(!key.startsWith('audio/les_'))return true;
  return AUDIO_HASH.test(hash)&&LESSON_AUDIO_ID.test(lessonId)&&
    Object.keys(formats).some(mime=>audioObjectKey(hash,mime,lessonId)===key);
}
