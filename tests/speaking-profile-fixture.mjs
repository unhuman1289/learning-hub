import { audioPacket } from '../lib/speaking/audio-packet.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { grantConsentRow } from './speaking-owner-consent-fixture.mjs';
import { rememberOwnerDevice } from '../lib/speaking/owner-device.ts';
import { AUDIO_FEEDBACK_VERSION, audioFeedbackHash } from '../lib/speaking/audio-feedback-notice.ts';
import { memoryDb } from './d1-adapter.mjs';
import { HOUSE_COOKIE, PROFILE_COOKIE, MANAGE_COOKIE, signValue } from '../lib/household.ts';
import { profileNoticeHash } from '../lib/speaking/profile-notice.ts';
import { berlinDay } from '../lib/daily-policy.ts';
import { practiceTopic } from '../lib/speaking/contracts.ts';

const runtime=globalThis.speakingProfileFixture={env:{},headers:new Headers()};
const hooks=registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.speakingProfileFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.speakingProfileFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const owner=await import('../app/api/speaking/owner/route.ts');
const profiles=await import('../app/api/profiles/route.ts');
const calls=await import('../app/api/speaking/calls/route.ts');
const pending=await import('../app/api/speaking/calls/pending/route.ts');
const topic=await import('../app/api/speaking/topic/route.ts');
const callRoute=await import('../app/api/speaking/calls/[id]/route.ts');
const audio=await import('../app/api/speaking/calls/[id]/audio-feedback/route.ts');
hooks.deregister();

const origin='https://hub.example.test';
const learner='usr_adult';
const linked='prf_0123456789abcdef0123';
const german='sub_aaaaaaaaaaaaaaaaaaaa';
const chinese='sub_bbbbbbbbbbbbbbbbbbbb';
const french='sub_cccccccccccccccccccc';
const project='proj_Profile1234';
const email='adult@example.test';
const germanAssignment='la_11111111111111111111';
const chineseAssignment='la_22222222222222222222';
const secret='fixture-secret-'.repeat(3);
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

function providerResponse(answer) {
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(answer)}]}]});
}
const note={speaker:'learner',status:'ok',summary:'Bạn lên giọng ở cuối câu.',notes:[
  {area:'melody',heard:'Kommst du morgen?',tip:'Thử lên giọng ở âm cuối.'},
]};
const overlap={speaker:'unclear',status:'overlap',summary:'',notes:[]};

