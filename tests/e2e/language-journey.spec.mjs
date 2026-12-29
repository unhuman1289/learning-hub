import { deskReady, openBook } from './room.mjs';
import { test,expect } from '@playwright/test';
import { journeyBook,journeyId,readId,scenario,writeId } from '../fixtures/language-journey.mjs';
import { openLessonSummary } from './lesson-summary.mjs';

const api = '/api/journeys/' + journeyId;
const activePage = page => page.locator('.lesson-flow-window-page[data-active]');
const archive = page => page.locator('details').filter({has:page.locator('summary').filter({hasText:/^Bài cũ$/})});
const journeyLink = (page, label) => page.getByRole('region',{name:'Bài cần học'})
  .getByRole('link',{name:`${label} · ${scenario.title}`,exact:true});

async function signIn(page,name='Người học thử') {
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 9000 });
  await page.getByRole('button',{name}).click({ timeout: 9000 });
  await deskReady(page);
}

for (const action of ['none', 'tap', 'Enter']) {
  test(`scenario Back with prior profile focus and ${action} after Back`, async ({page}) => {
    await page.setViewportSize({width:390, height:420});
    await signIn(page);
    await openBook(page, 'Tiếng Đức mỗi ngày');
    await journeyLink(page, 'Mở tình huống').tap();
    const heading = page.getByRole('heading', {name:scenario.title, exact:true});
    const link = page.getByRole('link', {name:'Học tiếp', exact:true});
    const profile = page.getByRole('button', {name:'Đổi người', exact:true});
    const choice = page.getByRole('button', {name:'Chọn người học', exact:true});
    await expect(heading).toBeFocused();
    const savedY = await link.evaluate(async el => {
      await document.fonts.ready;
      el.scrollIntoView({block:'center', behavior:'instant'});
      return Math.round(scrollY);
    });
    expect(savedY).toBeGreaterThan(0);
    await link.tap();
    await expect(page).toHaveURL(url => url.searchParams.get('bai2') === readId);
    await expect(page.locator('.reader-return').first()).toBeVisible();
    await profile.tap();
    await expect(choice).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(choice).toHaveCount(0);
    await expect(profile).toBeFocused();

    // Hold only the return read so the same focused button can be used again.
    const release = Promise.withResolvers();
    await page.route(api, async route => { await release.promise; await route.continue(); });
    try {
      await page.goBack();
      await expect(page.getByText('Đang mở tình huống…')).toBeVisible();
      await expect(profile).toBeFocused();
      if (action === 'tap') await profile.tap();
      if (action === 'Enter') await page.keyboard.press('Enter');
      if (action !== 'none') await expect(choice).toBeVisible();
    } finally { release.resolve(); }
    await expect(link).toBeVisible();
    if (action === 'none') {
      await expect(heading).toBeFocused();
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(savedY);
    } else {
      await expect(choice).toBeVisible();
      await expect(profile).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(choice).toHaveCount(0);
      await expect(profile).toBeFocused();
      expect(await page.evaluate(() => Math.round(scrollY))).toBe(0);
    }
  });
}

