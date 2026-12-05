import { z } from 'zod/v4';
import { speakingScenario } from '../contracts/language-plan.ts';

export type SpeakingScenario = z.infer<typeof speakingScenario>;
export type SpeakingLocale = SpeakingScenario['locale'];
export const speakingConsentVersion = 1;
export const speakingCallId = /^sp_[a-f0-9]{20}$/;

const offer = z.string().min(20).max(16_384).refine(value =>
  value.startsWith('v=0') && /(?:^|\r?\n)m=audio /.test(value) && !/(?:^|\r?\n)m=video /.test(value));

export const startSpeakingInput = z.strictObject({
  requestId:z.uuid(),
  subjectId:z.string().regex(/^sub_[a-f0-9]{20}$/),
  assignmentId:z.string().regex(/^la_[a-f0-9]{20}$/).nullable(),
  consentVersion:z.literal(speakingConsentVersion),
  offer,
});
export type StartSpeakingInput = z.infer<typeof startSpeakingInput>;

export const speakingAction = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('reconnect'),generation:z.number().int().min(1).max(2),offer}),
  z.strictObject({action:z.literal('end')}),
  z.strictObject({action:z.literal('captions'),generation:z.number().int().min(1).max(2)}),
  z.strictObject({action:z.literal('playback'),generation:z.number().int().min(1).max(2)}),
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

export function practiceTopic(locale:SpeakingLocale):SpeakingScenario {
  return {
    locale,title:'Đổi giờ hẹn ở thư viện',situation:'Bạn cần chuyển cuộc hẹn ở thư viện sang một giờ khác.',
    learnerRole:'Người đặt hẹn',partnerRole:'Nhân viên thư viện',goal:'Đề nghị đổi giờ và xác nhận lại lịch đã nghe.',
    criteria:['Nêu yêu cầu đổi giờ','Xác nhận đúng ngày và giờ mới'],maxSeconds:300,
  };
}
