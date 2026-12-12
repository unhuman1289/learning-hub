import {expect,test} from '@playwright/test';
import {classifyFrames} from './clip-frames.mjs';
import {fakePeer,mailbox,ownerBook,resetMail,switchOn} from './speaking-owner-fixture.mjs';

// Trial pronunciation feedback on the real local Worker and D1 with the switch naming demo-adult. Live provider:
// synthetic room. Mic and peer: fakes. Before Bột speaks, the "microphone" plays a 200 Hz learner tone. Bột is audible
// to the page for 3.2 s; its voice (a 1 kHz tone at 0.3) reaches the mic for 700 ms longer, a delayed echo that runs on
// without a gap and used to leak past the 300 ms tail. After a 500 ms pause the learner says Bột's very same "words":
// the same 1 kHz tone, quieter (0.2), so the clip shows which of the two it kept. The feedback POST is answered inside
// the browser, so no clip and no request leaves the machine.

/** Adds the Web Audio nodes the clip needs to the fake context: a processor that delivers 4096-sample blocks. */
async function fakeClipSource(page) {
  await page.addInitScript(()=>{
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
        const bot=seconds>0 && seconds<3.9;
        // Learner: one second of speech, then 0.4 s of silence, repeated; silent from Bột's turn until 4.4 s.
        const speaking=(seconds<0 || seconds>=4.4) && (performance.now()%1400)<1000;
        const hz=seconds<0 ? 200 : 1000;
        const block=new Float32Array(size);
        for (let i=0;i<size;i++,phase++) block[i]=bot ? 0.3*Math.sin(2*Math.PI*1000*phase/48000)
          : speaking ? 0.2*Math.sin(2*Math.PI*hz*phase/48000) : 0;
        window.__clipBlocks++;
        node.onaudioprocess?.({inputBuffer:{getChannelData:()=>block}});
      },4096/48);
      return node;
    };
  });
}

/** Waits for the n-th fake peer to get its answer, then reports it connected. */
async function answered(page,count) {
  await expect.poll(()=>page.evaluate(count=>window.__peers.length===count && window.__peers.at(-1).answered===true,count),{timeout:20_000}).toBe(true);
}

