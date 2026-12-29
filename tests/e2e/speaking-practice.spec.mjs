import { deskReady } from './room.mjs';
import { enrollPractice,practiceAccount } from './speaking-practice-fixture.mjs';
import {expect,test} from '@playwright/test';
import {practiceTopic} from '../../lib/speaking/contracts.ts';

const assigned='la_99999999999999999999';
const topic='sub_99999999999999999999';
const callId='sp_11111111111111111111';
const mandarinAssignment='la_77777777777777777777';

for (const outcome of ['confirmed','released','unconfirmed','unavailable','still open','lost response']) {
  test(`previous Speaking call from the exercise stays close-only: ${outcome}`,async({page})=>{
    await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
    await page.addInitScript(()=>{
      window.fixtureMicRequests=0;
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
        window.fixtureMicRequests++;
        throw new Error('Unexpected microphone request');
      }}});
    });
    await page.route('/api/speaking/'+assigned,route=>route.fulfill({json:{
      id:assigned,subjectId:topic,callAvailable:true,scenario:practiceTopic('de-DE'),
      owner:{ready:true,steppedUp:true,signedIn:true},assessmentAvailable:true,
    }}));
    const calls=[];
    await page.route(url=>url.pathname.startsWith('/api/speaking/calls'),route=>{
      const request=route.request();
      const command=request.postDataJSON();
      calls.push({path:new URL(request.url()).pathname,command});
      if (command && outcome==='lost response') return route.abort();
      return route.fulfill({json:command && ['confirmed','released','still open'].includes(outcome)
        ? {pending:false,today:{used:1,limit:2},...(outcome==='confirmed' && {closureConfirmed:true})}
        : outcome==='still open' ? {pending:true,canClose:true} : {
        pending:true,uncertain:true,expired:true,...(!command && outcome!=='unavailable' && {retryCallId:callId}),
      }});
    });
    await page.goto('/');
    await page.getByRole('button',{name:'Người học thử'}).tap();
    await deskReady(page);
    await page.goto('/?noi='+assigned);
    const close=page.getByRole('button',{name:outcome==='still open' ? 'Kết thúc cuộc gọi cũ' : 'Thử đóng cuộc gọi cũ'});
    if (outcome!=='unavailable') {
      await expect(close).toBeVisible();
      await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
      if (outcome==='still open') await close.tap();
      else {
        await close.focus();
        await close.press('Enter');
        const message=outcome==='confirmed' ? 'Đã xác nhận cuộc gọi cũ đã đóng.'
          : outcome==='released' ? 'Lượt gọi cũ không còn chặn lượt gọi mới.'
          : 'Chưa xác nhận được cuộc gọi cũ đã đóng. Hãy nhờ quản trị viên kiểm tra trước khi gọi lại.';
        const status=page.getByRole('status').filter({hasText:message});
        await expect(status).toBeVisible();
        await expect(status).toBeFocused();
      }
    }
    if (outcome==='released') await expect(page.getByText('Đã xác nhận cuộc gọi cũ đã đóng.',{exact:true})).toHaveCount(0);
    if (['confirmed','released','still open'].includes(outcome)) {
      await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toBeEnabled();
      await expect(page.getByText('Còn 1/2 lượt hôm nay', {exact:false})).toBeVisible();
    } else {
      await expect(page.getByText('Hãy nhờ quản trị viên kiểm tra',{exact:false})).toBeVisible();
      await expect(close).toHaveCount(0);
      await expect(page.getByRole('button',{name:'Kiểm tra lại',exact:true})).toHaveCount(0);
      await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
    }
    expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
    expect(calls).toEqual([{path:'/api/speaking/calls/pending',command:null},
      ...(outcome==='unavailable' ? [] : [{path:'/api/speaking/calls/pending',
        command:outcome==='still open' ? {action:'end'} : {action:'retry-close',callId}}])]);
  });
}

test('withdrawing call readiness after opening an assigned brief stops before mic',async ({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      throw new Error('Unexpected microphone request');
    }}});
  });
  const starts=[];
  await page.route('/api/speaking/calls',route=>{
    starts.push(route.request().method());
    return route.fulfill({status:503,json:{error:'Unexpected call admission'}});
  });
  const {assignmentId}=await enrollPractice(page,6);
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();
  await page.route(url=>url.pathname==='/api/speaking/'+assignmentId && url.searchParams.get('preflight')==='1',
    route=>route.fulfill({json:{callAvailable:false}}));
  await start.tap();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  expect(starts).toEqual([]);
});

