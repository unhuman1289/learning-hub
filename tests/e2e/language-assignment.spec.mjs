import { deskReady, openBook, openShelf } from './room.mjs';
import {expect,test} from '@playwright/test';
import {createRequire} from 'node:module';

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
  page.on('request',request=>{if(/\/api\/(subjects\/|history)/.test(request.url())) reads.push(request.url());});
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await deskReady(page);
  await expect(page.getByRole('main').getByRole('link')).toHaveCount(0);
  const response=await context.request.get('/api/today');
  expect(response.ok()).toBe(true);
  const summary=await response.json();
  expect(summary.items.filter(item=>item.subjectId===subject).map(item=>item.id).sort()).toEqual([speaking,reader]);
  expect(summary.items.find(item=>item.id===speaking)).toMatchObject({speakingSuspended:true});

  expect(summary.assignmentSummaries.find(row => row.subjectId === subject)).toMatchObject({ notStarted: 2 });
  expect(summary.preparing).toContainEqual({ subjectId: subject, title: 'Sổ Đức thử', writing: false });
  await openBook(page, 'Sổ Đức thử');
  await expect(page).toHaveURL(new RegExp('sach='+subject));
  const parents=page.locator('.lh-folio > details');
  const tabs=page.getByRole('navigation',{name:'Trang trong sổ'});
  await expect(tabs.getByRole('link')).toHaveText(['Bài học','Giáo án']);
  const archivePanel=parents.filter({has:page.locator('summary').filter({hasText:/^Bài cũ$/})});
  await expect(archivePanel).not.toHaveAttribute('open','');
  await expect(page.locator('.lh-glass-dock')).toHaveCount(0);
  const lanes=page.getByRole('list',{name:'Bốn kỹ năng'});
  await expect(lanes).toHaveCount(0);
  await expect(page.getByText('Chưa có âm thanh')).toHaveCount(0);
  await expect(page.getByText('Tuần này · 0/2 bài đã xong')).toBeVisible();
  expect(reads.filter(url=>url.includes('view=completed')||url.includes('view=overview'))).toEqual([]);
  await expect(page.getByText('Hôm nay đã có bài.',{exact:true})).toBeVisible();
  await page.locator('summary').filter({hasText:/^Luyện thêm$/}).click();
  await expect(page.getByRole('button',{name:'Xin bài mới',exact:true})).toBeVisible();
  await page.locator('summary').filter({hasText:/^Bài khác trong sổ$/}).click();
  const audioPlan=await context.request.get('/api/subjects/'+subject+'?view=book');
  expect(audioPlan.ok()).toBe(true);
  expect(await audioPlan.text()).not.toContain('PRIVATE_PLAN_FIXTURE');
  expect(reads.filter(url=>url.includes('view=book')).length).toBeLessThanOrEqual(2);
  const speakingLink=page.getByRole('link',{name:'Cuộc gọi đang tạm tắt · Đổi giờ hẹn'});
  await expect(speakingLink).toBeVisible();
  await expect(page.getByRole('link',{name:'Bắt đầu · Đọc thông báo thư viện'})).toHaveCount(1);
  await expect(tabs.getByRole('link',{name:'Bài học'})).toHaveAttribute('aria-current','page');
  await speakingLink.focus();
  await speakingLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('noi='+speaking));
  await expect(page.getByRole('heading',{name:'Đổi giờ hẹn'})).toBeFocused();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  // Role and goal are shown directly (no fold) under the situation.
  await expect(page.getByRole('heading',{name:'Mục tiêu'})).toBeVisible();
  await expect(page.getByText('Nêu yêu cầu và xác nhận giờ hẹn')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('link',{name:'Về sổ'}).click();
  await expect(speakingLink).toBeFocused();
  const artifact=await context.request.get('/api/speaking/'+speaking);
  expect(artifact.ok()).toBe(true);
  const briefing=await artifact.json();
  expect(briefing).toMatchObject({id:speaking,callAvailable:false,completedAt:null});
  expect(briefing.scenario).not.toHaveProperty('criteria');
  const readerLink=page.getByRole('link',{name:'Bắt đầu · Đọc thông báo thư viện'});
  await readerLink.focus();
  await readerLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('bai2='+reader));
  await expect(page.locator('.lesson-flow')).toBeVisible();
  const backToBook=page.getByRole('link',{name:'Về sổ',exact:true});
  await expect(backToBook).toHaveAttribute('href','/?sach='+subject);
  await backToBook.click();
  await expect(page).toHaveURL(url=>url.searchParams.get('sach')===subject);
  await expect(readerLink).toBeFocused();
  await page.setViewportSize(browserName === 'webkit' ? {width:768,height:1024} : {width:1280,height:800});
  await expect(speakingLink).toBeVisible();
  await expect(readerLink).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await archivePanel.locator('summary').first().click();
  expect(reads.filter(url=>url.includes('/api/history'))).toEqual([]);
  const answers=page.getByRole('button',{name:'Lịch sử làm bài',exact:true});
  await expect(answers).toHaveCount(0);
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
  const archiveSummary=page.getByRole('region',{name:'Tổng kết bài',exact:true});
  await expect(archiveSummary.getByRole('heading',{name:'Kết quả bài làm',exact:true})).toBeVisible();
  await expect(archiveSummary.getByRole('button',{name:/^Câu 1 .* ĐÚNG · Nhận xét lưu trữ thử$/})).toBeVisible();
  await page.goBack();
  await expect(archived).toBeFocused();
  await expect.poll(()=>page.evaluate(()=>scrollY)).toBe(originScroll);
  await month.click();
  await expect(archived).toBeHidden();
  await page.goto('/?trang=tu-sach');
  await page.getByRole('link',{name:'Mở sổ Đọc về hệ thống'}).click();
  await expect(tabs.getByRole('link')).toHaveText(['Bài học','Giáo án']);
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
    await deskReady(child);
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
  await openShelf(page);
  const link=page.getByRole('link',{name:'Mở sổ Sổ Đức thử'});
  await expect(link).toBeVisible();
  const response=await page.request.get(bookUrl);
  expect(response.ok()).toBe(true);
  const book=await response.json();

  let books=0, polls=0;
  let day=initialDay, cutoff=initialCutoff;
  let plan={id:'fixture-pending',status:'queued',learningDay:day,skills:[],blocked:[],unavailableIds:[]};
  await page.route(bookUrl, async route=>{
    books++;
    await route.fulfill({headers:{'X-LH-Profile':'demo-adult'},json:{...book,languagePlan:plan,learningDay:day,nextCutoff:cutoff}});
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
  await expect(page.getByText('Hôm nay đã có bài.',{exact:true})).toBeVisible();
  await expect.poll(()=>books).toBe(2);

  day=followingDay;
  cutoff=followingCutoff;
  plan=null;
  await page.clock.runFor(19_000);
  await expect(page.getByRole('button',{name:'Xin bài',exact:true})).toBeVisible();
  expect(polls).toBe(2);
});

