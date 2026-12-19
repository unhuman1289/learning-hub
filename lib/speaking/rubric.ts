import type { speakingAssessment, SpeakingFeedbackLevel, SpeakingScenario } from './contracts.ts';
import type { DeliverySummary } from './delivery.ts';
import { classifyDiscussionEvidence, classifySpeakingEvidence, discussionExchangesNeeded, emptySpeakingEvidence, type SpeakingEvidence, type SpeakingInteraction } from './evidence.ts';

type PracticeTask = ReturnType<typeof speakingAssessment> | 'monologue';

// Task targets, not estimates of a speaker's level. CEFR Companion Volume (2020), Appendix 3.
export function practiceTarget(task:PracticeTask) {
  if (task==='rescheduling') return 'A2';
  if (task==='discussion') return 'A2–B1';
  return null;
}

function interactionRemark(task:PracticeTask,evidence:SpeakingEvidence) {
  if (task==='monologue') return 'Không áp dụng cho bài độc thoại.';
  if (!task || !evidence.observed || !evidence.heard || !evidence.playback) return 'Chưa quan sát được lượt nghe và đáp.';
  if (task==='discussion') return `Đã ghi nhận ${evidence.exchanges ?? 0} lượt nghe và đáp.`;
  return evidence.replied ? 'Bạn đã đáp lại lời đề nghị bằng cách xác nhận lịch.' : 'Chưa ghi nhận lời xác nhận sau khi nghe.';
}

function taskRemark(task:PracticeTask,level:SpeakingFeedbackLevel,answer:string|null,heard:boolean,confirmed:boolean) {
  if (task==='discussion') {
    if (answer!==null) return 'Câu trả lời về lịch hẹn không thuộc bài trò chuyện này.';
    return level==='insufficient' ? `Chưa ghi nhận đủ ${discussionExchangesNeeded} lượt nghe và đáp.`
      : 'Đủ số lượt trao đổi. Mức độ sát chủ đề chưa được kiểm tra.';
  }
  if (task==='rescheduling') {
    if (level!=='insufficient') return 'Bạn đã đề nghị đổi lịch và chọn đúng giờ vừa nghe.';
    if (heard && answer==='thu-5-1030') return 'Bạn chọn đúng giờ vừa nghe. Chưa ghi nhận đủ phần nói.';
    if (confirmed) return 'Đã ghi nhận lời xác nhận. Chưa xác nhận được giờ bạn chọn.';
  }
  return 'Chưa đủ bằng chứng về mục tiêu của bài.';
}

const languageRemarks={
  gehenAuxiliary:'Bản chép gợi ý bạn cần xem lại trợ động từ của gehen khi kể việc đã qua.',
  reason:'Bản chép có từ nối chỉ lý do. Chưa kiểm tra độ chính xác của cả câu.',
  pastTime:'Bản chép có cụm từ cho biết sự việc xảy ra lúc nào trong quá khứ.',
};

function interactionQualityRemark({taskRelevance,heardReply,clarification}:SpeakingInteraction) {
  const relevance=taskRelevance==='relevant' ? 'Lời đáp sát nhiệm vụ' : taskRelevance==='not-demonstrated' ? 'Chưa rõ lời đáp sát nhiệm vụ' : 'Chưa có lời đáp để xét';
  const exchange=heardReply==='replied' ? 'đã phát và có lời đáp' : heardReply==='heard' ? 'đã phát, chưa có lời đáp' : 'chưa xác nhận đã phát';
  const repair=clarification==='resolved' ? 'đã hỏi rõ và xác nhận' : clarification==='asked' ? 'đã hỏi rõ' : 'chưa ghi nhận hỏi rõ';
  return `Chất lượng tương tác · ${relevance}, ${exchange}, ${repair}.`;
}

