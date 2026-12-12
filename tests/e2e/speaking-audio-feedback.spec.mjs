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
  let audioPath, reopened=false,reads=0;
  await page.route('**/api/speaking/calls/*/audio-feedback',async route=>{
    if (route.request().method()==='POST') {
      audioPath=route.request().url();
      posted.push(await decode(page,route.request()));
      return route.fulfill({json:{feedback:pending}});
    }
    if (route.request().url()!==audioPath) return route.fulfill({json:{feedback:null}});
    if (reopened) reads++;
    const feedback=reads<23 ? pending : {status:'done',summary:'Dễ hiểu, nhịp đều.',clipMs:5000,notes:[]};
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
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?sach='+ownerBook);
  await page.getByRole('list',{name:'Bài học hiện có'}).getByRole('link',{name:/Trò chuyện: cuối tuần/}).click();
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
  await expect(page.getByRole('heading',{name:/^Kết quả: /})).toBeVisible();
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

  await page.reload();
  reopened=true;
  await page.getByRole('button',{name:'Xem kết quả lượt trước'}).click();
  const waiting=page.getByText('Lượt gửi trước vẫn đang được xử lý. Chưa có nhận xét.');
  await expect(waiting).toBeVisible();
  for (let n=2;n<=23;n++) {
    await page.clock.runFor(2500);
    await expect.poll(()=>reads).toBeGreaterThanOrEqual(n);
    if (n===20) await expect(waiting).toBeVisible(); // Still pending at the previous 47.5 s cutoff.
  }
  await expect(page.getByText('Dễ hiểu, nhịp đều.')).toBeVisible();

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
  await expect(page.getByRole('heading',{name:/^Kết quả: /})).toBeVisible();
  expect(posted).toHaveLength(1);
});
