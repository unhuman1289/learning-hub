import type { OriginalSet } from '../../audio/listening-original-voices.ts';
import type { AudioReadBucket } from '../../audio/content-receipt.ts';
import { sealListeningPackage } from '../managed-listening.ts';
import { managedEngineSeal, managedLanguageReader } from '../managed-engine.ts';
import { OriginalAudioMissing, audioColumns, resolveLessonAudio, verifyVersionedLessonAudio, type LessonAudio } from '../../audio/lesson.ts';
import { openAiLeaseClientId } from '../assessment-recovery.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../../automation/privacy.ts';
import type { PlanContext, PlanResult } from '../../contracts/ai-common.ts';
import type { LanguagePlanResult, LanguageSkill } from '../../contracts/language-plan.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import { sha256Hex } from '../../hash.ts';
import { addDays } from '../../learner-model/rules.ts';
import { promptHash } from '../../lesson-v2/store.ts';
import { validateLessonPackage } from '../../lesson-v2/validate.ts';
import { assessesRescheduling, plannedDiscussion, serverSpeakingActivity } from '../../speaking/contracts.ts';
import { findPendingSpeakingCall, readySpeakingLocale, type SpeakingBindings } from '../../speaking/store.ts';
import { itemPolicy } from '../../subjects/item-kinds.ts';
import { canonical, type Job } from '../context/common.ts';
import type { ValidationIssue } from './plan.ts';
import { dueLanguageRecall, guardLanguageRecall } from '../language-recall.ts';
import { DailyContextChanged } from '../daily-context.ts';

type Assignment = {
  id: string;
  skill: LanguageSkill;
  readerId: string | null;
  scenario: string | null;
  minutes: number;
  itemIds: string[];
  audioRefs: [string, string, string][];
  label?: string;
};
const speakingMinutes = 5;

async function stableId(prefix: string, jobId: string, skill: LanguageSkill) {
  return prefix + (await sha256Hex(jobId + ':' + skill)).slice(0,20);
}

function containsUnsafeScenario(entry: Extract<LanguagePlanResult['assignments'][number],{type:'call'}>) {
  const {locale,maxSeconds,...words} = entry.scenario;
  void locale;
  void maxSeconds;
  const text = Object.values(words).flat().join('\n');
  return containsContactDetails(text) || containsPossibleClinicalIdentifier(text,'clinical');
}