test('a legacy Deutsch notebook keeps its speaking locale and uses the ordinary list',async ({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({json:{}}));
  await page.goto('/');
  await page.getByRole('button',{name:'Ếch thử'}).tap();
  await deskReady(page);
  const id='sub_dddddddddddddddddddd';
  await page.goto('/?sach='+id);
  await expect(page.getByRole('heading',{name:'Deutsch',exact:true})).toBeVisible();
  await expect(page.locator('[data-notebook-primary]')).toBeVisible();
  await expect(page.getByRole('list',{name:'Bốn kỹ năng'})).toHaveCount(0);
  const book=await (await page.request.get('/api/subjects/'+id+'?view=book')).json();
  expect(book.subject.learningPurpose).toBeNull();
  expect(book.book.speakingNotebook).toBe(true);
  expect(book.languagePlan).toBeNull();
});

test('slow pending plans recheck on return or online and refresh the book once when settled',async ({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({json:{}}));
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await openShelf(page);
  const link=page.getByRole('link',{name:'Mở sổ Sổ Đức thử'});
  await expect(link).toBeVisible();
  const bookUrl='/api/subjects/'+subject+'?view=book';
  const live=await (await page.request.get(bookUrl)).json();
  const learningDay='2027-03-28',nextCutoff='2027-03-28T22:00:00Z';
  let books=0,polls=0;
  let plan={id:'fixture-slow',status:'queued',learningDay,skills:[],blocked:[],unavailableIds:[]};
  let authorize;
  const gate=new Promise(resolve=>{authorize=resolve;});
  await page.route(bookUrl,async route=>{
    books++;
    expect(route.request().headers()['x-lh-profile']).toBe('demo-adult');
    if (books===2) await gate;
    // On return the app must reauthorize the notebook before polling.
    // The second return gets a still-pending book, then a completed status.
    const bookPlan=books===3 ? {...plan,status:'queued',skills:[]} : plan;
    return route.fulfill({headers:{'X-LH-Profile':'demo-adult'},json:{...live,languagePlan:bookPlan,learningDay,nextCutoff}});
  });
  await page.route('/api/subjects/'+subject+'/skill-plan',route=>{
    polls++;
    return route.fulfill({json:{plan,learningDay,nextCutoff}});
  });
  await page.clock.install({time:new Date(Date.parse(nextCutoff)-3600_000)});
  await link.click();
  await expect(page.getByText('Đang soạn bài…',{exact:true})).toBeVisible();
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(601_000);
  expect([books,polls]).toEqual([1,0]);
  await page.evaluate(()=>{
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    dispatchEvent(new Event('focus'));
    dispatchEvent(new Event('online'));
  });
  // A slow receipt must not keep the previous notebook visible or let a poll
  // race the check of the signed-in profile.
  await expect.poll(()=>books).toBe(2);
  await expect(page.getByRole('heading',{name:'Sổ Đức thử',exact:true})).toHaveCount(0);
  await page.clock.fastForward(10_000);
  expect(polls).toBe(0);
  authorize();
  await expect(page.getByText('Đang soạn lâu hơn thường lệ.',{exact:true})).toBeVisible();
  await expect.poll(()=>[books,polls]).toEqual([2,1]);
  await page.clock.fastForward(30_000);
  expect([books,polls]).toEqual([2,1]);
  plan={...plan,status:'succeeded',skills:['read']};
  await page.evaluate(()=>dispatchEvent(new Event('online')));
  await expect(page.getByText('Hôm nay đã có bài.',{exact:true})).toBeVisible();
  await expect.poll(()=>[books,polls]).toEqual([4,2]);
  await page.clock.fastForward(30_000);
  expect([books,polls]).toEqual([4,2]);
  // A new plan must not inherit the waiting time from the previous receipt.
  plan={...plan,id:'fixture-replacement',status:'queued',skills:[]};
  await page.evaluate(()=>dispatchEvent(new Event('online')));
  await expect(page.getByText('Đang soạn bài…',{exact:true})).toBeVisible();
  expect([books,polls]).toEqual([5,2]);
  await page.route(bookUrl,route=>route.fulfill({status:403,json:{}}));
  await page.evaluate(()=>dispatchEvent(new Event('online')));
  await expect(page.getByRole('heading',{name:'Sổ Đức thử',exact:true})).toHaveCount(0);
  await expect(page.getByText('Đang soạn bài…',{exact:true})).toHaveCount(0);
  await page.clock.fastForward(30_000);
  expect(polls).toBe(2);
});