async function setup(t,{legacy=false,passphrase=false,mailboxSettings=true}={}) {
  const db=memoryDb({through:legacy ? '0064' : '0065'});
  t.after(()=>db.sqlite.close());
  const users=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,'learner','active',1)");
  users.run(learner,'Adult',email,1);
  users.run(linked,'Linked','profile+'+linked+'@local.invalid',0);
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  if (mailboxSettings) {
    settings.run(learner);
    if (mailboxSettings==='child') db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  }
  settings.run(linked);
  if (legacy) {
    db.sqlite.prepare(`INSERT INTO speaking_owner_enrollments(learner_id,account_id,subject_id,project_id,generation,enrolled_at,updated_at)
      VALUES(?,?,?,?,7,1,1)`).run(linked,learner,german,project);
    await grantConsentRow(db,{profile:linked,account:learner,subject:german,project});
    db.sqlite.prepare(`INSERT INTO speaking_audio_consents
      (learner_id,revision,speaking_revision,notice_version,notice_hash,action,acted_at) VALUES(?,1,1,?,?,'grant',1)`)
      .run(linked,AUDIO_FEEDBACK_VERSION,await audioFeedbackHash());
    db.sqlite.exec(readFileSync(new URL('../drizzle/0065_speaking_profile.sql',import.meta.url),'utf8'));
  }
  const caseLearner=legacy ? linked : learner;
  function notebook(id,locale) {
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES(?,?,?,'skill','active','language',?,?,'t','t')`).run(id,caseLearner,'Sổ '+locale,locale,caseLearner);
  }
  function assignment(id,subject,locale) {
    const day=berlinDay(), stamp=new Date().toISOString();
    db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded',?,?,?,'2099')`).run(id,caseLearner,subject,day,id,stamp,stamp);
    db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
      VALUES(?,?,?,?,'speak',?,?,5,?)`).run(id,caseLearner,subject,day,id,JSON.stringify(practiceTopic(locale)),stamp);
  }
  notebook(german,'de-DE');
  notebook(french,'fr-FR');
  const issuer='https://access-'+crypto.randomUUID()+'.example.test';
  const {publicKey,privateKey}=await generateKeyPair('RS256',{extractable:true});
  const jwk={...await exportJWK(publicKey),kid:'fixture',alg:'RS256'};
  const mail=[],rooms=[],requests=[];
  const provider={reply:async()=>providerResponse(overlap)};
  t.mock.method(globalThis,'fetch',async(address,init)=>{
    const endpoint=String(address);
    if (endpoint===issuer+'/cdn-cgi/access/certs') return Response.json({keys:[jwk]});
    if (endpoint==='https://api.resend.com/emails') {
      mail.push(JSON.parse(init.body));
      return Response.json({id:'fake'});
    }
    if (endpoint==='https://api.openai.com/v1/responses') {
      requests.push(await new Response(init.body).json());
      return provider.reply();
    }
    assert.fail('Unexpected outbound request: '+endpoint);
  });
  Object.assign(runtime.env,{DB:db,APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
    HOUSEHOLD_GATE:passphrase ? 'passphrase' : 'access',HOUSEHOLD_LEGACY_PROFILE_IDS:learner,PROFILE_COOKIE_SECRET:secret,
    ACCESS_TEAM_DOMAIN:issuer,APP_ACCESS_AUD:'fixture',HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
    SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_OPENAI_PROJECT:project,SPEAKING_OWNER_RETENTION:'openai-standard-30d',
    ...(legacy && {SPEAKING_OWNER_PROFILE_ID:linked,SPEAKING_OWNER_ACCOUNT_ID:learner,SPEAKING_OWNER_SUBJECT_ID:german}),
    SPEAKING_OWNER_PER_DAY:'3',SPEAKING_AUDIO_FEEDBACK:'true',OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake-provider-key',
    RESEND_API_KEY:'fake-mail-key',EMAIL_FROM:'Learning Hub <sender@example.test>',
    SPEAKING_ROOM:{idFromName:id=>id,get:()=>({fetch:async(_url,init)=>{
      const body=JSON.parse(init.body);
      rooms.push(body);
      return Response.json({id:body.id,phase:body.action==='connect' ? 'active' : 'closed'});
    }})}});
  async function browser({identity=email,profile=caseLearner,manage=false,remembered=false,choose=true}={}) {
    const cookies=new Map([[PROFILE_COOKIE,await signValue(secret,profile)]]);
    cookies.set(HOUSE_COOKIE,await signValue(secret,'house:'+(Date.now()+86_400_000+Math.random())));
    const assertion=async expiry=>identity && !passphrase && await new SignJWT({email:identity})
      .setProtectedHeader({alg:'RS256',kid:'fixture'}).setIssuer(issuer).setAudience('fixture')
      .setSubject(identity).setJti(crypto.randomUUID()).setExpirationTime(expiry).sign(privateKey);
    let token=await assertion('1h');
    async function send(route,path,method,payload,id,requestOrigin=origin) {
      const headers=new Headers({cookie:[...cookies].map(([key,value])=>key+'='+encodeURIComponent(value)).join('; '),
        origin:requestOrigin,'content-type':'application/json',...(token && {'cf-access-jwt-assertion':token})});
      runtime.headers=headers;
      if (payload instanceof Blob) headers.set('content-type',payload.type);
      const response=await route[method](new Request(origin+path,{method,headers,
        ...(payload && {body:payload instanceof Blob ? payload : JSON.stringify(payload)})}),{params:Promise.resolve({id})});
      for (const header of response.headers.getSetCookie()) {
        const [pair]=header.split(';'), at=pair.indexOf('=');
        cookies.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
      }
      return response;
    }
    const select=id=>send(profiles,'/api/profiles','POST',{action:'select',id});
    if (choose) assert.equal((await select(profile)).status,200);
    if (remembered) {
      const pair=(await rememberOwnerDevice(db,secret,{profile:linked,account:learner,subject:german,project},
        null,true,7)).split(';')[0];
      const at=pair.indexOf('=');
      cookies.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
    }
    if (manage) cookies.set(MANAGE_COOKIE,await signValue(secret,String(Math.floor(Date.now()/1000)+3600)));
    const settings=()=>send(owner,'/api/speaking/owner','GET');
    const startScope=async subject=>{
      const response=await send(topic,'/api/speaking/topic?subject='+subject,'GET');
      return response.ok ? (await response.json()).owner?.startScope : undefined;
    };
    return {settings,state:async()=> (await settings()).json(),
      act:(state,action,more={})=>send(owner,'/api/speaking/owner','POST',{action,scope:state.scope,revision:state.revision,...more}),

      select,startScope,cookies,
      refreshAccess:async(expiry='1h')=>{token=await assertion(expiry);},
      lock:()=>send(owner,'/api/speaking/owner','DELETE'),
      leave:()=>send(profiles,'/api/profiles','POST',{action:'leave'}),
      manage:()=>send(profiles,'/api/profiles','POST',{action:'manage'}),
      legacy:action=>send(owner,'/api/speaking/owner','POST',{action}),
      end:id=>send(callRoute,'/api/speaking/calls/'+id,'POST',{action:'end'},id),
      status:id=>send(callRoute,'/api/speaking/calls/'+id,'GET',undefined,id),
      command:(id,command)=>send(callRoute,'/api/speaking/calls/'+id,'POST',command,id),
      pending:(command,requestOrigin)=>send(pending,'/api/speaking/calls/pending',command ? 'POST' : 'GET',command,undefined,requestOrigin),
      start:async(subjectId=german,requestId=crypto.randomUUID(),assignmentId=null,scope)=>send(calls,'/api/speaking/calls','POST',{subjectId,requestId,
        assignmentId,consentVersion:2,ownerConsent:{microphone:true,retention:'openai-standard-30d'},offer,scope:scope ?? await startScope(subjectId)}),
      clip:(id,body)=>send(audio,'/api/speaking/calls/'+id+'/audio-feedback','POST',body instanceof Blob ? body
        : audioPacket(body.requestId,{callMs:6000,segments:[[0,1000,600]]},Buffer.from(body.audio,'base64')),id),
      readClip:id=>send(audio,'/api/speaking/calls/'+id+'/audio-feedback','GET',undefined,id),
    };
  }
  return {db,caseLearner,browser,mail,rooms,requests,provider,notebook,assignment};
}
async function enable(browser,state) {
  const enabled=await browser.act(state,'consent',{hash:await profileNoticeHash()});
  assert.equal(enabled.status,200,await enabled.text());
}


export { runtime, setup, enable, learner, linked, german, chinese, french, email, germanAssignment, chineseAssignment, providerResponse, note, overlap };
