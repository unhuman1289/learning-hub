import { deskReady, openBook, openShelf, lessonWork } from './room.mjs';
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

async function openDemoRoom(page, testInfo) {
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
      throw new Error('Unexpected microphone request');
    }}});
  });
  const saveShot=async name=>page.screenshot({path:testInfo.outputPath(name+'.png'),animations:'disabled'});
  const main=page.getByRole('main');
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
  await deskReady(page);
  return { main, navigation, dock, fit, saveShot, uncovered };
}

test('Bàn học có ba biểu đồ và Tủ sách mở đúng sổ trên WebKit hẹp và desktop', async ({page}, testInfo) => {
  const { main, navigation, dock, fit, saveShot } = await openDemoRoom(page, testInfo);
  await expect(main.getByRole('heading',{name:'Bàn học',exact:true})).toBeVisible();
  await expect(main.locator('.lh-desk-tile')).toHaveCount(3);
  await expect(main).not.toContainText('Học tiếp');
  for (const title of ['Tiến độ học','Nhịp học tuần này','Cần ôn thêm'])
    await expect(main.getByRole('heading',{name:title,exact:true})).toBeVisible();
  await expect(main.getByRole('link')).toHaveCount(0);
  await expect(main.getByRole('button',{name:'Sổ mới',exact:true})).toHaveCount(0);
  await fit();
  await expect(dock).toBeVisible();
  await expect(dock).toHaveCSS('position','fixed');
  await expect(dock.getByRole('link')).toHaveCount(2);
  await expect(dock.getByRole('link',{name:'Bàn học'})).toHaveAttribute('aria-current','page');
  for (const button of await dock.getByRole('link').all()) expect((await button.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await page.locator('.lh-scene').scrollIntoViewIfNeeded();
  await expect(page.locator('.lh-scene svg > *').first()).toBeAttached();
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
  await expect(main.getByRole('heading',{name:'Tủ sách',exact:true})).toBeVisible();
  await expect(dock.getByRole('link',{name:'Tủ sách'})).toHaveAttribute('aria-current','page');
  await expect(main.getByRole('listitem').filter({has:page.getByRole('link',{name:'Mở sổ AI & Lập trình'})})).toContainText('Tạm dừng');
  await expect(main.locator('a[href="/?sach='+chinese+'"]')).toBeVisible();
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
  await deskReady(page);
  await expect(main.getByRole('link')).toHaveCount(0);
});

test('sổ cũ mở đúng tình huống khi cuộc gọi tắt và giữ đường về từ reader', async ({page}, testInfo) => {
  const { main, dock, fit, saveShot, uncovered } = await openDemoRoom(page, testInfo);
  for (const [subject,title,language] of [[german,'Deutsch','Tiếng Đức'],[chinese,'汉语','Tiếng Trung']]) {
    await openShelf(page);
    const row=main.getByRole('link',{name:'Mở sổ '+title,exact:true});
    await row.click();
    await expect(page).toHaveURL(new RegExp('sach='+subject));
    await expect(page.getByRole('list',{name:'Bốn kỹ năng'})).toHaveCount(0);
    await expect(page.getByRole('link',{name:'Luyện nói với Bột',exact:true})).toHaveCount(0);
    await fit();
    await saveShot(subject===german ? "02d-so-duc" : "02e-so-trung");
    await page.goto('/?luyenNoi='+subject);
    await expect(page.getByRole('heading',{name:'Đổi giờ hẹn ở thư viện',exact:true})).toBeFocused();
    await expect(page.getByText(language+' · Nhập vai với Bột · 5 phút')).toBeVisible();
    await expect(dock).toHaveCount(0);
    await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
    expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
    await saveShot(subject===german?'03-goi-bot-duc':'04-goi-bot-trung');
    await page.getByRole('link',{name:'Về sổ'}).click();
    await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
    await expect(page.getByRole('heading',{name:'Đường học',exact:true})).toHaveCount(0);
    await page.locator('.lh-editorial-back').click();
    await openShelf(page);
    await expect(row).toBeVisible();
  }

  await openShelf(page);
  await main.locator('a[href="/?sach='+taskBook+'"]').click();
  const work=lessonWork(page);
  const other=work.locator('summary').filter({hasText:/^Bài khác trong sổ$/});
  await expect(other).toBeVisible();
  const assigned=work.locator('a[href="/?noi='+assignment+'"]');
  await expect(assigned).not.toBeVisible();
  await other.press('Enter');
  await expect(assigned).toBeVisible();
  await assigned.press('Enter');
  await expect(page).toHaveURL(new RegExp('noi='+assignment));
  await expect(page.getByRole('heading',{name:'Đổi giờ hẹn ở thư viện',exact:true})).toBeFocused();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  await page.getByRole('link',{name:'Về sổ'}).click();
  await expect(assigned).toBeFocused();
  const reading=lessonWork(page).locator('a[href="/?bai2='+reader+'"]');
  await expect(page.getByText('Tuần này · 0/2 bài đã xong',{exact:true})).toBeVisible();
  await saveShot('02f-bai-doc-noi-doc-lap');
  await reading.press('Enter');
  await expect(page).toHaveURL(new RegExp('bai2='+reader));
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


test('quay lại Tủ sách trả tiêu điểm về nút thao tác', async ({page}) => {
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await openShelf(page);
  const main=page.getByRole('main');
  for (const [label, address] of [['Mục lục', 'muc-luc'], ['Tiến độ', 'tien-do']]) {
    const menu=main.getByLabel('Thao tác với sổ Deutsch');
    expect((await menu.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await menu.press('Enter');
    await menu.locator('..').getByRole('link',{name:label,exact:true}).press('Enter');
    await expect(page).toHaveURL(new RegExp('trang='+address));
    await page.goBack();
    await expect(menu).toBeFocused();
  }
});

test('API giữ đề bài đúng hồ sơ và chặn bắt đầu cuộc gọi khi pilot tắt',async ({request,baseURL})=>{
  const headers={Origin:baseURL};
  const select=async id=>expect((await request.post('/api/profiles',{headers,data:{action:'select',id}})).status()).toBe(200);
  const topic=subject=>request.get('/api/speaking/topic?subject='+subject);
  const book=subject=>request.get('/api/subjects/'+subject+'?view=book');
  const start=subjectId=>request.post('/api/speaking/calls',{headers,data:{subjectId,assignmentId:null,consentVersion:2,
    requestId:crypto.randomUUID(),offer:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'}});
  const callOff=async subject=>{
    const response=await start(subject);
    expect(response.status()).toBe(503);
    expect(await response.json()).toMatchObject({error:'Cuộc gọi đang tạm tắt.'});
  };
  await select('demo-ech');
  expect((await (await book(echGerman)).json()).book).toMatchObject({speakingAvailable:false,speakingNotebook:true});
  expect(await (await topic(echGerman)).json()).toMatchObject({scenario:{locale:'de-DE'},callAvailable:false});
  await callOff(echGerman);
  expect((await topic(german)).status()).toBe(404);
  expect((await book(chinese)).ok()).toBe(false);
  await select('demo-adult');
  for (const subject of [ambiguous,knowledge,paused]) {
    expect((await topic(subject)).status()).toBe(404);
    expect((await (await book(subject)).json()).book.speakingNotebook).toBe(false);
  }
  const today=await (await request.get('/api/today')).json();
  expect(today.assignmentSummaries.find(row=>row.subjectId===knowledge)).toMatchObject({weekAssigned:1,weekCompleted:1});
  expect(today.items.some(item=>item.speakingId===assignment)).toBe(true);
  for (const [subject,locale] of [[german,'de-DE'],[chinese,'zh-CN']]) {
    expect((await (await book(subject)).json()).book).toMatchObject({speakingAvailable:false,speakingNotebook:true});
    const briefing=await topic(subject);
    expect(briefing.status()).toBe(200);
    expect(await briefing.json()).toMatchObject({subjectId:subject,scenario:{locale},callAvailable:false});
    const preflight=await request.get('/api/speaking/topic?subject='+subject+'&preflight=1');
    expect(await preflight.json()).toMatchObject({callAvailable:false,callBlocked:{reason:'off'}});
    await callOff(subject);
    const history=await request.get('/api/speaking/calls?subject='+subject);
    expect(await history.json()).toEqual({history:[]});
  }
  const path='/api/subjects/'+german;
  const current=(await (await book(german)).json()).subject;
  const history=async()=>await (await request.get('/api/speaking/calls?subject='+german)).json();
  const saved=await history();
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
  await openBook(page, 'Deutsch');
  const cta=page.getByRole('button',{name:/^Xin bài( hôm nay)?$/});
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
