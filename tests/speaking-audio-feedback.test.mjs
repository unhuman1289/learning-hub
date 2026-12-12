// Trial post-call pronunciation feedback for the owner Speaking pilot, through the real routes.
// Synthetic identities and synthetic signals only; OpenAI is a mocked fetch and nothing leaves the process.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {memoryDb} from './d1-adapter.mjs';
import {grantConsentRow} from './speaking-owner-consent-fixture.mjs';
import {HOUSE_COOKIE,PROFILE_COOKIE,signValue} from '../lib/household.ts';
import {issueOwnerStepUp,ownerPermitHash,ownerPilot} from '../lib/speaking/owner.ts';
import {withdrawOwnerConsent} from '../lib/speaking/owner-consent.ts';
import {profileNoticeHash} from '../lib/speaking/profile-notice.ts';
import {sha256Hex} from '../lib/hash.ts';
import {AUDIO_FEEDBACK_NOTICE,AUDIO_FEEDBACK_VERSION,audioFeedbackHash} from '../lib/speaking/audio-feedback-notice.ts';
import {OWNER_CONSENT_NOTICE,ownerConsentHash} from '../lib/speaking/owner-consent-notice.ts';
import {AUDIO_FEEDBACK_MODEL,audioConsentCurrent,checkClip,grantAudioConsent,readProviderAnswer,STALE_CLAIM_MS,withdrawAudioConsent} from '../lib/speaking/audio-feedback.ts';
import {audioPacket,AUDIO_PACKET_TYPE,MAX_CLIP_SEGMENTS,MAX_FEEDBACK_BODY,MAX_WAV_BYTES,readAudioPacket,wavBase64} from '../lib/speaking/audio-packet.ts';
import {ClipRecorder,wavBytes} from '../lib/speaking/audio-clip.ts';

const runtime = globalThis.audioFeedbackFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.audioFeedbackFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.audioFeedbackFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const feedbackRoute = await import('../app/api/speaking/calls/[id]/audio-feedback/route.ts');
const ownerRoute = await import('../app/api/speaking/owner/route.ts');
hooks.deregister();

const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const subject='sub_aaaaaaaaaaaaaaaaaaaa';
const secret='s'.repeat(40);
const origin='https://hub.example.test';
const apiKey='synthetic-shared-fixture';
const env={
  APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner,PROFILE_COOKIE_SECRET:secret,
  HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
  OPENAI_ENABLED:'true',OPENAI_API_KEY:apiKey,SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:subject,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
  SPEAKING_ROOM:{},SPEAKING_AUDIO_FEEDBACK:'true',
};
const pilot=ownerPilot(env);
const scenario={locale:'de-DE',title:'Termin verschieben',situation:'Synthetische Übung.',learnerRole:'Kunde',partnerRole:'Praxis',
  goal:'Einen neuen Termin vereinbaren.',criteria:['Bitte äußern','Termin bestätigen'],maxSeconds:300};

function setEnv(values) {
  for (const key of Object.keys(runtime.env)) delete runtime.env[key];
  Object.assign(runtime.env,values);
}

