import {expect,test} from '@playwright/test';

const assigned='la_99999999999999999999';
const topic='sub_99999999999999999999';
const callId='sp_11111111111111111111';
const protectedCall='/api/speaking/calls/sp_22222222222222222222';
const fakeCode='synthetic-adult-code';

for (const locale of ['de-DE','zh-CN']) {
  test(`speaking ${locale} uses consent, temporary captions and explicitly saved feedback`,async({page,browser,baseURL})=>{
    const mandarin=locale==='zh-CN';
    const briefing=mandarin ? '/api/speaking/topic?subject='+topic : '/api/speaking/'+assigned;
    const requests=[];
    let approvedRequest=null,releaseTail;
    const waitForEnd=new Promise(resolve=>{releaseTail=resolve;});
    await page.exposeFunction('syntheticSpeakingResponse',async (pathname,command)=>{
      if (pathname==='/api/speaking/unlock') {
        if (command.adultCode!==fakeCode) return {body:{error:'Mã người lớn chưa đúng.'},status:403};
        approvedRequest=command.requestId;
        return {body:{authorized:true},status:200};
      }
      if (command) requests.push(command);
      const now=Date.now();
      const core={id:callId,phase:'closed',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now};
      if (pathname==='/api/speaking/calls') {
        expect(command.assignmentId).toBe(mandarin ? null : assigned);
        expect(command.requestId).toBe(approvedRequest);
        expect(command.consentVersion).toBe(1);
        return {...core,phase:'active',answer:'synthetic-sdp'};
      }
      if (command?.action==='playback') {
        if (!mandarin && requests.filter(item=>item.action==='playback').length>1) await waitForEnd;
        return {accepted:true};
      }
      if (command?.action==='end') releaseTail();
      if (command?.action==='captions') return {accepted:true};
      if (command?.action==='result') {
        expect(command.answer).toBe('thu-5-1030');
        expect(command.completeAssignment).toBe(!mandarin);
        expect(command).not.toHaveProperty('transcript');
        return {result:{id:callId,level:'assisted',feedback:'Bạn đã xác nhận lịch hẹn khi có hỗ trợ.',
          completedAssignment:mandarin ? 0 : 1}};
      }
      return core;
    });
    await page.addInitScript(briefingPath=>{
      const network=window.fetch.bind(window);
      window.fetch=async (input,init)=>{
        const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
        if (url.origin===window.location.origin && (url.pathname==='/api/speaking/unlock' || url.pathname.startsWith('/api/speaking/calls'))) {
          const result=await window.syntheticSpeakingResponse(url.pathname,init?.body ? JSON.parse(init.body) : null);
          const body=result.body ?? result;
          if (url.pathname.startsWith('/api/speaking/calls/') && init?.body && JSON.parse(init.body).action==='captions')
            return Response.json({...body,captions:window.__fakeSpeakingCaptions ?? []});
          return Response.json(body,{status:result.status ?? 200});
        }
        const response=await network(input,init);
        if (url.origin===window.location.origin && url.pathname+url.search===briefingPath && response.ok)
          return Response.json({...await response.json(),callAvailable:true});
        return response;
      };
      window.__micOpened=0;
      window.__fakeMic={enabled:true, stopped:false,stop(){this.stopped=true;}};
      const stream={getTracks:()=>[window.__fakeMic],getAudioTracks:()=>[window.__fakeMic]};
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
        window.__micOpened++;
        if (window.__denyMic) throw new DOMException('Denied','NotAllowedError');
        return stream;
      }}});
      const audioClock=()=>window.__fakeAudioStart===undefined ? 0 : (performance.now()-window.__fakeAudioStart)/1000;
      Object.defineProperty(HTMLMediaElement.prototype,'paused',{configurable:true,get:()=>window.__fakeAudioStart===undefined});
      Object.defineProperty(HTMLMediaElement.prototype,'currentTime',{configurable:true,get:audioClock});
      HTMLMediaElement.prototype.play=async()=>{};
      HTMLMediaElement.prototype.pause=()=>{};
      window.AudioContext=class {
        state='running';
        createAnalyser(){return {fftSize:512,getByteTimeDomainData(samples){
          const burst=performance.now()-(window.__fakeAudioBurst ?? -Infinity)<360;
          samples.fill(audioClock()<0.42 || burst ? 156 : 128);
        }};}
        createMediaStreamSource(){return {connect(){}};}
        async resume(){}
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
        async setRemoteDescription(){}
        close(){}
      };
    },briefing);
    await page.goto('/');
    await page.getByRole('button',{name:'Ếch thử'}).tap();
    await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
    expect((await page.request.get(protectedCall)).status()).toBe(404);
    await page.context().addCookies([{url:baseURL,name:'lh_speaking_grant',value:'synthetic-old-grant',httpOnly:true}]);
    expect((await page.request.post('/api/profiles',{headers:{Origin:baseURL},data:{action:'select',id:'demo-adult'}})).status()).toBe(200);
    expect((await page.context().cookies()).some(cookie=>cookie.name==='lh_speaking_grant')).toBe(false);
    expect((await page.request.get(protectedCall)).status()).toBe(403);
    await page.goto('/');
    await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
    const savedResponse=await page.request.get(briefing);
    expect(savedResponse.status()).toBe(200);
    const saved=await savedResponse.json();
    expect(saved.scenario.locale).toBe(locale);
    const startBody={requestId:crypto.randomUUID(),subjectId:saved.subjectId,assignmentId:mandarin ? null : assigned,
      consentVersion:1,offer:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};
    const realCalls='/api/speaking/calls';
    expect((await page.request.post(realCalls,{data:startBody,headers:{Origin:'https://synthetic.invalid'}})).status()).toBe(403);
    expect((await page.request.post(realCalls,{data:startBody,headers:{Origin:baseURL}})).status()).toBe(403);
    await page.goto(mandarin ? '/?luyenNoi='+topic : '/?noi='+assigned);
    const start=page.getByRole('button',{name:'Bắt đầu gọi'});
    await expect(start).toBeDisabled();
    await page.getByRole('checkbox').check();
    await expect(start).toBeDisabled();
    const code=page.getByLabel('Mã người lớn');
    await code.fill('synthetic-wrong-code');
    await start.click();
    await expect(page.getByRole('alert')).toContainText('Mã người lớn chưa đúng.');
    expect(await page.evaluate(()=>window.__micOpened)).toBe(0);
    await code.fill(fakeCode);
    if (mandarin) {
      await page.evaluate(()=>{window.__denyMic=true;});
      await start.click();
      await expect(page.getByRole('alert')).toContainText('Chưa mở được mic.');
      expect(requests).toHaveLength(0);
      await page.evaluate(()=>{window.__denyMic=false;});
      await code.fill(fakeCode);
    }
    await start.click();
    await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();
    const cc=page.getByRole('button',{name:'Phụ đề',exact:true});
    await expect(cc).toBeVisible();
    if (!mandarin) {
      await page.evaluate(()=>{
        window.__fakeSpeakingChannel.onmessage({data:JSON.stringify({type:'session.started'})});
        window.__fakeAudioStart=performance.now();
        window.__fakeSpeakingPeer.ontrack({track:{kind:'audio'},streams:[new MediaStream()]});
      });
      const playback=()=>requests.filter(command=>command.action==='playback');
      await expect.poll(()=>playback().length).toBeGreaterThanOrEqual(2);
      expect(playback().at(-1).toMs).toBeGreaterThan(playback()[0].toMs+90);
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
    await page.getByRole('button',{name:mandarin ? 'Lưu nhận xét' : 'Xong bài'}).click();
    await expect(page.getByRole('heading',{name:'Có hỗ trợ'})).toBeVisible();
    await expect(page.getByText(transcript,{exact:false})).toHaveCount(0);
    expect(await page.evaluate(text=>JSON.stringify({...localStorage,...sessionStorage}).includes(text),transcript)).toBe(false);
    const loggedOut=await browser.newContext({baseURL});
    try { expect((await loggedOut.request.get('/api/speaking/calls?subject='+topic)).status()).toBe(401); }
    finally { await loggedOut.close(); }
  });
}

