import { goalLanguageModalities, hasGoalLanguageCriterion, hasLanguageExpression } from '../goal-language-evidence.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../../automation/privacy.ts';
import type { PlanContext } from '../../contracts/ai-common.ts';
import { type GoalAssignmentMetadata } from '../../contracts/goal-assignment.ts';
import type { LessonPackageV3 } from '../../contracts/lesson-package-v3.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import { sha256Hex } from '../../hash.ts';
import { readExcerptSources } from '../../knowledge/service.ts';
import { isPublicReferenceId, publicReferenceAllowedSql, publicReferenceNote, publicReferenceSource, publicReferenceTopicSql, notebookSelectedPublicEditionsSql } from '../../knowledge/public-bundles.ts';
import type { Job } from '../context/common.ts';
import type { GoalListenReference } from '../goal-listen.ts';
import { dueGoalRecall, guardGoalRecall } from '../language-recall.ts';

type Issue = (path: string, code: string, message: string) => void;

export async function goalLessonInput(db: EvidenceDb, context: PlanContext, job: Job, input: LessonPackageV3,
  meta: GoalAssignmentMetadata, token: string, issue: Issue, path: string, guards: ReturnType<EvidenceDb['prepare']>[],
  goalListen?: GoalListenReference) {
  const goal = context.goalAssignment!;
  if (input.gradingMode !== 'whole-lesson' || input.estMinutes > goal.maxMinutes ||
    input.items.some(item=>item.estMinutes === undefined) || input.items.length > 25) {
    issue(path,'goal_budget','Bài cần chấm cuối bài và nằm trong thời lượng của lượt học.');
  }
  if (containsContactDetails(JSON.stringify(meta)) || containsPossibleClinicalIdentifier(JSON.stringify(meta),context.subjects[0].sensitivity))
    issue(path,'privacy','Mô tả bài có thể chứa định danh.');
  const ids = new Set(meta.sourceIds);
  const sources = goal.openedSources.filter(source=>ids.has(source.id));
  const owned = context.subjects[0].sourceScope==='notebook';
  if ((owned && !ids.size) || (input.template==='reading' && !sources.some(source=>source.readScope!=='abstract'))) {
    issue(path+'/sources',owned ? 'notebook_sources' : 'goal_sources',owned ? 'Bài cần nguồn gắn với sổ. Bài đọc cần nguồn đã mở toàn văn hoặc một phần.' : 'Bài đọc cần nguồn đã mở toàn văn hoặc một phần.');
    return null;
  }
  if (input.sources.length || ids.size !== meta.sourceIds.length || ids.size !== sources.length || (input.template==='reading' && !ids.size)) {
    issue(path+'/sources','goal_sources','Bài đọc cần chọn nguồn đã mở trong lượt soạn.');
    return null;
  }
  if (sources.length) {
    const excerpt = context.knowledge;
    const current = excerpt && await readExcerptSources(db,excerpt,job.subject_id!,owned);
    if (!current || sources.some(source=>!current.some(entry=>entry.id===source.id && entry.url===source.url &&
      entry.title===source.title && entry.readScope===source.readScope && entry.retrievedAt===source.retrievedAt && entry.publishedAt===source.publishedAt))) {
      issue(path+'/sources','goal_sources','Nguồn của bài vừa thay đổi.');
      return null;
    }
    // Stored sources need their Knowledge version; default public references
    // need the notebook's current supplement policy and their exact edition to
    // be the one selected now, checked in the same batch.
    const reference = sources.map(source=>publicReferenceSource(source.id)).find(Boolean);
    const editions = [...new Set(sources.filter(source=>isPublicReferenceId(source.id)).map(source=>source.id))];
    const stored = sources.some(source=>!isPublicReferenceId(source.id));
    guards.push(db.prepare(`WITH scope AS (SELECT ? AS subject_id,? AS learner_id,? AS topic)
      INSERT INTO ai_apply_guards(token,valid) SELECT ?,
      ${stored ? "EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='active')" : '1'}
      AND ${reference ? `EXISTS(SELECT 1 FROM subjects subject WHERE subject.id=? AND ${publicReferenceTopicSql('subject')}=? AND ${publicReferenceAllowedSql('subject')})
      AND (SELECT count(*) FROM (${notebookSelectedPublicEditionsSql('(SELECT subject_id FROM scope)','(SELECT learner_id FROM scope)','(SELECT topic FROM scope)')}) selected
        WHERE 'reviewed-public:'||selected.edition IN (SELECT value FROM json_each(?)))=?` : '1'}
      WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
      .bind(job.subject_id,job.learner_id,reference?.topicKey??null,token+':goal-source',...(stored ? [excerpt!.versionSeq] : []),
        ...(reference ? [job.subject_id,reference.topicKey,JSON.stringify(editions),editions.length] : []),job.id,token));
  }
  const audioItems = input.items.filter(item => item.audio);
  const listenItems = meta.steps.flatMap(step => step.items).filter(item => item.modality === 'listen');
  if (audioItems.length || listenItems.length) {
    if (!goalListen || audioItems.length !== 1 || listenItems.length !== 1 ||
        audioItems[0].id !== goalListen.itemId || listenItems[0].id !== goalListen.itemId ||
        listenItems[0].competency || meta.recallItemId === goalListen.itemId || audioItems[0].activity === 'recall') {
      issue(path,'goal_audio','Câu nghe và bước luyện cần khớp đúng ngữ liệu đã cấp cho lượt soạn.');
      return null;
    }
  }
  const eligible = goalLanguageModalities(context.subjects[0].goal,goal.openedSources.length>0);
  const entries = meta.steps.flatMap(step=>step.items);
  for (const entry of entries) {
    if ((entry.modality==='domain' || entry.modality==='listen') && !entry.competency) continue;
    const item = input.items.find(item=>item.id===entry.id);
    if (!entry.competency || entry.modality!==entry.competency || !eligible.includes(entry.competency) ||
        !hasGoalLanguageCriterion(entry.competency,entry.skill,item && 'rubric' in item ? item.rubric : undefined)) {
      issue(path,'goal_competency','Bằng chứng ngôn ngữ cần mục tiêu luyện rõ và tiêu chí chấm đúng kỹ năng.');
      return null;
    }
  }
  const priority = goal.practicePreference[0]?.modality;
  if (priority && !entries.some(entry=>entry.competency===priority)) {
    issue(path,'goal_rotation','Ưu tiên dạng luyện phù hợp ít được giao gần đây.');
    return null;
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
  items: {id:string;skills:string[];input:string;solution:string;prompt:string;audio?:unknown;rubric?:readonly unknown[]}[];
};
const canonicalPassage=(value:string)=>value.normalize('NFC').replace(/\s+/gu,' ').trim();
/** Deterministic server receipt only when the exact complete reviewed passage
 * is part of the actual question seen by a learner, with no second opened or
 * cited source to muddy attribution. This does not read answers or accept a
 * source-to-item declaration from a provider. */
export function trustedReadingProvenance(context:PlanContext, lesson:SavedGoalLesson, meta:GoalAssignmentMetadata) {
  const opened=context.goalAssignment?.openedSources;
  if (lesson.template!=='reading'||lesson.sources.length!==1||opened?.length!==1||meta.sourceIds.length!==1||
    opened[0].id!==meta.sourceIds[0]||lesson.sources[0].url!==opened[0].url||
    lesson.sources[0].retrievedAt!==opened[0].retrievedAt) return [];
  const source=publicReferenceSource(opened[0].id);
  if(!source || source.url!==lesson.sources[0].url || source.title!==lesson.sources[0].title) return [];
  const candidates=(context.knowledge?.notes??[]).flatMap(note=>{
    const ref=note.sourceId===source.id?publicReferenceNote(note.id):undefined;
    return ref && ref.note.sourceId===source.id && canonicalPassage(note.body)===canonicalPassage(ref.note.body)
      && canonicalPassage(ref.note.body).length>=60 ? [ref] : [];
  });
  const readingItems=new Set(meta.steps.flatMap(step=>step.items).filter(item=>item.modality==='read'&&item.competency==='read')
    .map(item=>item.id));
  return lesson.items.flatMap(item=>{
    if(!readingItems.has(item.id)||item.audio||!['short','long'].includes(item.input))return [];
    const prompt=item.prompt.replace(/\r\n/g,'\n');
    const material=/^(?:Ngữ liệu|Lesetext|Reading passage|阅读材料):[ \t]*\n?([\s\S]+?)\n[ \t]*\n(?:Câu hỏi|Frage|Question|问题):[ \t]*\n?([\s\S]+)$/iu.exec(prompt);
    if(!material||canonicalPassage(material[2]).length<8)return [];
    const matching=candidates.filter(ref=>canonicalPassage(material[1])===canonicalPassage(ref.note.body));
    return matching.length===1 ? [{item,editionId:matching[0].bundleId,noteId:matching[0].note.id}] : [];
  });
}

export async function goalAssignmentWrites(db: EvidenceDb, job: Job, lessonId: string, lesson: SavedGoalLesson,
  meta: GoalAssignmentMetadata, resolve: (ref: string) => string | undefined, token: string, issue: Issue, path: string, context:PlanContext) {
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
    if (entry.modality==='write' && !hasLanguageExpression(item.solution)) {
      issue(path,'goal_evidence',`Câu ${item.id} có lời giải thiếu diễn đạt bằng ngôn ngữ đích. Với câu chỉ yêu cầu số, đơn vị hoặc công thức, dùng modality domain và bỏ competency.`);
      return [];
    }
  }
  const metadata = JSON.stringify({...meta,steps:meta.steps.map(step=>({...step,items:step.items.map(item=>({...item,skill:resolve(item.skill)}))}))});
  const hash = await sha256Hex(metadata);
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  return [
    db.prepare(`INSERT INTO goal_assignments(lesson_id,learner_id,subject_id,job_id,metadata,metadata_hash)
      SELECT ?,?,?,?,?,? WHERE ${gate}`).bind(lessonId,job.learner_id,job.subject_id,job.id,metadata,hash,job.id,token),
    ...trustedReadingProvenance(context,lesson,meta).map(({item,editionId,noteId})=>db.prepare(`INSERT INTO notebook_reference_exercise_provenance
      (lesson_id,item_id,learner_id,subject_id,edition_id,note_id,prompt_hash)
      SELECT i.lesson_id,i.item_id,i.learner_id,i.subject_id,?,?,i.prompt_hash FROM lesson_items i
      WHERE i.lesson_id=? AND i.item_id=? AND i.learner_id=? AND i.subject_id=? AND json_extract(i.payload,'$.prompt')=? AND ${gate}`)
      .bind(editionId,noteId,lessonId,item.id,job.learner_id,job.subject_id,item.prompt,job.id,token)),
    db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,EXISTS(SELECT 1 FROM goal_assignments
      WHERE lesson_id=? AND learner_id=? AND subject_id=? AND job_id=? AND metadata_hash=?) WHERE ${gate}`)
      .bind(token+':goal-delivery',lessonId,job.learner_id,job.subject_id,job.id,hash,job.id,token),
  ];
}