test('opens a single scenario from the desk, saves work and resumes the next step',async ({page,context,browser,browserName},info)=>{
  page.setDefaultTimeout(9_000);
  await page.setViewportSize(browserName==='webkit' ? {width:390,height:844} : {width:360,height:640});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      throw new Error('Unexpected microphone request');
    }}});
  });
  const bookGets=[];
  page.on('request',req=>{
    if (req.method()==='GET' && /\/api\/subjects\//.test(req.url())) bookGets.push(req.url());
  });
  await signIn(page);
  await openBook(page, 'Tiếng Đức mỗi ngày');
  await expect(page.getByText('Tuần này · 0/1 bài đã xong')).toBeVisible();
  await expect(page.getByText('Hôm nay đã có bài.',{exact:true})).toBeVisible();
  const work = page.getByRole('region',{name:'Bài cần học'});
  await expect(work).toContainText(scenario.title);
  const openJourney = journeyLink(page,'Mở tình huống');
  await expect(openJourney).toHaveAttribute('href','/?tinhHuong='+journeyId);
  await expect(page.getByRole('list',{name:'Bốn kỹ năng'})).toHaveCount(0);
  await expect(page.locator('details').filter({has:page.locator('summary').filter({hasText:/^Luyện thêm$/})})).not.toHaveAttribute('open','');
  await expect(archive(page)).not.toHaveAttribute('open','');
  expect(bookGets.length).toBeLessThanOrEqual(2);
  expect((await (await page.request.get('/api/today')).json()).items.filter(item=>item.subjectId===journeyBook)
    .map(item=>item.id)).toEqual([journeyId]);
  await page.screenshot({path:info.outputPath('notebook.png')});

  await openJourney.press('Enter');
  await expect(page.getByRole('heading',{name:scenario.title})).toBeFocused();
  await expect(page.getByText('Bước 1/2')).toBeVisible();
  await page.getByRole('link',{name:'Học tiếp'}).tap();
  await expect(page).toHaveURL(new RegExp('bai2='+readId));
  await expect(activePage(page).getByText(/Diese Woche nur am Freitag/)).toBeVisible();
  await page.getByRole('button',{name:'Bắt đầu bài'}).tap();
  await activePage(page).getByText('Thứ Sáu',{exact:true}).tap();
  const readSummary = await openLessonSummary(page);
  await readSummary.getByRole('button',{name:/^Nộp bài(?: · còn \d+ câu trống)?$/}).tap();
  await expect(readSummary.getByText('ĐÚNG',{exact:true})).toBeVisible();
  await readSummary.getByRole('button',{name:'Xong bài',exact:true}).tap();
  await expect(readSummary.getByText('Giỏi lắm!',{exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Về tình huống'}).tap();
  await expect(page.getByText('Bước 2/2')).toBeVisible();
  await page.getByRole('link',{name:'Học tiếp'}).tap();
  await expect(page).toHaveURL(new RegExp('bai2='+writeId));
  await expect(activePage(page).getByText(/Kann ich meinen Termin/)).toBeVisible();
  await page.screenshot({path:info.outputPath('worked-example.png')});
  await page.getByRole('button',{name:'Bắt đầu bài'}).tap();
  const answer = activePage(page).locator('#answer-i1');
  await expect(answer).toBeEnabled();
  await context.setOffline(true);
  await answer.fill('Kann ich meinen Termin auf Freitag verschieben?');
  await expect(answer).toHaveValue('Kann ich meinen Termin auf Freitag verschieben?');
  await context.setOffline(false);
  await expect.poll(async()=>{
    const r=await page.request.get(api);
    return (await r.json()).steps[1].state;
  }).toBe('draft');

  await page.reload();
  await expect(answer).toHaveValue('Kann ich meinen Termin auf Freitag verschieben?');
  await page.screenshot({path:info.outputPath('write-draft.png')});

  const second=await browser.newContext({baseURL:new URL(page.url()).origin,serviceWorkers:'block'});
  try {
    const other=await second.newPage();
    await signIn(other);
    await openBook(other, 'Tiếng Đức mỗi ngày');
    await journeyLink(other,'Tiếp tục tình huống').click();
    await expect(other.getByText('Bước 2/2')).toBeVisible();
    await other.getByRole('link',{name:'Học tiếp'}).click();
    await expect(activePage(other).locator('#answer-i1')).toHaveValue('Kann ich meinen Termin auf Freitag verschieben?');
  } finally { await second.close(); }

  const writeSummary = await openLessonSummary(page);
  await writeSummary.getByRole('button',{name:/^Nộp bài(?: · còn \d+ câu trống)?$/}).tap();
  await expect.poll(async()=> (await (await page.request.get(api)).json()).steps[1].state).toBe('submitted');
  await page.getByRole('link',{name:'Về tình huống'}).tap();
  await expect(page.getByText('Đã nộp · đang chờ lời phê')).toBeVisible();
  await expect(page.getByRole('link',{name:'Học tiếp'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  for (const viewport of [{width:360,height:640},{width:390,height:844},{width:1024,height:768},{width:1280,height:800}]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  }
  await page.screenshot({path:info.outputPath('awaiting-feedback.png')});
});

test('archive shows one parent and an old optional call can be deferred and restored without media',async ({page,browser},info)=>{
  page.setDefaultTimeout(9_000);
  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      throw new Error('Unexpected microphone request');
    }}});
  });
  const historical='jour_68686868686868686868';
  const speaking='la_68686868686868686862';
  await signIn(page);
  await openBook(page, 'Tiếng Đức mỗi ngày');
  const history=archive(page);
  await history.locator('summary').first().tap();
  await history.getByText('Tháng 3/2026 · 1 bài').tap();
  await history.getByRole('link',{name:'Đổi giờ hẹn ở thư viện'}).tap();
  await expect(page).toHaveURL(new RegExp(historical));
  await expect(page.getByText('Đã xong phần chính · có thể luyện thêm')).toBeVisible();
  await expect(page.getByText('Tạm thời chưa mở được')).toBeVisible();
  await expect(page.getByRole('link',{name:'Luyện thêm',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Để bước này sau'}).tap();
  await expect(page.getByText('Đã để sau',{exact:true})).toBeVisible();
  await page.reload();
  await page.getByRole('button',{name:'Đưa bước này trở lại'}).tap();
  await expect(page.getByText('Tạm thời chưa mở được')).toBeVisible();
  await page.screenshot({path:info.outputPath('restored-optional-step.png')});
  await page.goto('/?noi='+speaking);
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  await page.goto('/?bai2=les_68686868686868686868');
  await expect(page.getByRole('heading',{name:'Tổng kết bài'})).toBeVisible();

  const family=await browser.newContext({baseURL:new URL(page.url()).origin,serviceWorkers:'block'});
  try {
    const child=await family.newPage();
    await signIn(child,'Ếch thử');
    expect((await family.request.get('/api/journeys/'+historical)).status()).toBe(404);
    expect((await family.request.patch('/api/journeys/'+historical,{data:{ordinal:1,revision:2,deferred:true}})).status()).toBe(404);
  } finally { await family.close(); }

  const guardian=await browser.newContext({baseURL:new URL(page.url()).origin,serviceWorkers:'block'});
  try {
    const parent=await guardian.newPage();
    await signIn(parent,'Quản trị thử');
    const scoped='/api/journeys/'+historical+'?learner=demo-adult';
    const view=await guardian.request.get(scoped);
    expect(view.status()).toBe(200);
    expect((await view.json()).steps[1].state).toBe('unavailable');
    expect((await guardian.request.patch(scoped,{data:{ordinal:1,revision:2,deferred:true}})).status()).toBe(403);
  } finally { await guardian.close(); }
});
