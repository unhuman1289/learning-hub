import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
export function memoryDb({ through = "0054", weeklyEditions = true, profileEditFence = true, rotationOverlay = true } = {}){
 const sqlite=new DatabaseSync(':memory:');
 let clock;
 for(const file of readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')&&f.slice(0,4)<=through).sort())sqlite.exec(readFileSync(new URL('../drizzle/'+file,import.meta.url),'utf8'));
 // This compatibility fixture already has source-scope columns; also mount the current Knowledge catalog schema without the unrelated 0055 writer trigger.
 if(through==='0054'||through==='0055')sqlite.exec(readFileSync(new URL('../drizzle/0056_reviewed_public_sources.sql',import.meta.url),'utf8'));
 // The reference lookup reads the additive edition table of 0057; `weeklyEditions:false` keeps the previous schema.
 if(weeklyEditions&&['0054','0055','0056'].includes(through))sqlite.exec(readFileSync(new URL('../drizzle/0057_knowledge_weekly.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0058')sqlite.exec(readFileSync(new URL('../drizzle/0058_speaking_owner_permits.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0059')sqlite.exec(readFileSync(new URL('../drizzle/0059_speaking_owner_codes.sql',import.meta.url),'utf8'));
 if(through>='0051' && through<'0060')sqlite.exec(readFileSync(new URL('../drizzle/0060_goal_speaking.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0061')sqlite.exec(readFileSync(new URL('../drizzle/0061_speaking_owner_devices.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0062')sqlite.exec(readFileSync(new URL('../drizzle/0062_speaking_owner_account.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0063')sqlite.exec(readFileSync(new URL('../drizzle/0063_speaking_owner_consent.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0064')sqlite.exec(readFileSync(new URL('../drizzle/0064_speaking_audio_feedback.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0053')sqlite.exec(readFileSync(new URL('../drizzle/0053_speaking_self_declarations.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0064')sqlite.exec(readFileSync(new URL('../drizzle/0065_speaking_profile.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0069')sqlite.exec(readFileSync(new URL('../drizzle/0069_speaking_close_only.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0070')sqlite.exec(readFileSync(new URL('../drizzle/0070_lesson_error_revisits.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0078')sqlite.exec(readFileSync(new URL('../drizzle/0078_tutor_attempt_support.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0078')sqlite.exec(readFileSync(new URL('../drizzle/0079_tutor_evidence.sql',import.meta.url),'utf8'));
 if(through>='0047' && through<'0078')sqlite.exec(readFileSync(new URL('../drizzle/0080_tutor_confirmation.sql',import.meta.url),'utf8'));
 if(rotationOverlay&&through>='0054'&&through<'0094')sqlite.exec(readFileSync(new URL('../drizzle/0094_public_reference_rotation.sql',import.meta.url),'utf8'));
 if(profileEditFence&&through>='0047'&&through<'0095')sqlite.exec(readFileSync(new URL('../drizzle/0095_notebook_profile_edit_fence.sql',import.meta.url),'utf8'));
 if(profileEditFence&&through>='0047'&&through<'0098')sqlite.exec(readFileSync(new URL('../drizzle/0098_canonical_notebook_profile.sql',import.meta.url),'utf8'));
 const api={
  sqlite,
  setSqlClock(value){clock=value;},
  prepare(query){const sql=clock ? query.replaceAll("'now'", "'"+clock.toISOString()+"'") : query;let params=[];const stmt={
   sql,get params(){return params;},
   bind(...values){params=values;return stmt;},
   async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...params).changes)}};},
   async first(){return sqlite.prepare(sql).get(...params)??null;},
   async all(){return {results:sqlite.prepare(sql).all(...params)};},
  };return stmt;},
  async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const s of statements){const q=sqlite.prepare(s.sql);if(q.columns().length)results.push({results:q.all(...s.params)});else results.push({meta:{changes:Number(q.run(...s.params).changes)}});}sqlite.exec('COMMIT');return results;}catch(e){sqlite.exec('ROLLBACK');throw e;}},
 };
 return api;
}
