import { containsContactDetails, containsPossibleClinicalIdentifier } from '../../automation/privacy.ts';
import type { PlanContext } from '../../contracts/ai-common.ts';
import { goalAssignmentAudioLimit, type GoalAssignmentMetadata } from '../../contracts/goal-assignment.ts';
import type { LessonPackageV3 } from '../../contracts/lesson-package-v3.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import { sha256Hex } from '../../hash.ts';
import { readExcerptSources } from '../../knowledge/service.ts';
import { listeningIssues } from '../../lesson-v2/validate.ts';
import type { Job } from '../context/common.ts';
import { dueGoalRecall, guardGoalRecall } from '../language-recall.ts';

type Issue = (path: string, code: string, message: string) => void;

export async function goalLessonInput(db: EvidenceDb, context: PlanContext, job: Job, input: LessonPackageV3,
  meta: GoalAssignmentMetadata, token: string, issue: Issue, path: string, guards: ReturnType<EvidenceDb['prepare']>[]) {
  const goal = context.goalAssignment!;
  if (input.gradingMode !== 'whole-lesson' || input.estMinutes > goal.maxMinutes ||
    input.items.some(item=>item.estMinutes === undefined) || input.items.length > 25) {
    issue(path,'goal_budget','Bài cần chấm cuối bài và nằm trong thời lượng của lượt học.');
  }
  if (containsContactDetails(JSON.stringify(meta)) || containsPossibleClinicalIdentifier(JSON.stringify(meta),context.subjects[0].sensitivity))
    issue(path,'privacy','Mô tả bài có thể chứa định danh.');
  const ids = new Set(meta.sourceIds);
  const sources = goal.openedSources.filter(source=>ids.has(source.id));
  if (input.sources.length || ids.size !== meta.sourceIds.length || ids.size !== sources.length || (input.template==='reading' && !ids.size)) {
    issue(path+'/sources','goal_sources','Bài đọc cần chọn nguồn đã mở trong lượt soạn.');
    return null;
  }
  if (sources.length) {
    const excerpt = context.knowledge;
    const current = excerpt && await readExcerptSources(db,excerpt,job.subject_id!);
    if (!current || sources.some(source=>!current.some(entry=>entry.id===source.id && entry.url===source.url &&
      entry.title===source.title && entry.readScope===source.readScope && entry.retrievedAt===source.retrievedAt && entry.publishedAt===source.publishedAt))) {
      issue(path+'/sources','goal_sources','Nguồn của bài vừa thay đổi.');
      return null;
    }
    guards.push(db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,
      EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='active')
      WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
      .bind(token+':goal-source',excerpt!.versionSeq,job.id,token));
  }
  const mediaGuard = `EXISTS(SELECT 1 FROM subjects s LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
    LEFT JOIN learner_settings settings ON settings.user_id=s.learner_id
    WHERE s.id=? AND s.learner_id=? AND coalesce(c.tts_enabled,1)=1
      AND json_type(settings.preferences,'$.replaceAudioWithText') IS NOT 'true')`;
  const audioCount = input.items.filter(item=>item.audio).length;
  if (audioCount > goalAssignmentAudioLimit) {
    issue(path,'goal_audio','Bài có quá nhiều câu nghe.');
    return null;
  }
  if (audioCount) {
    if (!await db.prepare(`SELECT 1 WHERE ${mediaGuard}`).bind(job.subject_id,job.learner_id).first()) {
      issue(path,'goal_audio','Âm thanh chưa sẵn sàng cho bài này.');
      return null;
    }
    guards.push(db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,${mediaGuard}
      WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
      .bind(token+':goal-audio',job.subject_id,job.learner_id,job.id,token));
  }
  for (const [index,item] of input.items.entries()) {
    if (!item.audio) continue;
    if (!goal.listeningLanguages.includes(item.audio.lang))
      issue(path+'/items/'+index,'goal_audio','Âm thanh chưa sẵn sàng cho câu này.');
    for (const error of listeningIssues([item],{min:1,max:1},undefined,item.audio.lang))
      issue(path+'/items/'+index,error.code,error.message);
  }
  if (meta.recallItemId) {
    const recall = input.items.at(-1), last = input.stages.filter(stage=>stage.itemIds.length).at(-1);
    const mapping = meta.steps.at(-1)?.items.at(-1);
    const target = goal.dueRecall;
    if (!target || !recall || recall.id!==meta.recallItemId || mapping?.id!==recall.id || mapping.modality!==target.lane ||
        mapping.skill!==target.skillId || recall.skills.length!==1 || recall.skills[0]!==target.skillId ||
        recall.activity!=='recall' || recall.input!=='short' || recall.attachment!=='none' || recall.hints.length ||
        !recall.estMinutes || recall.estMinutes>2 || input.estMinutes-recall.estMinutes<5 ||
        input.template!=='skill' || !input.sheet || last?.stage!=='independent' || last.itemIds.at(-1)!==recall.id ||
        !input.stages.slice(0,input.stages.indexOf(last)).some(stage=>stage.stage==='sheet') ||
        !(await dueGoalRecall(db,job.learner_id,job.subject_id!,job.learning_day,[target.skillId],[target.lane]))) {
      issue(path,'goal_recall','Chỉ thêm câu tự ôn cuối bài khi kỹ năng đã có bằng chứng đúng hạn.');
      return null;
    }
    guards.push(guardGoalRecall(db,job.learner_id,job.subject_id!,job.learning_day,target,job.id,token));
  }
  return {...input,sources:sources.map(({title,url,readScope,retrievedAt,publishedAt})=>({title,url,readScope,retrievedAt,publishedAt}))};
}

