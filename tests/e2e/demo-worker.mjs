import { accessSync, readFileSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import '../../scripts/wrangler-env.mjs';
import { ASSISTED_LESSONS, AUDIO, DICTATION_RETRY_LESSON, LISTENING_LESSON, VOICE_HASHES } from './fixtures/listening.mjs';
import { runLocalD1 } from '../../scripts/local-db.mjs';
import { practiceTopic } from '../../lib/speaking/contracts.ts';
import { berlinDay } from '../../lib/daily-policy.ts';

const state = process.env.LEARNING_HUB_DEMO_STATE;
if (!state?.startsWith('.wrangler/e2e-')) throw new Error('Expected an isolated local E2E database.');
accessSync('dist/server/wrangler.json');
process.env.LEARNING_HUB_LOCAL_STATE = state;
runLocalD1(['execute', 'learning-hub', '--command', `
 INSERT OR IGNORE INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
 SELECT id,1,0,'e2e-fixture','2026-01-01T00:00:00Z' FROM subjects WHERE id='sub_55555555555555555555';
 INSERT OR IGNORE INTO ai_control_initialization(id,initialized_at) VALUES(1,'2026-01-01T00:00:00Z');
`]);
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
// The fixture starts with several open lessons. Give the fake runner room for one more.
runLocalD1(['execute', 'learning-hub', '--command',
  "UPDATE learner_settings SET daily_target_minutes=120 WHERE user_id='demo-ech'"]);
if (process.env.E2E_PHOTO === '1') {
  runLocalD1(['execute', 'learning-hub', '--command', `
    UPDATE lesson_items SET payload=json_set(payload, '$.attachment', 'optional') WHERE learner_id='demo-ech';
  `]);
}
if (process.env.E2E_LISTENING === '1') {
  const { f, m, next } = VOICE_HASHES;
  const voices = {
    f: { fixture: 'tests/fixtures/audio/de-DE-f.aac', key: 'audio/e2e-listening-f.aac', duration: 1254 },
    m: { fixture: 'tests/fixtures/audio/de-DE-m.m4a', key: 'audio/e2e-listening-m.m4a', duration: 1672 },
  };
  for (const { fixture, key } of Object.values(voices)) {
    const upload = spawnSync(process.execPath, [
      'node_modules/wrangler/bin/wrangler.js', 'r2', 'object', 'put', 'learning-hub-uploads-local/' + key,
      '--file', fixture, '--local', '--persist-to', state, '--config', 'wrangler.jsonc',
    ], { stdio: 'inherit' });
    if (upload.error) throw upload.error;
    if (upload.status !== 0) throw Error('Could not seed listening audio.');
  }
  const quote = value => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
  const asset = (hash, { fixture, key, duration }) =>
    `('${hash}','de-DE',1,'{}',${duration},${statSync(fixture).size},'${key}','e2e','2026-11-15T00:00:00Z')`;
  const rows = [asset(f, voices.f), asset(m, voices.m), asset(next, voices.f)];
  const audio = { ...AUDIO, hashF: f, hashM: m, durationMs: voices.f.duration };
  const listeningLessons = [...ASSISTED_LESSONS, { id: DICTATION_RETRY_LESSON, mode: 'whole-lesson' }];
  const preparedLessons = listeningLessons.map(({ id, mode, level }) => {
    const dictation = id === DICTATION_RETRY_LESSON;
    const key = quote({ type: 'dictation', text: 'Guten Morgen.', ignore: ['case', 'punctuation'] });
    const item = dictation ? `json_set(json_remove(payload, '$.rubric'), '$.key', json(${key}), '$.solution', 'Guten Morgen.')` : 'payload';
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
        ${dictation ? '1' : 'auto_gradable'},prompt_hash,origin,json_set(${item},'$.audio.maxPlays',${level === 'extra' ? 1 : 2}),created_at,stimulus,audio_hash_f,audio_hash_m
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
