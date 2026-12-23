import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {prepareAssess} from '../lib/ai-jobs/apply/assess.ts'
import {deriveAssessScores} from '../lib/ai-jobs/apply/derive-score.ts'
import {evidenceStrength,computeSkillState} from '../lib/learner-model/rules.ts'
import {engineRevision2Model} from '../lib/evidence/engine-revision-2.ts'
const answer='Đã tính đúng. Thiếu bước cuối.'
const tag={skillId:'sk_1',label:'Thiếu bước',category:'application',evidence:'Thiếu bước cuối'}
const now=new Date('2026-12-23T09:00:00Z')
async function probe(errors,support='none',onGrade,ambiguous=false){
 const a={attemptId:'a',skills:['sk_1'],support,answer,attachments:[],rubric:[{criterion:'A',points:2,skill:'sk_1'},{criterion:'B',points:1,skill:'sk_1'}]}
 if(ambiguous){a.skills.push('sk_2');delete a.rubric[1].skill}
 const context={subject:{subjectId:'s',sensitivity:'normal'},engineRevision:2,issuedStimulus:{},attempts:[a],lesson:{lessonId:'l'},recentEvidence:[],openErrorPatterns:[]}
 const grade={attemptId:'a',score:1,result:'correct',feedback:'ok',correction:'',errors,rubricScores:[{criterion:'A',points:2,max:2,quote:'Đã tính đúng'},{criterion:'B',points:0,max:1,quote:'Thiếu bước cuối'}]}
 const body=deriveAssessScores({usage:{model:engineRevision2Model},grades:[grade]},context)
 const stop=Symbol('state boundary')
 let bound
 const db={prepare(sql){
  if(sql.startsWith('SELECT revision,review_step_day'))throw stop
  return {bind(...args){if(sql.includes('INSERT INTO grades(')){bound=args;onGrade?.(sql,args)}return this},
   first(){if(sql.includes('SELECT payload,'))return {payload:'{"engineRevision":2}'}
   if(sql.includes('SELECT status,current_grade_id,answer'))return {status:'pending',answer}
   throw Error('unexpected query')},all(){return {results:[]}}}
 }}
 let issues=[]
 try {issues=(await prepareAssess(db,{id:'j',purpose:'submission',learner_id:'u',ref_id:'r'},context,body,'test',now)).errors}
 catch(e){if(e!==stop)throw e}
 assert.deepEqual(bound.slice(3,5),['partial',2/3])
 return {tags:JSON.parse(bound[8]),issues}
}
test('same score with labels, without labels, with help and without help',async()=>{
 for(const help of ['none','hint1','hint2','solution']){
  assert.deepEqual(await probe([],help),{tags:[],issues:[]})
  assert.deepEqual(await probe([tag],help),{tags:[tag],issues:[]})
 }
})
test('unrelated skill and absent quote are filtered',async()=>{
 assert.deepEqual((await probe([{...tag,skillId:'wrong'},{...tag,evidence:'không hề có'}])).tags,[])
})
test('synthetic identifier label is filtered independently of the adjacent grounded quote',async()=>{
 assert.deepEqual(await probe([{...tag,label:'MRN'}]),{tags:[],issues:[]})
})
test('partial evidence strength, hint, solution and tutor',()=>{
 const base={status:'graded',result:'partial',attemptNo:1}
 assert.deepEqual(['none','hint1','hint2','solution'].map(support=>evidenceStrength({...base,support})),[2,1,1,0])
 assert.equal(evidenceStrength({...base,tutorExposed:true,support:'none'}),null)
 const rows=[1,2].map(n=>({...base,at:'2026-12-2'+n+'T08:00:00Z',activity:'apply',id:'a'+n,submissionId:'s'+n,support:'hint1',errors:[tag]}))
 assert.equal(computeSkillState(rows,now).errors[0].occurrences,2)
 assert.equal(computeSkillState(rows.map(e=>({...e,tutorExposed:true})),now).errors.length,0)
})
test('label supported only by fully earned criterion must be absent',async()=>{
 assert.equal((await probe([{...tag,evidence:'Đã tính đúng'}])).tags.length,0)
})
test('optional extra labels must not block a valid grade',async()=>{
 assert.equal((await probe([1,2,3].map(i=>({...tag,label:'Phụ '+i,category:'extra'})))).issues.length,0)
})
test('stored evidence must be literal for first computation',async()=>{
 const row=await probe([{...tag,evidence:'  '+tag.evidence+'  '}])
 assert.deepEqual(row.tags,[tag])
})
test('no guess between two skills without a rubric link',async()=>{
 assert.deepEqual((await probe([tag],'none',undefined,true)).tags,[])
})
test('actual grade insert preserves earlier history and rejects already graded attempts',async t=>{
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec(`CREATE TABLE grades(id TEXT PRIMARY KEY,attempt_id,grader,job_id,result,score,rubric_scores,feedback,correction,errors,created_at,engine_revision);
 CREATE TABLE ai_jobs(id,apply_token);
 CREATE TABLE attempts(id,learner_id,status,current_grade_id);
 INSERT INTO ai_jobs VALUES('j','test');
 INSERT INTO attempts VALUES('a','u','pending',NULL);
 INSERT INTO grades(id,attempt_id,score,errors) VALUES('old','prior',1,'[]');`)
 const old=db.prepare("SELECT * FROM grades WHERE id='old'").get()
 let insert
 const proposed=await probe([tag],'hint1',(sql,args)=>{insert=()=>db.prepare(sql).run(...args).changes})
 assert.deepEqual(proposed.issues,[])
 assert.equal(insert(),1)
 const row=db.prepare("SELECT * FROM grades WHERE attempt_id='a'").get()
 assert.equal(row.score,2/3)
 assert.deepEqual(JSON.parse(row.errors),[tag])
 db.prepare("UPDATE attempts SET status='graded',current_grade_id=? WHERE id='a'").run(row.id)
 assert.equal(insert(),0)
 assert.deepEqual(db.prepare("SELECT * FROM grades WHERE id='old'").get(),old)
})