for (const locale of ['de-DE','zh-CN']) {
  test(`speaking ${locale} uses consent, temporary captions and explicitly saved feedback`,async({page,browser,baseURL})=>{
    const mandarin=locale==='zh-CN';
    const index=mandarin ? 8 : 7;
    const {assignmentId,subjectId}=practiceAccount(index);
    const briefing='/api/speaking/'+assignmentId;
    const requests=[];
    const spoken=mandarin ? '星期四上午十点半' : 'Donnerstag um halb elf';
    let pendingChecks=0;
    let failedStart=false;
    let releaseTail;
    const waitForEnd=new Promise(resolve=>{releaseTail=resolve;});
    await page.exposeFunction('syntheticSpeakingResponse',async (pathname,command)=>{
      if (pathname==='/api/speaking/calls/pending' && !command) {
        pendingChecks++;
        if (!mandarin && pendingChecks===1) return {status:503,body:{error:'Synthetic disconnect'}};
        return failedStart ? {pending:true,uncertain:true,canClose:false} : {pending:false};
      }
      if (command) requests.push(command);
      const now=Date.now();
      const core={id:callId,phase:'closed',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now};
      if (pathname==='/api/speaking/calls') {
        expect(command.subjectId).toBe(subjectId);
        expect(command.assignmentId).toBe(assignmentId);
        expect(command.scope).toMatch(/^[a-zA-Z0-9_-]{43}$/);
        expect(command.requestId).toMatch(/^[a-f0-9-]{36}$/);
        expect(command.consentVersion).toBe(2);
        if (!mandarin && requests.filter(item=>item.offer).length===1) {
          failedStart=true;
          return {status:503,body:{error:'Chưa kết nối được cuộc gọi.'}};
        }
        return {...core,phase:'active',answer:'synthetic-sdp'};
      }
      if (command?.action==='playback') {
        if (!mandarin && requests.filter(item=>item.action==='playback').length>1) await waitForEnd;
        return {accepted:true};
      }
      if (command?.action==='end') releaseTail();
      if (command?.action==='captions') return {accepted:true};
      const result={id:callId,subjectId,locale,level:'assisted',feedback:'Bạn đã xác nhận lịch hẹn khi có hỗ trợ.',assignmentId,delivery:null};
      if (command?.action==='result') {
        expect(command.answer).toBe('thu-5-1030');
        // Showing the result never completes the exercise; "Xong bài" is its own tap.
        expect(command.completeAssignment).toBe(false);
        expect(command).not.toHaveProperty('transcript');
        return {result:{...result,completedAssignment:0}};
      }
      if (command?.action==='complete') return {result:{...result,completedAssignment:1}};
      // The room's memory-only transcript after the result (lib/speaking/transcript.ts).
      if (command?.action==='transcript') return {lines:[{who:'bot',text:spoken}],coverage:{truncated:false,gaps:0,settling:false}};
      return core;
    });
    await page.addInitScript(()=>{
      const network=window.fetch.bind(window);
      window.fetch=async (input,init)=>{
        const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
        if (url.origin===window.location.origin && url.pathname.startsWith('/api/speaking/calls')) {
          const result=await window.syntheticSpeakingResponse(url.pathname,init?.body ? JSON.parse(init.body) : null);
          const body=result.body ?? result;
          if (url.pathname.startsWith('/api/speaking/calls/') && init?.body && JSON.parse(init.body).action==='captions')
            return Response.json({...body,captions:window.__fakeSpeakingCaptions ?? []});
          return Response.json(body,{status:result.status ?? 200});
        }
        return network(input,init);
      };
      window.__micOpened=0;
      window.__fakeMic={enabled:true, stopped:false,stop(){this.stopped=true;}};
      const stream={getTracks:()=>[window.__fakeMic],getAudioTracks:()=>[window.__fakeMic]};
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
        window.__micOpened++;
        if (window.__denyMic) throw new DOMException('Denied','NotAllowedError');
        if (window.__deferMic) await new Promise(resolve=>{window.__releaseMic=resolve;});
        return stream;
      }}});
      const audioClock=()=>window.__fakeAudioStart===undefined ? 0 : (performance.now()-window.__fakeAudioStart)/1000;
      Object.defineProperty(HTMLMediaElement.prototype,'paused',{configurable:true,get:()=>window.__fakeAudioStart===undefined});
      Object.defineProperty(HTMLMediaElement.prototype,'currentTime',{configurable:true,get:audioClock});
      HTMLMediaElement.prototype.play=async()=>{};
      HTMLMediaElement.prototype.pause=()=>{};
      window.__audioContexts=[];
      window.__audioAnalysers=0;
      window.AudioContext=class {
        constructor(){window.__audioContexts.push(this);}
        state='running';
        createAnalyser(){window.__audioAnalysers++;return {fftSize:512,getByteTimeDomainData(samples){
          const burst=performance.now()-(window.__fakeAudioBurst ?? -Infinity)<360;
          samples.fill(audioClock()<0.42 || burst ? 156 : 128);
        }};}
        createMediaStreamSource(){return {connect(){}};}
        async resume(){
          if (window.__holdResume) await new Promise(resolve=>{window.__releaseResume=resolve;});
          this.state='running';
          this.onstatechange?.();
        }
        async close(){}
      };
      window.RTCPeerConnection=class {
        constructor(){window.__fakeSpeakingPeer=this;}
        iceGatheringState='complete';
        channel={};
        createDataChannel(){window.__fakeSpeakingChannel=this.channel;return this.channel;}
        addTrack(){}
        async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}
        async setLocalDescription(description){this.localDescription=description;}
        connectionState='new';
        async setRemoteDescription(){
          // Like a browser: the remote track arrives with the answer; ICE/DTLS connects a little later.
          this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});
          if (window.__manualPeer) return;
          setTimeout(()=>{this.connectionState='connected';this.onconnectionstatechange?.();},50);
        }
        close(){this.connectionState='closed';}
      };
    });
    await enrollPractice(page,index);
    const savedResponse=await page.request.get(briefing);
    expect(savedResponse.status()).toBe(200);
    const saved=await savedResponse.json();
    expect(saved.subjectId).toBe(subjectId);
    expect(saved.scenario.locale).toBe(locale);
    const free=await page.request.get('/api/speaking/topic?subject='+saved.subjectId);
    expect(free.status()).toBe(200);
    for (const brief of [saved.scenario,(await free.json()).scenario]) {
      expect(brief).not.toHaveProperty('criteria');
      expect(Object.keys(brief.aid).sort()).toEqual(['frame','intent','starters']);
      expect(JSON.stringify(brief.aid)).not.toMatch(/PRIVATE_PLAN_FIXTURE|Donnerstag|星期四|10:30|thu-5/);
    }
    expect(saved.callAvailable).toBe(true);
    expect(saved.owner.ready).toBe(true);
    const startBody={requestId:crypto.randomUUID(),subjectId:saved.subjectId,assignmentId,
      consentVersion:2,offer:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};
    const realCalls='/api/speaking/calls';
    expect((await page.request.post(realCalls,{data:startBody,headers:{Origin:'https://synthetic.invalid'}})).status()).toBe(403);
    expect((await page.request.post(realCalls,{data:{...startBody,consentVersion:0},headers:{Origin:baseURL}})).status()).toBe(400);
    const start=page.getByRole('button',{name:'Bắt đầu gọi'});
    expect(await page.evaluate(()=>window.__micOpened)).toBe(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    if (!mandarin) {
      await expect(page.getByRole('alert')).toContainText('Chưa kiểm tra được phiên cũ.');
      await expect(start).toBeDisabled();
      expect(await page.evaluate(()=>window.__micOpened)).toBe(0);
      expect(requests).toHaveLength(0);
      await page.getByRole('button',{name:'Kiểm tra lại',exact:true}).click();
    }
    await expect(start).toBeEnabled();
    if (mandarin) {
      await page.evaluate(()=>{window.__denyMic=true;});
      await start.click();
      await expect(page.getByRole('alert')).toContainText('Chưa mở được mic.');
      expect(requests).toHaveLength(0);
      await page.evaluate(()=>{window.__denyMic=false;window.__deferMic=true;});
      await start.click();
      await expect.poll(()=>page.evaluate(()=>typeof window.__releaseMic)).toBe('function');
      await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        window.__releaseMic();
      });
      await expect(start).toBeVisible();
      expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
      expect(requests).toHaveLength(0);
      await page.evaluate(()=>{delete document.hidden;window.__deferMic=false;window.__fakeMic.stopped=false;});
    }
    if (!mandarin) {
      await start.click();
      await expect(page.getByText('Chưa xác nhận được cuộc gọi cũ đã đóng.',{exact:false})).toBeVisible();
      await expect(page.getByRole('alert')).toHaveText('Chưa kết nối được cuộc gọi.');
      await expect(start).toHaveCount(0);
      expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
      expect(requests.filter(item=>item.offer)).toHaveLength(1);
      failedStart=false;
      await page.getByRole('button',{name:'Kiểm tra lại',exact:true}).click();
      await expect(start).toBeEnabled();
      await page.evaluate(()=>{window.__fakeMic.stopped=false;});
    }
    await start.click();
    await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();
    const cc=page.getByRole('button',{name:'Phụ đề',exact:true});
    await expect(cc).toBeVisible();
    const hints=page.getByRole('button',{name:'Gợi ý',exact:true});
    await expect(hints).toBeEnabled();
    const helpRequests=requests.length;
    await hints.click();
    const aid=page.getByRole('region',{name:'Gợi ý cho lượt nói'});
    await aid.getByRole('button',{name:'Xem câu mẫu'}).click();
    await expect(aid.getByText(mandarin ? '可以把预约改到……吗？' : 'Wäre ein Termin … möglich?')).toHaveAttribute('lang',locale);
    expect(requests.slice(helpRequests).filter(item=>item.action!=='playback')).toEqual([]);
    await expect(cc).toHaveAttribute('aria-pressed','false');
    await hints.click();
    if (!mandarin) {
      await page.evaluate(()=>{
        window.__fakeSpeakingChannel.onmessage({data:JSON.stringify({type:'session.started'})});
        window.__fakeAudioStart=performance.now();
        window.__fakeSpeakingPeer.ontrack({track:{kind:'audio'},streams:[new MediaStream()]});
      });
      const playback=()=>requests.filter(command=>command.action==='playback');
      await expect.poll(()=>playback().length).toBeGreaterThanOrEqual(2);
      expect(playback().at(-1).toMs).toBeGreaterThan(playback()[0].toMs+90);
      expect(await page.evaluate(()=>[window.__audioContexts.length,window.__audioAnalysers])).toEqual([1,1]);
      await page.evaluate(()=>{
        window.__holdResume=true;
        const context=window.__audioContexts[0];
        context.state='interrupted';
        context.onstatechange();
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
      await page.evaluate(()=>{
        window.__holdResume=false;
        window.__fakeAudioBurst=performance.now();
        window.__releaseResume();
      });
      await expect(page.locator('.speaking-state')).toHaveText('Bột đang nói');
      expect(await page.evaluate(()=>[window.__audioContexts.length,window.__audioAnalysers])).toEqual([1,1]);
    }
    await cc.click();
    await expect(cc).toHaveAttribute('aria-pressed','true');
    const transcript=mandarin ? '星期四上午十点半' : 'Donnerstag um halb elf';
    await page.evaluate(text=>{window.__fakeSpeakingCaptions=[{who:'bot',id:'synthetic-caption',at:100,end:500,text}];},transcript);
    await expect(page.getByText(transcript,{exact:false})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    if (mandarin) {
      await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
      });
      await expect(page.getByText(transcript,{exact:false})).toHaveCount(0);
    } else {
      const sentTail=requests.filter(command=>command.action==='playback').at(-1);
      await page.getByRole('button',{name:'Kết thúc',exact:true}).evaluate(async button=>{
        window.__fakeAudioBurst=performance.now();
        await new Promise(resolve=>{
          const wait=()=>performance.now()-window.__fakeAudioBurst>=220 ? resolve() : requestAnimationFrame(wait);
          requestAnimationFrame(wait);
        });
        button.click();
      });
      await expect.poll(()=>requests.some(command=>command.action==='end')).toBe(true);
      const closing=requests.find(command=>command.action==='end');
      expect(closing?.playback).toEqual(expect.arrayContaining([
        expect.objectContaining({fromMs:sentTail.fromMs,toMs:sentTail.toMs}),
      ]));
      expect(closing.playback.some(window=>window.fromMs>sentTail.toMs && window.toMs-window.fromMs>=150)).toBe(true);
    }
    await expect(page.getByRole('group',{name:'Bạn nghe được lịch nào?'})).toBeVisible();
    await expect(page.getByText(transcript,{exact:false})).toHaveCount(0);
    if (!mandarin) {
      await page.getByRole('button',{name:'Xem lại phụ đề tạm thời'}).click();
      await expect(page.getByText(transcript,{exact:false})).toBeVisible();
      await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
      });
      await expect(page.getByText(transcript,{exact:false})).toHaveCount(0);
    }
    expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
    await page.getByRole('radio',{name:'Thứ Năm, 10:30'}).check();
    await page.getByRole('button',{name:'Xem kết quả'}).click();
    await expect(page.getByRole('heading',{name:'Kết quả bài Nói'})).toBeFocused();
    await expect(page.getByText('Lượt này chưa có nhận xét giọng nói.')).toBeVisible();
    // The transcript stays folded under the result until opened; it is shown from the room's memory, never stored.
    const kept=page.getByRole('list',{name:'Bản chép lời sau cuộc gọi'});
    await expect(kept).toBeHidden();
    await page.getByText('Bản chép lời tạm thời').click();
    await expect(kept).toContainText(transcript);
    await page.getByRole('button',{name:'Xong bài'}).click();
    await expect(page.getByText('Đã hoàn thành bài Nói.')).toBeVisible();
    expect(requests.filter(command=>command.action==='complete')).toHaveLength(1);
    expect(await page.evaluate(text=>JSON.stringify({...localStorage,...sessionStorage}).includes(text),transcript)).toBe(false);
    const loggedOut=await browser.newContext({baseURL});
    try { expect((await loggedOut.request.get('/api/speaking/calls?subject='+subjectId)).status()).toBe(401); }
    finally { await loggedOut.close(); }
  });
}

