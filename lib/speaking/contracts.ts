import { z } from 'zod/v4';
import { speakingScenario } from '../contracts/language-plan.ts';

export type SpeakingScenario = z.infer<typeof speakingScenario>;
export type SpeakingLocale = SpeakingScenario['locale'];
export const speakingUnavailable = 'Cuộc gọi đang tạm tắt';
/** Calls this learner started today (each started call counts, also one that then failed to connect) and today's cap. */
export type SpeakingDay = {used:number;limit:number};
export type SpeakingBlock = {reason:'off'|'pending'|'quota'|'completed'|'deferred'} & Partial<SpeakingDay>;

/** Learner-facing reason a new call cannot start. Only "off" means the call itself is switched off. */
export function speakingBlockMessage(block:SpeakingBlock|null|undefined) {
  switch (block?.reason) {
    case 'quota': return block.limit
      ? `Hôm nay đã dùng ${block.used ?? block.limit}/${block.limit} lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin.`
      : 'Hôm nay đã hết lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin.';
    case 'pending': return 'Cuộc gọi trước chưa đóng xong. Đợi vài giây rồi bấm Bắt đầu gọi lại.';
    case 'completed': return 'Bài Nói này đã hoàn thành.';
    case 'deferred': return 'Hãy đưa bước tùy chọn trở lại trước khi mở cuộc gọi.';
    default: return speakingUnavailable + '.';
  }
}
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

export const speakingModeOf = (scenario:Pick<SpeakingScenario,'mode'>) => scenario.mode ?? 'roleplay';

/** Server-defined everyday topics for the discussion mode. Roles, criteria and length are fixed by the server. */
const discussionTopics={
  weekend:{title:'Trò chuyện: cuối tuần của bạn',situation:'Bạn trò chuyện với một người quen về việc bạn đã làm cuối tuần trước và dự định cho cuối tuần tới.'},
  study:{title:'Trò chuyện: việc học ngôn ngữ',situation:'Bạn trò chuyện với một người quen về cách bạn học ngôn ngữ này trong tuần và điều bạn muốn luyện thêm.'},
} as const;
export type DiscussionTopic = keyof typeof discussionTopics;
const discussionFrame={
  learnerRole:'Người học',partnerRole:'Người quen',goal:'Trả lời câu hỏi bằng câu đầy đủ, kể thêm một chi tiết và giữ ít nhất ba lượt trao đổi.',
  criteria:['Trả lời sau khi nghe câu hỏi','Giữ ít nhất ba lượt trao đổi'],maxSeconds:300,
} as const;

export function discussionTopic(locale:SpeakingLocale,topic:DiscussionTopic='weekend'):SpeakingScenario {
  return {locale,mode:'discussion',assessmentVersion:1,...discussionTopics[topic],...discussionFrame,criteria:[...discussionFrame.criteria]};
}

/**
 * A planner-proposed discussion keeps only its topic words (title, situation, goal); the server sets the roles,
 * criteria, length and assessment, so the participation check means the same thing for every topic.
 */
export function plannedDiscussion(locale:SpeakingLocale,planned:Pick<SpeakingScenario,'title'|'situation'|'goal'>):SpeakingScenario {
  return {...discussionTopic(locale),title:planned.title,situation:planned.situation,goal:planned.goal};
}

/** The activity the server assigns when the planner does not propose a discussion: four fixed options. */
export function serverSpeakingActivity(locale:SpeakingLocale,pick:number):SpeakingScenario {
  switch (pick%4) {
    case 0: return practiceTopic(locale,'library');
    case 1: return practiceTopic(locale,'community');
    case 2: return discussionTopic(locale,'weekend');
    default: return discussionTopic(locale,'study');
  }
}

/** Discussion completion counts listened-to exchanges; it needs the server frame, not a particular topic. */
export function assessesDiscussion(scenario:SpeakingScenario) {
  return scenario.mode==='discussion' && scenario.assessmentVersion===1 && scenario.maxSeconds===discussionFrame.maxSeconds &&
    scenario.learnerRole===discussionFrame.learnerRole && scenario.partnerRole===discussionFrame.partnerRole &&
    scenario.criteria.length===discussionFrame.criteria.length && scenario.criteria.every((criterion,index)=>criterion===discussionFrame.criteria[index]);
}

/** Which server-defined check can complete this Speak exercise, if any. */
export function speakingAssessment(scenario:SpeakingScenario):'rescheduling'|'discussion'|null {
  return assessesRescheduling(scenario) ? 'rescheduling' : assessesDiscussion(scenario) ? 'discussion' : null;
}

export function assessesRescheduling(scenario:SpeakingScenario) {
  if (speakingModeOf(scenario)!=='roleplay') return false;
  return scenario.assessmentVersion===1 && (Object.keys(situations) as (keyof typeof situations)[]).some(setting=>{
    const checked=practiceTopic(scenario.locale,setting);
    return checked.title===scenario.title && checked.situation===scenario.situation &&
      checked.learnerRole===scenario.learnerRole && checked.partnerRole===scenario.partnerRole &&
      checked.goal===scenario.goal && checked.criteria.length===scenario.criteria.length &&
      checked.criteria.every((criterion,index)=>criterion===scenario.criteria[index]) && checked.maxSeconds===scenario.maxSeconds;
  });
}
