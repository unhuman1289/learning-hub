import {expect,test} from '@playwright/test';

const assigned='la_99999999999999999999';
const topic='sub_99999999999999999999';
const callId='sp_11111111111111111111';

for (const locale of ['de-DE','zh-CN']) {
  test(`speaking ${locale} uses consent, temporary captions and explicitly saved feedback`,async({page,browser,baseURL})=>{
    const mandarin=locale==='zh-CN';
    await page.addInitScript(()=>{
      window.__fakeMic={enabled:true, stopped:false,stop(){this.stopped=true;}};
      const stream={getTracks:()=>[window.__fakeMic],getAudioTracks:()=>[window.__fakeMic]};
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
        if (window.__denyMic) throw new DOMException('Denied','NotAllowedError');
        return stream;
      }}});
      window.RTCPeerConnection=class {
        iceGatheringState='complete';
        channel={};
        createDataChannel(){window.__fakeSpeakingChannel=this.channel;return this.channel;}
        addTrack(){}
        async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}
        async setLocalDescription(description){this.localDescription=description;}
        async setRemoteDescription(){}
        close(){}
      };
    });
    const briefing=mandarin ? '/api/speaking/topic?subject='+topic : '/api/speaking/'+assigned;
    const requests=[];
    await page.route(url=>url.pathname.startsWith('/api/speaking/calls'),async route=>{
      const req=route.request();
      const command=req.method()==='POST' ? req.postDataJSON() : null;
      if (command) requests.push(command);
      const now=Date.now();
      const core={id:callId,phase:'closed',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now};
      if (req.url().endsWith('/calls')) {
        expect(command.assignmentId).toBe(mandarin ? null : assigned);
        expect(command.consentVersion).toBe(1);
        await route.fulfill({json:{...core,phase:'active',answer:'synthetic-sdp'}});
      } else if (command?.action==='captions' || command?.action==='playback') {
        await route.fulfill({json:{accepted:true}});
      } else if (command?.action==='result') {
        expect(command.answer).toBe('thu-5-1030');
        expect(command.completeAssignment).toBe(!mandarin);
        expect(command).not.toHaveProperty('transcript');
        await route.fulfill({json:{result:{id:callId,level:'assisted',feedback:'Bạn đã xác nhận lịch hẹn khi có hỗ trợ.',
          completedAssignment:mandarin ? 0 : 1}}});
      } else await route.fulfill({json:core});
    });
    await page.goto('/');
    await page.getByRole('button',{name:'Người học thử'}).tap();
    await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
    const savedResponse=await page.request.get(briefing);
    expect(savedResponse.status()).toBe(200);
    const saved=await savedResponse.json();
    expect(saved.scenario.locale).toBe(locale);
    await page.route(url=>url.pathname+url.search===briefing,route=>
      route.fulfill({status:200,json:{...saved,callAvailable:true}}));
    await page.goto(mandarin ? '/?luyenNoi='+topic : '/?noi='+assigned);
    const start=page.getByRole('button',{name:'Bắt đầu gọi'});
    await expect(start).toBeDisabled();
    await page.getByRole('checkbox').check();
    if (mandarin) {
      await page.evaluate(()=>{window.__denyMic=true;});
      await start.click();
      await expect(page.getByRole('alert')).toContainText('Chưa mở được mic.');
      expect(requests).toHaveLength(0);
      await page.evaluate(()=>{window.__denyMic=false;});
    }
    await start.click();
    await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();
    const cc=page.getByRole('button',{name:'Phụ đề',exact:true});
    await cc.click();
    await expect(cc).toHaveAttribute('aria-pressed','true');
    const transcript=mandarin ? '星期四上午十点半' : 'Donnerstag um halb elf';
    await page.evaluate(text=>window.__fakeSpeakingChannel.onmessage({data:JSON.stringify({
      type:'session.output_transcript.delta',event_id:'synthetic-caption',start_ms:100,end_ms:500,delta:text,
    })}),transcript);
    await expect(page.getByText(transcript,{exact:false})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    if (mandarin) {
      await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
      });
      await expect(page.getByText(transcript,{exact:false})).toHaveCount(0);
    } else await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
    await expect(page.getByRole('group',{name:'Bạn nghe được lịch nào?'})).toBeVisible();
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
