import { fileURLToPath } from 'node:url';
import { accessSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import '../../scripts/wrangler-env.mjs';
import { ASSISTED_LESSONS, AUDIO, FRAMED_WAV_LESSONS, DICTATION_RETRY_LESSON, HELP_PANEL_LISTENING_LESSON, KEYBOARD_LISTENING_LESSONS, LISTENING_LESSON, TRANSCRIPT_LIFECYCLE_LESSON, VOICE_HASHES, WAV_LESSONS, WAV_SECONDS } from './fixtures/listening.mjs';
import { READER_CHROME_LESSON } from './fixtures/reader-dock.mjs';
import { runLocalD1 } from '../../scripts/local-db.mjs';
import { pcmWav } from '../../lib/audio/wav.ts';
import { discussionTopic, issueSpeakingScenario, practiceTopic } from '../../lib/speaking/contracts.ts';
import { berlinDay } from '../../lib/daily-policy.ts';
import { addDays } from '../../lib/learner-model/rules.ts';
import { previousProfileWeek } from '../../lib/subjects/notebook-memory-evidence.ts';
import { childFractionFixture } from './local-fraction-review-fixture.mjs';
import { memoryEvidenceFixture } from '../notebook-memory-evidence-fixture.mjs';

import { appointmentStep,journeyBook,journeyId,readId,scenario,skillId,writeId } from '../fixtures/language-journey.mjs';

const state = process.env.LEARNING_HUB_DEMO_STATE;
if (!state?.startsWith('.wrangler/e2e-')) throw new Error('Expected an isolated local E2E database.');
accessSync('dist/server/wrangler.json');
process.env.LEARNING_HUB_LOCAL_STATE = state;
runLocalD1(['execute', 'learning-hub', '--command', `
 INSERT OR IGNORE INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
 SELECT id,1,0,'e2e-fixture','2026-01-01T00:00:00Z' FROM subjects WHERE id='sub_55555555555555555555';
 INSERT OR IGNORE INTO ai_control_initialization(id,initialized_at) VALUES(1,'2026-01-01T00:00:00Z');
`]);
if (process.env.E2E_CHILD_FRACTIONS === '1') {
  runLocalD1(['execute','learning-hub','--command',childFractionFixture()]);
  if (process.env.E2E_CHILD_FRACTIONS_GRANT === '1') runLocalD1(['execute','learning-hub','--command',`
    DELETE FROM guardians WHERE learner_id='demo-ech';
    UPDATE user SET role='admin' WHERE id='demo-adult';
    INSERT OR IGNORE INTO speaking_profile_verifications(learner_id,account_id) VALUES('demo-adult','demo-adult');
    UPDATE subjects SET learning_purpose=NULL,source_scope=NULL WHERE id='sub_07100000000000000011';
  `]);
}
if (process.env.E2E_NOTEBOOK_VISUAL === '1') {
  runLocalD1(['execute', 'learning-hub', '--command', `
    INSERT INTO subjects(id,learner_id,title,template,status,legacy_track,created_by,created_at,updated_at)
    VALUES
      ('sub_92000000000000000001','demo-adult','Sổ mới Chrome','skill','active',NULL,'demo-adult','t','t'),
      ('sub_92000000000000000002','demo-adult','Sổ mới WebKit','skill','active',NULL,'demo-adult','t','t'),
      ('sub_92000000000000000005','demo-adult','Sổ kiểu cũ Chrome','skill','active','Deutsch','demo-adult','t','t'),
      ('sub_92000000000000000006','demo-adult','Sổ kiểu cũ WebKit','skill','active','AI','demo-adult','t','t');
    INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
      SELECT id,1,0,'e2e-fixture','t' FROM subjects WHERE id IN ('sub_92000000000000000001','sub_92000000000000000002');
  `]);
}
if (process.env.E2E_WEEKLY_AI_DESIGNATION === '1') {
  runLocalD1(['execute', 'learning-hub', '--command', `
    INSERT INTO subjects(id,learner_id,title,template,status,topic_key,learning_purpose,target_language,source_scope,created_by,created_at,updated_at)
    VALUES
      ('sub_92000000000000000011','demo-adult','Sổ kiến thức chưa chọn','skill','active','python','knowledge',NULL,'supplemental','demo-adult','t','t'),
      ('sub_92000000000000000012','demo-adult','Sổ SDK Safari','skill','active','python','knowledge',NULL,'supplemental','demo-adult','t','t'),
      ('sub_92000000000000000013','demo-adult','Sổ SDK Chrome','skill','active','python','knowledge',NULL,'supplemental','demo-adult','t','t'),
      ('sub_92000000000000000014','demo-adult','Sổ đóng nguồn công khai','skill','active','de-cefr','language','de-DE','notebook','demo-adult','t','t');
    INSERT INTO weekly_ai_reference_consents(subject_id,learner_id,version,opted_in_at,ai_designated)
      SELECT id,learner_id,1,'2026-12-01T10:00:00Z',1 FROM subjects
      WHERE id IN ('sub_92000000000000000012','sub_92000000000000000013');
    INSERT INTO weekly_ai_references(release_id,tag,url,published_at,retrieved_at)
    VALUES(1,'v0.12.0','https://github.com/openai/openai-agents-python/releases/tag/v0.12.0','2026-12-08T10:00:00Z','2026-12-13T04:10:00Z');
  `]);
}
if (process.env.E2E_LEARN_PROFILE === '1') {
  runLocalD1(['execute', 'learning-hub', '--file',
    fileURLToPath(new URL('../fixtures/learn-profile-demo.sql', import.meta.url))]);
  const firstStep = process.env.E2E_PROFILE_FIRST_STEP === '1';
  if (firstStep || process.env.E2E_MANUAL_PROFILE === '1') {
    const sha = execFileSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Expected the checked-out Profile SHA.');
    process.env.E2E_PROFILE_SHA = sha;
    const epoch = firstStep ? 'e'.repeat(32) : 'browser-fixture';
    runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO notebook_learn_activations(deployment_id,activation_id) VALUES('learning-hub-local','${'d'.repeat(32)}');
    INSERT INTO notebook_learn_epochs(subject_id,epoch,generation,form_nonce)
      VALUES('sub_77777777777777777777','${epoch}',1,lower(hex(randomblob(16))));
    ${firstStep ? '' : `INSERT INTO notebook_learn_activations(deployment_id,activation_id,previous_id,app_commit,learner_id,subject_id,epoch)
      VALUES('learning-hub-local','${'b'.repeat(32)}','${'d'.repeat(32)}','${sha}','demo-adult','sub_77777777777777777777','${epoch}');`}
    `]);
  }
}
if (process.env.E2E_TRANSFER_OWNER === '1') {
  runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO subjects(id,learner_id,title,template,status,goal,learning_purpose,framework,level,source_scope,created_by,created_at,updated_at)
    VALUES('sub_45454545454545454545','demo-adult','Sổ phân số thử','skill','active','So sánh phân số dương','knowledge',
      '{"key":"custom","custom":"So sánh phân số lớp 7"}','Lớp 7','supplemental','demo-adult','t','t');
    INSERT INTO speaking_profile_verifications(learner_id,account_id) VALUES('demo-adult','demo-adult');
  `]);
}
if (process.env.E2E_LESSON_ENGINE === '1') {
  const {engineBook,engineSkill,engineGoal,enginePackage,engineFamilies,listeningEngineFixture} = await import('../fixtures/lesson-engine.mjs');
  const {acceptanceFamilies,rollbackProbe,legacyControl,extraBook} = await import('../fixtures/lesson-engine-acceptance.mjs');
  const books = [{book:engineBook,skill:engineSkill,label:'Đọc dữ kiện thử'},...acceptanceFamilies,rollbackProbe,legacyControl,extraBook];
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  runLocalD1(['execute','learning-hub','--command',books.map(({book,skill,label})=>`
    INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
      VALUES('${book}','demo-adult',${literal(label)},'skill','active','${engineGoal}',${book===engineBook ? "'AI'" : 'NULL'},1,'demo-adult','t','t');
    INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('${skill}','${book}','demo-adult','engine','Đọc dữ kiện','active','user','t','t');
    ${book===engineBook ? '' : `
      WITH steps(ord,title) AS (VALUES (1,'Đọc dữ kiện'),(2,'So sánh bằng chứng'),(3,'Giải thích kết quả'),(4,'Kiểm lại kết luận')
        ${book===extraBook.book ? ",(5,'Vận dụng phép chia')" : ''})
      INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
      SELECT '${book}:s'||ord,'demo-adult','${book}',ord,title,title,json_array('${skill}'),1,'planned','user','t','t' FROM steps;`}
  `).join('\n')]);
  const {book,skill,lesson,hashF,hashM,transcript,answer} = listeningEngineFixture;
  const pkg = enginePackage(skill,engineFamilies[0]);
  pkg.listeningRevision = 1;
  Object.assign(pkg.items[1],{
    prompt:'Wo endet die Fahrt heute?',solution:answer,
    audio:{lang:'de-DE',lines:[{speaker:'a',text:transcript}],rate:1,maxPlays:2,transcript:'after_answer',
      hashF,hashM,durationMs:600},
  });
  const sql = (value) => literal(JSON.stringify(value));
  const statements = `
    INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at)
      VALUES('${book}','demo-adult','Sổ nghe phiên bản thử','skill','active','Nghe chỉ dẫn ngắn','demo-adult','t','t');
    INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('${skill}','${book}','demo-adult','listen','Hiểu chỉ dẫn','active','user','t','t');
    INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES('${hashF}','de-DE',1,'["fixture-f"]',600,1,'audio/${hashF}.wav','fixture','t'),
        ('${hashM}','de-DE',1,'["fixture-m"]',600,1,'audio/${hashM}.wav','fixture','t');
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,reason,est_minutes,language_skill)
      VALUES('${lesson}','demo-adult','${book}',${sql(pkg)},'${berlinDay()}','t','3','skill','new','primary','Bài nghe thử',5,'listen');
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at,stimulus,audio_hash_f,audio_hash_m)
      SELECT '${lesson}',json_extract(value,'$.id'),'demo-adult','${book}','independent',json_extract(value,'$.activity'),
        json_extract(value,'$.input'),json_extract(value,'$.skills'),json_extract(value,'$.difficulty'),json_type(value,'$.key') IS NOT NULL,
        'fixture-'||json_extract(value,'$.id'),'plan',json_remove(value,'$.rubric'),'t',
        CASE WHEN json_type(value,'$.audio')='object' THEN 'audio' ELSE 'text' END,
        json_extract(value,'$.audio.hashF'),json_extract(value,'$.audio.hashM')
      FROM json_each(${sql(pkg)},'$.items');
    INSERT INTO lesson_engine_seals(lesson_id,goal_metadata_hash) VALUES('${lesson}','');
  `;
  for (const statement of statements.trim().split(/;\s*/).filter(Boolean)) {
    runLocalD1(['execute','learning-hub','--command',statement]);
  }
}
if (process.env.E2E_GOAL_ASSIGNMENT === '1') {
  // Isolated reader fixture for source labels and the notebook's saved citations.
  runLocalD1(['execute','learning-hub','--command',`
    UPDATE learning_lessons SET payload=json_insert(payload,
      '$.sources[#]',json_object('title','Nguồn toàn văn thử','url','https://fixture.example.test/full',
        'readScope','full','retrievedAt','2026-10-13T08:00:00Z','publishedAt',NULL),
      '$.sources[#]',json_object('title','Nguồn một phần thử','url','https://fixture.example.test/partial',
        'readScope','partial','retrievedAt','2026-10-13T08:00:00Z','publishedAt',NULL),
      '$.sources[#]',json_object('title','Nguồn tóm tắt thử','url','https://fixture.example.test/abstract',
        'readScope','abstract','retrievedAt','2026-10-13T08:00:00Z','publishedAt',NULL)
    ) WHERE id='les_00000000000000000007' AND user_id='demo-adult';
    INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,situation,skill_ids,requires,band,kind,status,origin,created_at,updated_at)
      SELECT 'citation-fixture-step',learner_id,subject_id,1,'Đọc nguồn thử','Đối chiếu nguồn','',json_array(id),'[]',1,
        'new','planned','migration','2026-10-13T08:00:00Z','2026-10-13T08:00:00Z'
      FROM skills WHERE subject_id='sub_77777777777777777777' AND learner_id='demo-adult' LIMIT 1;
  `]);
}
if (process.env.E2E_LISTEN_DEFAULT === '1') {
  // An active adult German notebook where the removed button candidate offered 'Thêm kỹ năng Nghe hiểu'.
  runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO subjects(id,learner_id,title,template,status,goal,learning_purpose,target_language,source_scope,created_by,created_at,updated_at)
      VALUES('sub_10000000000000000099','demo-adult','Deutsch nghe thử','skill','active','Học tiếng Đức để giao tiếp hằng ngày',
        'language','de-DE','supplemental','demo-adult','t','t');
    INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('sk_e2elistendefault01','sub_10000000000000000099','demo-adult','alltag','Giao tiếp hằng ngày','active','user','t','t');
  `]);
}
if (process.env.E2E_TUTOR === '1') process.env.E2E_AI_CONTROLS='1';
if (process.env.E2E_SPEAKING === '1') {
  const day=berlinDay();
  runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES('sub_99999999999999999999','demo-ech','Sổ Quan thoại thử','skill','active','language','zh-CN','demo-ech','t','t');
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,language_plan)
      VALUES('job_77777777777777777777','plan','daily','scheduled','demo-ech','sub_99999999999999999999','${day}',40,'succeeded','synthetic-e2e-mandarin','t','t','2099',1);
    INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
      VALUES('la_77777777777777777777','demo-ech','sub_99999999999999999999','${day}','speak','job_77777777777777777777',
        '${JSON.stringify(practiceTopic('zh-CN'))}',5,'t');
  `]);
}
if (process.env.E2E_SPEAKING_PRACTICE === '1') {
  if (process.env.E2E_SPEAKING_OWNER !== '1' || process.env.E2E_SPEAKING !== '1') throw Error('Speaking fixture required');
  const {practiceAccount}=await import('./speaking-practice-fixture.mjs');
  const day=berlinDay();
  // Same verified-address setup as captions. UI sign-in and consent remain mandatory.
  runLocalD1(['execute','learning-hub','--command',Array.from({length:11},(_,index)=>{
    const {id,label,subjectId,assignmentId,locale}=practiceAccount(index);
    const job=assignmentId.replace('la_','job_');
    const scenario=JSON.stringify(practiceTopic(locale)).replaceAll("'","''");
    const account='demo-mail-'+index;
    return `
      INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status)
        VALUES('${id}','${label}','profile+${id}@local.invalid',0,1000,1000,'learner','active'),
              ('${account}','Demo','${account}@example.test',1,1000,1000,'learner','active');
      INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,display_name) VALUES('${id}',45,'t','adult','${label}');
      INSERT INTO speaking_profile_verifications(learner_id,account_id,verified_at) VALUES('${id}','${account}',1000);
      INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
        VALUES('${subjectId}','${id}','${label}','skill','active','language','${locale}','${id}','t','t');
      INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,language_plan)
        VALUES('${job}','plan','daily','scheduled','${id}','${subjectId}','${day}',40,'succeeded','${job}','t','t','2099',1);
      INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
        VALUES('${assignmentId}','${id}','${subjectId}','${day}','speak','${job}','${scenario}',5,'t');
    `;
  }).join('\n')]);
}
if (process.env.E2E_LH007 === '1') {
  const day=berlinDay();
  runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO subjects(id,learner_id,title,template,status,legacy_track,learning_purpose,target_language,framework,created_by,created_at,updated_at)
      VALUES
        ('sub_10000000000000000001','demo-adult','Deutsch','skill','active',NULL,NULL,NULL,NULL,'demo-adult','t','t'),
        ('sub_10000000000000000002','demo-adult','汉语','skill','active',NULL,NULL,NULL,'{"key":"zh-hsk"}','demo-adult','t','t'),
        ('sub_10000000000000000003','demo-adult','HSK chưa xác minh','skill','active',NULL,NULL,NULL,'{"key":"zh-hsk"}','demo-adult','t','t'),
        ('sub_10000000000000000004','demo-adult','AI & Lập trình','reading','paused',NULL,'knowledge',NULL,NULL,'demo-adult','t','t'),
        ('sub_10000000000000000005','demo-adult','Tim mạch thử','reading','active',NULL,'knowledge',NULL,NULL,'demo-adult','t','t'),
        ('sub_10000000000000000006','demo-ech','Tiếng Đức','skill','active',NULL,NULL,NULL,NULL,'demo-ech','t','t');
    ${readFileSync(new URL('../../drizzle/0048_confirm_existing_language_notebooks.sql', import.meta.url), 'utf8')}

    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,completed_at)
      SELECT 'les_10000000000000000005',user_id,'sub_10000000000000000005',
        json_set(payload,'$.title','Ca tim mạch giả'),'${day}',updated,package_version,template,kind,'primary','${day}T08:00:00Z'
      FROM learning_lessons WHERE id='les_00000000000000000007';
  `]);
}
if (process.env.E2E_LANGUAGE_ASSIGNMENTS === '1') {
  const day=berlinDay();
  runLocalD1(['execute','learning-hub','--command',`
    UPDATE subjects SET legacy_track='Deutsch',learning_purpose=NULL,target_language=NULL
      WHERE id='sub_dddddddddddddddddddd' AND learner_id='demo-ech';
    INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES('sub_88888888888888888888','demo-adult','Sổ Đức thử','reading','active','language','de-DE','demo-adult','t','t');
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,language_plan)
      VALUES('job_88888888888888888888','plan','daily','scheduled','demo-adult','sub_88888888888888888888','${day}',40,'succeeded','synthetic-e2e-language','t','t','2099',1);
    UPDATE ai_jobs SET adaptive=1,
      outcome='{"languagePlan":{"lanes":[{"skill":"listen","status":"ineligible","reason":"audio_unavailable"},{"skill":"write","status":"not_selected","reason":"PRIVATE_PLAN_FIXTURE"}],"reason":"PRIVATE_PLAN_FIXTURE"}}'
      WHERE id='job_88888888888888888888';
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES('job_99999999999999999999','plan','request','on_demand','demo-adult','sub_88888888888888888888','${day}',60,'queued','synthetic-e2e-preparing','t','t','2099');
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,origin_job_id,language_skill,est_minutes)
      SELECT 'les_88888888888888888888',user_id,'sub_88888888888888888888',
        json_set(payload,'$.contract','lesson-package/3','$.knowledge',json('[]'),'$.title','Đọc thông báo thư viện'),
        '${day}',updated,'3',template,'new','primary','job_88888888888888888888','read',15
      FROM learning_lessons WHERE id='les_00000000000000000007';
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
      SELECT 'les_88888888888888888888',item_id,learner_id,'sub_88888888888888888888',stage,activity,input_kind,skill_ids,
        difficulty,auto_gradable,prompt_hash,origin,payload,created_at
      FROM lesson_items WHERE lesson_id='les_00000000000000000007';
    INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,est_minutes,created_at)
      VALUES('la_88888888888888888888','demo-adult','sub_88888888888888888888','${day}','read','job_88888888888888888888','les_88888888888888888888',15,'t');
    INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
      VALUES('la_99999999999999999999','demo-adult','sub_88888888888888888888','${day}','speak','job_88888888888888888888',
        '${process.env.E2E_SPEAKING === '1' ? JSON.stringify(practiceTopic('de-DE'))
          : '{"locale":"de-DE","title":"Đổi giờ hẹn","situation":"Cuộc hẹn với thư viện","learnerRole":"Người đặt hẹn","partnerRole":"Nhân viên thư viện","goal":"Nêu yêu cầu và xác nhận giờ hẹn","criteria":["Nêu yêu cầu","Xác nhận giờ"],"maxSeconds":300}'}',5,'t');
    UPDATE ai_jobs SET context_snapshot='{"languagePlan":{"speakingLocale":"de-DE"}}',
      outcome=json_object('languagePlan',json_object('subjectId',subject_id,'learningDay',learning_day,'lanes',json_array(
        json_object('skill','read','status','saved','assignmentId','la_88888888888888888888','readerLessonId','les_88888888888888888888',
          'artifact',json_object('itemIds',json((SELECT json_group_array(item_id) FROM lesson_items WHERE lesson_id='les_88888888888888888888')))),
        json_object('skill','write','status','not_selected','reason','below_minutes'),
        json_object('skill','listen','status','ineligible','reason','audio_unavailable'),
        json_object('skill','speak','status','saved','assignmentId','la_99999999999999999999','readerLessonId',NULL,
          'artifact',json_object('scenario',json((SELECT scenario FROM language_assignments WHERE id='la_99999999999999999999'))))
      ))) WHERE id='job_88888888888888888888';
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,completed_at)
      SELECT 'les_88888888888888888889',user_id,subject_id,
        json_set(payload,'$.title','Viết email đã xong','$.secret','PRIVATE_HISTORY_FIXTURE'),
        '2025-11-29','2025-11-30T23:15:00Z','3',template,'review','extra','2025-11-30T23:15:00Z'
      FROM learning_lessons WHERE id='les_88888888888888888888';
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
      SELECT 'les_88888888888888888889',item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,
        difficulty,auto_gradable,prompt_hash,origin,payload,created_at FROM lesson_items WHERE lesson_id='les_88888888888888888888';
    INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at)
      VALUES('subm_synthetic_archive','demo-adult','les_88888888888888888889','synthetic-archive','fixture','graded','${day}T08:00:00Z');
    INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
      SELECT 'att_synthetic_archive','subm_synthetic_archive','demo-adult',lesson_id,item_id,subject_id,skill_ids,activity,1,
        'Câu trả lời lưu trữ thử','none','lesson','graded','grade_synthetic_archive','${day}','${day}T08:00:00Z'
      FROM lesson_items WHERE lesson_id='les_88888888888888888889' ORDER BY item_id LIMIT 1;
    INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
      VALUES('grade_synthetic_archive','att_synthetic_archive','auto','correct',1,'Nhận xét lưu trữ thử','${day}T08:00:00Z');
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<397)
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,completed_at)
      SELECT 'les_'||printf('%020x',1000000+i),'demo-adult','sub_88888888888888888888',
        json_object('title','Bài lưu thử '||i),'2025-09-10','2025-09-11T09:00:00Z','3','skill','review','extra','2025-09-11T09:00:00Z'
      FROM n;
  `]);
}
if (process.env.E2E_NOTEBOOK_MEMORY_EVIDENCE === '1') {
  runLocalD1(['execute','learning-hub','--command',
    "UPDATE subjects SET goal='Mục tiêu riêng được giữ nguyên.',source_scope='supplemental' WHERE id='sub_88888888888888888888' AND learner_id='demo-adult'"]);
  const {from,through}=previousProfileWeek(berlinDay());
  runLocalD1(['execute','learning-hub','--command',memoryEvidenceFixture({
    learner:'demo-adult',book:'sub_88888888888888888888',days:[from,from,from,through,through,through],completed:true,
  })]);
}
if (process.env.E2E_SPEAKING_OWNER === '1') {
  runLocalD1(['execute','learning-hub','--command',`
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES('job_discussion_fixture','plan','daily','scheduled','demo-adult','sub_88888888888888888888','2025-11-28',40,'succeeded','fixture-discussion','t','t','2099');
    INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
      VALUES('la_66666666666666666661','demo-adult','sub_88888888888888888888','2025-11-28','speak','job_discussion_fixture',
        '${JSON.stringify(issueSpeakingScenario(discussionTopic('de-DE'),process.env.E2E_SPEAKING_RUBRIC === '1' ? 'true' : undefined))}',5,'t');
  `]);
}
if (process.env.E2E_SPEAKING_AUDIO_FEEDBACK === '1'
  || process.env.E2E_SPEAKING_CAPTIONS === '1'
  || process.env.E2E_SPEAKING_EXPIRED === '1') {
  runLocalD1(['execute','learning-hub','--command',`
    UPDATE user SET email='demo-speaking@example.test',email_verified=1 WHERE id='demo-adult';
    INSERT INTO speaking_profile_verifications(learner_id,account_id,verified_at)
      VALUES('demo-adult','demo-adult',1000);
  `]);
}
if (process.env.E2E_JOURNEY === '1') {
  const day = berlinDay();
  const stamp = new Date().toISOString();
  const learner = 'demo-adult';
  const job = 'job_67676767676767676767';
  const q = value => "'" + String(typeof value==='string' ? value : JSON.stringify(value)).replaceAll("'", "''") + "'";
  const steps = [['read',readId,'la_67676767676767676761'],['write',writeId,'la_67676767676767676762']];
  const receipt = {
    subjectId:journeyBook,learningDay:day,reason:'Luyện đổi lịch hẹn.',
    lanes:steps.map(([skill,readerLessonId,assignmentId])=>({
      skill,status:'saved',reason:null,readerLessonId,assignmentId,
      artifact:{scenario:null,itemIds:['i1'],audioRefs:[]},
    })).concat([
      {skill:'listen',status:'ineligible',reason:'audio_unavailable',readerLessonId:null,assignmentId:null},
      {skill:'speak',status:'ineligible',reason:'call_unavailable',readerLessonId:null,assignmentId:null},
    ]),
    journey:{
      id:journeyId,...scenario,locale:'de-DE',createdAt:stamp,
      steps:steps.map(([skill,,assignmentId])=>({assignmentId,label:appointmentStep(skill).label,optional:false})),
    },
  };
  const children = steps.map(([mode,id,assignment], ordinal)=>{
    const step = appointmentStep(mode);
    const item = step.lesson.items[0];
    const lesson = mode==='read' ? {...step.lesson,sources:[{
      title:'Thông báo giờ hẹn (dữ liệu thử)',url:'https://library.example.test/appointments',readScope:'full',
      retrievedAt:stamp,publishedAt:null,
    }]} : step.lesson;
    return `
      INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,origin_job_id,language_skill,est_minutes)
        VALUES('${id}','${learner}','${journeyBook}',${q(lesson)},'${day}','${stamp}','3','${lesson.template}','new','primary','${job}','${mode}',5);
      INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
        VALUES('${id}','i1','${learner}','${journeyBook}','${lesson.stages[1].stage}','${item.activity}','${item.input}',${q([skillId])},1,
          ${Number(!!item.key)},'${id}','plan',${q(item)},'${stamp}');
      INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,est_minutes,created_at)
        VALUES('${assignment}','${learner}','${journeyBook}','${day}','${mode}','${job}','${id}',5,'${stamp}');
      INSERT INTO language_journey_steps(journey_id,ordinal,assignment_id,label,optional)
        VALUES('${journeyId}',${ordinal},'${assignment}',${q(step.label)},0);
    `;
  });
  runLocalD1(['execute','learning-hub','--command',`
    INSERT OR IGNORE INTO guardians(guardian_id,learner_id,created_by,created_at)
      VALUES('demo-admin','demo-adult','synthetic-fixture','${stamp}');
    INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES('${journeyBook}','${learner}','Tiếng Đức mỗi ngày','skill','active','language','de-DE','${learner}','${stamp}','${stamp}');
    INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('${skillId}','${journeyBook}','${learner}','appointment','Đổi lịch hẹn','active','user','${stamp}','${stamp}');
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,language_plan,journey_version,context_snapshot)
      VALUES('${job}','plan','daily','scheduled','${learner}','${journeyBook}','${day}',40,'succeeded','synthetic-e2e-journey','${stamp}','${stamp}','2099',1,1,
        ${q({languagePlan:{protocol:2,targetLanguage:'de-DE'}})});
    INSERT INTO language_journeys(id,learner_id,subject_id,learning_day,job_id,title,situation,goal,locale,created_at)
      VALUES('${journeyId}','${learner}','${journeyBook}','${day}','${job}',${q(scenario.title)},${q(scenario.situation)},${q(scenario.goal)},'de-DE','${stamp}');
    ${children.join('')}
    UPDATE ai_jobs SET outcome=${q({languagePlan:receipt})} WHERE id='${job}';
    INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at,language_plan,journey_version,context_snapshot)
      SELECT 'job_68686868686868686868',kind,purpose,trigger,learner_id,subject_id,'2026-03-01',priority,status,
        'synthetic-e2e-journey-archive',created_at,updated_at,expires_at,language_plan,journey_version,context_snapshot
      FROM ai_jobs WHERE id='${job}';
    INSERT INTO language_journeys(id,learner_id,subject_id,learning_day,job_id,title,situation,goal,locale,created_at)
      VALUES('jour_68686868686868686868','${learner}','${journeyBook}','2026-03-01','job_68686868686868686868',
        'Đổi giờ hẹn ở thư viện','Bạn cần đổi giờ hẹn ở thư viện.','Xác nhận lại giờ hẹn.','de-DE','2026-03-01T10:00:00Z');
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot,origin_job_id,language_skill,est_minutes,completed_at)
      SELECT 'les_68686868686868686868',user_id,subject_id,payload,'2026-03-01','2026-03-01T10:00:00Z',
        '3',template,'new','primary','job_68686868686868686868','read',5,'2026-03-01T10:00:00Z' FROM learning_lessons WHERE id='${readId}';
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
      SELECT 'les_68686868686868686868',item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,
        difficulty,auto_gradable,prompt_hash,origin,payload,'2026-03-01T10:00:00Z' FROM lesson_items WHERE lesson_id='${readId}';
    INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,reader_lesson_id,scenario,est_minutes,created_at)
      VALUES
        ('la_68686868686868686861','${learner}','${journeyBook}','2026-03-01','read','job_68686868686868686868',
          'les_68686868686868686868',NULL,5,'2026-03-01T10:00:00Z'),
        ('la_68686868686868686862','${learner}','${journeyBook}','2026-03-01','speak','job_68686868686868686868',
          NULL,${q(practiceTopic('de-DE'))},5,'2026-03-01T10:00:00Z');
    INSERT INTO language_journey_steps(journey_id,ordinal,assignment_id,label,optional)
      VALUES ('jour_68686868686868686868',0,'la_68686868686868686861','Xác nhận ngày hẹn',0),
        ('jour_68686868686868686868',1,'la_68686868686868686862','Xác nhận giờ qua cuộc gọi',1);
  `]);
}
// The fixture starts with several open lessons. Give the fake runner room for one more.
runLocalD1(['execute', 'learning-hub', '--command',
  "UPDATE learner_settings SET daily_target_minutes=120 WHERE user_id='demo-ech'"]);
if (process.env.E2E_PHOTO === '1') {
  runLocalD1(['execute', 'learning-hub', '--command', `
    UPDATE lesson_items SET payload=json_set(payload, '$.attachment', 'optional') WHERE learner_id='demo-ech';
  `]);
}
if (process.env.E2E_READER_DOCK === '1') {
  const original = 'les_00000000000000000001';
  // The chrome case saves a draft and requests a hint. Keep the end-to-end
  // submission case on its own untouched copy of the Modalverb lesson.
  runLocalD1(['execute', 'learning-hub', '--command', `
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot)
      SELECT '${READER_CHROME_LESSON}',user_id,subject_id,payload,'2026-10-08',updated,package_version,template,kind,'extra'
      FROM learning_lessons WHERE id='${original}';
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
      auto_gradable,prompt_hash,origin,payload,created_at)
      SELECT '${READER_CHROME_LESSON}',item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
        auto_gradable,prompt_hash,origin,payload,created_at FROM lesson_items WHERE lesson_id='${original}';
  `]);
}
if (process.env.E2E_LISTENING === '1') {
  const { f, m, next } = VOICE_HASHES;
  const voices = {
    f: { fixture: 'tests/fixtures/audio/de-DE-f.aac', key: 'audio/e2e-listening-f.aac', duration: 1254,
      voices: ['openai:gpt-4o-mini-tts-2025-12-15:marin', 'openai:gpt-4o-mini-tts-2025-12-15:marin'], rate: 0.9 },
    m: { fixture: 'tests/fixtures/audio/de-DE-m.m4a', key: 'audio/e2e-listening-m.m4a', duration: 1672 },
  };
  const wavAssets = WAV_LESSONS.map(({ hash, rate }) => {
    const pcm = new Uint8Array(WAV_SECONDS * 24_000 * 2);
    const samples = new DataView(pcm.buffer);
    for (let i = 0; i < pcm.length / 2; i++) {
      samples.setInt16(i * 2, Math.round(2000 * Math.sin(2 * Math.PI * 440 * rate * i / 24_000)), true);
    }
    const fixture = state + '/' + hash + '.wav';
    writeFileSync(fixture, Buffer.from(pcmWav([pcm])));
    return { fixture, key: 'audio/' + hash + '.wav', duration: WAV_SECONDS * 1000, rate };
  });
  for (const { fixture, key } of [...Object.values(voices), ...wavAssets]) {
    const upload = spawnSync(process.execPath, [
      'node_modules/wrangler/bin/wrangler.js', 'r2', 'object', 'put', 'learning-hub-uploads-local/' + key,
      '--file', fixture, '--local', '--persist-to', state, '--config', 'wrangler.jsonc',
    ], { stdio: 'inherit' });
    if (upload.error) throw upload.error;
    if (upload.status !== 0) throw Error('Could not seed listening audio.');
  }
  const quote = value => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
  const asset = (hash, { fixture, key, duration, rate = 1, voices = {} }) =>
    `('${hash}','de-DE',${rate},${quote(voices)},${duration},${statSync(fixture).size},'${key}','e2e','2026-11-15T00:00:00Z')`;
  const rows = [asset(f, voices.f), asset(m, voices.m), asset(next, voices.f),
    ...WAV_LESSONS.map(({ hash }, index) => asset(hash, wavAssets[index]))];
  const audio = { ...AUDIO, rate: 0.9, hashF: f, hashM: m, durationMs: voices.f.duration };
  const dictationLessons = [DICTATION_RETRY_LESSON, TRANSCRIPT_LIFECYCLE_LESSON];
  const listeningLessons = [...ASSISTED_LESSONS, ...KEYBOARD_LISTENING_LESSONS, HELP_PANEL_LISTENING_LESSON,
    ...dictationLessons.map(id => ({ id, mode: 'whole-lesson' })), ...WAV_LESSONS,
    ...(process.env.E2E_WAV_FRAMING === '1' ? FRAMED_WAV_LESSONS : [])];
  const preparedLessons = listeningLessons.map(({ id, mode, level, rate, hash }) => {
    const dictation = dictationLessons.includes(id);
    const key = quote({ type: 'dictation', text: 'Guten Morgen.', ignore: ['case', 'punctuation'] });
    const item = dictation ? `json_set(json_remove(payload, '$.rubric'), '$.key', json(${key}), '$.solution', 'Guten Morgen.')` : 'payload';
    const itemAudio = hash
      ? `json_set(${item},'$.audio',json(${quote({ ...audio, rate, hashF: hash, durationMs: WAV_SECONDS * 1000 })}))`
      : `json_set(${item},'$.audio.maxPlays',${level === 'extra' ? 1 : 2})`;
    return `
    INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,package_version,template,kind,slot)
      SELECT '${id}',user_id,subject_id,json_patch(json_set(payload,
        '$.items',json_array(json_extract(payload,'$.items[0]')),'$.stages[0].itemIds',json('["i1"]')),
        ${quote({ contract: 'lesson-package/3', knowledge: [], ...(mode === 'whole-lesson' && { gradingMode: mode }) })}),
        '2026-10-01',updated,'3',template,kind,'extra'
      FROM learning_lessons WHERE id='${LISTENING_LESSON}';
    INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
      auto_gradable,prompt_hash,origin,payload,created_at,stimulus,audio_hash_f,audio_hash_m)
      SELECT '${id}',item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
        ${dictation ? '1' : 'auto_gradable'},prompt_hash,origin,${itemAudio},created_at,stimulus,${hash ? `'${hash}'` : 'audio_hash_f'},audio_hash_m
      FROM lesson_items WHERE lesson_id='${LISTENING_LESSON}' AND item_id='i1';
    `;
  });
  runLocalD1(['execute', 'learning-hub', '--command', `
    INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES ${rows.join(',')};
    UPDATE lesson_items SET stimulus='audio',audio_hash_f='${f}',audio_hash_m='${m}',
      payload=json_set(payload,'$.audio',json(${quote(audio)}),'$.prompt','Nghe và viết lại lời chào.')
      WHERE lesson_id='${LISTENING_LESSON}' AND item_id='i1';
    UPDATE lesson_items SET stimulus='audio',audio_hash_f='${next}',audio_hash_m='${m}',
      payload=json_set(payload,'$.audio',json(${quote({ ...audio, hashF: next })}))
      WHERE lesson_id='${LISTENING_LESSON}' AND item_id='i2';
    ${preparedLessons.join('\n')}
  `]);
}
const child = spawn(process.execPath, ['scripts/dev-profiles.mjs'], { stdio: 'inherit' });
child.on('exit', code => { process.exitCode = code ?? 1; });