async function setup(t,overrides={}) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner','owner@example.test',1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tiếng Đức thử','skill','active','language','de-DE',?,'t','t')`).run(subject,owner,owner);
  await grantConsentRow(db,pilot);
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id,verified_at) VALUES(?,?,1)').run(owner,owner);
  setEnv({...env,DB:db,...overrides});
  return db;
}

/** A browser on a profile; `permit` adds this browser's own short Speaking permit (the e-mailed code or sign-in). */
async function browser(db,profile,{permit=true}={}) {
  const jar=new Map([[HOUSE_COOKIE,await signValue(secret,'house:'+(Date.now()+86_400_000))],[PROFILE_COOKIE,await signValue(secret,profile)]]);
  if (permit) {
    const line=await issueOwnerStepUp(db,secret,pilot,true,{sql:'1',params:[]});
    const [pair]=line.split(';');
    const at=pair.indexOf('=');
    jar.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
  }
  const cookie=()=>[...jar].map(([k,v])=>k+'='+encodeURIComponent(v)).join('; ');
  const send=async(route,method,path,body,headers={})=>{
    runtime.headers=new Headers({cookie:cookie()});
    const request=new Request(origin+path,{method,headers:{cookie:cookie(),origin,'content-type':body instanceof Blob ? body.type : 'application/json',...headers},
      ...(body ? {body:body instanceof Blob ? body : JSON.stringify(body)} : {})});
    return route[method](request,{params:Promise.resolve({id:path.split('/')[4]})});
  };
  return {
    cookie,
    permitHash:()=>ownerPermitHash(db,cookie(),secret,pilot,profile),
    // The page always sends the phrase timing; tests that are not about it get one phrase begun 1.5 s after Bột.
    feedback:(id,body,headers)=>send(feedbackRoute,'POST','/api/speaking/calls/'+id+'/audio-feedback',body instanceof Blob ? body :
      packet(body),headers),
    read:id=>send(feedbackRoute,'GET','/api/speaking/calls/'+id+'/audio-feedback'),
    owner:body=>send(ownerRoute,body ? 'POST' : 'GET','/api/speaking/owner',body),
  };
}

let calls=0;
function insertCall(db,{learner=owner,status='closed',startedAt=Date.now()-60_000,history=false}={}) {
  const id='sp_'+String(++calls).padStart(20,'0');
  db.sqlite.prepare(`INSERT INTO speaking_calls(id,learner_id,subject_id,assignment_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status,
      owner_permit_hash,owner_project_id,owner_key_hash) VALUES(?,?,?,NULL,?,?,?,2,'2026-12-12',?,?,?,?,?,?)`)
    .run(id,learner,subject,crypto.randomUUID(),'h'.repeat(64),JSON.stringify(scenario),startedAt,startedAt+300_000,status,
      'a'.repeat(64),env.SPEAKING_OWNER_OPENAI_PROJECT,null);
  if (history) db.sqlite.prepare(`INSERT INTO speaking_history
    (id,learner_id,subject_id,locale,title,level,feedback,finished_at,completed_assignment)
    VALUES(?,?,?,'de-DE','Sổ thử','independent','Nhận xét chính','2026-12-12',0)`).run(id,learner,subject);
  const grant=db.sqlite.prepare(`SELECT revision FROM speaking_profile_consents
    WHERE learner_id=? AND action='grant' ORDER BY revision DESC LIMIT 1`).get(learner);
  const permit=db.sqlite.prepare('SELECT permit_hash,expires_at FROM speaking_owner_permits WHERE learner_id=?').get(learner);
  if (grant && permit) db.sqlite.prepare(`UPDATE speaking_calls SET owner_permit_hash=?,profile_revision=?,profile_audio=2,
    profile_proof='permit',profile_session_until=? WHERE id=?`).run(permit.permit_hash,grant.revision,permit.expires_at,id);
  return id;
}
async function keyCall(db,id) {
  db.sqlite.prepare('UPDATE speaking_calls SET owner_key_hash=? WHERE id=?').run(await sha256Hex(apiKey),id);
  return id;
}
async function grantAudio(db,me) {
  assert.equal(await grantAudioConsent(db,pilot,await me.permitHash(),await audioFeedbackHash()),true);
}

/** A synthetic "speech-like" clip: a 180 Hz tone with an amplitude envelope; silence when level is 0. */
function clip(seconds,level=0.3) {
  const samples=new Int16Array(Math.round(seconds*16000));
  for (let i=0;i<samples.length;i++) samples[i]=Math.round(level*32767*Math.sin(2*Math.PI*180*i/16000)*(0.6+0.4*Math.sin(2*Math.PI*3*i/16000)));
  return Buffer.from(wavBytes(samples)).toString('base64');
}

function packet({requestId,audio,...timing}) {
  return audioPacket(requestId,{callMs:8000,segments:[[0,2000,1500]],...timing},Buffer.from(audio,'base64'));
}

function openai(t,respond) {
  const seen=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const url=String(input instanceof Request ? input.url : input);
    if (url!=='https://api.openai.com/v1/responses') throw new Error('unexpected network call to '+url);
    seen.push({headers:init.headers,body:await new Response(init.body).json()});
    return respond(seen.at(-1));
  });
  return seen;
}
const answer=(value,extra={})=>Response.json({status:'completed',usage:{input_tokens:900,output_tokens:120},
  output:[{type:'reasoning'},{type:'message',content:[{type:'output_text',text:JSON.stringify({speaker:'learner',...value})}]}],...extra});
function quietLogs(t) {
  const lines=[];
  for (const level of ['log','warn','error','info','debug']) t.mock.method(console,level,(...args)=>lines.push(args.map(String).join(' ')));
  return lines;
}
const rows=db=>db.sqlite.prepare('SELECT * FROM speaking_audio_feedback').all();

test('the audio notice is its own consent: different text, version and hash from Speaking, and it states every disclosure',async()=>{
  assert.notEqual(await audioFeedbackHash(),await ownerConsentHash());
  assert.equal(AUDIO_FEEDBACK_VERSION,'speaking-audio-feedback-v2');
  const text=AUDIO_FEEDBACK_NOTICE.join(' ');
  for (const phrase of ['tối đa 15 giây','chỉ lấy lúc Bột im lặng','gửi riêng tới OpenAI, sau cuộc gọi','30 ngày','không phải chế độ không lưu dữ liệu',
    'không bảo đảm tách hết tiếng vọng của Bột','nơi yên tĩnh, riêng tư','thời điểm bắt đầu của từng câu (chỉ là con số)',
    'không lưu đoạn ghi âm','không phải điểm thi','Mỗi cuộc gọi gửi tối đa một lần','sau 10 phút'])
    assert.ok(text.includes(phrase),phrase);
  // The Speaking notice keeps saying no extra audio is sent; that is exactly why it is not reused here.
  assert.ok(OWNER_CONSENT_NOTICE.some(line=>line.includes('không gửi thêm âm thanh')));
});

test('a late learner turn is retained beyond 15 s with ordinary pauses and original timing',async()=>{
  const recorder=new ClipRecorder();
  const rate=48000, size=4096, duration=size*1000/rate;
  const tone=hz=>Float32Array.from({length:size},(_,i)=>0.2*Math.sin(2*Math.PI*hz*i/rate));
  const early=tone(180), late=tone(260), bot=tone(1000), quiet=new Float32Array(size);
  const total=Math.floor(300000/duration);
  for (let i=0;i<total;i++) {
    const ms=(i+1)*duration;
    const assistant=ms>=80_000 && ms<100_000;
    const echo=ms>=100_000 && ms<103_000;
    const frame=assistant || echo ? bot : ms>=275_000 ? late : ms<78_000 && i%18<12 ? early : quiet;
    if (assistant) recorder.skipBlock('echo');
    else recorder.push(frame,rate,ms<80_000 ? null : Math.max(0,ms-100_000),ms);
  }
  const blob=recorder.take(crypto.randomUUID(),300000);
  const {metadata,wav}=await readAudioPacket(new Request('https://fixture.test',{method:'POST',body:blob}));
  const clip=checkClip(wav);
  assert.ok(clip.ms>95_000,'keeps speech after the former cap and normal pauses');
  assert.ok(clip.voicedMs<clip.ms && clip.voicedMs>70_000);
  assert.equal(metadata.callMs,300000);
  assert.equal(metadata.segments[0][0],0);
  assert.ok(metadata.segments.at(-1)[1]>=274_000);
  assert.ok(metadata.segments.at(-1)[2]>=174_000);
  assert.equal(recorder.take(crypto.randomUUID(),300000),null);
  assert.equal(recorder.durationMs,0);
});

test('the mobile body uses one binary WAV for five minutes and respects the derived limits',async()=>{
  const wav=wavBytes(new Int16Array(300*16000));
  const blob=audioPacket(crypto.randomUUID(),{callMs:300000,segments:[[0,0,null]]},wav);
  assert.equal(blob.type,AUDIO_PACKET_TYPE);
  assert.equal(wav.length,9_600_044);
  assert.ok(blob.size<9_601_000 && blob.size<MAX_FEEDBACK_BODY);
  assert.equal(checkClip((await readAudioPacket(new Request('https://fixture.test',{method:'POST',body:blob}))).wav).ms,300_000);
  assert.equal(MAX_WAV_BYTES,wav.length);
  assert.equal(checkClip(wavBytes(new Int16Array(300*16000+1))),null);
  assert.throws(()=>audioPacket(crypto.randomUUID(),{callMs:300000,segments:[]},new Uint8Array(MAX_WAV_BYTES+1)));
  const header=new DataView(new ArrayBuffer(8));
  header.setUint32(0,1);
  header.setUint32(4,MAX_WAV_BYTES+1);
  const request=new Request('https://fixture.test',{method:'POST',body:new Blob([header.buffer],{type:AUDIO_PACKET_TYPE})});
  await assert.rejects(readAudioPacket(request),{status:413});
  const truncated=new Request('https://fixture.test',{method:'POST',body:blob.slice(0,blob.size-1,AUDIO_PACKET_TYPE)});
  await assert.rejects(readAudioPacket(truncated),{status:400});
  const short=audioPacket(crypto.randomUUID(),{callMs:2600,segments:[[0,100,null]]},wavBytes(new Int16Array(32000)));
  const bytes=new Uint8Array(await short.arrayBuffer());
  const fragments=new ReadableStream({start(controller){
    for (let at=0;at<bytes.length;at+=113) controller.enqueue(bytes.subarray(at,at+113));
    controller.close();
  }});
  const chunked=new Request('https://fixture.test',{method:'POST',headers:{'content-type':AUDIO_PACKET_TYPE},body:fragments,duplex:'half'});
  const decoded=await readAudioPacket(chunked);
  assert.equal(decoded.metadata.callMs,2600);
  assert.equal(decoded.wav.length,64044);
  Object.defineProperty(decoded.wav,'toBase64',{value:undefined});
  assert.equal(wavBase64(decoded.wav),Buffer.from(decoded.wav).toString('base64'),'runtime fallback preserves bytes across chunks');

});

test('the server accepts only the exact mono 16 kHz PCM16 WAV the page writes',()=>{
  const wav=(seconds,level)=>Buffer.from(clip(seconds,level),'base64');
  assert.equal(checkClip(wav(3)).ms,3000);
  assert.equal(checkClip(wav(1.5)),null,'too short');
  assert.equal(checkClip(wav(15.5)).ms,15500);
  const variant=(at,value,size=2)=>{const copy=wav(3);if (size===2) copy.writeUInt16LE(value,at); else copy.writeUInt32LE(value,at);return copy;};
  assert.equal(checkClip(variant(22,2)),null,'stereo');
  assert.equal(checkClip(variant(24,48000,4)),null,'other rate');
  assert.equal(checkClip(variant(20,3)),null,'float');
  assert.equal(checkClip(variant(40,10,4)),null,'data size mismatch');
  assert.equal(checkClip(wav(3,0)).voicedMs,0,'silence is measured as silence');
});

test('the provider answer is read strictly: abstentions carry no notes, anything malformed is a failure',()=>{
  const read=(value,speaker='learner')=>readProviderAnswer({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({speaker,...value})}]}]});
  const ok=read({status:'ok',summary:'Rõ ràng.',notes:[{area:'sounds',heard:'„schön“ nghe như „schon“.',tip:'Kéo môi tròn khi nói ö.'}]});
  assert.equal(ok.kind,'ok');
  assert.deepEqual(read({status:'overlap',summary:'x',notes:[{area:'sounds',heard:'a',tip:'b'}]}),{kind:'abstain',reason:'overlap',usage:{input:undefined,output:undefined}});
  assert.equal(read({status:'ok',summary:'',notes:[]}).kind,'failed','nothing to say is not a result');
  assert.equal(read({status:'ok',summary:'x',notes:[],score:7}).kind,'failed','no extra fields such as a score');
  assert.equal(read({status:'ok',summary:'x'.repeat(401),notes:[]}).kind,'failed');
  assert.equal(readProviderAnswer({status:'incomplete',output:[]}).kind,'failed');
  // Who spoke: feedback is kept only when the model says it heard the learner, whatever else it wrote.
  const good={status:'ok',summary:'Rõ.',notes:[{area:'rhythm',heard:'„am Wochenende“ ngắt hơi giữa cụm.',tip:'Nói liền cả cụm.'}]};
  assert.deepEqual(read(good,'partner_only'),{kind:'abstain',reason:'no_learner_speech',usage:{input:undefined,output:undefined}});
  assert.deepEqual(read(good,'unclear'),{kind:'abstain',reason:'unclear_speaker',usage:{input:undefined,output:undefined}});
  assert.equal(read(good,'learner_and_partner_echo').partnerEcho,true);
  assert.equal(read(good).partnerEcho,false);
  assert.equal(read({status:'unclear_speaker',summary:'',notes:[]}).reason,'unclear_speaker');
  assert.equal(readProviderAnswer({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(good)}]}]}).kind,
    'failed','an answer without "speaker" is not a result');
  assert.equal(readProviderAnswer(null).kind,'failed');
});

test('audio consent needs this browser\'s permit and a current Speaking consent, and any later Speaking revision makes it stale',async t=>{
  const db=await setup(t);
  const me=await browser(db,owner);
  const stranger=await browser(db,owner,{permit:false});
  assert.equal(await grantAudioConsent(db,pilot,'no-such-permit',await audioFeedbackHash()),false);
  assert.equal(await grantAudioConsent(db,pilot,await me.permitHash(),'0'.repeat(64)),false,'other notice');
  assert.equal(await stranger.permitHash(),null);
  await grantAudio(db,me);
  assert.equal(await audioConsentCurrent(db,pilot),true);
  // Switching Speaking off and on again does not bring the audio grant back.
  await withdrawOwnerConsent(db,pilot);
  assert.equal(await audioConsentCurrent(db,pilot),false);
  await grantConsentRow(db,pilot,2);
  assert.equal(await audioConsentCurrent(db,pilot),false,'needs a new, explicit audio grant');
  await grantAudio(db,me);
  // An eligibility change (0063 triggers) ends Speaking and with it the audio grant.
  db.sqlite.prepare("UPDATE user SET email='changed@example.test' WHERE id=?").run(owner);
  assert.equal(await audioConsentCurrent(db,pilot),false);
  db.sqlite.prepare("UPDATE user SET email='owner@example.test' WHERE id=?").run(owner);
  await grantConsentRow(db,pilot,3);
  await grantAudio(db,me);
  await withdrawAudioConsent(db,pilot);
  assert.equal(await audioConsentCurrent(db,pilot),false);
  assert.deepEqual(db.sqlite.prepare('SELECT action FROM speaking_audio_consents ORDER BY revision').all().map(row=>row.action),['grant','grant','grant','withdraw']);
});

async function activate(me) {
  const state=await (await me.owner()).json();
  const response=await me.owner({action:'consent',scope:state.scope,revision:state.revision,hash:await profileNoticeHash()});
  assert.equal(response.status,200,await response.text());
}

test('Settings grants both purposes only with a personal proof and the exact displayed notice',async t=>{
  const db=await setup(t);
  const me=await browser(db,owner);
  const state=await (await me.owner()).json();
  const consent={action:'consent',scope:state.scope,revision:state.revision,hash:await profileNoticeHash()};
  assert.equal((await (await browser(db,owner,{permit:false})).owner(consent)).status,409);
  assert.equal((await me.owner({...consent,hash:'0'.repeat(64)})).status,409);
  assert.equal((await me.owner({action:'audio-consent',version:AUDIO_FEEDBACK_VERSION,hash:await audioFeedbackHash()})).status,400);
  assert.equal((await me.owner(consent)).status,200);
  assert.equal((await me.owner({action:'withdraw-audio-consent'})).status,200);
  assert.equal((await (await me.owner()).json()).granted,false);
});

test('the route admits only a closed call opened by this person under current unified consent; everyone else gets 404',async t=>{
  const db=await setup(t);
  const seen=openai(t,()=>answer({status:'ok',summary:'Khá rõ.',notes:[]}));
  const me=await browser(db,owner);
  const old=await keyCall(db,insertCall(db));
  const body={requestId:crypto.randomUUID(),audio:clip(3)};
  await activate(me);
  assert.equal((await me.feedback(old,body)).status,404,'a call opened before consent cannot acquire audio permission');
  const id=await keyCall(db,insertCall(db));
  for (const overrides of [{SPEAKING_AUDIO_FEEDBACK:undefined},{SPEAKING_AUDIO_FEEDBACK:other},{SPEAKING_OWNER_PILOT:'false'},
    {SPEAKING_OWNER_PILOT:'false',SPEAKING_ENABLED:'true',SPEAKING_PRIVACY_VERIFIED:'true',SPEAKING_ENDPOINT_ZDR_VERIFIED:'true',SPEAKING_PER_LEARNER:'2',SPEAKING_PER_DAY:'4'},
    {SPEAKING_OWNER_OPENAI_PROJECT:'proj_ChangedProject01'}]) {
    setEnv({...env,DB:db,...overrides});
    assert.equal((await me.feedback(id,body)).status,404,JSON.stringify(overrides));
  }
  setEnv({...env,DB:db});
  assert.equal((await (await browser(db,other,{permit:false})).feedback(id,body)).status,404);
  assert.equal((await (await browser(db,owner,{permit:false})).feedback(id,body)).status,404,'needs this browser\'s permit');
  assert.equal((await me.feedback(id,body,{origin:'https://elsewhere.example'})).status,403);
  assert.equal((await me.feedback('sp_'+'f'.repeat(20),body)).status,404);
  assert.equal((await me.feedback(await keyCall(db,insertCall(db,{status:'open'})),body)).status,409);
  assert.equal((await me.feedback(await keyCall(db,insertCall(db,{startedAt:Date.now()-16*60_000})),body)).status,410);
  assert.equal((await me.feedback(insertCall(db),body)).status,404,'a rotated key or other project is never used');
  assert.equal((await me.feedback(id,{...body,audio:clip(1)})).status,400);
  assert.equal((await me.feedback(id,{...body,extra:true})).status,400);
  // The manifest describes both clocks, with bounds, no overlaps, and no free text.
  for (const segments of [[],[[100,0,null]],[[0,0,null],[0,20,5]],[[0,0,null],[3000,3500,5]],
    [[0,0,-1]],[[0,0,'0.5 s']],[[0,0,null,'Bột said']],[[0,0,null],[2400,2000,5]],
    Array.from({length:MAX_CLIP_SEGMENTS+1},(_,i)=>[i,i,null])])
    assert.equal((await me.feedback(id,{...body,segments})).status,400,JSON.stringify(segments).slice(0,80));
  assert.equal(seen.length,0);
  assert.equal(rows(db).length,0,'refusals use nothing');
});

test('one confirmed request per call: native audio to the documented model, derived text kept, clip never stored or logged',async t=>{
  const db=await setup(t);
  const logs=quietLogs(t);
  const note={area:'sounds',heard:'„Termin“ nghe như „Tämin“.',tip:'Giữ âm r nhẹ ở cuối âm tiết.'};
  const seen=openai(t,()=>answer({status:'ok',summary:'Dễ hiểu; vài âm cần chú ý.',notes:[note,note,note,note]}));
  const me=await browser(db,owner);
  await activate(me);
  const id=await keyCall(db,insertCall(db,{history:true}));
  const audio=clip(240);
  const before=db.sqlite.prepare('SELECT count(*) AS n FROM speaking_history').get().n;
  const reply=await me.feedback(id,{requestId:crypto.randomUUID(),audio,callMs:300000,segments:[[0,2000,1500],[120000,178000,20000]]});
  assert.equal(reply.status,200);
  assert.equal(reply.headers.get('cache-control'),'private, no-store');
  const {feedback}=await reply.json();
  assert.equal(feedback.status,'done');
  assert.equal(feedback.notes.length,3,'at most three notes');
  assert.equal(feedback.clipMs,240000);
  assert.equal('score' in feedback || 'level' in feedback,false);
  // The request: Responses, the one documented audio model, inline WAV, nothing stored at the provider, strict output.
  assert.equal(seen.length,1);
  const sent=seen[0].body;
  assert.equal(sent.model,AUDIO_FEEDBACK_MODEL);
  assert.equal(sent.model,'gpt-6.3-astra');
  assert.equal(sent.store,false);
  assert.equal(seen[0].headers.Authorization,'Bearer '+apiKey);
  assert.deepEqual(sent.input[1].content[0],{type:'input_audio',audio_url:'data:audio/wav;base64,'+audio});
  assert.equal(sent.text.format.strict,true);
  assert.match(sent.input[0].content[0].text,/German \(de-DE\)/);
  assert.match(sent.input[0].content[0].text,/Do not give a score/);
  assert.match(sent.input[0].content[0].text,/never from the words/);
  assert.match(sent.input[0].content[0].text,/When in doubt, abstain/);
  assert.equal(sent.text.format.schema.required.includes('speaker'),true);
  assert.equal(sent.input[1].content.length,2,'one audio part and one text part: no other audio');
  assert.match(sent.input[1].content[1].text,/0,2000,1500\n120000,178000,20000/);
  assert.deepEqual(feedback.coverage,{callMs:300000,retainedMs:240000});
  // Kept: derived text and counts only.
  const [row]=rows(db);
  assert.equal(row.status,'done');
  assert.equal(row.input_tokens,900);
  const stored=JSON.stringify(rows(db))+JSON.stringify(db.sqlite.prepare('SELECT * FROM speaking_calls').all());
  assert.equal(stored.includes(audio.slice(100,160)),false);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_history').get().n,before,'the text-based result is untouched');
  const logged=logs.join('\n');
  assert.equal(logged.includes(audio.slice(100,160)) || logged.includes(apiKey) || logged.includes('Tämin'),false);
  assert.match(logged,/"component":"speaking-audio-feedback","outcome":"ok"/);
  // Replays (same or another request ID) return the saved feedback and never call the provider again.
  for (const requestId of [crypto.randomUUID(),crypto.randomUUID()]) {
    const again=await me.feedback(id,{requestId,audio:clip(3)});
    assert.deepEqual((await again.json()).feedback,feedback);
  }
  assert.deepEqual((await (await me.read(id)).json()).feedback,feedback);
  assert.equal(seen.length,1);
});

test('silence, overlap, provider errors and malformed answers give no feedback and are never retried',async t=>{
  const db=await setup(t);
  quietLogs(t);
  let reply=()=>answer({status:'overlap',summary:'',notes:[]});
  const seen=openai(t,()=>reply());
  const me=await browser(db,owner);
  await activate(me);
  const silent=await keyCall(db,insertCall(db));
  const quiet=await me.feedback(silent,{requestId:crypto.randomUUID(),audio:clip(3,0)});
  assert.deepEqual((await quiet.json()).feedback,{status:'abstained',reason:'no_learner_speech',clipMs:3000,coverage:{callMs:8000,retainedMs:3000}});
  assert.equal(seen.length,0,'silence never reaches the provider');
  const overlap=await keyCall(db,insertCall(db));
  assert.deepEqual((await (await me.feedback(overlap,{requestId:crypto.randomUUID(),audio:clip(3)})).json()).feedback,
    {status:'abstained',reason:'overlap',clipMs:3000,coverage:{callMs:8000,retainedMs:3000}});
  for (const failing of [()=>new Response('upstream',{status:500}),()=>answer({status:'ok',summary:'x',notes:[]},{status:'incomplete'}),
    ()=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'not json'}]}]}),
    ()=>{throw new TypeError('network');}]) {
    reply=failing;
    const id=await keyCall(db,insertCall(db));
    const first=await me.feedback(id,{requestId:crypto.randomUUID(),audio:clip(3)});
    assert.deepEqual((await first.json()).feedback,{status:'failed',clipMs:3000});
    const calls=seen.length;
    assert.deepEqual((await (await me.feedback(id,{requestId:crypto.randomUUID(),audio:clip(3)})).json()).feedback,{status:'failed',clipMs:3000});
    assert.equal(seen.length,calls,'no second request for the same call');
  }
  assert.equal(rows(db).every(row=>row.status==='done' ? false : row.outcome===null || !JSON.parse(row.outcome).notes),true);
});

test('feedback that arrives after consent was withdrawn is not kept, and an unfinished claim closes as failed',async t=>{
  const db=await setup(t);
  quietLogs(t);
  const me=await browser(db,owner);
  await activate(me);
  openai(t,async()=>{assert.equal((await me.owner({action:'withdraw-consent'})).status,200);return answer({status:'ok',summary:'Rõ.',notes:[]});});
  const id=await keyCall(db,insertCall(db));
  assert.deepEqual((await (await me.feedback(id,{requestId:crypto.randomUUID(),audio:clip(3)})).json()).feedback,{status:'failed',clipMs:3000});
  assert.equal(rows(db)[0].outcome,null);
  await activate(me);
  const stale=await keyCall(db,insertCall(db));
  db.sqlite.prepare("INSERT INTO speaking_audio_feedback(call_id,learner_id,request_id,status,clip_ms,created_at) VALUES(?,?,?,'pending',3000,?)")
    .run(stale,owner,crypto.randomUUID(),Date.now()-STALE_CLAIM_MS-1);
  assert.deepEqual((await (await me.read(stale)).json()).feedback,{status:'failed',clipMs:3000});
});

test('phrase timing reaches the model as numbers; "partner only" and "unclear" are kept as abstentions, an echo is flagged',async t=>{
  const db=await setup(t);
  quietLogs(t);
  const speakers=['partner_only','unclear','learner_and_partner_echo'];
  const note={area:'melody',heard:'„Wie bitte?“ lên giọng ở cuối.',tip:'Giữ lên giọng ở câu hỏi có/không.'};
  const seen=openai(t,()=>answer({speaker:speakers[seen.length-1],status:'ok',summary:'Dễ hiểu.',notes:[note]}));
  const me=await browser(db,owner);
  await activate(me);
  const segments=[[0,500,null],[1400,5500,620]];
  const results=[];
  for (let i=0;i<3;i++) {
    const id=await keyCall(db,insertCall(db,{history:true}));
    results.push((await (await me.feedback(id,{requestId:crypto.randomUUID(),audio:clip(3),segments})).json()).feedback);
  }
  assert.match(seen[0].body.input[1].content[1].text,/0,500,-\n1400,5500,620/);
  assert.deepEqual(results[0],{status:'abstained',reason:'no_learner_speech',clipMs:3000,coverage:{callMs:8000,retainedMs:3000}});
  assert.deepEqual(results[1],{status:'abstained',reason:'unclear_speaker',clipMs:3000,coverage:{callMs:8000,retainedMs:3000}});
  assert.deepEqual(results[2],{status:'done',summary:'Dễ hiểu.',notes:[note],partnerEcho:true,clipMs:3000,coverage:{callMs:8000,retainedMs:3000}});
  assert.equal(rows(db).filter(row=>row.status==='abstained').every(row=>!JSON.parse(row.outcome).notes),true,'no notes kept with an abstention');
});
