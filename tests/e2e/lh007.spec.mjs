import {expect,test} from '@playwright/test';
import {pathToFileURL} from 'node:url';

const german='sub_10000000000000000001';
const chinese='sub_10000000000000000002';
const ambiguous='sub_10000000000000000003';
const paused='sub_10000000000000000004';
const knowledge='sub_10000000000000000005';
const echGerman='sub_10000000000000000006';
const taskBook='sub_88888888888888888888';
const assignment='la_99999999999999999999';
const reader='les_88888888888888888888';

test('bàn học, sổ cũ, đồng ý mic và reader giữ đúng nguồn trên WebKit hẹp và desktop',async ({page},testInfo)=>{
  await page.route(/https?:\/\//,route=>{
    const url=new URL(route.request().url());
    return url.hostname==='127.0.0.1' ? route.continue() : route.abort();
  });
  await page.route('**/api/ambient',route=>route.fulfill({json:{weather:null,moon:null}}));
  await page.route('**/api/today?*',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    if (response.ok()) json.tutor={...json.tutor,enabled:true};
    await route.fulfill({response,json});
  });
  await page.route('**/api/tutor/sprite/**',route=>route.fulfill(process.env.LH008_DESK_SPRITE ?
    {contentType:'image/webp',path:process.env.LH008_DESK_SPRITE} : {contentType:'image/svg+xml',body:
    '<svg xmlns="http://www.w3.org/2000/svg" width="768" height="208"><rect width="768" height="208" fill="#b64540"/></svg>'}));

  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      if (!window.fixtureMicAllowed) throw new DOMException('Synthetic permission denial','NotAllowedError');
      const track={enabled:true,stop(){}};
      return {getTracks:()=>[track],getAudioTracks:()=>[track]};
    }}});
    window.RTCPeerConnection=class {
      iceGatheringState='complete';
      createDataChannel(){return {};}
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
  const saveShot=async name=>page.screenshot({path:testInfo.outputPath(name+'.png'),animations:'disabled'});
  const desk=page.getByRole('region',{name:'Bài tiếp theo'});
  const navigation=page.getByRole('navigation',{name:'Điều hướng chính'});
  const dock=page.locator('.lh-glass-dock');
  const fit=async()=>expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  const uncovered=async control=>{
    await control.scrollIntoViewIfNeeded();
    expect(await control.evaluate(element=>{
      const r=element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    })).toBe(true);
  };
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(desk.getByRole('link',{name:'Xem sổ Deutsch'})).toBeVisible();
  await expect(desk.locator('li').filter({has:page.locator('a[href="/?sach='+chinese+'"]')})).toContainText('Chưa có bài');
  await expect(desk.locator('li').filter({has:page.locator('a[href="/?sach='+paused+'"]')})).toContainText('Tạm dừng');
  await expect(desk.locator('li').filter({has:page.locator('a[href="/?sach='+knowledge+'"]')})).toContainText('1/1 bài');
  await fit();
  await expect(dock).toBeVisible();
  await expect(page.getByRole('main').getByRole('heading',{name:'Bàn học',exact:true})).toHaveClass('sr-only');
  for (const label of ['Bài đã học','Cài đặt']) await expect(page.getByRole('main').getByRole('button',{name:label,exact:true})).toHaveCount(0);
  for (const copy of ['Tiến độ theo sổ','Theo từng sổ','Đọc · Viết · Nghe · Nói','Một chỗ xem bài chờ và tiến độ của từng sổ.']) {
    await expect(page.getByText(copy,{exact:true})).toHaveCount(0);
  }
  await expect(desk.locator('.lh-oak-rail')).toBeVisible();
  await expect(dock.getByRole('link')).toHaveCount(2);
  await page.locator('.lh-scene').scrollIntoViewIfNeeded();
  await expect(page.locator('.lh-scene svg > *').first()).toBeAttached();
  await expect(desk.getByRole('link',{name:/Gọi Bột|Luyện nói với Bột/})).toHaveCount(0);
  await expect(desk.getByRole('link',{name:'Mở bài Nói'})).toBeVisible();
  const scene=page.locator('.lh-scene');
  const pet=scene.locator('.tutor-pet-window');
  await expect(pet.locator('img')).toBeVisible();
  await expect.poll(()=>scene.evaluate(el=>{
    const frame=el.getBoundingClientRect();
    const drawer=el.querySelector('svg').getBoundingClientRect();
    const pet=el.querySelector('.tutor-pet-window').getBoundingClientRect();
    const inside=r=>r.left>=frame.left && r.right<=frame.right && r.top>=frame.top && r.bottom<=frame.bottom;
    return inside(drawer) && inside(pet) && Math.abs(drawer.width/drawer.height-628/336)<.04 &&
      Math.abs(pet.width-el.querySelector('.tutor-pet').getBoundingClientRect().width)<1;
  })).toBe(true);

  await saveShot('01-ban-hoc');
  await page.evaluate(()=>window.scrollTo(0,0));
  await navigation.getByRole('link',{name:'Tủ sách'}).click();
  await expect(page.getByRole('main').getByRole('heading',{name:'Tủ sách',exact:true})).toHaveClass('sr-only');
  await expect(page.getByRole('link',{name:'Mở sổ Deutsch'})).toBeVisible();
  await fit();
  await saveShot('02-tu-sach');
  const create=page.getByRole('button',{name:'Sổ mới',exact:true});
  await create.focus();
  await create.press('Enter');
  const dialog=page.getByRole('dialog',{name:'Tạo sổ học'});
  await expect(dialog.getByLabel('Tên sổ')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Mở sổ',exact:true})).toBeDisabled();
  await fit();
  await saveShot('02b-tao-so');
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
  await page.getByRole('link',{name:'Mở sổ Tim mạch thử'}).click();
  await expect(page.getByRole('heading',{name:'Tim mạch thử',exact:true})).toBeVisible();
  await expect(page.getByRole('list',{name:'Bốn kỹ năng'})).toHaveCount(0);
  await expect(page.getByRole('link',{name:'Luyện nói với Bột',exact:true})).toHaveCount(0);
  await saveShot('02c-so-kien-thuc');
  await page.locator('.lh-editorial-back').click();
  await expect(page.getByRole('link',{name:'Mở sổ Tim mạch thử'})).toBeFocused();
  const shelfBook=page.getByRole('link',{name:'Mở sổ Deutsch'});
  await shelfBook.focus();
  await shelfBook.press('Enter');
  await expect(page.getByRole('heading',{name:'Deutsch'}).filter({visible:true})).toBeVisible();
  await page.locator('.lh-editorial-back').click();
  await expect(page).toHaveURL(/[?]trang=tu-sach/);
  await expect(shelfBook).toBeFocused();
  await navigation.getByRole('link',{name:'Bàn học'}).click();

  for (const [subject,title,language] of [[german,'Deutsch','Tiếng Đức'],[chinese,'汉语','Tiếng Trung']]) {
    const row=desk.getByRole('link',{name:'Xem sổ '+title});
    await row.click();
    await expect(page).toHaveURL(new RegExp('sach='+subject));
    const skills=page.getByRole('list',{name:'Bốn kỹ năng'});
    for (const name of ['Đọc','Viết','Nghe','Nói']) {
      await expect(skills.getByRole('heading',{name,exact:true})).toBeVisible();
    }
    const call=skills.getByRole('link',{name:'Luyện nói với Bột',exact:true});
    await expect(call).toBeVisible();
    await fit();
    await saveShot(subject===german ? "02d-so-duc" : "02e-so-trung");
    await call.click();
    await expect(page.getByRole('heading',{name:'Luyện nói',exact:true})).toBeFocused();
    await expect(page.getByText(language+' · 5 phút')).toBeVisible();
    await expect(dock).toHaveCount(0);
    const start=page.getByRole('button',{name:'Bắt đầu gọi'});
    await expect(start).toBeDisabled();
    const before=await page.evaluate(()=>window.fixtureMicRequests);
    await page.getByRole('checkbox',{name:/đồng ý bật mic/}).check();
    await uncovered(start);
    await saveShot(subject===german?'03-goi-bot-duc':'04-goi-bot-trung');
    await start.click();
    await expect(page.getByRole('alert')).toContainText('Chưa mở được mic.');
    expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(before+1);
    {
      await page.evaluate(()=>{window.fixtureMicAllowed=true;});
      if (subject===german) {
        const ids=[];
        const replay=async route=>{
          if (route.request().method()!=='POST') return route.fallback();
          ids.push(route.request().postDataJSON().requestId);
          if (ids.length!==1) return route.fallback();
          const now=Date.now();
          await route.fulfill({json:{id:'sp_10000000000000000000',phase:'closed',generation:1,startedAt:now-1000,deadlineAt:now+299000,serverNow:now}});
        };
        await page.route('**/api/speaking/calls',replay);
        await start.click();
        await expect(page.getByRole('alert')).toContainText('Lượt gọi trước đã đóng.');
        await start.click();
        await expect.poll(()=>new Set(ids).size).toBe(2);
        await page.unroute('**/api/speaking/calls',replay);
      } else await start.click();
      const cc=page.getByRole('button',{name:'Phụ đề',exact:true});
      const end=page.getByRole('button',{name:'Kết thúc',exact:true});
      await expect(cc).toBeVisible();
      const portrait=page.locator('.speaking-screen .speaking-portrait');
      await expect(portrait).toBeVisible();
      const natural=await portrait.evaluate(async el=>{
        const src=/url\(["']?(.*?)["']?\)/.exec(getComputedStyle(el).backgroundImage)?.[1];
        const img=new Image();
        img.src=src;
        await img.decode();
        return [img.naturalWidth,img.naturalHeight];
      });
      expect(natural).toEqual([627,627]);
      await cc.click();
      await expect(cc).toHaveAttribute('aria-pressed','true');
      await uncovered(end);
      await page.locator('.speaking-stage').scrollIntoViewIfNeeded();
      await saveShot(subject===german?'03b-chan-dung-duc':'04b-chan-dung-trung');
      await end.click();
      await page.getByRole('button',{name:'Lưu nhận xét'}).click();
      await expect(page.getByText('Đã lưu nhận xét.',{exact:true})).toBeVisible();
      await saveShot(subject===german?'03c-nhan-xet-duc':'04c-nhan-xet-trung');
      await page.evaluate(()=>{window.fixtureMicAllowed=false;});
    }
    await page.getByRole('link',{name:'Về sổ'}).click();
    await expect(call).toBeFocused();
    await expect(page.getByRole('heading',{name:'Đường học',exact:true})).toHaveCount(0);
    await page.getByText('Bài cũ',{exact:true}).click();
    await page.locator('.lh-folio-archive summary').first().click();
    await expect(page.getByText(/^Nghe · /).first()).toBeVisible();
    await page.locator('.lh-editorial-back').click();
    await expect(row).toBeVisible();
  }

  const assigned=desk.locator('a[href="/?noi='+assignment+'"]');
  await expect(assigned).toContainText('Mở bài Nói');
  await assigned.click();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toBeDisabled();
  await page.getByRole('link',{name:'Về Bàn học'}).click();
  await expect(assigned).toBeFocused();
  const taskBookLink=desk.locator('a[href="/?sach='+taskBook+'"]');
  await taskBookLink.click();
  const reading=page.locator('a[href="/?bai2='+reader+'"]');
  await expect(page.locator('a[href="/?noi='+assignment+'"]')).toBeVisible();
  await expect(page.getByText('Tuần này · 0/2 bài đã xong',{exact:true})).toBeVisible();
  await saveShot('02f-bai-doc-noi-doc-lap');
  await reading.click();
  await expect(page.getByRole('heading',{name:'Đọc thông báo thư viện'})).toBeVisible();
  await expect(dock).toHaveCount(0);
  await fit();
  await saveShot('05-reader');
  const active=page.locator('.lesson-flow-window-page[data-active]');
  const summary=page.getByRole('region',{name:'Tổng kết bài'});
  let focused=false;
  for (let turn=0;turn<16 && !await summary.isVisible();turn++) {
    const field=active.locator('textarea:visible').first();
    if (!focused && await field.count()) {
      await field.focus();
      await expect(field).toBeFocused();
      await uncovered(field);
      await saveShot('06-reader-focus');
      focused=true;
    }
    const before=await active.getAttribute('data-question-page');
    await page.locator('[data-turn-edge=right]:visible').click();
    await expect(active).not.toHaveAttribute('data-question-page',before ?? '');
    await expect(page.locator('html')).not.toHaveAttribute('data-lesson-turn');
  }
  expect(focused).toBe(true);
  await expect(summary).toBeVisible();
  const question=summary.getByRole('button',{name:/^Câu /}).first();
  await uncovered(question);
  await saveShot('07-tong-ket');
  await question.click();
  await expect(summary).not.toBeVisible();
  await page.getByRole('link',{name:'Đóng sổ'}).click();
  await expect(reading).toBeFocused();
});


test('API Worker giữ quyền và lưu kết quả tự chọn cho hai sổ cũ',async ({request,baseURL})=>{
  const headers={Origin:baseURL};
  const select=async id=>expect((await request.post('/api/profiles',{headers,data:{action:'select',id}})).status()).toBe(200);
  const post=async(path,data)=>request.post(path,{headers,data});
  const topic=subject=>request.get('/api/speaking/topic?subject='+subject);
  const book=subject=>request.get('/api/subjects/'+subject+'?view=book');
  const start=subjectId=>post('/api/speaking/calls',{subjectId,assignmentId:null,consentVersion:2,
    requestId:crypto.randomUUID(),offer:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'});
  await select('demo-ech');
  expect((await (await book(echGerman)).json()).book).toMatchObject({speakingAvailable:true,speakingNotebook:true});
  expect((await (await topic(echGerman)).json()).scenario.locale).toBe('de-DE');
  expect((await topic(german)).status()).toBe(404);
  expect((await start(chinese)).status()).toBe(404);
  expect((await book(chinese)).ok()).toBe(false);
  await select('demo-adult');
  for (const subject of [ambiguous,knowledge,paused]) {
    expect((await topic(subject)).status()).toBe(404);
    expect((await start(subject)).status()).toBe(404);
    expect((await (await book(subject)).json()).book.speakingNotebook).toBe(false);
  }
  const today=await (await request.get('/api/today')).json();
  expect(today.assignmentSummaries.find(row=>row.subjectId===knowledge)).toMatchObject({weekAssigned:1,weekCompleted:1});
  expect(today.items.some(item=>item.speakingId===assignment)).toBe(true);
  for (const [subject,locale] of [[german,'de-DE'],[chinese,'zh-CN']]) {
    expect((await (await book(subject)).json()).book).toMatchObject({speakingAvailable:true,speakingNotebook:true});
    const briefing=await topic(subject);
    expect(briefing.status()).toBe(200);
    expect((await briefing.json()).scenario.locale).toBe(locale);
    const opened=await start(subject);
    expect(opened.status()).toBe(200);
    const call=await opened.json();
    expect(call.deadlineAt-call.startedAt).toBe(300_000);
    const path='/api/speaking/calls/'+call.id;
    const pending='/api/speaking/calls/pending';
    expect(await (await request.get(pending)).json()).toMatchObject({pending:true,uncertain:false});
    expect((await request.post(pending,{headers:{Origin:'https://wrong.example'},data:{action:'end'}})).status()).toBe(403);
    const ended=await post(pending,{action:'end'});
    const endBody=await ended.text();
    if (ended.ok()) expect(JSON.parse(endBody)).toMatchObject({pending:false});
    else expect(endBody).toContain('Your worker restarted mid-request');
    // A worker can restart after committing the end. Reconcile from the same
    // profile rather than assuming success or sending a duplicate POST.
    await expect.poll(async()=>await (await request.get(pending)).json()).toMatchObject({pending:false});
    const saved=await post(path,{action:'result',answer:null,completeAssignment:false});
    expect(saved.status()).toBe(200);
    const {result}=await saved.json();
    expect(result).toMatchObject({locale,completedAssignment:0,assignmentId:null});
    expect(result.feedback).toMatch(/^Nghe · .+\nNói · /);
    expect((await (await request.get(path)).json()).result).toEqual(result);
    expect(result).not.toHaveProperty('transcript');
  }
  const path='/api/subjects/'+german;
  const current=(await (await book(german)).json()).subject;
  const history=async()=>await (await request.get('/api/speaking/calls?subject='+german)).json();
  const saved=await history();
  expect(saved.history.length).toBeGreaterThan(0);
  const pause=await request.patch(path,{headers,data:{revision:current.revision,status:'paused'}});
  expect(pause.status()).toBe(200);
  expect((await (await book(german)).json()).book).toMatchObject({speakingAvailable:false,speakingNotebook:true});
  expect((await topic(german)).status()).toBe(404);
  expect(await history()).toEqual(saved);
  const after=(await pause.json()).subject;
  expect((await request.patch(path,{headers,data:{revision:after.revision,status:'active'}})).status()).toBe(200);
});

test('chụp mockup duyệt nguyên bản ở cùng viewport, offline',async ({page},testInfo)=>{
  test.skip(!process.env.LH007_REFERENCE_HTML, 'Optional local reference capture requires the approved mockup.');
  const source=pathToFileURL(process.env.LH007_REFERENCE_HTML).href;
  await page.route(/^https?:/,route=>route.abort());
  await page.goto(source);
  const screens=[
    ['desk','Bàn học'],['shelf','Tủ sách'],['setup','Tạo sổ học'],['card','Tim mạch'],
    ['de','Tiếng Đức'],['zh','Tiếng Trung'],['lesson-write','Nhắn xác nhận lịch hẹn'],
    ['topics','Gọi Bột'],['call','Bột'],['result','Sau cuộc gọi'],
  ];
  for (const [screen,title] of screens) {
    if (screen==='call') await page.locator('#start').click();
    else if (screen==='result') await page.locator('#hangup').click();
    else await page.evaluate(screen=>{location.hash=screen;},screen);
    await expect(page.getByRole('heading',{name:title,level:1,exact:true})).toBeVisible();
    await page.evaluate(()=>Promise.all([...document.images].map(img=>img.decode())));
    await page.screenshot({path:testInfo.outputPath('reference-'+screen+'.png'),animations:'disabled'});
  }
});

test('Xin bài uses the skill plan only in the classified language notebook',async ({page,context})=>{
  await page.route(/https?:\/\//,route=>new URL(route.request().url()).hostname==='127.0.0.1' ? route.continue() : route.abort());
  await page.goto('/');
  const site=new URL(page.url()).origin;
  const path='/api/subjects/'+german+'/skill-plan';
  expect((await context.request.get(path)).status()).toBe(401);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await page.getByRole('link',{name:'Xem sổ Deutsch'}).click();
  const cta=page.getByRole('button',{name:'Xin bài',exact:true});
  await expect(cta).toBeVisible();
  expect((await context.request.post(path,{headers:{origin:'https://synthetic.example.test'}})).status()).toBe(403);
  const posted=page.waitForResponse(response=>response.url().endsWith(path) && response.request().method()==='POST');
  await cta.click();
  const response=await posted;
  expect(response.status()).toBe(200);
  const {plan}=await response.json();
  expect(plan.status).toBe('queued');
  expect(plan.skills).toEqual([]);
  await expect(page.getByText('Đang soạn bài…',{exact:true})).toBeVisible();
  const replay=await context.request.post(path,{headers:{origin:site}});
  expect((await replay.json()).plan.id).toBe(plan.id);
  expect((await context.request.get('/api/subjects/'+echGerman+'/skill-plan')).status()).toBe(404);
  await page.locator('.lh-editorial-back').click();
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('link',{name:'Tủ sách'}).click();
  await page.getByRole('link',{name:'Mở sổ Tim mạch thử'}).click();
  await expect(page.getByRole('heading',{name:'Tim mạch thử',exact:true})).toBeVisible();
  await expect(page.getByRole('list',{name:'Bốn kỹ năng'})).toHaveCount(0);
  await expect(page.getByText('Chưa đến lượt giao bài chính mới.',{exact:true})).toBeVisible();
  expect((await context.request.get('/api/subjects/'+knowledge+'/daily-plan')).status()).toBe(200);
  expect((await context.request.post('/api/subjects/'+knowledge+'/skill-plan',{headers:{origin:site}})).status()).toBe(404);
});
