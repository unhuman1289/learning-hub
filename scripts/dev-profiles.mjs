import { assessmentMaintenanceCron } from '../lib/learner-model/skill-schedule.mjs';
import { spawn } from 'node:child_process';
import { readFileSync, createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import './wrangler-env.mjs';
import { berlinDay } from '../lib/daily-policy.ts';

const config = JSON.parse(readFileSync('.wrangler/demo-runner.json', 'utf8'));
const testGoal = process.env.E2E_GOAL_ASSIGNMENT === '1';
const testLearnProfile = process.env.E2E_LEARN_PROFILE === '1';
const testAiDesignation = process.env.E2E_WEEKLY_AI_DESIGNATION === '1';
const testEngine = process.env.E2E_LESSON_ENGINE === '1';
const engineBook = testEngine ? (await import('../tests/fixtures/lesson-engine.mjs')).engineBook : null;
const acceptance = testEngine ? await import('../tests/fixtures/lesson-engine-acceptance.mjs') : null;
const engineBooks = testEngine
  ? [engineBook,...acceptance.acceptanceFamilies.map(entry=>entry.book),acceptance.rollbackProbe.book,acceptance.legacyControl.book,acceptance.extraBook.book]
  : [];
if (testEngine && (!testGoal || !process.env.LEARNING_HUB_DEMO_STATE?.startsWith('.wrangler/e2e-')))
  throw new Error('Engine fixtures require isolated Goal state.');

const client = {
  id: 'local-runner',
  accessClientId: 'local-demo-only',
  keySha256: config.keySha256 ?? config.client.keySha256,
  scopes: ['jobs:plan', 'jobs:assess'],
  learnerIds: [testGoal || testLearnProfile || testAiDesignation ? 'demo-adult' : 'demo-ech'],
  purposes: ['initial', 'request', 'submission', 'recheck'],
  triggers: ['on_demand', 'deferred'],
};
const port = process.env.LEARNING_HUB_DEMO_PORT ?? '5174';
const state = process.env.LEARNING_HUB_DEMO_STATE ?? '.wrangler/state-demo';
const testSpeaking = process.env.E2E_SPEAKING === '1';
const testAssessment = process.env.E2E_ASSESSMENT === '1';
let workerConfig = 'dist/server/wrangler.json';
if (testAssessment) {
  if (!state.startsWith('.wrangler/e2e-')) throw new Error('Assessment fixtures require isolated local state.');
  const built = JSON.parse(readFileSync(workerConfig, 'utf8'));
  if (built.vars?.ENVIRONMENT !== 'local') throw new Error('Assessment fixtures require a local Worker build.');
  const buildDir = dirname(workerConfig);
  // The unbundled Worker resolves its emitted modules within the config directory.
  workerConfig = join(buildDir, 'assessment-worker-' + port + '.json');
  const entry = 'assessment-entry-' + port + '.mjs';
  writeFileSync(join(buildDir, entry), `import app from ${JSON.stringify('./' + built.main)};
export { SpeakingCallRoom } from ${JSON.stringify('./' + built.main)};

export default {
  ...app,
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/__e2e/assessment-tick' || request.method !== 'POST' ||
        env.ENVIRONMENT !== 'local' || !['localhost', '127.0.0.1'].includes(url.hostname)) {
      return app.fetch(request, env, ctx);
    }
    const id = url.searchParams.get('submissionId');
    if (!id || !/^subm_[a-f0-9]{20}$/.test(id)) return new Response(null, { status: 400 });
    const pending = [];
    if (url.searchParams.get('mode') === 'recover-skills') {
      const now = new Date();
      now.setUTCSeconds(0, 0);
      now.setUTCMinutes(now.getUTCMinutes() + 2 - now.getUTCMinutes() % 5 + 5);
      const submission = await env.DB.prepare("SELECT s.lesson_id,l.subject_id FROM submissions s JOIN learning_lessons l ON l.id=s.lesson_id AND l.user_id=s.learner_id WHERE s.id=? AND s.learner_id='demo-ech' AND s.status='graded'").bind(id).first();
      if (!submission) return new Response(null, { status: 404 });
      const { results: skills = [] } = await env.DB.prepare("SELECT DISTINCT sk.id FROM attempts a JOIN json_each(a.skill_ids) keys JOIN skills sk ON sk.id=keys.value AND sk.learner_id=a.learner_id WHERE a.submission_id=? AND a.learner_id='demo-ech' AND a.current_grade_id IS NOT NULL ORDER BY sk.id LIMIT 2").bind(id).all();
      if (!skills.length) return new Response(null, { status: 422 });
      await env.DB.batch(skills.map(skill =>
        env.DB.prepare("INSERT OR REPLACE INTO submission_skill_work(submission_id,skill_id,learner_id,lesson_id,due_at) VALUES(?,?,'demo-ech',?,?)")
          .bind(id, skill.id, submission.lesson_id, Math.floor(now.getTime() / 1000))));
      await app.scheduled({ cron: ${JSON.stringify(assessmentMaintenanceCron)}, scheduledTime: now.getTime() }, env, {
        waitUntil(promise) { pending.push(promise); },
      });
      await Promise.all(pending);
      const work = await env.DB.prepare('SELECT count(*) AS pending FROM submission_skill_work WHERE submission_id=?').bind(id).first();
      const refreshed = await env.DB.prepare("SELECT count(*) AS n FROM skill_states WHERE learner_id='demo-ech' AND updated_at=? AND skill_id IN (SELECT value FROM json_each(?))")
        .bind(now.toISOString(), JSON.stringify(skills.map(skill=>skill.id))).first();
      return Response.json({ testedSkills: skills.length, refreshed: refreshed.n, pending: work.pending });
    }
    const dispatched = new Set();
    const queue = { async send(message) {
      await env.AI_QUEUE.send(message);
      if (message.jobId) dispatched.add(message.jobId);
    } };
    // Exercise Queue admission and dispatch. The HTTP automation client stays in
    // local fake-runner mode and the fixture Queue has no consumer.
    const scheduledEnv = { ...env, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-f4-admission', AI_QUEUE: queue };
    await app.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, scheduledEnv, {
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
    const assessment = await env.DB.prepare(
      "SELECT w.phase,w.reason,w.job_id AS jobId,w.sends,j.status FROM assessment_work w " +
      "LEFT JOIN ai_jobs j ON j.id=w.job_id WHERE w.submission_id=? AND w.learner_id='demo-ech'"
    ).bind(id).first();
    return Response.json(assessment && { ...assessment, dispatched: dispatched.has(assessment.jobId) });
  },
};
`);
  built.main = entry;
  built.queues = { producers: [{ binding: 'AI_QUEUE', queue: 'lh-f4-fixture' }] };
  writeFileSync(workerConfig, JSON.stringify(built));
}
if (testSpeaking) {
  if (testAssessment || !state.startsWith('.wrangler/e2e-')) throw new Error('Speaking fixtures require separate local state.');
  const built = JSON.parse(readFileSync(workerConfig, 'utf8'));
  if (built.vars?.ENVIRONMENT !== 'local') throw new Error('Speaking fixtures require a local Worker build.');
  const buildDir = dirname(workerConfig);
  const entry = 'speaking-entry-' + port + '.mjs';
  const realEntry = JSON.stringify('./' + built.main);
  // The network guard is its own module, imported before the app so the app's fetch wrappers wrap it instead of
  // the platform fetch. The owner fixture also captures the pilot's one-time code e-mail in memory.
  const ownerMail = process.env.E2E_SPEAKING_OWNER === '1';
  const guard = 'speaking-network-' + port + '.mjs';
  writeFileSync(join(buildDir, guard), `export const mail = { last: null, fail: false };
const network = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'api.openai.com') throw new Error('Speaking fixture forbids OpenAI network traffic.');
  if (url.hostname === 'api.resend.com') {
    if (${ownerMail} !== true) throw new Error('Speaking fixture forbids mail traffic.');
    if (mail.fail) return new Response('{}', { status: 500 });
    mail.last = JSON.parse(init.body);
    return Response.json({ id: 'fixture' });
  }
  return network(input, init);
};
`);
  writeFileSync(join(buildDir, entry), `import { mail } from ${JSON.stringify('./' + guard)};
import app from ${realEntry};
export default ${ownerMail ? `{ ...app, async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (${process.env.E2E_SPEAKING_EXPIRED === '1'} && url.pathname === '/__fixture/expired-speaking' && request.method === 'POST' &&
      env.ENVIRONMENT === 'local' && ['127.0.0.1','localhost'].includes(url.hostname)) {
    const {id} = await request.json();
    if (!/^sp_[a-f0-9]{20}$/.test(id)) return new Response(null,{status:400});
    return env.SPEAKING_ROOM.get(env.SPEAKING_ROOM.idFromName(id))
      .fetch('https://speaking.internal/fixture-expire',{method:'POST',body:JSON.stringify({id})});
  }
  if (url.pathname === '/__fixture/owner-mail' && ['127.0.0.1','localhost'].includes(url.hostname)) {
    if (request.method === 'GET') return Response.json({ code: /(\\d{6})/.exec(mail.last?.text ?? '')?.[1] ?? null, to: mail.last?.to ?? null });
    const body = await request.json();
    mail.fail = body.fail === true;
    mail.last = null;
    if (body.reset) await env.DB.prepare('DELETE FROM speaking_owner_codes').run();
    return Response.json({ ok: true });
  }
  return app.fetch(request, env, ctx);
} }` : 'app'};
import { SpeakingCallRoom as RealRoom } from ${realEntry};
class FixtureSocket extends EventTarget {
  constructor(scenario) {
    super();
    this.scenario=scenario;
  }
  accept() {
    if (!this.scenario) return;
    const mandarin=this.scenario.locale==='zh-CN';
    const emit=data=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)}));
    const emitText=(type,event_id,start_ms,end_ms,delta)=>emit({type,event_id,start_ms,end_ms,delta});
    const input='session.input_transcript.delta', output='session.output_transcript.delta';
    if (this.scenario.mode==='discussion') {
      const exchange=[
        ['Was machst du heute?', 'Ich gehe ins Kino.'],
        ['Warum?', 'Ich gehe hin, weil ich den Film mag.'],
        ['Mit wem?', 'Heute mit einer Freundin.'],
      ];
      exchange.forEach(([question,reply],i)=>{
        const at=300+i*1200;
        emit({type:'session.output_audio.delta',start_ms:at,end_ms:at+250,delta:'fixture-never-retained'});
        emitText(output,'prompt-'+i,at,at+250,question);
        emitText(input,'reply-'+i,at+400,at+900,reply);
      });
      if (this.scenario.rubricVersion===2) {
        emitText(output,'discussion-end',3600,3850,'Danke.');
        for (let i=0;i<100;i++) emitText(input,'discussion-tail-'+i,4200+i*200,4380+i*200,'Wort ');
      }
      return;
    }
    emitText(input,'request',0,85,mandarin ? '我想改一下预约时间。' : 'Ich möchte meinen Termin verschieben.');
    emit({type:'session.output_audio.delta',start_ms:100,end_ms:260,delta:'fixture-never-retained'});
    emitText(output,'prompt-start',100,180,mandarin ? '我们可以安排星期四' : 'Ich kann Donnerstag ');
    emitText(output,'prompt-end',180,260,mandarin ? '上午十点半。' : 'um halb elf anbieten.');
    emitText(input,'reply',420,570,mandarin ? '星期四上午十点半可以。' : 'Donnerstag um halb elf passt.');
    emitText(output,'ack',750,900,mandarin ? '好的' : 'Einverstanden.');
  }
  close() { this.dispatchEvent(new Event('close')); }
  send(raw) {
    const command=JSON.parse(raw);
    if (command.type==='session.input_audio.mute' || command.type==='session.input_audio.unmute')
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({
        type:command.type+'d',client_event_id:command.event_id,event_id:'fixture-control-'+crypto.randomUUID()
      })}));
  }
}
export class SpeakingCallRoom extends RealRoom {
  constructor(state, env) {
    const sockets = new Map();
    const scenarios = new Map();
    super(state, env, () => ({
      async create(scenario, offer) {
        const id='live_fixture_' + crypto.randomUUID();
        scenarios.set(id,scenario);
        return {id,answer:offer};
      },
      async attach(id) { const socket = new FixtureSocket(scenarios.get(id)); sockets.set(id, socket); return socket; },
      async hangup(id) {
        sockets.get(id)?.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'session.closed', session: { id }, usage: { seconds: 1 } }),
        }));
        return true;
      },
    }));
    this.fixtureState=state;
    this.fixtureDb=env.DB;
  }
  async fetch(request) {
    if (new URL(request.url).pathname!=='/fixture-expire') return super.fetch(request);
    const {id}=await request.json();
    return this.fixtureState.blockConcurrencyWhile(async()=>{
      const room=await this.fixtureState.storage.get('call');
      if (room?.id!==id || room.owner!=='demo-adult' || !room.control.providerId?.startsWith('live_fixture_'))
        return new Response(null,{status:404});
      const deadline=Date.now()-1;
      const saved=await this.fixtureDb.prepare("UPDATE speaking_calls SET status='uncertain',started_at=?,deadline_at=?,evidence=? WHERE id=? AND learner_id=? AND status='open' RETURNING id")
        .bind(deadline-300000,deadline,'{"proof":{"observed":true},"delivery":null}',id,room.owner).first();
      if (!saved) return new Response(null,{status:409});
      room.control={...room.control,phase:'uncertain',deadlineAt:deadline};
      room.tries=6;
      room.cleanup=[room.control.providerId];
      await this.fixtureState.storage.put('call',room);
      await this.fixtureState.storage.deleteAlarm();
      return Response.json({id});
    });
  }
}
`);
  built.main = entry;
  built.ratelimits = [{ name: 'HOUSEHOLD_LIMITER', namespace_id: '1099', simple: { limit: 10, period: 60 } }];
  workerConfig = join(buildDir, 'speaking-worker-' + port + '.json');
  writeFileSync(workerConfig, JSON.stringify(built));
}
if (process.env.E2E_OFFLINE_AMBIENT === '1') {
  const built = JSON.parse(readFileSync(workerConfig, 'utf8'));
  if (!state.startsWith('.wrangler/e2e-') || built.vars?.ENVIRONMENT !== 'local')
    throw new Error('Offline ambient fixtures require an isolated local Worker.');
  const buildDir = dirname(workerConfig);
  const upstream = JSON.stringify('./' + built.main);
  const entry = 'offline-ambient-entry-' + port + '.mjs';
  writeFileSync(join(buildDir,entry), `import app from ${upstream};
${testEngine ? "import { withEnv } from 'cloudflare:workers';" : ''}
export * from ${upstream};
export default {...app, async fetch(request, env, ctx) {
  const path = new URL(request.url).pathname;
  if (path === '/api/ambient') return Response.json({weather:null,moon:null});
  ${testEngine ? `
  if (env.ENVIRONMENT === 'local' && ['localhost','127.0.0.1'].includes(new URL(request.url).hostname)) {
    const off = request.headers.get('x-e2e-engine-issuance') === 'off';
    const extraOff = request.headers.get('x-e2e-engine-extra-issuance') === 'off';
    const local = {...env, OPENAI_ENABLED:'false', OPENAI_API_KEY:undefined, AI_QUEUE:undefined,
      LEARN_ENGINE_REV2_ENABLED:off ? '' : env.LEARN_ENGINE_REV2_ENABLED,
      LEARN_ENGINE_REV2_EXTRA_ENABLED:extraOff ? '' : env.LEARN_ENGINE_REV2_EXTRA_ENABLED};
    if (${JSON.stringify(engineBooks.map(book=>'/api/subjects/'+book+'/daily-plan'))}.includes(path))
      local.OPENAI_ENABLED = 'true';
    if (path === ${JSON.stringify('/api/subjects/'+acceptance.acceptanceFamilies.find(entry=>entry.ordinary).book+'/daily-plan')})
      local.GOAL_ASSIGNMENT_WRITER = '';
    if (path === '/api/__e2e/engine-prepared' && request.method === 'GET') {
      const lesson=new URL(request.url).searchParams.get('lesson') ?? '';
      if (!/^les_[a-f0-9]{20}$/.test(lesson)) return new Response(null,{status:400});
      const job=await env.DB.prepare("SELECT ref_id,learning_day,status FROM ai_jobs WHERE purpose='daily' AND learner_id='demo-ech' AND ref_id=?")
        .bind(lesson).first();
      return Response.json({job});
    }
    if (path === '/api/__e2e/engine-assessment' && request.method === 'POST') {
      // Advance the local admission probe between fixtures without waiting 15 minutes.
      await env.DB.prepare("UPDATE assessment_admission SET next_probe=0 WHERE id=1 AND NOT EXISTS (" +
        "SELECT 1 FROM assessment_work WHERE phase='handoff' AND lease_until>unixepoch('now'))").run();
      const tasks = [];
      const scheduled = {...local, OPENAI_ENABLED:'true', OPENAI_API_KEY:'synthetic-admission-only',
        AI_QUEUE:{send:async()=>{}}};
      await app.scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()},scheduled,{waitUntil:promise=>tasks.push(promise)});
      await Promise.all(tasks);
      return Response.json({ready:true});
    }
    return withEnv(local, () => app.fetch(request,local,ctx));
  }` : ''}
  return app.fetch(request,env,ctx);
}};`);
  built.main = entry;
  workerConfig = join(buildDir,'offline-ambient-worker-'+port+'.json');
  writeFileSync(workerConfig,JSON.stringify(built));
}
if (process.env.E2E_WAV_FRAMING === '1') {
  const built = JSON.parse(readFileSync(workerConfig, 'utf8'));
  if (process.platform !== 'linux' || process.env.GITHUB_ACTIONS !== 'true' || process.env.E2E_LISTENING !== '1' ||
      workerConfig !== 'dist/server/wrangler.json' || !state.startsWith('.wrangler/e2e-') ||
      built.vars?.ENVIRONMENT !== 'local' || !/^[0-9]{1,5}$/.test(port))
    throw new Error('WAV comparison requires isolated Linux Listening fixtures.');
  const { FRAMED_WAV_LESSONS, WAV_BYTES } = await import('../tests/e2e/fixtures/listening.mjs');
  const targets = FRAMED_WAV_LESSONS.map(({ hash, id }) => ['/api/audio/' + hash + '?lesson=' + id, '"' + hash + '"']);
  const buildDir = dirname(workerConfig);
  const upstream = JSON.stringify('./' + built.main);
  const entry = 'wav-comparison-' + port + '.mjs';
  writeFileSync(join(buildDir, entry), `import app from ${upstream};
export * from ${upstream};
const targets = new Map(${JSON.stringify(targets)});
export default { ...app, async fetch(request, env, ctx) {
  const url = new URL(request.url);
  const flag = '&wavControl=bytes';
  const path = url.pathname + url.search;
  const bytesOnly = env.ENVIRONMENT === 'local' && url.origin === 'http://127.0.0.1:${port}' &&
    request.method === 'GET' && path.endsWith(flag) && targets.has(path.slice(0, -flag.length));
  // Preserve all request headers, including Range and If-Range, through the real access check.
  if (bytesOnly) {
    url.searchParams.delete('wavControl');
    request = new Request(url.href, request);
  }
  const response = await app.fetch(request, env, ctx);
  const tag = targets.get(url.pathname + url.search);
  if (!tag || env.ENVIRONMENT !== 'local' || url.origin !== 'http://127.0.0.1:${port}' ||
      request.method !== 'GET' || request.headers.has('Range') || request.headers.has('If-Range') ||
      response.status !== 200 || !response.body || response.headers.get('etag') !== tag ||
      response.headers.get('content-type') !== 'audio/wav' || response.headers.has('content-range') ||
      response.headers.has('content-encoding')) return response;
  if (bytesOnly) {
    const data = new Uint8Array(${WAV_BYTES});
    const reader = response.body.getReader();
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > data.length - offset) {
        await reader.cancel();
        throw new Error('Oversized synthetic WAV');
      }
      data.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== data.length) throw new Error('Short synthetic WAV');
    const result = new Response(data, response);
    result.headers.set('X-E2E-Wav-Bytes', '1');
    return result;
  }
  const fixed = new FixedLengthStream(${WAV_BYTES});
  const result = new Response(fixed.readable, response);
  result.headers.set('X-E2E-Wav-Fixed', '1');
  ctx.waitUntil(response.body.pipeTo(fixed.writable));
  return result;
}};
`);
  built.main = entry;
  workerConfig = join(buildDir, 'wav-comparison-' + port + '.json');
  writeFileSync(workerConfig, JSON.stringify(built));
}
if (testEngine) {
  client.purposes.push('daily');
  client.triggers.push('scheduled');
}
const args = [
  'node_modules/wrangler/bin/wrangler.js', 'dev',
  '--config', workerConfig,
  '--local', '--persist-to', state,
  '--ip', '127.0.0.1', '--port', port, '--inspector-port', '0',
  '--var', 'HOUSEHOLD_GATE:passphrase',
  '--var', 'HOUSEHOLD_LEGACY_PROFILE_IDS:demo-admin,demo-adult,demo-ech',
  '--var', 'PROFILE_COOKIE_SECRET:' + config.cookieSecret,
  '--var', 'AUTOMATION_CLIENTS:' + JSON.stringify([client]),
];
if (testEngine) {
  args.push('--var','LEARN_ENGINE_REV2_ENABLED:true','--var','LEARN_ENGINE_REV2_EXTRA_ENABLED:true','--var','OPENAI_ENABLED:false');
}
if (testAiDesignation) {
  if (!state.startsWith('.wrangler/e2e-') || JSON.parse(readFileSync(workerConfig,'utf8')).vars?.ENVIRONMENT !== 'local')
    throw new Error('AI designation fixtures require isolated local state.');
  args.push('--var','LH_WEEKLY_AI_REFERENCES:true');
}
if (process.env.E2E_CHILD_FRACTIONS === '1') {
  if (!state.startsWith('.wrangler/e2e-')) throw new Error('Child fraction fixture needs isolated local state.');
  if (process.env.E2E_CHILD_FRACTIONS_GRANT === '1') args.push('--var','LEARN_LOCAL_FRACTION_GRANT:'+JSON.stringify({
    adult:'demo-adult',learner:'demo-ech',subject:'sub_07100000000000000011',activation:'a'.repeat(32),
  }));
  else args.push('--var','LEARN_LOCAL_FRACTION_REVIEW:'+JSON.stringify({
    guardian:'demo-admin',learner:'demo-ech',subject:'sub_07100000000000000011',linkedAt:'2026-03-19T15:00:00.000Z',
  }));
}
if (process.env.E2E_TRANSFER_OWNER === '1') {
  if (!state.startsWith('.wrangler/e2e-')) throw new Error('Transfer fixtures require isolated local state.');
  args.push('--var','INDEPENDENT_TRANSFER_PILOT:true',
    '--var','INDEPENDENT_TRANSFER_OWNER_ID:demo-adult',
    '--var','INDEPENDENT_TRANSFER_SUBJECT_ID:sub_45454545454545454545',
    '--var','INDEPENDENT_TRANSFER_ACTIVATION:'+'a'.repeat(32));
}
if (process.env.E2E_AI_CONTROLS === '1' && !testAssessment) args.push('--var', 'OPENAI_ENABLED:true');
if (testLearnProfile) {
  if (!state.startsWith('.wrangler/e2e-') || testAssessment || testSpeaking || testGoal)
    throw new Error('Learn profile fixtures require isolated local state.');
  if (process.env.E2E_PROFILE_FIRST_STEP === '1') {
    const sha = process.env.E2E_PROFILE_SHA;
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Missing local Profile fixture SHA.');
    args.push('--var', 'APP_COMMIT:' + sha, '--var', 'OPENAI_ENABLED:false',
      '--var', 'NOTEBOOK_LEARN_PROFILE_ACTIVATION:' + 'b'.repeat(32),
      '--var', 'NOTEBOOK_LEARN_PROFILE_CHOICE:learning-hub-local:' + sha + ':demo-adult:demo-adult:self-v1:' + 'd'.repeat(32) + ':' + 'e'.repeat(32));
  } else if (process.env.E2E_MANUAL_PROFILE === '1') {
    const sha = process.env.E2E_PROFILE_SHA;
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Missing local Profile fixture SHA.');
    args.push('--var', 'APP_COMMIT:' + sha, '--var', 'OPENAI_ENABLED:false',
      '--var', 'NOTEBOOK_LEARN_PROFILE_ACTIVATION:' + 'b'.repeat(32),
      '--var', 'NOTEBOOK_LEARN_PROFILE_MANUAL:learning-hub-local:' + sha + ':demo-adult:sub_77777777777777777777:browser-fixture');
  } else args.push('--var', 'NOTEBOOK_LEARN_PROFILE:demo-adult:sub_77777777777777777777:browser-fixture',
    '--var', 'NOTEBOOK_LEARN_PROFILE_WEEKLY:1', '--var', 'OPENAI_ENABLED:false');
}
if (testGoal) {
  if (!state.startsWith('.wrangler/e2e-')) throw new Error('Goal fixtures require isolated local state.');
  args.push('--var','GOAL_ASSIGNMENT_WRITER:'+JSON.stringify({fromDay:berlinDay(),learnerIds:client.learnerIds}));
}
// Owner-only pilot fixture: the household path stays off and only demo-adult can step up, with a code from the captured fixture e-mail.
if (testSpeaking && process.env.E2E_SPEAKING_OWNER === '1') args.push(
  '--var','OPENAI_ENABLED:true','--var','OPENAI_API_KEY:synthetic-speaking-fixture','--var','SPEAKING_ENABLED:false',
  '--var','SPEAKING_OWNER_PILOT:true','--var','SPEAKING_OWNER_PROFILE_ID:demo-adult','--var','SPEAKING_OWNER_ACCOUNT_ID:demo-adult','--var','SPEAKING_OWNER_SUBJECT_ID:sub_88888888888888888888',
  '--var','SPEAKING_OWNER_OPENAI_PROJECT:proj_SyntheticFixture01','--var','SPEAKING_OWNER_RETENTION:openai-standard-30d',
  '--var','SPEAKING_OWNER_PER_DAY:3',
  '--var','RESEND_API_KEY:synthetic-mail-fixture','--var','EMAIL_FROM:Learning Hub <no-reply@example.test>',
  // Trial pronunciation feedback (docs/ops/SPEAKING-AUDIO-FEEDBACK.md): only its own spec switches it on.
  ...(process.env.E2E_SPEAKING_AUDIO_FEEDBACK === '1' ? ['--var','SPEAKING_AUDIO_FEEDBACK:true'] : []),
  ...(process.env.E2E_SPEAKING_RUBRIC === '1' ? ['--var','SPEAKING_RUBRIC_V2_ENABLED:true'] : []),
);
else if (testSpeaking) args.push(
  '--var','OPENAI_ENABLED:true','--var','OPENAI_API_KEY:synthetic-speaking-fixture',
  '--var','SPEAKING_ENABLED:true','--var','SPEAKING_PRIVACY_VERIFIED:true','--var','SPEAKING_ENDPOINT_ZDR_VERIFIED:true',
  '--var','SPEAKING_PER_LEARNER:4','--var','SPEAKING_PER_DAY:8',
);
// The fixture has a Queue producer and no consumer. The fake runner applies the result through Job API v2.
const diagnostics = process.env.E2E_DIAG === '1';
const server = spawn(process.execPath, args, { stdio: diagnostics ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
if (diagnostics) {
  const dir = join('private-data', 'e2e-diagnostics', process.env.E2E_DIAG_LABEL ?? 'local');
  mkdirSync(dir, { recursive: true });
  const log = createWriteStream(join(dir, `wrangler-${port}.log`));
  for (const [input, output] of [[server.stdout, process.stdout], [server.stderr, process.stderr]]) {
    input.on('data', chunk => { output.write(chunk); log.write(chunk); });
  }
  server.on('close', () => log.end());
}

server.on('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
server.on('exit', code => { process.exitCode = code ?? 1; });