function nextStep(task:PracticeTask,level:SpeakingFeedbackLevel,form:SpeakingEvidence['languageForm'],delivery:DeliverySummary|null) {
  if (level==='assisted') return 'Thử lại cùng tình huống bằng lời của bạn trước khi xem gợi ý.';
  if (form==='gehenAuxiliary') return 'Kể lại bạn đã đi đâu với mẫu “Ich bin … gegangen”.';
  if (level==='independent') {
    if (delivery?.enough && delivery.pauses>0) return 'Chọn một ý, nói thành hai cụm và chủ động nghỉ ở ranh giới giữa hai cụm.';
    if (delivery?.enough && delivery.ends) return 'Nói một câu hỏi rồi một câu kể cùng chủ đề và để ý giọng ở cuối mỗi câu.';
    if (task==='rescheduling') return 'Thử đổi một lịch hẹn khác và tự thêm một lý do ngắn.';
    if (form==='reason') return 'Hỏi bạn nói chuyện một câu tiếp nối lý do vừa nêu.';
    return 'Kể một việc bạn đã làm rồi nối thêm lý do bằng một câu ngắn.';
  }
  if (task==='rescheduling') return 'Tự đề nghị đổi hẹn rồi nhắc lại cả ngày và giờ bạn nghe.';
  if (task==='discussion') return 'Trả lời một câu hỏi, thêm một chi tiết rồi hỏi lại bạn nói chuyện.';
  return 'Nói một câu thể hiện mục tiêu của bài bằng lời của bạn.';
}

/** Save only short, fixed teacher comments and counts in the existing feedback field (500 characters).
 * No examples drawn from learner text. Acoustic details come from the separate numeric summary on readback. */
export function assessSpeakingPractice(task:PracticeTask,evidence:SpeakingEvidence,answer:string|null,delivery:DeliverySummary|null,
  rubricVersion?:SpeakingScenario['rubricVersion']) {
  if (rubricVersion===2 && evidence.rubricVersion!==2) evidence=emptySpeakingEvidence();
  const level=task==='rescheduling' ? classifySpeakingEvidence(evidence,answer)
    : task==='discussion' && answer===null ? classifyDiscussionEvidence(evidence) : 'insufficient';
  const heard=evidence.observed && evidence.playback && evidence.heard;
  const confirmed=task==='rescheduling' && heard && evidence.requestedChange && evidence.replied;
  const form=task==='discussion' && heard && evidence.replied ? evidence.languageForm : undefined;
  const target=practiceTarget(task);
  const support=evidence.givenAnswer ? 'Đã nghe câu mẫu.' : evidence.assisted ? 'Có hỗ trợ.'
    : level==='independent' ? 'Chưa ghi nhận hỗ trợ.' : '';
  const fulfillment=rubricVersion===2 && task==='rescheduling' && !heard ? 'Chưa ghi nhận đã phát lời đề nghị giờ mới.'
    : rubricVersion===2 && confirmed && answer!==null && answer!=='thu-5-1030' ? 'Bạn đã nói lời xác nhận. Giờ bạn chọn chưa khớp.'
    : taskRemark(task,level,answer,heard,confirmed);
  const language=confirmed ? 'Bản chép có mẫu đề nghị đổi lịch và cách xác nhận giờ hẹn.'
    : form ? languageRemarks[form] : 'Chưa đủ bằng chứng để nhận xét cách dùng từ và đặt câu.';
  const interaction=rubricVersion===2 && task==='rescheduling' && evidence.interaction?.version===1 ? evidence.interaction : undefined;
  const feedback=[
    `Mục tiêu luyện tập · ${target ? 'CEFR '+target+(task==='discussion' ? ' · Trao đổi và kể thêm chi tiết.' : ' · Đề nghị và xác nhận lịch hẹn.') : 'Chưa xác định bậc của bài.'}`,
    `Nhiệm vụ · ${fulfillment}${support && ' '+support}`,
    `Dùng ngôn ngữ · ${language}`,
    `Tương tác · ${interactionRemark(task,evidence)}`,
    ...(interaction ? [interactionQualityRemark(interaction)] : []),
    `Lần tới · ${nextStep(task,level,form,delivery)}`,
  ].join('\n');
  return {level,feedback,...(interaction && {interaction})};
}
