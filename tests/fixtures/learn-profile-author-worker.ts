import { consumeOpenAi } from '../../build/openai-queue.ts';
import { solReceipt } from './sol-receipt.mjs';

const worker = {
  async queue(batch: MessageBatch<{jobId?: string}>, env: Cloudflare.Env & {DB: D1Database; FIXTURE_MUTATION: string}) {
    let beforeCommit = false;
    const db = env.DB;
    // Interpose a real D1 change just before the apply batch, after both the
    // dry-run and the save-time precheck have read the original step revision.
    const instrumented = env.FIXTURE_MUTATION === 'save-race' ? new Proxy(db, {
      get(target, key) {
        if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
          if (beforeCommit) {
            beforeCommit = false;
            await db.prepare("UPDATE roadmap_steps SET revision=revision+1 WHERE id='rs_fixture_1'").run();
          }
          return db.batch(statements);
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) : db;
    const queueEnv = {...env, DB:instrumented};
    await consumeOpenAi(batch, queueEnv, () => 'Synthetic author prompt', async (url, init) => {
      if (url !== 'https://api.openai.com/v1/responses') throw new Error('Unexpected egress: ' + url);
      const wire = JSON.parse(String(init?.body));
      const context = JSON.parse(wire.input.split('<context>\n')[1].split('\n</context>')[0]);
      const subject = context.subjects[0], skill = context.adaptive.targetSkills[0];
      const guided = (env.FIXTURE_MUTATION.startsWith('ordinary-week') && context.adaptive.needsScaffold) || context.planningGuidance.includes('Xem một ví dụ có hướng dẫn');
      await env.DB.prepare('INSERT INTO mock_provider(wire) VALUES(?)').bind(JSON.stringify(wire)).run();
      if (env.FIXTURE_MUTATION === 'ordinary-week-after')
        await env.DB.prepare("UPDATE grades SET result='incorrect' WHERE id='g_i2'").run();
      if (env.FIXTURE_MUTATION === 'revoke')
        await env.DB.prepare('UPDATE notebook_learn_profiles SET opt_in=0').run();
      if (env.FIXTURE_MUTATION === 'switch-off-at-save') delete queueEnv.NOTEBOOK_LEARN_PROFILE_AUTHOR;
      if (env.FIXTURE_MUTATION === 'activation-after-fetch') await db.prepare(`INSERT INTO notebook_learn_activations
        (deployment_id,activation_id,previous_id) VALUES(?,?,?)`)
        .bind('learning-hub-local','d'.repeat(32),env.NOTEBOOK_LEARN_PROFILE_ACTIVATION).run();
      if (env.FIXTURE_MUTATION === 'save-race') beforeCommit = true;
      if (env.FIXTURE_MUTATION === 'epoch') await env.DB.prepare(
        "INSERT INTO notebook_learn_epochs(subject_id,epoch,generation) SELECT subject_id,'fixture-b',2 FROM notebook_learn_profiles").run();
      const items = Array.from({length:context.purpose==='daily'?15:6}, (_, i) => ({
        id:'i'+(i+1), activity:'apply', input:'short', difficulty:1,
        skills:[skill], estMinutes:context.purpose==='daily'||i<3 ? 3 : 2, attachment:'none',
        hints:['Đếm mỗi nhóm.'], solution:`Hai nhóm, mỗi nhóm có ${i+3} vật, tổng cộng ${(i+3)*2} vật.`,
        prompt:(i === 0 && guided ? 'Đọc ví dụ: 2 nhóm 2 vật có 4 vật. ' : 'Tự tính số vật. ') + `Có hai nhóm, mỗi nhóm ${i+3} vật. Có bao nhiêu vật?`,
        rubric:[{criterion:'Tính đúng tổng số vật',points:2,skill},
          {criterion:'Nêu phép tính',points:1,skill}],
      }));
      const lesson = {
        contract:'lesson-package/3', title:'Đếm số vật trong các nhóm', template:'skill', kind:context.adaptive.mode==='personal'?'exploration':'new',
        objective:'Tính tổng số vật trong nhiều nhóm.', why:'Bước học tiếp theo', reasonRefs:[], targetSkills:[skill],
        estMinutes:context.purpose==='daily'?45:15, gradingMode:'whole-lesson', level:'Cơ bản',
        sheet:{rules:['Đếm số vật trong mỗi nhóm.'],explanation:'Cộng số vật của các nhóm để được tổng.',
          examples:[],mistakes:[],tips:[],checklist:[]},
        stages:[{stage:'sheet',itemIds:[]},{stage:'independent',title:'Thực hành đếm',itemIds:items.map(item=>item.id)}],
        items, sources:[], knowledge:[], sections:[], diagram:null, output:null, nextTopic:'Đếm ba nhóm.',
      };
      return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({
        contract:'plan-result/1', contextHash:context.contextHash, summary:'Bài đếm thử', knowledgeGaps:[],
        subjects:[{
          subjectId:subject.subjectId, expectedRevision:subject.revision, expectedOpenPrimaryLessonId:subject.slot?.openPrimaryLessonId ?? null,
          action:context.purpose==='daily'?'assign':'no_action', reason:'Giao bài', skillChanges:[], primaryLesson:context.purpose==='daily'?lesson:null, reviewSet:null,
          masteryProposals:[], progressSummary:'', requestsHandled:[],
          ...(context.adaptive.roadmapTask==='extend' ? {roadmapChanges:Array.from({length:3},(_,i)=>({
            op:'append',step:{title:'Đếm theo nhóm tiếp theo '+(i+1),objective:guided&&env.FIXTURE_MUTATION==='ordinary-week-curriculum'?'Tập đếm sau một ví dụ có hướng dẫn.':'Đếm trong tình huống mới.',
              situation:'Nhóm vật trong lớp',skills:[skill],requires:[],band:1,kind:'new'},
          }))} : {}),
        }],
        explorations:context.purpose==='daily'?[]:[{requestId:context.explorations[0].requestId, action:'assign', subjectId:subject.subjectId,
          reason:'Bước tiếp theo', lesson}],
      })}]}]});
    });
  },
};

export default worker;