type SavedGoalLesson = Pick<LessonPackageV3,'template'|'sources'> & {
  items: {id:string;skills:string[];input:string;audio?:unknown;rubric?:readonly unknown[]}[];
};
export async function goalAssignmentWrites(db: EvidenceDb, job: Job, lessonId: string, lesson: SavedGoalLesson,
  meta: GoalAssignmentMetadata, resolve: (ref: string) => string | undefined, token: string, issue: Issue, path: string) {
  const entries = meta.steps.flatMap(step=>step.items);
  const itemOrder = lesson.items.map(item=>item.id);
  if (new Set(meta.steps.map(step=>step.id)).size!==meta.steps.length || entries.length!==itemOrder.length ||
      entries.some((entry,index)=>entry.id!==itemOrder[index])) {
    issue(path,'goal_steps','Các bước phải chứa đủ câu đúng một lần và theo thứ tự bài học.');
    return [];
  }
  for (const [index,entry] of entries.entries()) {
    const item = lesson.items[index];
    const skill = resolve(entry.skill);
    if (!skill || !item.skills.includes(skill) || (entry.modality==='listen')!==Boolean(item.audio) ||
      entry.modality==='read' && (lesson.template!=='reading' || !lesson.sources.length) ||
      entry.modality==='write' && (!['short','long'].includes(item.input) || !item.rubric?.length)) {
      issue(path,'goal_evidence','Bằng chứng trong từng bước phải khớp kỹ năng, dạng câu và ngữ liệu đã lưu.');
      return [];
    }
  }
  const metadata = JSON.stringify({...meta,steps:meta.steps.map(step=>({...step,items:step.items.map(item=>({...item,skill:resolve(item.skill)}))}))});
  const hash = await sha256Hex(metadata);
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  return [
    db.prepare(`INSERT INTO goal_assignments(lesson_id,learner_id,subject_id,job_id,metadata,metadata_hash)
      SELECT ?,?,?,?,?,? WHERE ${gate}`).bind(lessonId,job.learner_id,job.subject_id,job.id,metadata,hash,job.id,token),
    db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,EXISTS(SELECT 1 FROM goal_assignments
      WHERE lesson_id=? AND learner_id=? AND subject_id=? AND job_id=? AND metadata_hash=?) WHERE ${gate}`)
      .bind(token+':goal-delivery',lessonId,job.learner_id,job.subject_id,job.id,hash,job.id,token),
  ];
}