test('owner opts in separately, confirms after the call, and only a learner-only bounded WAV is sent once',async({page})=>{
  test.setTimeout(120_000);
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page,{voiced:true});
  await fakeClipSource(page);
  const posted=[];
  await page.route('**/api/speaking/calls/*/audio-feedback',async route=>{
    posted.push(route.request().postDataJSON());
    await route.fulfill({json:{feedback:{status:'done',summary:'Dễ hiểu; nhịp đều.',clipMs:5000,
      notes:[{area:'word_stress',heard:'„Wochenende“ nhấn đúng âm đầu.',tip:'Giữ nhấn như vậy khi nói nhanh hơn.'}]}}});
  });
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?sach='+ownerBook);
  await page.getByRole('list',{name:'Bài học hiện có'}).getByRole('link',{name:/^Mở bài Nói · Trò chuyện/}).click();
  await page.getByRole('button',{name:'Mở Cài đặt Bài Nói'}).click();
  const dialog=page.getByRole('dialog',{name:'Hồ sơ'});
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  await dialog.getByLabel('Mã trong email',{exact:true}).fill((await mailbox(page.request)).code);
  await dialog.getByRole('button',{name:'Xác minh'}).click();
  // The trial is not offered before Speaking itself is on.
  await expect(dialog.getByRole('heading',{name:'Nhận xét phát âm (thử nghiệm)'})).toHaveCount(0);
  await switchOn(dialog);
  await expect(dialog.getByRole('heading',{name:'Nhận xét phát âm (thử nghiệm)'})).toBeVisible();
  await expect(dialog.getByText(/gửi riêng tới OpenAI, sau cuộc gọi/)).toBeVisible();
  await expect(dialog.getByText(/Learning Hub không lưu đoạn ghi âm/)).toBeVisible();
  const enable=dialog.getByRole('button',{name:'Bật nhận xét phát âm'});
  await expect(enable).toBeDisabled();
  await page.keyboard.press('Escape');

  // Speaking on, audio feedback off: a whole call taps no clip and the result offers nothing.
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await start.click();
  await answered(page,1);
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  await page.waitForTimeout(1500);
  expect(await page.evaluate(()=>window.__clipBlocks)).toBe(0);
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect(page.getByRole('heading',{name:/^Kết quả: /})).toBeVisible();
  await expect(page.getByText('Nhận xét phát âm (thử nghiệm)')).toHaveCount(0);

  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('lh:open-speaking-settings')));
  await expect(dialog.getByRole('heading',{name:'Bài Nói',exact:true})).toBeVisible();
  await dialog.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý cho nhận xét phát âm thử nghiệm.'}).check();
  await enable.click();
  await expect(dialog.getByText('Đã bật nhận xét phát âm (thử nghiệm).',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');

  // Opted in: the call keeps a clip in page memory: Bột audible for 3.2 s, its echo 0.7 s more, then the learner.
  await start.click();
  await answered(page,2);
  await page.evaluate(()=>window.__link('connected'));
  // The learner speaks first (200 Hz) for a moment, then Bột answers.
  await page.waitForTimeout(2500);
  await page.evaluate(()=>{
    window.__fixtureEvents.onmessage({data:JSON.stringify({type:'session.started'})});
    window.__discussionStart=performance.now();
  });
  await expect.poll(()=>page.evaluate(()=>window.__clipBlocks),{timeout:30_000}).toBeGreaterThan(150);
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect(page.getByRole('heading',{name:/^Kết quả: /})).toBeVisible();
  const part=page.getByRole('heading',{name:'Nhận xét phát âm (thử nghiệm)'}).locator('..');
  await expect(part.getByText(/chỉ trong bộ nhớ\. Chưa gửi đi đâu/)).toBeVisible();
  expect(posted).toHaveLength(0);
  await part.getByRole('button',{name:'Nhận xét phát âm (thử nghiệm)'}).click();
  await expect(part.getByText(/tối đa 30 ngày/)).toBeVisible();
  await expect(part.getByText(/không phải điểm thi/)).toBeVisible();
  expect(posted).toHaveLength(0);
  await part.getByRole('button',{name:'Gửi đoạn ghi'}).click();
  await expect(part.getByText('Dễ hiểu; nhịp đều.')).toBeVisible();
  await expect(part.getByText(/Trọng âm từ/)).toBeVisible();
  expect(posted).toHaveLength(1);
  // The body: a request ID and one canonical mono 16 kHz PCM16 WAV of 2–15 s with no Bột (1 kHz) frame in it.
  const [body]=posted;
  expect(Object.keys(body).sort()).toEqual(['audio','requestId','segments']);
  const bytes=Buffer.from(body.audio,'base64');
  expect(bytes.toString('ascii',0,4)+bytes.toString('ascii',8,12)).toBe('RIFFWAVE');
  expect([bytes.readUInt16LE(22),bytes.readUInt32LE(24),bytes.readUInt16LE(34)]).toEqual([1,16000,16]);
  const samples=new Int16Array(bytes.buffer.slice(bytes.byteOffset+44,bytes.byteOffset+bytes.length));
  expect(samples.length/16000).toBeGreaterThanOrEqual(2);
  expect(samples.length/16000).toBeLessThanOrEqual(15);
  // Falsified: with the Bột gate removed from the hook, Bột's own 1 kHz frames are in this clip and this fails.
  const frames=classifyFrames(samples);
  expect(frames.botLoud,'Bột or echo frames at '+frames.firstBot.join(',')).toBe(0);
  expect(frames.learner,'learner (200 Hz) frames').toBeGreaterThan(30);
  expect(frames.botQuiet,'the learner\'s own phrase with Bột\'s words').toBeGreaterThan(30);
  // Phrase timing, numbers only: the first phrase before Bột spoke; the repeated words begun ≥ 1 s after Bột stopped.
  expect(body.segments[0]).toEqual({atMs:0,afterPartnerMs:null});
  expect(body.segments.every(segment=>Object.keys(segment).sort().join()==='afterPartnerMs,atMs')).toBe(true);
  expect(body.segments.some(segment=>segment.afterPartnerMs!==null && segment.afterPartnerMs>=1000)).toBe(true);
  expect(body.segments.every(segment=>segment.afterPartnerMs===null || segment.afterPartnerMs>=1000),
    JSON.stringify(body.segments)).toBe(true);
  // Sent once: the clip is gone from the page; nothing more can be sent for this call.
  await expect(part.getByRole('button',{name:'Nhận xét phát âm (thử nghiệm)'})).toHaveCount(0);
  await expect(page.getByText(/Trang đang giữ tạm/)).toHaveCount(0);

  // Declining forgets the clip and sends nothing.
  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await start.click();
  await answered(page,3);
  await page.evaluate(()=>window.__link('connected'));
  const before=await page.evaluate(()=>window.__clipBlocks);
  await expect.poll(()=>page.evaluate(()=>window.__clipBlocks),{timeout:30_000}).toBeGreaterThan(before+60);
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect(page.getByText(/Trang đang giữ tạm/)).toBeVisible();
  await page.getByRole('button',{name:'Xoá đoạn ghi'}).click();
  await expect(page.getByText('Nhận xét phát âm (thử nghiệm)')).toHaveCount(0);
  expect(posted).toHaveLength(1);
});
