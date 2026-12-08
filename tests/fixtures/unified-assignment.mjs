// A synthetic notebook and an in-flight wire record shared by the 0049 and 0050 migration chains.
export const learner = 'synthetic-assignment-owner';
export const otherLearner = 'synthetic-assignment-other';
export const subject = 'sub_05400000000000000001';
export const job = 'job_05400000000000000001';
export const lesson = 'les_05400000000000000001';
export const day = '2026-03-29';
export const now = new Date(`${day}T08:00:00Z`);
export const outcomes = '{"subjects":[{"subjectId":"'+subject+'","status":"applied","lessonIds":["'+lesson+'"],"reason":"Ví dụ thử"}]}';

export function seedHistorical(db) {
  const user = db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Người thử',?,'learner','active',1)");
  for (const id of [learner, otherLearner]) user.run(id, id+'@example.test');
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tổng hợp thử','skill','active','So sánh hai cách tính',?,'t','t')`).run(subject, learner, learner);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,
    expires_at,context_snapshot,result_hash,outcome,runner) VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded','fixture:historical','t','t',
    '2099','{"contract":"plan-context/1"}','frozen-result',?,'{"name":"fixture-old"}')`).run(job, learner, subject, day, outcomes);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,draft,draft_revision,origin_job_id)
    VALUES(?,?,?,?, '{"title":"Bài cũ thử"}','t','3','primary','{"i1":{"answer":"Nháp thử"}}',2,?)`).run(lesson, learner, subject, day, job);
}

export const languageGoal = 'Luyện hỏi lại lịch hẹn bằng tiếng Đức';
export const domainGoal = 'Giải thích chỉ định trong ca tim mạch mô phỏng bằng tiếng Đức';
export const writer = {GOAL_ASSIGNMENT_WRITER:JSON.stringify({fromDay:day,learnerIds:[learner,otherLearner]})};

