import { deskReady, lessonWork, revealOtherLessons } from './room.mjs';
import {expect,test} from '@playwright/test';
import {AUDIO_PACKET_TYPE} from '../../lib/speaking/audio-packet.ts';
import {classifyFrames} from './clip-frames.mjs';
import {fakePeer,mailbox,ownerBook,resetMail} from './speaking-owner-fixture.mjs';

test.use({actionTimeout:10_000,navigationTimeout:15_000});

async function fakeClipSource(page) {
  await page.addInitScript(()=>window.addEventListener('DOMContentLoaded',()=>{
    window.__clipBlocks=0;
    const proto=window.AudioContext.prototype;
    proto.createGain=()=>({gain:{value:1},connect(){},disconnect(){}});
    Object.defineProperty(proto,'destination',{get:()=>({})});
    proto.createScriptProcessor=function(size){
      const node={onaudioprocess:null,connect(){},disconnect(){clearInterval(timer);}};
      let phase=0;
      const timer=setInterval(()=>{
        const start=window.__discussionStart;
        const seconds=start ? (performance.now()-start)/1000 : -1;
        // A 700 ms continuous echo after Bột stops, followed by quiet before the learner repeats the phrase.
        const bot=seconds>=0 && seconds<3.9;
        const learner=(seconds<0 || seconds>=4.4) && window.__fakeMic.enabled;
        const block=new Float32Array(size);
        for (let i=0;i<size;i++,phase++) block[i]=bot ? 0.3*Math.sin(2*Math.PI*1000*phase/48000)
          : learner ? 0.2*Math.sin(2*Math.PI*(seconds<0 ? 200 : 1000)*phase/48000) : 0;
        window.__clipBlocks++;
        node.onaudioprocess?.({inputBuffer:{getChannelData:()=>block}});
      },4096/48);
      return node;
    };
  }));
}

async function connected(page,count) {
  await expect.poll(()=>page.evaluate(count=>window.__peers.length===count && window.__peers.at(-1).answered,count)).toBe(true);
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
}

async function decode(page,request) {
  expect(request.headers()['content-type']).toBe(AUDIO_PACKET_TYPE);
  // WebKit exposes the Blob's headers through routing but leaves its request payload out of the inspector.
  const body=request.postDataBuffer() ?? Buffer.from(await page.evaluate(async()=>
    Array.from(new Uint8Array(await window.__audioPacket))));
  const offset=8+body.readUInt32BE(0);
  const metadata=JSON.parse(body.subarray(8,offset).toString('utf8'));
  const wav=body.subarray(offset);
  expect(wav.length).toBe(body.readUInt32BE(4));
  expect(wav.toString('ascii',0,4)+wav.toString('ascii',8,12)).toBe('RIFFWAVE');
  expect([wav.readUInt16LE(22),wav.readUInt32LE(24),wav.readUInt16LE(34)]).toEqual([1,16000,16]);
  return {metadata,samples:new Int16Array(wav.buffer.slice(wav.byteOffset+44,wav.byteOffset+wav.length))};
}

