import { z } from 'zod/v4';
import { speakingScenario } from '../contracts/language-plan.ts';

export type SpeakingScenario = z.infer<typeof speakingScenario>;
export type SpeakingLocale = SpeakingScenario['locale'];
export const speakingUnavailable = 'Cuộc gọi đang tạm tắt';
export const speakingConsentVersion = 2;
export const speakingCallId = /^sp_[a-f0-9]{20}$/;

const offer = z.string().min(20).max(16_384).refine(value =>
  value.startsWith('v=0') && /(?:^|\r?\n)m=audio /.test(value) && !/(?:^|\r?\n)m=video /.test(value));

export const startSpeakingInput = z.strictObject({
  requestId:z.uuid(),
  subjectId:z.string().regex(/^sub_[a-f0-9]{20}$/),
  assignmentId:z.string().regex(/^la_[a-f0-9]{20}$/).nullable(),
  consentVersion:z.literal(speakingConsentVersion),
  // Required on the owner-only pilot path: separate, explicit mic and standard-retention consent for this start.
  ownerConsent:z.strictObject({microphone:z.literal(true),retention:z.literal('openai-standard-30d')}).optional(),
  offer,
});
export type StartSpeakingInput = z.infer<typeof startSpeakingInput>;

const playbackRange={
  generation:z.number().int().min(1).max(2),fromMs:z.number().int().min(0).max(300_000),toMs:z.number().int().min(0).max(300_000),
};

export const speakingAction = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('reconnect'),generation:z.number().int().min(1).max(2),offer}),
  z.strictObject({action:z.literal('end'),playback:z.array(z.strictObject(playbackRange)).max(8).optional()}),
  z.strictObject({action:z.literal('captions'),generation:z.number().int().min(1).max(2)}),
  z.strictObject({action:z.literal('playback'),...playbackRange}),
  z.strictObject({action:z.literal('result'),completeAssignment:z.boolean(),answer:z.enum(['thu-5-1030','thu-5-1130','thu-6-1030']).nullable()}),
]);

export const speakingFeedbackLevel = z.enum(['independent','assisted','insufficient']);
export type SpeakingFeedbackLevel = z.infer<typeof speakingFeedbackLevel>;

export function localeForSpeaking(tag:string):SpeakingLocale|null {
  try {
    const language=new Intl.Locale(tag).language;
    return language==='de' ? 'de-DE' : language==='zh' ? 'zh-CN' : null;
  } catch { return null; }
}

const situations={
  library:{place:'thư viện',partner:'Nhân viên thư viện'},
  community:{place:'trung tâm cộng đồng',partner:'Nhân viên trung tâm'},
} as const;

export function practiceTopic(locale:SpeakingLocale,setting:keyof typeof situations='library'):SpeakingScenario {
  const {place,partner}=situations[setting];
  return {
    locale,assessmentVersion:1,title:'Đổi giờ hẹn ở '+place,situation:'Bạn cần chuyển cuộc hẹn ở '+place+' sang một giờ khác.',
    learnerRole:'Người đặt hẹn',partnerRole:partner,goal:'Đề nghị đổi giờ và xác nhận lại lịch đã nghe.',
    criteria:['Nêu yêu cầu đổi giờ','Xác nhận đúng ngày và giờ mới'],maxSeconds:300,
  };
}

export function assessesRescheduling(scenario:SpeakingScenario) {
  return scenario.assessmentVersion===1 && (Object.keys(situations) as (keyof typeof situations)[]).some(setting=>{
    const checked=practiceTopic(scenario.locale,setting);
    return checked.title===scenario.title && checked.situation===scenario.situation &&
      checked.learnerRole===scenario.learnerRole && checked.partnerRole===scenario.partnerRole &&
      checked.goal===scenario.goal && checked.criteria.length===scenario.criteria.length &&
      checked.criteria.every((criterion,index)=>criterion===scenario.criteria[index]) && checked.maxSeconds===scenario.maxSeconds;
  });
}