export function openingResult(context, domain) {
  const s = context.subjects[0];
  const topics = domain ? ['Befund','Belastbarkeit','Risiko','Alternativen','Begründung','Verlauf','Unsicherheit','Rückfrage'] :
    ['Anrede','Datum','Uhrzeit','Bitte','Bestätigung','Ort','Absage','Rückfrage'];
  const situation = domain ? 'Ein simulierter Befund wird im Herzteam besprochen.' : 'Ein Termin in der Stadtbibliothek wird verlegt.';
  const output = domain ? 'Eine begründete Empfehlung für die Fallbesprechung' : 'Eine Nachricht an die Stadtbibliothek';
  const topicsRef = index => 'key:step-'+(index+1);
  const prompts = domain ? [
    'Welche Angaben im simulierten Befund stützen die weitere Abklärung?',
    'Wie beeinflussen die geschilderten Beschwerden die Abwägung?',
    'Welche Information zur aktuellen Belastbarkeit fehlt für die Entscheidung?',
    'Welche Alternative sollte im Herzteam mit der Empfehlung verglichen werden?',
    'Formulieren Sie eine Empfehlung und nennen Sie die entscheidende Unsicherheit.',
  ] : [
    'Beginnen Sie die Nachricht an die Stadtbibliothek mit einer passenden Anrede.',
    'Schreiben Sie, an welchem Tag Sie den Termin ursprünglich hatten.',
    'Fragen Sie, um wie viel Uhr am Freitag ein Termin frei ist.',
    'Bitten Sie höflich darum, den Termin auf Freitag zu verschieben.',
    'Bestätigen Sie den neuen Termin ausdrücklich in einem Satz.',
  ];
  const items = prompts.map((prompt,index)=>({id:'i'+(index+1),activity:'apply',input:'short',skills:[topicsRef(index)],
    difficulty:1,prompt,rubric:[{criterion:domain ? 'Fachlich schlüssige Abwägung zum simulierten Fall' : 'Verständliche Formulierung für den konkreten Termin',points:2,skill:topicsRef(index)},
      {criterion:domain ? 'Unsicherheit sachlich benannt' : 'Aufgabe des jeweiligen Satzes erfüllt',points:1,skill:topicsRef(index)}],
    hints:[],solution:domain ? 'Die Empfehlung benennt die vorhandene Evidenz und die fehlende Information.' : 'Könnten Sie meinen Termin auf Freitag verschieben?',
    attachment:'none',estMinutes:2}));
  const lesson = {contract:'lesson-package/3',kind:'diagnostic',template:'skill',title:domain?'Ein simulierter Fall im Herzteam':'Ein Termin in der Stadtbibliothek',
    objective:s.goal,why:'Erster Versuch zum Lernziel.',reasonRefs:[],estMinutes:10,level:'',targetSkills:topics.slice(0,5).map((_,index)=>topicsRef(index)),
    knowledge:[],diagram:null,output:null,sources:[],nextTopic:'Anwendung',sections:[],gradingMode:'whole-lesson',
    sheet:{rules:['Nennen Sie den konkreten Kontext.'],explanation:situation,examples:[{text:items[0].solution,correct:true}],mistakes:[],tips:[],checklist:[]},
    stages:[{stage:'sheet',itemIds:[]},{stage:'independent',itemIds:items.map(item=>item.id)}],items};
  return {contract:'plan-result/1',contextHash:context.contextHash,summary:'Bài xếp chỗ thử',
    subjects:[{subjectId:s.subjectId,expectedRevision:s.revision,expectedOpenPrimaryLessonId:s.slot.openPrimaryLessonId,
      action:'assign',reason:'Lấy bằng chứng cho bước đầu.',primaryLesson:lesson,reviewSet:null,masteryProposals:[],requestsHandled:[],progressSummary:'',
      skillChanges:topics.map((name,index)=>({op:'add',key:'step-'+(index+1),name,description:'Grundfertigkeit: '+name,pathOrder:index+1,prerequisites:[]})),
      openingSteps:topics.slice(0,5).map((title,index)=>({title,objective:prompts[index],situation,skills:[topicsRef(index)],requires:[],band:1,kind:'new'}))}],
    explorations:[],goalAssignment:{protocol:1,scenario:{protocol:1,situation,objective:s.goal,output,
      sourceIds:domain ? context.goalAssignment.openedSources.map(source=>source.id) : [],steps:[
        {id:'prepare',label:'Chuẩn bị',reason:'Xác định thông tin cần dùng.',items:items.slice(0,2).map(item=>({id:item.id,skill:item.skills[0],modality:domain?'domain':'write'}))},
        {id:'deliver',label:'Thực hành',reason:'Hoàn thành đầu ra trong tình huống.',items:items.slice(2).map(item=>({id:item.id,skill:item.skills[0],modality:domain?'domain':'write'}))},
      ]}},usage:{model:'synthetic-fixture',inputTokens:0,outputTokens:0,ms:0}};
}

export function seedDomainSource(db, subjectId) {
  db.sqlite.exec(`INSERT INTO knowledge_versions(seq,id,status,created_by,reason,created_at)
    VALUES(1,'fixture-knowledge','active','fixture','Tài liệu giả lập','2026-03-20T08:00:00Z');
    INSERT INTO knowledge_sources(id,url,title,publisher,source_type,read_scope,retrieved_at,published_at,language,added_seq,created_by)
    VALUES('fixture-domain-source','https://fixture.example.test/simulated-case','Simulierte Fallbesprechung','Fixture','official_doc','abstract','2026-03-20T08:00:00Z','2026-01-02','de',1,'fixture');
    INSERT INTO knowledge_notes(id,source_id,heading,body,added_seq)
    VALUES('fixture-domain-note','fixture-domain-source','Fallbesprechung','Fiktiver Fall: Beschwerden, Belastbarkeit und offene Befunde diskutieren.',1);
    INSERT INTO knowledge_terms(note_id,term,weight) VALUES('fixture-domain-note','chi',4),('fixture-domain-note','tim',4),('fixture-domain-note','mach',4);`);
  db.sqlite.prepare("INSERT INTO knowledge_links(note_id,subject_id,added_seq) VALUES('fixture-domain-note',?,1)").run(subjectId);
}