export async function prepareLanguagePlan(db: EvidenceDb, job: Job, context: PlanContext, result: PlanResult,
  token: string, now: Date, bucket: AudioReadBucket | undefined, speaking: SpeakingBindings, originals?: OriginalSet,
) {
  const errors: ValidationIssue[] = [];
  const statements: ReturnType<EvidenceDb['prepare']>[] = [];
  const guards: ReturnType<EvidenceDb['prepare']>[] = [];
  const planned: Assignment[] = [];
  const language = context.languagePlan, plan = result.languagePlan, subject = context.subjects[0];
  const journey = language?.protocol===2 && plan?.protocol===2 ? {context:language,plan} : null;
  let journeyReceipt: {
    id: string; title: string; situation: string; goal: string; locale: string; createdAt: string;
    steps: { assignmentId: string; label: string; optional: boolean }[];
  } | null = null;
  let speakingWithdrawn = false;
  const issue = (path: string, code: string, message: string) => errors.push({path,code,message});
  const remainingMinutes = () => (language?.maxMinutes ?? 0) - planned.reduce((sum, entry) => sum + entry.minutes, 0);
  const ready = () => ({
    errors,statements,guards,
    languageOutcome: {
      subjectId: language?.subjectId ?? job.subject_id,
      learningDay: job.learning_day,
      lanes: (language?.lanes ?? []).map(lane => {
        const assignment = planned.find(entry=>entry.skill===lane.skill);
        if (lane.skill === 'speak' && speakingWithdrawn)
          return {skill:lane.skill,status:'ineligible',reason:'call_unavailable',assignmentId:null,readerLessonId:null};
        return {
          skill: lane.skill,
          status: assignment ? 'saved' : lane.available ? 'not_selected' : 'ineligible',
          reason: assignment ? null : !lane.available ? lane.reason :
            remainingMinutes() < (lane.skill === 'speak' ? speakingMinutes : 5) ? 'below_minutes' : plan?.reason,
          assignmentId: assignment?.id ?? null,
          readerLessonId: assignment?.readerId ?? null,
          ...(assignment && {artifact:{
            scenario:assignment.scenario,itemIds:assignment.itemIds,audioRefs:assignment.audioRefs,
          }}),
        };
      }),
      reason: plan?.reason ?? '',
      ...(job.journey_version===1 && {journey:journeyReceipt}),
    },
  });
  if (!language || !plan || !subject || job.purpose !== 'daily' || job.language_plan !== 1 ||
      language.protocol !== (job.journey_version===1 ? 2 : 1) || plan.protocol !== language.protocol ||
      context.subjects.length !== 1 || subject.subjectId !== job.subject_id || plan.subjectId !== language.subjectId ||
      subject.revision !== plan.expectedRevision || result.subjects.length || result.explorations.length) {
    issue('/languagePlan','language_protocol','Lượt này chỉ giao bài theo kỹ năng cho đúng sổ trong ngữ cảnh.');
    return ready();
  }
  if (new Set(plan.assignments.map(entry=>entry.skill)).size !== plan.assignments.length) {
    issue('/languagePlan/assignments','language_lane','Mỗi kỹ năng chỉ nhận một bài.');
    return ready();
  }
  if (journey) {
    const {priority,speakingTopic} = journey.context;
    const {scenario,assignments} = journey.plan;
    const readers = assignments.filter(entry=>entry.type==='reader');
    const call = assignments.find(entry=>entry.type==='call');
    const anchor = readers[0]?.anchor;
    const normalize = (text:string) => text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,' ');
    const mentions = (text:string, phrase:string) => normalize(text).includes(normalize(phrase));
    const validScenario = priority && scenario && anchor &&
      assignments[0]?.skill===priority && mentions(scenario.situation,anchor) &&
      !containsContactDetails(Object.values(scenario).join(' ')) &&
      !containsPossibleClinicalIdentifier(Object.values(scenario).join(' '),'clinical');
    if (priority ? !validScenario : !!scenario || assignments.length>0 || !journey.plan.reason) {
      issue('/languagePlan','journey_core','Bài cần một tình huống chung và bước chính do sổ chọn.');
      return ready();
    }
    if (speakingTopic && priority && (!call || !scenario ||
        (scenario.title!==speakingTopic.title || scenario.goal!==speakingTopic.goal || !scenario.situation.startsWith(speakingTopic.situation)) || canonical(call.scenario)!==canonical(speakingTopic) ||
        !assessesRescheduling(speakingTopic) || assignments.at(-1)!==call) || !speakingTopic && !!call) {
      issue('/languagePlan','language_scenario','Bước nói tùy chọn phải nối tiếp đúng tình huống đã được cấp.');
      return ready();
    }
    for (const [index,entry] of readers.entries()) {
      const firstActivity = entry.lesson.stages.findIndex(stage=>stage.itemIds.length);
      const materialStage = entry.lesson.template==='reading' ? 'read' : 'sheet';
      const hasMaterial = entry.lesson.stages.slice(0,firstActivity).some(stage=>stage.stage===materialStage);
      const material = entry.lesson.sections.map(section=>section.text).join(' ') + ' ' +
        (entry.lesson.sheet?.examples.filter(example=>example.correct).map(example=>example.text).join(' ') ?? '');
      if (!anchor || normalize(entry.anchor)!==normalize(anchor) || !hasMaterial || !mentions(material,anchor) ||
        !entry.lesson.items.some(item=>item.id!==entry.recallItemId && mentions(item.prompt+' '+(item.instructions ?? ''),anchor))) {
        issue('/languagePlan/assignments/'+index,'journey_continuity','Cho xem ví dụ hoặc ngữ liệu trước khi làm và dùng lại cùng chi tiết tình huống.');
      }
    }
  }
  // The snapshot authorizes what the runner could propose. Current readiness controls what we deliver.
  if (language.speakingLocale && language.lanes.some(lane=>lane.skill==='speak' && lane.available)) {
    speakingWithdrawn = await readySpeakingLocale(db,speaking,job.learner_id,subject.subjectId) !== language.speakingLocale ||
      !!await findPendingSpeakingCall(db,job.learner_id);
  }
  const expertise = new Set(subject.skills.filter(skill=>skill.status!=='retired').map(skill=>skill.skillId));
  const promptHashes = new Set<string>();
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  const stamp = now.toISOString();
  for (const [index,entry] of plan.assignments.entries()) {
    const path = '/languagePlan/assignments/' + index;
    if (!language.lanes.some(lane=>lane.skill===entry.skill && lane.available)) {
      issue(path,'language_lane','Kỹ năng này chưa đủ điều kiện nhận bài.');
      continue;
    }
    const id = await stableId('la_',job.id,entry.skill);
    if (subject.sourceScope === 'notebook' && entry.skill !== 'read') {
      issue(path,'notebook_sources','Lượt này chỉ soạn bài có nguồn gắn với sổ.');
      continue;
    }
    if (entry.type === 'call') {
      if (!language.speakingLocale || entry.scenario.locale !== language.speakingLocale || containsUnsafeScenario(entry)) {
        issue(path,'language_scenario','Kịch bản hoặc ngôn ngữ không phù hợp với sổ.');
        continue;
      }
      if (speakingWithdrawn) continue;
      // A completion check is tied to a server-defined activity, while the planner selects when Speak is useful.
      // A planner-proposed discussion keeps only its topic words; otherwise the server picks one of its own
      // role-plays or discussions. Journeys keep their prepared role-play.
      const scenario=journey?.context.speakingTopic ?? (entry.scenario.mode==='discussion'
        ? plannedDiscussion(language.speakingLocale,entry.scenario)
        : serverSpeakingActivity(language.speakingLocale,Number.parseInt(id.at(-1)!,16)));
      planned.push({id,skill:entry.skill,readerId:null,scenario:JSON.stringify(scenario),minutes:speakingMinutes,itemIds:[],audioRefs:[],label:journey?.plan.assignments[index]?.label});
      continue;
    }
    let lesson = entry.lesson;
    const managedText = subject.sensitivity === 'normal' && managedLanguageReader(context,subject.subjectId,entry.skill);
    if (managedText && lesson.engineRevision !== 2)
      issue(path+'/lesson/engineRevision','schema','Bài văn bản cần dùng phiên bản chấm đã được cấp.');
    if (lesson.kind !== 'new') issue(path+'/lesson/kind','language_lane','Bài chính mới cần đúng loại bài.');
    const [minItems,maxItems] = journey ? [1,3] : [3,10];
    if (lesson.items.length<minItems || lesson.items.length>maxItems)
      issue(path+'/lesson/items','size_limit',`Mỗi bước có từ ${minItems} đến ${maxItems} câu.`);
    if (entry.skill === 'read') {
      const ids = new Set(entry.sourceIds ?? []);
      const sources = language.readingSources.filter(source=>ids.has(source.id));
      if (lesson.template !== 'reading' || !lesson.sections.some(section=>section.text.trim()) || lesson.sources.length ||
        !ids.size || ids.size !== entry.sourceIds?.length || sources.length !== ids.size) {
        issue(path+'/lesson','language_reading','Bài Đọc cần ngữ liệu và ID nguồn đã mở do Hub cấp.');
        continue;
      }
      lesson = {...lesson,sources:sources.map(({title,url,readScope,retrievedAt,publishedAt})=>({title,url,readScope,retrievedAt,publishedAt}))};
    } else if (entry.sourceIds?.length) {
      issue(path+'/sourceIds','language_reading','Chỉ bài Đọc chọn nguồn cho lượt này.');
    }
    if (entry.skill === 'write' && (lesson.gradingMode !== 'whole-lesson' ||
      !lesson.items.some(item=>(item.input==='short' || item.input==='long') && item.rubric?.length)))
      issue(path+'/lesson/gradingMode','language_writing','Bài Viết cần câu trả lời tự nhập và rubric chấm cuối bài.');
    const requestedAudio = lesson.items.filter(item=>item.audio);
    if (entry.skill === 'listen'
      ? !language.listeningLocale || !requestedAudio.length || requestedAudio.some(item=>item.audio?.lang!==language.listeningLocale)
      : requestedAudio.length > 0) {
      issue(path+'/lesson/items','language_audio','Asset nghe phải khớp ngôn ngữ và chỉ nằm trong bài Nghe.');
      continue;
    }
    const checked = validateLessonPackage(lesson, {
      maxDifficulty:subject.limits.maxDifficulty,sensitivity:subject.sensitivity,subjectTitle:subject.title,
      frameworkKey:subject.framework?.key,itemKinds:subject.limits.itemKinds ?? itemPolicy(subject.framework?.key).kinds,adaptive:true,aiSizes:true,managedEngine:managedText,
      ...(entry.skill==='listen' && language.listeningLocale ? {listening:{min:1,max:4},listeningLocale:language.listeningLocale} : {}),
    });
    if (!checked.lesson) {
      for (const error of checked.issues) issue(path+'/lesson'+error.path,error.code,error.message);
      continue;
    }
    if (checked.lesson.contract !== 'lesson-package/3') {
      issue(path+'/lesson','language_protocol','Bài theo kỹ năng cần đúng phiên bản.');
      continue;
    }
    let validated = checked.lesson;
    if (entry.recallItemId) {
      const recall = validated.items.find(item => item.id === entry.recallItemId);
      const last = validated.stages.filter(stage => stage.itemIds.length).at(-1);
      const target = language.recallTarget;
      if (!target || target.lane !== entry.skill || !recall ||
        recall.skills.length !== 1 || recall.skills[0] !== target.skillId || recall.activity !== 'recall' ||
        recall.hints.length || recall.input === 'long' || recall.attachment !== 'none' || !recall.estMinutes || recall.estMinutes > 2 ||
        validated.estMinutes - recall.estMinutes < 5 ||
        validated.items.at(-1)?.id !== recall.id || (entry.skill === 'listen' && !recall.audio) ||
        last?.stage !== 'independent' || last.itemIds.at(-1) !== recall.id ||
        validated.template !== 'skill' || !validated.sheet ||
        !validated.stages.slice(0, validated.stages.indexOf(last)).some(stage => stage.stage === 'sheet')) {
        issue(path+'/recallItemId','language_recall','Câu ôn cuối cần kỹ năng đúng hạn, ngữ liệu hướng dẫn và tối đa 2 phút tự làm.');
        continue;
      }
      const current = await dueLanguageRecall(db, job.learner_id, subject.subjectId, job.learning_day, [target.lane]);
      if (current?.skillId !== target.skillId) throw new DailyContextChanged();
      guards.push(guardLanguageRecall(db, job.learner_id, subject.subjectId, job.learning_day, target, job.id, token));
      validated = { ...validated, why: ('Có một câu tự ôn kỹ năng đến hạn ở cuối bài. ' + validated.why).slice(0, 400) };
    }
    const refs = [...validated.targetSkills,...validated.items.flatMap(item=>[
      ...item.skills,...(item.rubric ?? []).flatMap(criterion=>criterion.skill ? [criterion.skill] : []),
    ])];
    if (refs.some(skill=>!expertise.has(skill))) issue(path+'/lesson','unknown_reference','Bài có kỹ năng ngoài sổ.');
    const readerId = await stableId('les_',job.id,entry.skill);
    const audio = requestedAudio.length ? await resolveLessonAudio(db,validated,context.tts,bucket,job.lease_client_id === openAiLeaseClientId, originals, context.audioLessonKeys?readerId:undefined)
      .catch(error => {
        if (error instanceof OriginalAudioMissing) return {lesson:validated,assets:new Map<string,LessonAudio>()};
        throw error;
      })
      : {lesson:validated,assets:new Map<string,LessonAudio>()};
    if (requestedAudio.length !== audio.assets.size) {
      issue(path+'/lesson/items','language_audio_missing','Chưa lưu đủ hai giọng cho bài Nghe.');
      continue;
    }
    const revisedListening = entry.skill === 'listen' && !entry.recallItemId ?
      sealListeningPackage(validated, audio.assets, requestedAudio.length, context, subject.subjectId, 'language') : undefined;
    if (revisedListening && !await verifyVersionedLessonAudio(db,bucket,audio.assets)) {
      issue(path+'/lesson/items','language_audio_missing','Chưa xác nhận đủ hai bản âm thanh.');
      continue;
    }
    const managedEngine = managedText || !!revisedListening;
    if (revisedListening) validated = revisedListening;
    const itemHashes = await Promise.all(validated.items.map(item=>promptHash(item.prompt)));
    for (const hash of itemHashes) {
      if (promptHashes.has(hash)) issue(path+'/lesson/items','duplicate_item','Các bài trong lượt này có câu giống nhau.');
      promptHashes.add(hash);
    }
    const itemIds = validated.items.map(item=>item.id);
    const audioRefs: Assignment['audioRefs'] = [...audio.assets].map(([itemId,asset])=>[itemId,asset.hashF,asset.hashM]);
    planned.push({id,skill:entry.skill,readerId,scenario:null,minutes:validated.estMinutes,itemIds,audioRefs,label:journey?.plan.assignments[index]?.label});
    statements.push(db.prepare(`INSERT INTO learning_lessons
      (id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,reason,reason_refs,est_minutes,origin_job_id,language_skill)
      SELECT ?,?,?,?,?,?,'3',?,?, 'primary',?,?,?,?,? WHERE ${gate}`)
      .bind(readerId,job.learner_id,subject.subjectId,JSON.stringify(validated),job.learning_day,stamp,validated.template,
        validated.kind,validated.why,JSON.stringify(validated.reasonRefs),validated.estMinutes,job.id,entry.skill,job.id,token));
    const itemRows = validated.items.map((item,itemIndex) => {
      const stage = validated.stages.find(stage=>stage.itemIds.includes(item.id))!.stage;
      const [stimulus,hashF,hashM] = audioColumns(audio.assets.get(item.id));
      return {id:item.id,stage,activity:item.activity,input:item.input,skills:item.skills,difficulty:item.difficulty,
        autoGradable:item.key ? 1 : 0,hash:itemHashes[itemIndex],payload:managedEngine ? {...item,rubric:undefined} : item,stimulus,hashF,hashM};
    });
    statements.push(db.prepare(`INSERT INTO lesson_items
      (lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at,stimulus,audio_hash_f,audio_hash_m)
      SELECT ?,json_extract(row.value,'$.id'),?,?,json_extract(row.value,'$.stage'),json_extract(row.value,'$.activity'),
        json_extract(row.value,'$.input'),json_extract(row.value,'$.skills'),json_extract(row.value,'$.difficulty'),
        json_extract(row.value,'$.autoGradable'),json_extract(row.value,'$.hash'),'plan',json_extract(row.value,'$.payload'),?,
        json_extract(row.value,'$.stimulus'),json_extract(row.value,'$.hashF'),json_extract(row.value,'$.hashM')
      FROM json_each(?) row WHERE EXISTS(SELECT 1 FROM learning_lessons WHERE id=?) AND ${gate}`)
      .bind(readerId,job.learner_id,subject.subjectId,stamp,JSON.stringify(itemRows),readerId,job.id,token));
    if (managedEngine)
      statements.push(...managedEngineSeal(db,{lessonId:readerId,jobId:job.id,token,learnerId:job.learner_id,subjectId:subject.subjectId,goal:false}));
  }
  if (remainingMinutes() < 0)
    issue('/languagePlan/assignments','language_minutes','Tổng phút giao bài vượt thời lượng sổ.');
  if (promptHashes.size && await db.prepare(`SELECT 1 FROM lesson_items WHERE learner_id=? AND subject_id=? AND created_at>=?
       AND prompt_hash IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .bind(job.learner_id,subject.subjectId,addDays(job.learning_day,-89),JSON.stringify([...promptHashes])).first())
    issue('/languagePlan/assignments','duplicate_item','Lượt này có câu đã giao gần đây.');

  const payload = JSON.stringify(planned);
  statements.push(db.prepare(`INSERT INTO language_assignments
    (id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,scenario,est_minutes,created_at)
    SELECT json_extract(value,'$.id'),?,?,?,json_extract(value,'$.skill'),?,
      json_extract(value,'$.readerId'),json_extract(value,'$.scenario'),json_extract(value,'$.minutes'),?
    FROM json_each(?) WHERE ${gate}`)
    .bind(job.learner_id,subject.subjectId,job.learning_day,job.id,stamp,payload,job.id,token));

  // Check all of the chosen rows and their exact saved artifacts. This guard
  // runs after the writes and aborts the same batch, including successful lanes.
  statements.push(db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    SELECT ?,
      (SELECT count(*) FROM language_assignments WHERE job_id=? AND learner_id=? AND subject_id=? AND learning_day=?)=?
      AND (SELECT count(*) FROM learning_lessons WHERE origin_job_id=?)=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS(
        SELECT 1 FROM language_assignments a
        WHERE a.id=json_extract(expected.value,'$.id') AND a.job_id=? AND a.learner_id=? AND a.subject_id=? AND a.learning_day=?
          AND a.slot='primary' AND a.skill=json_extract(expected.value,'$.skill') AND a.est_minutes=json_extract(expected.value,'$.minutes')
          AND a.reader_lesson_id IS json_extract(expected.value,'$.readerId') AND a.scenario IS json_extract(expected.value,'$.scenario')
          AND (a.reader_lesson_id IS NULL OR EXISTS(
            SELECT 1 FROM learning_lessons l
            WHERE l.id=a.reader_lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id AND l.assigned_date=a.learning_day
              AND l.language_skill=a.skill AND l.slot='primary' AND l.origin_job_id=a.job_id
              AND (SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id)=json_array_length(expected.value,'$.itemIds')
              AND NOT EXISTS(SELECT 1 FROM json_each(expected.value,'$.itemIds') item WHERE NOT EXISTS(
                SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.item_id=item.value
                  AND i.learner_id=a.learner_id AND i.subject_id=a.subject_id
              ))
              AND NOT EXISTS(SELECT 1 FROM json_each(expected.value,'$.audioRefs') asset WHERE NOT EXISTS(
                SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.item_id=json_extract(asset.value,'$[0]')
                  AND i.audio_hash_f=json_extract(asset.value,'$[1]') AND i.audio_hash_m=json_extract(asset.value,'$[2]')
              ))
          ))
      ))
    WHERE ${gate}`)
    .bind(token+':language-assignment',job.id,job.learner_id,subject.subjectId,job.learning_day,planned.length,job.id,planned.filter(entry=>entry.readerId).length,payload,
      job.id,job.learner_id,subject.subjectId,job.learning_day,job.id,token));
  if (journey?.plan.scenario && planned.length && errors.length===0) {
    const id = 'jour_' + (await sha256Hex(job.id)).slice(0,20);
    const {title,situation,goal} = journey.plan.scenario;
    const steps = planned.map(entry=>({assignmentId:entry.id,label:entry.label!,optional:entry.skill==='speak'}));
    journeyReceipt = {id,title,situation,goal,locale:language.targetLanguage,createdAt:stamp,steps};
    statements.push(
      db.prepare(`INSERT INTO language_journeys(id,learner_id,subject_id,learning_day,job_id,title,situation,goal,locale,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${gate}`)
        .bind(id,job.learner_id,subject.subjectId,job.learning_day,job.id,title,situation,goal,language.targetLanguage,stamp,job.id,token),
      db.prepare(`INSERT INTO language_journey_steps(journey_id,ordinal,assignment_id,label,optional)
        SELECT ?,key,json_extract(value,'$.assignmentId'),json_extract(value,'$.label'),json_extract(value,'$.optional')
        FROM json_each(?) WHERE ${gate}`).bind(id,JSON.stringify(steps),job.id,token),
      db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,
        EXISTS(SELECT 1 FROM language_journeys WHERE id=? AND job_id=? AND title=? AND situation=? AND goal=? AND locale=? AND created_at=?)
        AND (SELECT count(*) FROM language_journey_steps WHERE journey_id=?)=?
        AND EXISTS(SELECT 1 FROM language_journey_steps WHERE journey_id=? AND ordinal=0 AND optional=0)
        AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS(
          SELECT 1 FROM language_journey_steps st WHERE st.journey_id=? AND st.ordinal=expected.key
            AND st.assignment_id=json_extract(expected.value,'$.assignmentId') AND st.label=json_extract(expected.value,'$.label')
            AND st.optional=json_extract(expected.value,'$.optional') AND st.revision=0 AND st.deferred_at IS NULL
        )) WHERE ${gate}`).bind(token+':journey',id,job.id,title,situation,goal,language.targetLanguage,stamp,
          id,steps.length,id,JSON.stringify(steps),id,job.id,token),
    );
  }
  return ready();
}
