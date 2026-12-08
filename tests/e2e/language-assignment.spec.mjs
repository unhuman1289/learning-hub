import {expect,test} from '@playwright/test';

const subject='sub_88888888888888888888';
const speaking='la_99999999999999999999';
const reader='les_88888888888888888888';

test('one notebook opens saved Read and suspended Speak with no mic, and restores the originating task',async ({page,context,browser,browserName})=>{
  await page.setViewportSize(browserName === 'webkit' ? {width:390,height:844} : {width:1280,height:800});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('/api/ambient', route => route.fulfill({ status: 503, body: '' }));
  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      throw new Error('Unexpected microphone request');
    }}});
  });
  const reads=[];
  page.on('request',request=>{if(request.url().includes('/api/subjects/')) reads.push(request.url());});
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  const desk=page.getByRole('region',{name:'Bài tiếp theo'});
  const card=desk.getByRole('listitem').filter({hasText:'Sổ Đức thử'});
  await expect(card.first()).toContainText('2 chưa làm');
  await expect(card.first().getByRole('status')).toHaveText('Chờ soạn thêm');
  await expect(card.first().locator('a[href^="/?bai2="], a[href^="/?noi="]')).toHaveCount(1);
  const response=await context.request.get('/api/today');
  expect(response.ok()).toBe(true);
  const summary=await response.json();
  expect(summary.items.filter(item=>item.subjectId===subject).map(item=>item.id).sort()).toEqual([speaking,reader]);
  expect(summary.items.find(item=>item.id===speaking)).toMatchObject({speakingSuspended:true});

  await card.first().getByRole('link',{name:'Xem sổ Sổ Đức thử'}).click();
  await expect(page).toHaveURL(new RegExp('sach='+subject));
  const parents=page.locator('.lh-folio > details');
  await expect(parents.locator(':scope > summary')).toHaveText(['Bài học','Bài cũ']);
  await expect(parents.nth(0)).toHaveAttribute('open','');
  await expect(parents.nth(1)).not.toHaveAttribute('open','');
  await expect(page.locator('.lh-glass-dock')).toHaveCount(0);
  const lanes=page.getByRole('list',{name:'Bốn kỹ năng'});
  await expect(lanes.getByText('Chưa có âm thanh')).toBeVisible();
  await expect(page.getByText('Tuần này · 0/2 bài đã xong')).toBeVisible();
  expect(reads.filter(url=>url.includes('view=completed')||url.includes('view=overview'))).toEqual([]);
  await expect(page.getByText('Đã giao: Đọc.',{exact:true})).toBeVisible();
  await expect(parents.first().locator('details')).toHaveCount(0);
  const footer=await page.getByLabel('Xin bài và tự chọn').boundingBox();
  expect(footer.y+footer.height).toBeLessThanOrEqual(page.viewportSize().height);
  await expect(page.getByRole('button',{name:'Tự chọn',exact:true})).toBeVisible();
  const audioPlan=await context.request.get('/api/subjects/'+subject+'?view=book');
  expect(audioPlan.ok()).toBe(true);
  expect(await audioPlan.text()).not.toContain('PRIVATE_PLAN_FIXTURE');
  expect(reads.filter(url=>url.includes('view=book')).length).toBeLessThanOrEqual(2);
  const speakingLink=page.getByRole('link',{name:'Cuộc gọi đang tạm tắt · Đổi giờ hẹn'});
  await expect(speakingLink).toBeVisible();
  await expect(page.getByRole('link',{name:'Mở bài · Đọc thông báo thư viện'})).toHaveCount(1);
  await expect(page.getByRole('navigation',{name:'Trang trong sổ'})).toHaveCount(0);
  await speakingLink.focus();
  await speakingLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('noi='+speaking));
  await expect(page.getByRole('heading',{name:'Đổi giờ hẹn'})).toBeFocused();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  await page.getByText('Vai trò và mục tiêu',{exact:true}).click();
  await expect(page.getByText('Nêu yêu cầu và xác nhận giờ hẹn')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('link',{name:'Về sổ'}).click();
  await expect(speakingLink).toBeFocused();
  const artifact=await context.request.get('/api/speaking/'+speaking);
  expect(artifact.ok()).toBe(true);
  const briefing=await artifact.json();
  expect(briefing).toMatchObject({id:speaking,callAvailable:false,completedAt:null});
  expect(briefing.scenario).not.toHaveProperty('criteria');
  const readerLink=page.getByRole('link',{name:'Mở bài · Đọc thông báo thư viện'});
  await readerLink.focus();
  await readerLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('bai2='+reader));
  await expect(page.getByRole('heading',{name:'Đọc thông báo thư viện'})).toBeVisible();
  await page.getByRole('link',{name:'Đóng sổ'}).click();
  await expect(readerLink).toBeFocused();
  await page.setViewportSize(browserName === 'webkit' ? {width:768,height:1024} : {width:1280,height:800});
  await expect(speakingLink).toBeVisible();
  await expect(readerLink).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await parents.nth(1).locator('summary').first().click();
  const month=page.locator('summary').filter({hasText:'Tháng 12/2025'});
  await month.click();
  const archived=page.getByRole('link',{name:'Viết email đã xong'});
  await expect(archived).toBeVisible();
  const archiveBody=await context.request.get('/api/subjects/'+subject+'/lessons?view=completed');
  expect(archiveBody.ok()).toBe(true);
  const archiveText=await archiveBody.text();
  expect(archiveText).not.toContain('PRIVATE_HISTORY_FIXTURE');
  const firstPage=JSON.parse(archiveText);
  expect(firstPage.lessons[0].id).toBe('les_88888888888888888889');
  expect(firstPage.lessons).toHaveLength(50);
  expect(firstPage.nextOffset).toBe(50);
  await page.getByRole('button',{name:'Xem bài cũ hơn'}).click();
  await expect.poll(()=>reads.some(url=>url.includes('view=completed')&&url.includes('offset=50'))).toBe(true);
  await archived.focus();
  const originScroll=await page.evaluate(()=>scrollY);
  await archived.press('Enter');
  await expect(page).toHaveURL(/bai2=les_88888888888888888889/);
  await expect(page.getByRole('heading',{name:'Tổng kết bài'})).toBeVisible();
  await page.goBack();
  await expect(archived).toBeFocused();
  await expect.poll(()=>page.evaluate(()=>scrollY)).toBe(originScroll);
  await month.click();
  await expect(archived).toBeHidden();
  await page.goto('/?trang=tu-sach');
  await page.getByRole('link',{name:'Mở sổ Đọc về hệ thống'}).click();
  await expect(parents.locator(':scope > summary')).toHaveText(['Bài học','Bài cũ']);
  await expect(lanes).toHaveCount(0);
  await page.getByRole('link',{name:'Tủ sách',exact:true}).click();
  await expect(page).toHaveURL(/trang=tu-sach/);
  await page.goForward();
  await expect(page.getByRole('heading',{name:'Đọc về hệ thống'})).toBeVisible();
  await expect(page.getByRole('link',{name:'Tủ sách',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);

  const other=await browser.newContext({baseURL:new URL(page.url()).origin});
  try {
    await other.route('**/api/ambient', route => route.fulfill({ status:503, body:'' }));
    const child=await other.newPage();
    await child.goto('/');
    await child.getByRole('button',{name:'Ếch thử'}).tap();
    await expect(child.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
    expect((await other.request.get('/api/speaking/'+speaking)).status()).toBe(404);
    expect((await other.request.get('/api/speaking/'+speaking+'?learner=demo-adult')).status()).toBe(404);
  } finally { await other.close(); }
});

for (const [initialDay,initialCutoff,followingDay,followingCutoff] of [
  ['2026-10-25','2026-10-25T23:00:00Z','2026-10-26','2026-10-26T23:00:00Z'],
  ['2027-03-28','2027-03-28T22:00:00Z','2027-03-29','2027-03-29T22:00:00Z'],
]) test('pending plans poll the scoped receipt and refresh once around '+initialDay,async ({page})=>{
  await page.route('/api/ambient', route=>route.fulfill({status:503,body:''}));
  const bookUrl='/api/subjects/'+subject+'?view=book';
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  const link=page.getByRole('link',{name:'Xem sổ Sổ Đức thử'});
  await expect(link).toBeVisible();
  const response=await page.request.get(bookUrl);
  expect(response.ok()).toBe(true);
  const book=await response.json();

  let books=0, polls=0;
  let day=initialDay, cutoff=initialCutoff;
  let plan={id:'fixture-pending',status:'queued',learningDay:day,skills:[],blocked:[],unavailableIds:[]};
  await page.route(bookUrl, async route=>{
    books++;
    await route.fulfill({json:{...book,languagePlan:plan,learningDay:day,nextCutoff:cutoff}});
  });
  await page.route('/api/subjects/'+subject+'/skill-plan', async route=>{
    polls++;
    await route.fulfill({json:{plan,learningDay:day,nextCutoff:cutoff}});
  });
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.clock.install({time:new Date(Date.parse(cutoff)-30_000)});
  await link.click();
  await expect(page.getByText('Đang soạn bài…',{exact:true})).toBeVisible();
  expect(books).toBe(1);
  await page.clock.runFor(5250);
  await expect.poll(()=>polls).toBe(1);
  expect(books).toBe(1);
  plan={...plan,status:'succeeded',skills:['read']};
  await page.clock.runFor(8_000);
  await expect(page.getByText('Đã giao: Đọc.',{exact:true})).toBeVisible();
  await expect.poll(()=>books).toBe(2);

  day=followingDay;
  cutoff=followingCutoff;
  plan=null;
  await page.clock.runFor(19_000);
  await expect(page.getByRole('button',{name:'Xin bài',exact:true})).toBeVisible();
  expect(polls).toBe(2);
});

test('the folio fits six viewport sizes with a quiet, keyboard-accessible progress dialog',async ({page,browserName},info)=>{
  await page.route('/api/ambient', route=>route.fulfill({status:503,body:''}));
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  const link=page.getByRole('link',{name:'Xem sổ Sổ Đức thử'});
  await expect(link).toBeVisible();
  const today=await page.request.get('/api/today');
  const todayText=await today.text();
  const payload=JSON.parse(todayText);
  const extra=new Set(['goal','level','curriculum','instructions','openingBrief','limits','progressSummary','progressUpdatedAt','roadmap','framework','createdAt','updatedAt']);
  const projected={...payload,subjects:payload.subjects.map(subject=>Object.fromEntries(Object.entries(subject).filter(([key])=>!extra.has(key))))};
  const upperBound=Buffer.byteLength(todayText)-Buffer.byteLength(JSON.stringify(projected));
  console.log(JSON.stringify({profile:'demo-adult',todayBytes:Buffer.byteLength(todayText),deskProjectionUpperBound:upperBound}));
  await link.click();
  const folio=page.locator('.lh-folio');
  await expect(folio).toBeVisible();
  const book=await page.request.get('/api/subjects/'+subject+'?view=book');
  const bookText=await book.text();
  expect(JSON.parse(bookText)).not.toHaveProperty('history');
  console.log(JSON.stringify({profile:'demo-adult',folioBytes:Buffer.byteLength(bookText),serverTiming:book.headers()['server-timing']}));
  for (const [width,height] of [[360,640],[390,844],[844,390],[768,1024],[1024,768],[1280,800]]) {
    await page.setViewportSize({width,height});
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    const summary=folio.locator(':scope > details > summary');
    expect((await summary.first().boundingBox()).height).toBeGreaterThanOrEqual(44);
    if (process.env.FOLIO_PROOF) await page.screenshot({path:process.env.FOLIO_PROOF+'/'+browserName+'-'+width+'x'+height+'.png'});
  }
  const path=page.getByRole('link',{name:'Đường học'});
  await path.focus();
  await path.press('Enter');
  const dialog=page.getByRole('dialog',{name:'Đường học'});
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/trang=tien-do/);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(path).toBeFocused();
  await info.attach('folio-server-timing',{body:book.headers()['server-timing']??'',contentType:'text/plain'});
});