test('auto-sends one WAV after confirmed close, preserves early turns and waits for late feedback',async({page,browserName})=>{
  await page.clock.install();
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page,{voiced:true});
  await fakeClipSource(page);
  if (browserName==='webkit') await page.addInitScript(()=>{
    const fetch=window.fetch;
    window.fetch=(url,init)=>{
      if (typeof url==='string' && url.endsWith('/audio-feedback') && init?.body instanceof Blob)
        window.__audioPacket=init.body.arrayBuffer();
      return fetch(url,init);
    };
  });
  const pending={status:'pending',clipMs:5000};
  const posted=[];
  let audioPath, reopened=false,reads=0, savedFeedback;
  const legacy={status:'done',summary:'Dễ hiểu, nhịp đều.',clipMs:5000,notes:[]};
  const current={status:'done',summary:'Nghe rõ các cụm từ.',clipMs:5000,coverage:{callMs:15000,retainedMs:5000},
    notes:[{area:'word_stress',heard:'Nghe rõ trọng âm ở từ Freitag.',tip:'Giữ trọng âm đó khi nói cả câu.'}]};
  await page.route('**/api/speaking/calls/*/audio-feedback',async route=>{
    if (route.request().method()==='POST') {
      audioPath=route.request().url();
      posted.push(await decode(page,route.request()));
      return route.fulfill({json:{feedback:pending}});
    }
    if (route.request().url()!==audioPath) return route.fulfill({json:{feedback:null}});
    if (reopened) reads++;
    const feedback=savedFeedback!==undefined ? savedFeedback : reads<23 ? pending : legacy;
    await route.fulfill({json:{feedback}});
  });
  let releaseClose, holdClose=false;
  await page.route('**/api/speaking/calls/*',async route=>{
    const request=route.request();
    if (request.method()!=='POST' || request.postDataJSON().action!=='end' || !holdClose) return route.continue();
    holdClose=false;
    const response=await route.fetch();
    expect(await response.json()).toMatchObject({phase:'closed',fullAudioUploadAllowed:true});
    await new Promise(resolve=>{releaseClose=resolve;});
    await route.fulfill({response});
  });
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await page.goto('/?sach='+ownerBook);
  await expect(lessonWork(page)).toBeVisible();
  await revealOtherLessons(page);
  await lessonWork(page).getByRole('link',{name:/Trò chuyện: cuối tuần/}).click();
  await page.getByRole('button',{name:'Mở Cài đặt Bài Nói'}).click();
  const dialog=page.getByRole('dialog',{name:'Hồ sơ'});
  await dialog.getByRole('button',{name:'Gửi mã qua email'}).click();
  await expect(dialog.getByLabel('Mã xác minh')).toBeVisible();
  await dialog.getByLabel('Mã xác minh').fill((await mailbox(page.request)).code);
  await dialog.getByRole('button',{name:'Đăng nhập Bài Nói'}).click();
  await expect(dialog.getByText(/tự gửi riêng tới OpenAI toàn bộ phần mic dùng được/)).toBeVisible();
  await expect(dialog.getByText(/giữ âm thanh nhận xét tạm trong bộ nhớ để gửi một lần rồi xóa/)).toBeVisible();
  await dialog.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý.'}).check();
  await dialog.getByRole('button',{name:'Bật Bài Nói'}).click();
  await expect(dialog.getByText('Bài Nói đang bật cho các sổ phù hợp của hồ sơ.')).toBeVisible();
  await page.keyboard.press('Escape');

  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await start.click();
  await connected(page,1);
  const screen=page.getByRole('dialog',{name:'Bột'});
  const viewport=page.viewportSize();
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addStyleTag({content:'html { font-size: 125% !important; }'});
  for (const width of [viewport.width,viewport.width < 600 ? 320 : 768]) {
    await page.setViewportSize({...viewport,width});
    const controls=screen.getByRole('group',{name:'Điều khiển cuộc gọi'});
    await expect(controls).toBeInViewport({ratio:1});
    for (const button of await controls.getByRole('button').all()) {
      const box=await button.boundingBox();
      expect(Math.min(box.width,box.height)).toBeGreaterThanOrEqual(44);
      await expect(button).toBeInViewport({ratio:1});
    }
  }
  await page.setViewportSize(viewport);
  await page.addStyleTag({content:'html { font-size: revert !important; }'});
  await page.emulateMedia({reducedMotion:'no-preference'});

  await page.clock.runFor(2700);
  await page.getByRole('button',{name:'Tắt mic',exact:true}).click();
  await page.clock.runFor(1000);
  await page.getByRole('button',{name:'Bật mic',exact:true}).click();
  await page.clock.runFor(2700);
  await page.evaluate(()=>window.__link('failed'));
  await page.getByRole('button',{name:'Nối lại'}).click();
  await connected(page,2);
  await page.clock.runFor(2700);
  await page.evaluate(()=>{
    window.__fixtureEvents.onmessage({data:JSON.stringify({type:'session.started'})});
    window.__discussionStart=performance.now();
  });
  await page.clock.runFor(6900);
  holdClose=true;
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect.poll(()=>!!releaseClose).toBe(true);
  expect(posted).toHaveLength(0);
  releaseClose();
  await expect(page.getByRole('heading',{name:'Kết quả bài Nói'})).toBeVisible();
  const drill=page.getByRole('region',{name:'Luyện tiếp một điểm'});
  await expect(drill.getByRole('button',{name:'Nói lại câu này'})).toBeVisible();
  await expect(drill.getByText('Gợi ý luyện chung · Không ghi âm, không chấm điểm')).toBeVisible();
  await expect.poll(()=>posted.length).toBe(1);
  const [{metadata,samples}]=posted;
  expect(metadata.segments).toHaveLength(4);
  expect(metadata.segments[0][2]).toBeNull();
  for (const [index,[wavAt,callAt,sincePartner]] of metadata.segments.entries()) {
    const end=metadata.segments[index+1]?.[0] ?? samples.length/16;
    const frames=classifyFrames(samples.subarray(wavAt*16,end*16));
    if (index<3) {
      expect(sincePartner).toBeNull();
      expect(frames.learner).toBeGreaterThan(100);
    } else {
      expect(sincePartner).toBeGreaterThan(1000);
      expect(frames.botQuiet).toBeGreaterThan(100);
    }
    expect(frames.botLoud).toBe(0);
    if (index>0) expect(callAt).toBeGreaterThan(wavAt);
  }

  savedFeedback=current;
  await page.clock.runFor(2500);
  await expect(page.getByText(current.summary,{exact:true})).toBeVisible();
  const practiceRequests=[];
  const recordRequest=request=>{if (new URL(request.url()).pathname.startsWith('/api/speaking/')) practiceRequests.push(request.url());};
  page.on('request',recordRequest);
  const micBefore=await page.evaluate(()=>window.__micRequests);
  const reveal=drill.getByRole('button',{name:'Nói lại câu này'});
  const frame=drill.locator('[lang="de-DE"]');
  await expect(frame).toBeHidden();
  await page.setViewportSize({...viewport,width:320});
  await reveal.focus();
  await page.keyboard.press('Enter');
  await expect(drill.getByRole('button',{name:'Thu gọn'})).toHaveAttribute('aria-expanded','true');
  await expect(frame).toBeVisible();
  await expect(frame).toContainText('weil');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(micBefore);
  expect(practiceRequests).toEqual([]);
  page.off('request',recordRequest);
  await page.setViewportSize(viewport);
  savedFeedback=undefined;

  await page.reload();
  reopened=true;
  const resultPath=audioPath.replace(/\/audio-feedback$/,'');
  await page.route(resultPath,async route=>{
    if (route.request().method()!=='GET') return route.fallback();
    const response=await route.fetch();
    const state=await response.json();
    await route.fulfill({response,json:{...state,result:{...state.result,id:'sp_other'}}});
  });
  await page.getByRole('button',{name:'Xem kết quả lượt trước'}).click();
  await expect(page.getByRole('alert')).toHaveText('Chưa mở được kết quả của lượt này.');
  await expect(page.getByRole('heading',{name:'Kết quả bài Nói'})).toHaveCount(0);
  await page.unroute(resultPath);
  await page.getByRole('button',{name:'Xem kết quả lượt trước'}).click();
  await expect(drill).toHaveCount(0);
  const waiting=page.getByText('Lượt gửi trước vẫn đang được xử lý. Chưa có nhận xét.');
  await expect(waiting).toBeVisible();
  for (let n=2;n<=23;n++) {
    await page.clock.runFor(2500);
    await expect.poll(()=>reads).toBeGreaterThanOrEqual(n);
    if (n===20) await expect(waiting).toBeVisible(); // Still pending at the previous 47.5 s cutoff.
  }
  await expect(page.getByText('Dễ hiểu, nhịp đều.')).toBeVisible();
  await expect(page.getByText('Gợi ý luyện thêm')).toHaveCount(0);
  const mutations=[];
  const collect=request=>{
    const path=new URL(request.url()).pathname;
    if (!path.startsWith('/api/') || !['POST','PUT','PATCH','DELETE'].includes(request.method())) return;
    if (path==='/api/study') return; // Normal study timer.
    if (request.method()==='POST' && /^\/api\/speaking\/calls\/[^/]+$/.test(path) && request.postDataJSON()?.action==='transcript') return;
    if (request.method()==='POST' && path==='/api/speaking/owner' && request.postDataJSON()?.action==='resume') return;
    mutations.push(path);
  };
  page.on('request',collect);
  const result=page.getByRole('region',{name:'Kết quả bài Nói'});
  for (const [feedback,message] of [
    [current,current.summary],
    [{...current,partnerEcho:true},'Đoạn ghi có thể lẫn tiếng Bột, nên chưa đủ căn cứ để góp ý về giọng bạn.'],
    [{status:'abstained',reason:'overlap',clipMs:5000},'Đoạn ghi có nhiều giọng chồng nhau, nên chưa nhận xét.'],
    [{status:'failed',clipMs:5000},'Chưa nhận xét được giọng nói cho lượt này.'],
    [null,'Lượt này chưa có nhận xét giọng nói.'],
  ]) {
    savedFeedback=feedback;
    await page.getByRole('button',{name:'Gọi lượt mới'}).click();
    await page.reload();
    await page.getByRole('button',{name:'Xem kết quả lượt trước'}).click();
    await expect(result.getByText(message,{exact:true})).toBeVisible();
    await expect(result).not.toContainText(/Đã gửi|Thời gian bạn nói|âm tiết mỗi giây|CEFR/);
    const notes=result.getByText('Gợi ý luyện thêm',{exact:true});
    if (feedback===current) {
      const tip=result.getByText(current.notes[0].tip,{exact:true});
      await expect(tip).toBeHidden();
      await notes.click();
      await expect(tip).toBeVisible();
    } else {
      await expect(notes).toHaveCount(0);
      await expect(result.getByText(current.summary,{exact:true})).toHaveCount(0);
    }
    expect(await page.evaluate(()=>window.__micRequests ?? 0)).toBe(0);
  }
  expect(mutations).toEqual([]);
  page.off('request',collect);

  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await start.click();
  await connected(page,1); // The reload recreated the fake browser.
  await page.clock.runFor(2700);
  const hiddenClose=page.waitForResponse(response=>response.request().method()==='POST' &&
    /\/api\/speaking\/calls\/[^/]+$/.test(response.url()) && response.request().postDataJSON().action==='end');
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await hiddenClose;
  await expect(page.getByRole('heading',{name:'Kết quả bài Nói'})).toBeVisible();
  expect(posted).toHaveLength(1);
});
