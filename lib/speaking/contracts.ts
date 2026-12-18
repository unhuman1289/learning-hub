import { z } from 'zod/v4';
import { speakingScenario } from '../contracts/language-plan.ts';
import { deliverySummary } from './delivery.ts';

export type SpeakingScenario = z.infer<typeof speakingScenario>;
export type SpeakingLocale = SpeakingScenario['locale'];
export const speakingUnavailable = 'Cuộc gọi đang tạm tắt';
/** Calls this learner started today (each started call counts, also one that then failed to connect) and today's cap. */
export type SpeakingDay = {used:number;limit:number;/** Next Berlin midnight (epoch ms), when the count starts again. */resetAt?:number};
/** `setup`: the owner pilot is not switched on in Settings (consent) or this browser is not signed in yet. */
export type SpeakingBlock = {reason:'off'|'pending'|'quota'|'completed'|'deferred'|'setup'} & Partial<SpeakingDay>;
export const OWNER_SETUP_CODE = 'owner_setup';
/** Where the pre-call page sends a person whose setup is missing: Hồ sơ → Cài đặt cá nhân → Bài Nói. */
export { OPEN_SPEAKING_SETTINGS } from './events.ts';
/** Fired by the Settings section after a change, so an open lesson page checks again. */
export const SPEAKING_SETUP_CHANGED = 'lh:speaking-setup-changed';

const resetClock = new Intl.DateTimeFormat('vi-VN',{hour:'2-digit',minute:'2-digit'});
function sameAsBerlin(at:number) {
  const berlin = new Intl.DateTimeFormat('en',{timeZone:'Europe/Berlin',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(at);
  const local = new Intl.DateTimeFormat('en',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(at);
  return berlin===local;
}
/** "00:00 giờ Berlin", plus the device's own clock time when the device is not on Berlin time. */
export function speakingResetText(resetAt?:number) {
  return resetAt && !sameAsBerlin(resetAt) ? `00:00 giờ Berlin (${resetClock.format(resetAt)} giờ máy bạn)` : '00:00 giờ Berlin';
}

/** Learner-facing reason a new call cannot start. Only "off" means the call itself is switched off. */
export function speakingBlockMessage(block:SpeakingBlock|null|undefined) {
  switch (block?.reason) {
    case 'quota': return block.limit
      ? `Hôm nay đã dùng ${block.used ?? block.limit}/${block.limit} lượt gọi. Lượt mới mở lại sau ${speakingResetText(block.resetAt)}.`
      : `Hôm nay đã hết lượt gọi. Lượt mới mở lại sau ${speakingResetText(block.resetAt)}.`;
    case 'setup': return 'Mở Hồ sơ → Cài đặt cá nhân → Bài Nói để kiểm tra thiết lập.';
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
  // Sent by pages built before consent moved to Settings. Ignored: the owner path now reads the consent persisted in
  // Settings (lib/speaking/owner-consent.ts) instead of trusting a per-call flag.
  scope:z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  ownerConsent:z.strictObject({microphone:z.literal(true),retention:z.literal('openai-standard-30d')}).optional(),
  offer,
});
export type StartSpeakingInput = z.infer<typeof startSpeakingInput>;

const playbackRange={
  generation:z.number().int().min(1).max(2),fromMs:z.number().int().min(0).max(300_000),toMs:z.number().int().min(0).max(300_000),
};

export const speakingAction = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('reconnect'),generation:z.number().int().min(1).max(2),offer}),
  // `delivery`: the page's own summary of the learner's microphone signal (lib/speaking/delivery.ts), numbers only.
  z.strictObject({action:z.literal('end'),playback:z.array(z.strictObject(playbackRange)).max(8).optional(),delivery:deliverySummary.optional()}),
  z.strictObject({action:z.literal('captions'),generation:z.number().int().min(1).max(2)}),
  z.strictObject({action:z.literal('hint'),generation:z.number().int().min(1).max(2)}),
  z.strictObject({action:z.literal('playback'),...playbackRange}),
  z.strictObject({action:z.literal('result'),completeAssignment:z.boolean(),answer:z.enum(['thu-5-1030','thu-5-1130','thu-6-1030']).nullable()}),
  // Marks the assignment done from an already saved result that passed. Only on an explicit tap, never automatically.
  z.strictObject({action:z.literal('complete')}),
  // The last call's captions, held in the room's memory only, shown once its result is saved (at most 2 minutes).
  z.strictObject({action:z.literal('transcript')}),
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

/** Pin the rubric when issuing a new Goal scenario or admitting a new free-practice call. */
export function issueSpeakingScenario(scenario:SpeakingScenario,enabled:string|undefined):SpeakingScenario {
  return enabled==='true' ? {...scenario,rubricVersion:2} : scenario;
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

/**
 * Short tips for the pre-call page, written by the server for each kind of check. They say how to do the task, never
 * what is graded or the expected answer (criteria stay on the server).
 */
export function speakingHints(scenario:SpeakingScenario):string[] {
  const repeat=scenario.locale==='de-DE' ? '„Wie bitte?“' : '“请再说一遍。”';
  const ask=`Chưa nghe rõ thì hỏi lại: ${repeat} Lượt đó được ghi là có hỗ trợ.`;
  switch (speakingAssessment(scenario)) {
    case 'rescheduling': return ['Nói rõ bạn muốn đổi giờ hẹn.','Khi Bột đưa giờ mới, nhắc lại ngày và giờ để xác nhận.',ask];
    case 'discussion': return ['Đợi Bột hỏi xong rồi trả lời bằng câu đầy đủ.','Kể thêm một chi tiết sau mỗi câu trả lời.',ask];
    default: return ['Giữ đúng vai trong tình huống.',ask];
  }
}

export type SpeakingPracticeAid = {intent:string;starters?:string[];frame?:string};

/** Reading aids for the public brief. Blanks are for the learner's own details. */
export function speakingPracticeAid(scenario:SpeakingScenario):SpeakingPracticeAid {
  const german=scenario.locale==='de-DE';
  switch (speakingAssessment(scenario)) {
    case 'rescheduling':
      return {intent:'Mở lời lịch sự rồi nói điều bạn muốn đổi.',
        starters:german ? ['Ich möchte …','Wäre … möglich?'] : ['我想……','可以……吗？'],
        frame:german ? 'Wäre ein Termin … möglich?' : '可以把预约改到……吗？'};
    case 'discussion': {
      const weekend=scenario.title===discussionTopics.weekend.title && scenario.situation===discussionTopics.weekend.situation;
      if (weekend) return {intent:'Kể một việc bạn làm cuối tuần rồi hỏi lại Bột.',
        starters:german ? ['Am Wochenende …','Und du?'] : ['周末我……','你呢？'],
        frame:german ? 'Am Wochenende möchte ich …, weil …' : '周末我想……，因为……'};
      return {intent:'Chọn một ý về chủ đề của bài và nói thêm vì sao bạn nghĩ vậy.',
        starters:german ? ['Ich finde …','weil …'] : ['我觉得……','因为……'],
        frame:german ? 'Ich finde …, weil …' : '我觉得……，因为……'};
    }
    default: return {intent:'Chọn một điều bạn muốn nói để tiến gần hơn đến mục tiêu của bài.'};
  }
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
