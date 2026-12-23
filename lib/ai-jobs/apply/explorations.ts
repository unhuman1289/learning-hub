import {plannedAudioLessonId} from '../../audio/lesson-key.mjs';
import type { OriginalSet } from '../../audio/listening-original-voices.ts';
import type { AudioReadBucket } from '../../audio/content-receipt.ts';
import { sealListeningPackage } from '../managed-listening.ts';
import { bindPlanLessonSources } from './source-citation.ts';
import { audioColumns, resolveLessonAudio, verifyVersionedLessonAudio } from '../../audio/lesson.ts';
import { openAiLeaseClientId } from '../assessment-recovery.ts';
import {checkRoadmapLesson,guardRoadmapIntroduction,openRoadmapStep} from '../../roadmap/lesson.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import type { PlanContext, PlanResult } from '../../contracts/ai-common.ts';
import { itemPolicy } from "../../subjects/item-kinds.ts";
import { listeningIssues, validateLessonPackage } from '../../lesson-v2/validate.ts';
import { newLessonId, promptHash } from '../../lesson-v2/store.ts';
import { addDays } from '../../learner-model/rules.ts';
import { containsContactDetails } from '../../automation/privacy.ts';
import { skillIdForKey } from '../../hash.ts';
import { DEFAULT_LIMITS, exploreSubjectId } from '../../subjects/sql.ts';
import type { Job } from '../context/common.ts';
import { goalAssignmentWrites, goalLessonInput } from './goal-assignment.ts';
import { goalListenLessonAudio, type GoalListenReference } from '../goal-listen.ts';
import { managedEngineSeal, managedExtraSubject } from '../managed-engine.ts';

type Issue = (path: string, code: string, message: string) => void;
type Statement = ReturnType<EvidenceDb['prepare']>;

/** The learner's "Khám phá" notebook: created by the server on first use, never planned daily. */
export { exploreSubjectId } from '../../subjects/sql.ts';

/**
 * Exploration and extra-practice lessons (PLAN H6.4): an `extra` slot in the chosen notebook, or in
 * "Khám phá" when the request names none. Each request is answered once: assigned or declined with a reason.
 */