test('the folio fits six viewport sizes with a keyboard-accessible progress page',async ({page,browserName},info)=>{
  await page.route('/api/ambient', route=>route.fulfill({status:503,body:''}));
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await openShelf(page);
  const link=page.getByRole('link',{name:'Mở sổ Sổ Đức thử'});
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
  if (process.env.FOLIO_AXE) await page.addScriptTag({path:createRequire(import.meta.url).resolve('axe-core/axe.min.js')});
  const scanAxe=async (selector,view)=>{
    if (!process.env.FOLIO_AXE) return;
    const scan=await page.evaluate(async selector=>(await window.axe.run({include:[selector]})).violations
      .map(({id,impact,nodes})=>({id,impact,targets:nodes.map(node=>node.target)})),selector);
    console.log(JSON.stringify({profile:'demo-adult',browser:browserName,view,axe:scan}));
    await info.attach('axe-'+view,{body:JSON.stringify(scan,null,2),contentType:'application/json'});
  };
  for (const [width,height] of [[360,640],[390,844],[844,390],[768,1024],[1024,768],[1280,800]]) {
    await page.setViewportSize({width,height});
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
    const summary=folio.locator(':scope > details > summary');
    expect((await summary.first().boundingBox()).height).toBeGreaterThanOrEqual(44);
    if (process.env.FOLIO_PROOF) await page.screenshot({path:process.env.FOLIO_PROOF+'/'+browserName+'-'+width+'x'+height+'.png'});
    if (width===390 || width===1280) await scanAxe('.lh-notebook-page','folio-'+width);
  }
  const path=page.getByRole('link',{name:'Giáo án'});
  await path.focus();
  await path.press('Enter');
  const roadmap=page.getByRole('region',{name:'Giáo án'});
  await expect(roadmap).toBeVisible();
  await expect(page).toHaveURL(/trang=tien-do/);
  await scanAxe('.lh-folio','roadmap');
  await expect(path).toHaveAttribute('aria-current','page');
  const lessons=page.getByRole('link',{name:'Bài học',exact:true});
  await lessons.press('Enter');
  await expect(roadmap).toHaveCount(0);
  await expect(lessons).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{level:1,name:'Sổ Đức thử',exact:true})).toBeFocused();
  await info.attach('folio-server-timing',{body:book.headers()['server-timing']??'',contentType:'text/plain'});
});
