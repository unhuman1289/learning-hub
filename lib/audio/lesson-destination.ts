import {z} from 'zod';
import type { PlanContext,PlanResult } from '../contracts/ai-common.ts';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const audioTarget=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('subject'),subjectId:id,slot:z.enum(['primary','review'])}).strict(),
  z.object({kind:z.literal('request'),requestId:id}).strict(),
  z.object({kind:z.literal('language'),skill:z.literal('listen')}).strict(),
]);
export type AudioTarget=z.infer<typeof audioTarget>;

export function allowedAudioTarget(context:PlanContext,target:AudioTarget) {
  if(!context.audioLessonKeys||context.goalAssignment||!context.tts)return false;
  if(target.kind==='language')return !!context.languagePlan?.listeningLocale;
  if(context.languagePlan)return false;
  if(target.kind==='subject')return context.subjects.some(s=>s.subjectId===target.subjectId);
  return context.explorations.some(request=>request.requestId===target.requestId);
}

export function planAudioPackages(result:PlanResult){
  return [
    ...result.subjects.flatMap((entry,index)=>(['primaryLesson','reviewSet'] as const).map(field=>({
      lesson:entry[field],subjectId:entry.subjectId,path:`/subjects/${index}/${field}`,skill:undefined,
      target:{kind:'subject',subjectId:entry.subjectId,slot:field==='primaryLesson'?'primary':'review'} satisfies AudioTarget,
    }))),
    ...result.explorations.map((entry,index)=>({
      lesson:entry.lesson,subjectId:entry.subjectId,path:`/explorations/${index}/lesson`,skill:undefined,
      target:{kind:'request',requestId:entry.requestId} satisfies AudioTarget,
    })),
    ...(result.languagePlan?.assignments??[]).flatMap((entry,index)=>entry.type==='reader'?[{
      lesson:entry.lesson,subjectId:result.languagePlan!.subjectId,path:`/languagePlan/assignments/${index}/lesson`,
      skill:entry.skill,target:{kind:'language',skill:entry.skill},
    } as const]:[]),
  ];
}