test('the real Worker authorizes a demo call, saves exactly one result and preserves the assignment',async ({page,baseURL})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  const origin={Origin:baseURL};
  const calls='/api/speaking/calls';
  const unlock='/api/speaking/unlock';
  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  for (const [subjectId,assignmentId] of [['sub_88888888888888888888',assigned],[topic,null]]) {
    const requestId=crypto.randomUUID();
    const scope={subjectId,requestId};
    const payload={...scope,assignmentId,offer,consentVersion:1};
    const attempt=(data,headers=origin)=>page.request.post(calls,{headers,data});
    expect((await attempt(payload)).status()).toBe(403);
    expect((await page.request.post(unlock,{headers:origin,data:{...scope,adultCode:'synthetic-wrong-code'}})).status()).toBe(403);
    const authorized=await page.request.post(unlock,{headers:origin,data:{...scope,adultCode:fakeCode}});
    expect(authorized.status()).toBe(200);
    expect((await attempt(payload,{Origin:'https://synthetic.invalid'})).status()).toBe(403);
    const mismatchedPayload={...payload,requestId:crypto.randomUUID()};
    let mismatched=await attempt(mismatchedPayload);
    let message=await mismatched.text();
    // An unbundled local Worker can restart between requests. The same unauthorized
    // request must still be rejected once that transport interruption has passed.
    if (mismatched.status()===503 && message.includes('Your worker restarted mid-request')) {
      expect((await page.request.get('/api/health')).ok()).toBe(true);
      mismatched=await attempt(mismatchedPayload);
      message=await mismatched.text();
    }
    expect(mismatched.status(),message).toBe(403);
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
    const post=data=>page.request.post(control,{headers:origin,data});
    const stopped=await post({action:'end'});
    expect(stopped.status()).toBe(200);
    expect((await stopped.json()).phase).toBe('closed');
    const saved=await post({action:'result',answer:'thu-5-1030',completeAssignment:true});
    expect(saved.status()).toBe(200);
    const first=await saved.json();
    expect(first.result).toMatchObject({id:call.id,level:'insufficient',completedAssignment:0});
    expect(await (await post({action:'result',answer:null,completeAssignment:false})).json()).toEqual(first);
    const history=await (await page.request.get(calls+'?subject='+subjectId)).json();
    expect(history.history).toEqual([first.result]);
    const readback=await (await page.request.get(control)).json();
    expect(readback.result).toEqual(first.result);
    if (assignmentId) expect((await (await page.request.get('/api/speaking/'+assignmentId)).json()).completedAt).toBeNull();

    const next={...payload,requestId:crypto.randomUUID()};
    expect((await page.request.post(unlock,{headers:origin,data:{subjectId,requestId:next.requestId,adultCode:fakeCode}})).status()).toBe(200);
    const opened=await attempt(next);
    expect(opened.status()).toBe(200);
    const verified=await opened.json();
    expect(verified).not.toHaveProperty('captions');
    const submit=data=>page.request.post(calls+'/'+verified.id,{headers:origin,data});
    // The local provider supplies timed synthetic transcript and outbound offsets independently.
    await expect.poll(()=>Date.now()-verified.startedAt).toBeGreaterThan(260);
    const playout=await submit({action:'playback',generation:verified.generation,fromMs:100,toMs:260});
    expect(playout.status()).toBe(200);
    expect(await playout.json()).toEqual({accepted:true});
    await submit({action:'end'});
    const feedback=await submit({action:'result',answer:'thu-5-1030',completeAssignment:true});
    expect(feedback.status()).toBe(200);
    const {result}=await feedback.json();
    expect(result).toMatchObject({level:'independent',completedAssignment:assignmentId ? 1 : 0});
    const restored=await (await page.request.get(calls+'/'+verified.id)).json();
    expect(restored.result).toEqual(result);
    if (assignmentId) expect((await (await page.request.get('/api/speaking/'+assignmentId)).json()).completedAt).toBe(result.finishedAt);

  }
});
