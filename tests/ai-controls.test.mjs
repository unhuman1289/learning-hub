import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {aiSubjects,setAiControls} from '../lib/ai-controls.ts';
import { listeningSpeech, openAiGermanVoices, openAiLanguageVoices, openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';

const cutoff = Date.parse('2027-01-06T00:00:00.000Z');
const a='sub_aaaaaaaaaaaaaaaaaaaa',b='sub_bbbbbbbbbbbbbbbbbbbb';

test('Listening selects the existing voice scopes across the legacy cutoff', () => {
 const defaults = { languagePlan: true, goalV1: false, ttsEnabled: true, subjectId: a, realtimeIds: ` ${a} , ${b} ` };
 const cases = [
  ['allowlisted language plan', {}, 'realtime', 'realtime'],
  ['adaptive plan, even when allowlisted', { languagePlan: false }, 'legacy', null],
  ['language plan outside the allowlist', { subjectId: 'unknown' }, 'legacy', null],
  ['language plan without an allowlist', { realtimeIds: undefined }, 'legacy', null],
  ['general plan without a notebook', { languagePlan: false, subjectId: undefined }, 'legacy', null],
  ['disabled TTS', { ttsEnabled: false }, null, null],
  ['goal-v1', { goalV1: true }, null, null],
 ];
 for (const [label, overrides, before, after] of cases) {
  for (const [now, expected] of [[cutoff - 3_600_000, before], [cutoff - 1, before], [cutoff, after], [cutoff + 1, after]])
   assert.equal(listeningSpeech({ ...defaults, ...overrides, now }), expected, `${label} at ${new Date(now).toISOString()}`);
 }
 assert.deepEqual(Object.keys(openAiRealtimeLanguageVoices), ['de-DE', 'zh-CN']);
 assert.deepEqual(Object.keys(openAiGermanVoices), ['de-DE']);
 assert.deepEqual(Object.keys(openAiLanguageVoices), ['de-DE', 'en-US', 'zh-CN', 'vi-VN']);
});

test('notebooks default on, per-notebook changes are logged, and legacy secrets are ignored',async t=>{
 const db=memoryDb();t.after(()=>db.sqlite.close());
 db.sqlite.exec(`INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status) VALUES('u','U','u@test.test',1,1,1,'learner','active');
 INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('${a}','u','A','skill','active','u','t','t'),('${b}','u','B','skill','active','u','t','t');`);
 const env={OPENAI_ENABLED:'true',OPENAI_SUBJECT_IDS:a,OPENAI_TTS_SUBJECT_IDS:a,OPENAI_REALTIME_TTS_SUBJECT_IDS:b};
 assert.deepEqual(await aiSubjects(db,env),[a,b]);assert.deepEqual(await aiSubjects(db,env,true,cutoff-1),[a,b]);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_control_initialization').get().n,0);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_control_log').get().n,0);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_subject_controls').get().n,0);
 await setAiControls(db,env,a,{ttsEnabled:false},'admin');
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_control_initialization').get().n,0);
 assert.deepEqual(await aiSubjects(db,env),[a,b]);
 assert.deepEqual(await aiSubjects(db,env,true,cutoff-1),[b]);
 assert.deepEqual(await aiSubjects(db,env,true,cutoff),[]);
 assert.deepEqual(await aiSubjects(db,env,false,cutoff),[a,b]);
 assert.deepEqual(db.sqlite.prepare('SELECT field,old_value,new_value,changed_by FROM ai_control_log ORDER BY field').all().map(x=>({...x})),[
  {field:'tts_enabled',old_value:1,new_value:0,changed_by:'admin'}]);
 assert.equal(db.sqlite.prepare('SELECT count(*) n FROM subjects WHERE ai_enabled=1').get().n,0);
 assert.deepEqual(await aiSubjects(db,{...env,OPENAI_ENABLED:'false'}),[]);
 assert.deepEqual(await aiSubjects(db,{...env,OPENAI_ENABLED:'false'},true,cutoff-1),[]);
 await setAiControls(db,env,a,{ttsEnabled:true},'admin');
 assert.equal(db.sqlite.prepare('SELECT openai_enabled FROM ai_subject_controls WHERE subject_id=?').get(a).openai_enabled,1);
 assert.equal(db.sqlite.prepare("SELECT count(*) n FROM ai_control_log WHERE field='openai_enabled'").get().n,0);
 assert.deepEqual(await aiSubjects(db,env,true,cutoff-1),[a,b]);
 assert.deepEqual(await aiSubjects(db,env,true,cutoff+1),[]);
});