const mandarinWorker=test.extend({
  baseURL:async ({},provide,info)=>{
    const origin=new URL(info.project.use.baseURL);
    expect(origin.hostname).toBe('127.0.0.1');
    origin.port=String(Number(origin.port)+info.config.projects.length);
    await provide(origin.origin);
  },
});
for (const [index,run] of [[9,test],[10,mandarinWorker]]) {
  run('the real Worker scopes DE and ZH calls to their owners and saves one result per call · '+practiceAccount(index).locale,async ({request:other,page,baseURL})=>{
    const request=page.request;
    await page.route('/api/ambient',route=>route.fulfill({json:{}}));
    const origin={Origin:baseURL};
    const calls='/api/speaking/calls';
    const select=async id=>expect((await other.post('/api/profiles',{headers:origin,data:{action:'select',id}})).status()).toBe(200);
    const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
    await select('demo-ech');
    expect((await (await other.get('/api/speaking/'+mandarinAssignment)).json()).callAvailable).toBe(false);
    expect((await other.post(calls,{headers:origin,data:{subjectId:topic,requestId:crypto.randomUUID(),assignmentId:mandarinAssignment,offer,consentVersion:2}})).status()).toBe(503);
    const {subjectId,assignmentId,locale}=await enrollPractice(page,index);
    const brief=await request.get('/api/speaking/'+assignmentId);
    expect(brief.status()).toBe(200);
    const savedBrief=await brief.json();
    expect(savedBrief.scenario.locale).toBe(locale);
    expect(savedBrief.callAvailable).toBe(true);
    const requestId=crypto.randomUUID();
    const intent={subjectId,requestId,assignmentId,offer,consentVersion:2};
    const payload={...intent,scope:savedBrief.owner.startScope};
    const attempt=(data,headers=origin)=>request.post(calls,{headers,data});
    await select('demo-admin');
    expect((await other.get('/api/admin/family')).status()).toBe(403);
    expect((await other.get('/api/speaking/'+assignmentId)).status()).toBe(404);
    expect((await other.post(calls,{headers:origin,data:intent})).status()).toBe(503);
    expect((await other.post('/api/profiles',{headers:origin,data:{action:'manage'}})).status()).toBe(200);
    expect((await other.get('/api/admin/family')).status()).toBe(200);
    expect((await other.post(calls,{headers:origin,data:intent})).status()).toBe(403);
    expect((await attempt({...payload,scope:undefined})).status()).toBe(403);
    expect((await attempt({...payload,assignmentId:practiceAccount(index===9 ? 10 : 9).assignmentId})).status()).toBe(404);
    expect((await attempt(payload,{Origin:'https://synthetic.invalid'})).status()).toBe(403);
    expect((await attempt({...payload,consentVersion:0})).status()).toBe(400);
    const started=await attempt(payload);
    expect(started.status()).toBe(200);
    const call=await started.json();
    expect(call.phase).toBe('active');
    expect(call.deadlineAt-call.startedAt).toBe(300_000);
    expect(call).not.toHaveProperty('providerId');
    const replay=await (await attempt(payload)).json();
    expect(replay.id).toBe(call.id);
    expect(replay).not.toHaveProperty('answer');
    const control=calls+'/'+call.id;
    const post=data=>request.post(control,{headers:origin,data});
    // A management profile is denied before lookup. A different learner must
    // see no evidence of the call and must not be able to stop it.
    expect((await other.get(control)).status()).toBe(403);
    expect((await other.post(control,{headers:origin,data:{action:'end'}})).status()).toBe(403);
    await select('demo-ech');
    expect((await other.get(control)).status()).toBe(404);
    expect((await other.post(control,{headers:origin,data:{action:'end'}})).status()).toBe(404);
    const stopped=await post({action:'end'});
    expect(stopped.status()).toBe(200);
    expect((await stopped.json()).phase).toBe('closed');
    const saved=await post({action:'result',answer:'thu-5-1030',completeAssignment:true});
    expect(saved.status()).toBe(200);
    const first=await saved.json();
    expect(first.result).toMatchObject({id:call.id,level:'insufficient',completedAssignment:0});
    expect(await (await post({action:'result',answer:null,completeAssignment:false})).json()).toEqual(first);
    const history=await (await request.get(calls+'?subject='+subjectId)).json();
    // Private calls are intentionally absent from shared history. The signed
    // profile sees the receipt on its assignment and the exact per-call result.
    expect(history.history).toEqual([]);
    const reopened=await (await request.get('/api/speaking/'+assignmentId)).json();
    expect(reopened.latestCall).toMatchObject({id:call.id,saved:true});
    const readback=await (await request.get(control)).json();
    expect(readback.result).toEqual(first.result);
    expect(reopened.completedAt).toBeNull();

    const next={...payload,requestId:crypto.randomUUID()};
    const opened=await attempt(next);
    expect(opened.status()).toBe(200);
    const verified=await opened.json();
    expect(verified).not.toHaveProperty('captions');
    const submit=data=>request.post(calls+'/'+verified.id,{headers:origin,data});
    // The local provider supplies timed synthetic transcript and outbound offsets independently.
    await expect.poll(()=>Date.now()-verified.startedAt).toBeGreaterThan(260);
    const playout=await submit({action:'playback',generation:verified.generation,fromMs:100,toMs:260});
    expect(playout.status()).toBe(200);
    expect(await playout.json()).toEqual({accepted:true});
    await submit({action:'end'});
    const feedback=await submit({action:'result',answer:'thu-5-1030',completeAssignment:true});
    expect(feedback.status()).toBe(200);
    const {result}=await feedback.json();
    expect(result).toMatchObject({level:'independent',completedAssignment:1});
    const restored=await (await request.get(calls+'/'+verified.id)).json();
    expect(restored.result).toEqual(result);
    const finished=await (await request.get('/api/speaking/'+assignmentId)).json();
    expect(finished.completedAt).toBe(result.finishedAt);
    expect(finished.latestCall).toMatchObject({id:verified.id,saved:true});
    expect((await (await request.get(control)).json()).result).toEqual(first.result);
    const quota=async()=> (await (await request.get(calls+'/pending')).json()).today;
    expect(await quota()).toMatchObject({used:2,limit:3});
    const free=()=>attempt({...payload,assignmentId:null,requestId:crypto.randomUUID()});
    const third=await free();
    expect(third.status()).toBe(200);
    const stop=await request.post(calls+'/'+(await third.json()).id,{headers:origin,data:{action:'end'}});
    expect(stop.status()).toBe(200);
    expect((await free()).status()).toBe(429);
    expect(await quota()).toMatchObject({used:3,limit:3});
    expect((await (await request.get(control)).json()).result).toEqual(first.result);
    expect((await request.post('/api/profiles',{headers:origin,data:{action:'leave'}})).status()).toBe(200);
    expect((await request.get(control)).status()).toBe(401);
  });
}