export async function prepareExplorations(
  db: EvidenceDb,
  job: Job,
  context: PlanContext,
  result: PlanResult,
  token: string,
  now: Date,
  issue: Issue,
  audioBucket?: AudioReadBucket,
  goalListen?: GoalListenReference, originals?: OriginalSet,
) {
  const statements: Statement[] = [],
    guards: Statement[] = [],
    savedIds: string[] = [];
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)',
    args = [job.id, token],
    stamp = now.toISOString();
  const answered = new Set(result.explorations.map((e) => e.requestId));
  if (answered.size !== result.explorations.length) issue('/explorations', 'schema', 'Mỗi yêu cầu chỉ trả lời một lần.');
  for (const request of context.explorations)
    if (!answered.has(request.requestId)) issue('/explorations', 'missing_answer', 'Cần giao bài hoặc từ chối mỗi yêu cầu trong ngữ cảnh.');
  const assigned = result.explorations.filter((e) => e.action === 'assign');
  const managedSubject = managedExtraSubject(context);
  if (!context.adaptive && assigned.length > context.policy.extraLessonsLeftToday)
    issue('/explorations', 'over_budget', 'Hết lượt bài thêm hôm nay; để yêu cầu chờ đến mai.');

  for (const [index, e] of result.explorations.entries()) {
    const path = '/explorations/' + index,
      request = context.explorations.find((r) => r.requestId === e.requestId);
    if (!request) {
      issue(path, 'unknown_reference', 'Yêu cầu ngoài ngữ cảnh.');
      continue;
    }
    if (containsContactDetails(e.reason)) issue(path + '/reason', 'privacy', 'Lý do có thể chứa định danh.');
    if (e.action === 'decline') {
      if (e.lesson) issue(path + '/lesson', 'schema', 'Từ chối thì không kèm bài.');
      statements.push(
        db
          .prepare(
            `UPDATE learner_requests SET status='declined',response_note=?,processed_at=? WHERE id=? AND learner_id=? AND status IN ('queued','in_job') AND ${gate}`,
          )
          .bind(e.reason, stamp, e.requestId, job.learner_id, ...args),
      );
      continue;
    }
    if (!e.lesson) {
      issue(path + '/lesson', 'schema', 'Giao bài cần kèm bài.');
      continue;
    }
    // extra_practice stays in its notebook; a question goes to the named notebook or to "Khám phá".
    const goalExplore = context.goalAssignment && request.kind==='explore' && !request.subjectId;
    const subjectId = request.kind === 'extra_practice' ? request.subjectId : goalExplore ? job.subject_id : e.subjectId;
    const known = subjectId ? context.subjects.find((s) => s.subjectId === subjectId) : null;
    if (subjectId && !known) {
      issue(path + '/subjectId', 'unknown_reference', 'Sổ không thuộc ngữ cảnh.');
      continue;
    }
    const explore = !subjectId || Boolean(goalExplore),
      targetId = subjectId ?? (await exploreSubjectId(job.learner_id));
    const scenario = result.goalAssignment?.scenario;
    if (context.goalAssignment && (!scenario || targetId!==job.subject_id || e.requestId!==job.ref_id || (e.subjectId && e.subjectId!==targetId))) {
      issue(path,'goal_scope','Bài thêm phải thuộc đúng sổ và yêu cầu của lượt soạn.');
      continue;
    }
    const listeningGrant = context.managedEngineListening;
    if (listeningGrant?.requestId && (e.requestId !== listeningGrant.requestId ||
        e.subjectId !== listeningGrant.subjectId || targetId !== listeningGrant.subjectId)) {
      issue(path, 'listening_scope', 'Bài nghe phải thuộc đúng sổ và yêu cầu của lượt soạn.');
      continue;
    }
    const lessonPath = path + '/lesson';
    const managedText = !!managedSubject && known === managedSubject && e.requestId === context.managedEngineExtra?.requestId;
    if (managedText && (e.subjectId !== managedSubject.subjectId || e.lesson.engineRevision !== 2)) {
      issue(lessonPath, 'engine_revision', 'Bài thêm cần đúng sổ và phiên bản 2 của lượt soạn.');
      continue;
    }
    const lessonListen = goalListen?.lessonPath === lessonPath ? goalListen : undefined;
    const preparedInput = context.goalAssignment && scenario ? await goalLessonInput(db,context,job,e.lesson,scenario,token,issue,lessonPath,guards,lessonListen) : await bindPlanLessonSources(db,job,context,targetId,e.lesson,lessonPath,issue,e.sourceIds);
    if (!preparedInput) continue;
    const listening = managedText ? {min:0,max:0} :
      context.goalAssignment ? { min: 0, max: lessonListen ? 1 : 0 } : context.adaptive?.listening;
    const draftIssues = listeningIssues(e.lesson.items, listening, known?.framework?.key, lessonListen?.locale);
    for (const problem of draftIssues) issue(path + '/lesson' + problem.path, problem.code, problem.message);
    if (draftIssues.length) continue;
    const scopedId=context.audioLessonKeys&&!context.goalAssignment ? await plannedAudioLessonId(job.id,{
      kind:'request',requestId:e.requestId}) : undefined;
    const audio = context.goalAssignment
      ? goalListenLessonAudio(preparedInput, lessonListen)
      : await resolveLessonAudio(db, preparedInput, context.tts, audioBucket, job.lease_client_id === openAiLeaseClientId, originals, scopedId);
    const checked = validateLessonPackage(audio.lesson, { listening, listeningLocale: lessonListen?.locale,
      maxDifficulty: context.adaptive?.difficulty?.max ?? known?.limits.maxDifficulty ?? DEFAULT_LIMITS.maxDifficulty,
      minDifficulty:context.adaptive?.difficulty?.min,
      sensitivity: known?.sensitivity ?? 'normal',
      subjectTitle:known?.title,
      frameworkKey: known?.framework?.key,
      itemKinds: known?.limits.itemKinds ?? itemPolicy().kinds,
      managedEngine:managedText,
      aiSizes: true,
      adaptive: !!context.adaptive,
    });
    for (const problem of checked.issues) issue(path + '/lesson' + problem.path, problem.code, problem.message);
    if (!checked.lesson) continue;
    const revisedListening = (!context.goalAssignment || lessonListen) && e.requestId === context.managedEngineListening?.requestId ?
      sealListeningPackage(checked.lesson, audio.assets, e.lesson.items.filter(item => item.audio).length,
        context, targetId, context.goalAssignment ? 'goal_extra' : 'extra') : undefined;
    if (revisedListening && !context.goalAssignment && !await verifyVersionedLessonAudio(db,audioBucket,audio.assets)) {
      issue(lessonPath+'/items','listening_audio_unverified','Chưa xác nhận đủ hai bản âm thanh.');
      continue;
    }
    const managedEngine = managedText || !!revisedListening;
    const lesson = revisedListening ?? checked.lesson;
    if(context.roadmapProtocol===2&&lesson.template==='reading'&&context.knowledge?.missingForStepIds?.includes(context.adaptive?.step?.id??''))
      issue(path+'/lesson/template','roadmap','Bước chưa có nguồn. Hãy soạn bài kỹ năng.');
    const kinds = context.adaptive
      ? { learn: ['new'], practice: ['review', 'remediation'], review:['review'], challenge:['diagnostic'], personal: ['exploration'], none: [] }[context.adaptive.mode]
      : request.kind === 'explore' ? ['exploration'] : ['new', 'remediation', 'review'];
    if (!kinds.includes(lesson.kind)) issue(path + '/lesson/kind', 'schema', `Yêu cầu này cần bài loại ${kinds.join(' hoặc ')}.`);

    // Skills: a known notebook resolves its own; "Khám phá" creates up to 3 skills from `key:` references.
    const skillIds = new Map<string, string>();
    if (known)
      for (const sk of known.skills) {
        skillIds.set(sk.skillId, sk.skillId);
        skillIds.set('key:' + sk.key, sk.skillId);
      }
    else {
      const { results = [] } = await db
        .prepare('SELECT id,key FROM skills WHERE subject_id=? AND learner_id=?')
        .bind(targetId, job.learner_id)
        .all<{ id: string; key: string }>();
      for (const sk of results) {
        skillIds.set(sk.id, sk.id);
        skillIds.set('key:' + sk.key, sk.id);
      }
    }
    if (context.adaptive?.mode === 'learn' && !context.adaptive.targetSkills.some(id => lesson.targetSkills.some(ref => skillIds.get(ref) === id)))
      issue(path + '/lesson', 'schema', 'Bài cần bám kỹ năng trong bước tiếp theo.');
    const refs = [...new Set(lesson.items.flatMap((i) => i.skills).concat(lesson.targetSkills))];
    const created: { id: string; key: string }[] = [];
    for (const ref of refs) {
      if (skillIds.has(ref)) continue;
      if (!explore || !ref.startsWith('key:')) {
        issue(path + '/lesson', 'unknown_reference', 'Bài tham chiếu kỹ năng ngoài sổ.');
        continue;
      }
      const id = await skillIdForKey(targetId, ref.slice(4));
      skillIds.set(ref, id);
      created.push({ id, key: ref.slice(4) });
    }
    if (created.length > 3) issue(path + '/lesson', 'skill_graph', 'Bài khám phá tạo tối đa 3 kỹ năng mới.');

    const hashes = await Promise.all(lesson.items.map((i) => promptHash(i.prompt)));
    const seenPrompts = new Set<string>();
    for (const [itemIndex, hash] of hashes.entries()) {
      const itemPath = `${path}/lesson/items/${itemIndex}/prompt`;
      if (seenPrompts.has(hash)) {
        issue(itemPath, 'duplicate_item', 'Câu trùng với câu trước trong bài. Đổi tình huống hoặc dạng bài.');
        continue;
      }
      seenPrompts.add(hash);
      const old = await db
        .prepare('SELECT 1 AS found FROM lesson_items WHERE learner_id=? AND subject_id=? AND prompt_hash=? AND created_at>=? LIMIT 1')
        .bind(job.learner_id, targetId, hash, addDays(job.learning_day, -89))
        .first();
      if (old) issue(itemPath, 'duplicate_item', 'Câu đã dùng trong 90 ngày. Đổi tình huống hoặc dạng bài, giữ kỹ năng cần luyện.');
    }

    if (explore)
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO subjects(id,learner_id,title,template,sensitivity,goal,level,curriculum,limits,weight,status,system_kind,created_by,created_at,updated_at)
             SELECT ?,?,'Khám phá','reading','normal','Trả lời câu hỏi của người học','','',?,1,'active','explore','system',?,? WHERE ${gate}`,
          )
          .bind(targetId, job.learner_id, JSON.stringify(DEFAULT_LIMITS), stamp, stamp, ...args),
      );
    for (const sk of created)
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
             SELECT ?,?,?,?,?,'',0,'[]','active','ai',?,? WHERE ${gate}`,
          )
          .bind(sk.id, targetId, job.learner_id, sk.key, sk.key.replaceAll('-', ' '), stamp, stamp, ...args),
      );
    const id = lessonListen?.lessonId??scopedId??newLessonId(),
      resolve = (ref: string) => skillIds.get(ref) ?? ref;
    const resolved = {
      ...lesson,
      targetSkills: lesson.targetSkills.map(resolve),
      reasonRefs: lesson.reasonRefs.map(resolve),
      items: lesson.items.map((i) => ({
        ...i,
        skills: i.skills.map(resolve),
        rubric: i.rubric?.map((r) => ({ ...r, ...(r.skill ? { skill: resolve(r.skill) } : {}) })),
      })),
    };
    const adaptiveExtra = request.kind === 'extra_practice' && job.purpose === 'request' ? context.adaptive : undefined;
    if (adaptiveExtra?.reasonCode === 'confirmed_error') {
      const targets = new Set(adaptiveExtra.targetSkills);
      const lessonTargets = new Set(resolved.targetSkills);
      const itemSkills = new Set(resolved.items.flatMap(item => item.skills));
      if (lessonTargets.size !== targets.size || itemSkills.size !== targets.size ||
          [...targets].some(skill => !lessonTargets.has(skill) || !itemSkills.has(skill)) ||
          resolved.items.some(item => !item.skills.length)) {
        issue(lessonPath, 'mistake_target', 'Bài luyện cần bám đúng các kỹ năng có lỗi được chọn.');
        continue;
      }
    }
    const stepRole=context.adaptive?.stepRole??(lesson.kind==='new'&&context.adaptive?.step?.id.includes(':s')?'intro':null);
    const stepId=stepRole||lesson.kind==='new'?context.adaptive?.step?.id??null:null;
    const reasonRefs=context.adaptive?.reasonCode?[...new Set([...resolved.reasonRefs,context.adaptive.reasonCode])]:resolved.reasonRefs;
    if(context.roadmapProtocol===2)checkRoadmapLesson(resolved,context.adaptive,undefined,false,known?.limits.maxDifficulty??3,msg=>issue(path+'/lesson','roadmap',msg));
    // The older request flow accepts setup notebooks; the adaptive request API requires active.
    if(known)guards.push(
      db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,
        EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND revision=? AND ${context.goalAssignment ? "status='active' AND EXISTS(SELECT 1 FROM user WHERE id=subjects.learner_id AND status='active')" : adaptiveExtra ? "status='active'" : "status IN ('active','setup')"})
        AND EXISTS(SELECT 1 FROM learner_requests WHERE id=? AND learner_id=? AND job_id=? AND status IN ('queued','in_job'))
        WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`)
        .bind(token+':request:'+e.requestId,targetId,job.learner_id,known.revision,e.requestId,job.learner_id,job.id,...args));
    savedIds.push(id);
    statements.push(
      db
        .prepare(
          `INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,reason,reason_refs,est_minutes,origin_job_id,roadmap_step_id,step_role)
           SELECT ?,?,?,?,?,?,?,?,?,'extra',?,?,?,?,?,? WHERE ${gate} AND EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? ${known ? "AND revision=?" : ""} ${context.adaptive ? "AND status IN ('active','setup')" : ""})`,
        )
        .bind(
          id,
          job.learner_id,
          targetId,
          JSON.stringify(resolved),
          job.learning_day,
          stamp,
          '3',
          lesson.template,
          lesson.kind,
          lesson.why,
          JSON.stringify(reasonRefs),
          lesson.estMinutes,
          job.id,
          stepId, stepRole,
          ...args,
          targetId,
          job.learner_id,
          ...(known ? [known.revision] : []),
        ),
    );
    if(context.roadmapProtocol===2&&stepRole==='intro'&&stepId)guards.push(guardRoadmapIntroduction(db,job.learner_id,targetId,stepId,job.id,token));
    if(stepRole==='intro'&&stepId)statements.push(openRoadmapStep(db,job.learner_id,targetId,stepId,id,stamp));
    for (const [i, item] of resolved.items.entries())
      statements.push(
        db
          .prepare(
            `INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at,stimulus,audio_hash_f,audio_hash_m)
             SELECT ?,?,?,?,?,?,?,?,?,?,?,'plan',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM learning_lessons WHERE id=?) AND ${gate}`,
          )
          .bind(
            id,
            item.id,
            job.learner_id,
            targetId,
            lesson.stages.find((st) => st.itemIds.includes(item.id))!.stage,
            item.activity,
            item.input,
            JSON.stringify(item.skills),
            item.difficulty,
            item.key ? 1 : 0,
            hashes[i],
            JSON.stringify(managedEngine ? {...item, rubric:undefined} :
              'audio' in item && item.audio ? { ...item, audio: { ...item.audio, ...audio.assets.get(item.id) } } : item),
            stamp,
            ...audioColumns(audio.assets.get(item.id)),
            id,
            ...args,
          ),
      );
    if (context.goalAssignment && scenario)
      statements.push(...await goalAssignmentWrites(db,job,id,resolved,scenario,resolve,token,issue,path+'/goalAssignment',context));
    if (managedEngine)
      statements.push(...managedEngineSeal(db,{lessonId:id,jobId:job.id,token,learnerId:job.learner_id,subjectId:targetId,goal:!!context.goalAssignment}));
    statements.push(
      db
        .prepare(
          `UPDATE learner_requests SET status='done',result_lesson_id=?,response_note=?,processed_at=? WHERE id=? AND learner_id=? AND status IN ('queued','in_job') AND EXISTS(SELECT 1 FROM learning_lessons WHERE id=?)
          ${managedEngine || adaptiveExtra ? "AND job_id=? AND subject_id=? AND kind='extra_practice' AND result_lesson_id IS NULL" : ''}
          ${managedEngine ? 'AND EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=?)' : ''} AND ${gate}`,
        )
        .bind(id, context.adaptive?.reason ?? e.reason, stamp, e.requestId, job.learner_id, id,
          ...(managedEngine || adaptiveExtra ? [job.id,targetId] : []), ...(managedEngine ? [id] : []), ...args),
    );
    if (managedEngine || adaptiveExtra) statements.push(db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?,EXISTS(SELECT 1 FROM learner_requests
        WHERE id=? AND learner_id=? AND subject_id=? AND job_id=? AND status='done' AND result_lesson_id=?)
      WHERE ${gate}`).bind(token+':extra-receipt:'+id,e.requestId,job.learner_id,targetId,job.id,id,...args));
  }
  return { statements, guards, savedIds };
}
