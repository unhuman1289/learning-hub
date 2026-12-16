import { expect,test } from '@playwright/test';
import { deskReady,openBook } from './room.mjs';
import { mailbox,resetMail } from './speaking-owner-fixture.mjs';

const owner='demo-adult';
test.use({serviceWorkers:'block'});

test('one shared learning profile per book, with private legacy notes preserved', async ({page, baseURL, browserName}) => {
  const origin=new URL(baseURL).origin;
  const observed=[];
  await page.context().route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin) return route.abort();
    if(url.pathname.endsWith('/memory')) observed.push(url.pathname+url.search);
    return route.continue();
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Sổ Đức thử');
  expect(observed).toEqual([]);

  async function editor() {
    await page.getByRole('navigation',{name:'Trang trong sổ'}).getByRole('link',{name:'Giáo án'}).click();
    await expect(page.getByRole('heading',{name:'Các bước học'})).toBeVisible();
    await expect(page.getByRole('button',{name:'Hồ sơ học',exact:true})).toHaveCount(1);
    await expect(page.getByText('Mục tiêu riêng được giữ nguyên.',{exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'Hồ sơ học',exact:true}).click();
    return page.getByRole('dialog',{name:'Hồ sơ học'});
  }
  let panel=await editor();
  const field=panel.getByRole('textbox',{name:'Cách học trong sổ'});
  await expect(panel.getByRole('textbox')).toHaveCount(1);
  await expect.poll(()=>observed.length).toBeGreaterThan(0);
  const memoryPath=observed[0].split("?")[0];
  const subjectPath=memoryPath.replace(/\/memory$/,'');
  const headers={origin,'X-LH-Profile':owner};
  expect((await page.request.get(memoryPath,{headers})).status()).toBe(403);
  const updated='Tập nghe ngày giờ trong hội thoại · '+browserName;
  await field.fill(updated);
  await panel.getByRole('button',{name:'Lưu',exact:true}).click();
  await expect(panel.getByText('Đã lưu.',{exact:true})).toBeVisible();
  const readSubject=async()=> (await (await page.request.get(subjectPath,{headers})).json()).subject;
  const persisted=await readSubject();
  expect(persisted.goal).toBe(updated);

  await field.fill('Bản đang gõ trong tab cũ');
  expect((await page.request.patch(subjectPath,{headers,data:{goal:'Bản cập nhật từ nơi khác',revision:persisted.revision}})).ok()).toBe(true);
  await panel.getByRole('button',{name:'Lưu',exact:true}).click();
  await expect(panel.getByRole('alert')).toContainText('Sổ đã thay đổi');
  await expect(field).toHaveValue('Bản đang gõ trong tab cũ');
  await expect(panel.getByRole('button',{name:'Lưu',exact:true})).toBeDisabled();
  await expect(panel.getByText(/Bản đang lưu: Bản cập nhật từ nơi khác/)).toBeVisible();
  await panel.getByRole('button',{name:'Giữ bản đang gõ'}).click();
  await expect(panel.getByRole('button',{name:'Lưu',exact:true})).toBeEnabled();
  expect((await readSubject()).goal).toBe('Bản cập nhật từ nơi khác');

  await resetMail(page.request);
  const identityPath='/api/speaking/owner';
  const identity=await (await page.request.get(identityPath)).json();
  const verify=data=>page.request.post(identityPath,{headers:{origin},data:{scope:identity.scope,revision:identity.revision,...data}});
  expect((await verify({action:'send'})).ok()).toBe(true);
  expect((await verify({action:'verify',code:(await mailbox(page.request)).code})).ok()).toBe(true);
  await panel.getByRole('button',{name:'Đóng Hồ sơ học'}).click();
  await page.getByRole('button',{name:'Hồ sơ học',exact:true}).click();
  await expect(panel.getByText(/Tuần trước · Kết quả đến .+: 6 câu tự làm lần đầu trong 2 ngày/)).toContainText('mở đầu bằng một ví dụ ngắn');
  let privateNote=await (await page.request.get(memoryPath,{headers})).json();
  expect((await page.request.patch(memoryPath,{headers,data:{body:'PHIEN BAN RIENG',revision:privateNote.revision}})).ok()).toBe(true);
  await expect(panel.getByText(/Ghi nhớ riêng|Nội dung lúc mở sổ|Cài đặt sổ|Lời dặn/)).toHaveCount(0);
  await expect(panel.getByText('PHIEN BAN RIENG',{exact:true})).toHaveCount(0);
  await expect(panel.getByRole('textbox')).toHaveCount(1);
  await expect(panel.locator('input, select, details')).toHaveCount(0);
  expect((await (await page.request.get(memoryPath,{headers})).json()).body).toBe('PHIEN BAN RIENG');
  expect(observed.every(path=>path===memoryPath+"?weekly=1")).toBe(true);
  expect((await readSubject()).goal).toBe('Bản cập nhật từ nơi khác');
  const remove=panel.getByRole('button',{name:/Xoá sổ/});
  await remove.click();
  const confirm=panel.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  expect((await readSubject()).status).toBe(persisted.status);
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(remove).toBeFocused();
  await panel.getByRole('button',{name:'Đóng Hồ sơ học'}).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('link',{name:'Bài học',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Hồ sơ học'})).toHaveCount(0);
  await page.goto('/');
  await deskReady(page);
  await openBook(page,'Đọc về hệ thống');
  panel=await editor();
  await expect(panel.getByRole('textbox',{name:'Cách học trong sổ'})).not.toHaveValue('Bản cập nhật từ nơi khác');
  await expect(panel.getByText(/Tuần trước · Kết quả/)).toHaveCount(0);
  expect((await page.request.post('/api/profiles',{headers:{origin},data:{action:'select',id:'demo-ech'}})).ok()).toBe(true);
  expect((await page.request.get(memoryPath,{headers:{origin,'X-LH-Profile':'demo-ech'}})).status()).toBe(404);
});

test('existing painted ribbon is the only keyboard and touch entry from both tabs', async ({page}) => {
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Sổ Đức thử');
  const ribbon=page.locator('.lh-folio-ribbon');
  const entry=page.getByRole('button',{name:'Hồ sơ học',exact:true});
  const tabs=page.getByRole('navigation',{name:'Trang trong sổ'});
  const profile=page.getByRole('dialog',{name:'Hồ sơ học',exact:true});
  const dimensions=await ribbon.evaluate(el=>({width:el.getBoundingClientRect().width,height:el.getBoundingClientRect().height,
    paint:getComputedStyle(el).backgroundImage,clip:getComputedStyle(el).clipPath}));
  expect(dimensions.width).toBe(18);
  expect(dimensions.height).toBe(36);
  expect(dimensions.paint).toContain('linear-gradient');
  expect(dimensions.clip).toContain('polygon');
  for(const name of ['Bài học','Giáo án']){
    await tabs.getByRole('link',{name}).click();
    await expect(tabs.getByRole('link',{name})).toHaveAttribute('aria-current','page');
    await expect(entry).toHaveCount(1);
    await expect(entry).toHaveText('');
    await expect(page.getByText('Hồ sơ học',{exact:true})).toHaveCount(0);
    const target=await entry.boundingBox();
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    const ribbonBox=await ribbon.boundingBox();
    await entry.tap({position:{x:ribbonBox.x-target.x+ribbonBox.width/2,
      y:ribbonBox.y-target.y+ribbonBox.height/2}});
    await expect(profile).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(profile).toHaveCount(0);
    await expect(entry).toBeFocused();
    expect(await entry.evaluate(el=>getComputedStyle(el).outlineStyle)).toBe('solid');
    await entry.press('Enter');
    await expect(profile).toBeVisible();
    await expect(profile.getByRole('link',{name:'Cài đặt sổ',exact:true})).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(profile).toHaveCount(0);
    await expect(tabs.getByRole('link',{name})).toHaveAttribute('aria-current','page');
    await expect(entry).toBeFocused();
    const overlap=await entry.evaluate(el=>{
      const hit=el.getBoundingClientRect();
      return [...document.querySelectorAll('.lh-folio :is(h1,h2,.lh-cta,[data-notebook-next])')]
        .flatMap(other=>{
          if(other.matches('h1,h2')) {
            const range=document.createRange();
            range.selectNodeContents(other);
            return [...range.getClientRects()];
          }
          return [other.getBoundingClientRect()];
        }).some(b=>b.width&&b.height&&hit.left<b.right&&hit.right>b.left&&hit.top<b.bottom&&hit.bottom>b.top);
    });
    expect(overlap).toBe(false);
  }
  const direct=new URL(page.url());
  direct.searchParams.set('trang','cai-dat');
  await page.goto(direct.href);
  await expect(profile.getByRole('textbox')).toHaveCount(1);
  await expect(profile.getByRole('link')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(tabs.getByRole('link',{name:'Giáo án'})).toHaveAttribute('aria-current','page');
  await page.setViewportSize({width:1366,height:900});
  const desktop=await ribbon.boundingBox();
  expect(desktop.width).toBe(25);
  expect(desktop.height).toBe(53);
});

test('shared weekly progress is read-only in the one profile editor',async ({page,baseURL})=>{
  const origin=new URL(baseURL).origin;
  let routePath;
  await page.context().route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.searchParams.get('view')==='profile-progress')routePath=url.pathname+url.search;
    return route.continue();
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Sổ Đức thử');
  expect(routePath).toBeUndefined();
  await page.getByRole('navigation',{name:'Trang trong sổ'}).getByRole('link',{name:'Giáo án'}).click();
  const progressResponse=page.waitForResponse(response=>new URL(response.url()).searchParams.get('view')==='profile-progress');
  await page.getByRole('button',{name:'Hồ sơ học',exact:true}).click();
  const response=await progressResponse;
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('private, no-store');
  expect((await response.json()).recent).toEqual({from:expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    through:expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),attempts:6,correct:4,partial:1,incorrect:1});
  const panel=page.getByRole('dialog',{name:'Hồ sơ học'});
  const field=panel.locator('[data-profile-field]');
  await expect(field.getByText('Đánh giá tự động · chỉ đọc')).toBeVisible();
  await expect(field.getByText('Tuần trước: 6 câu tự làm · 4 đúng · 1 đúng một phần · 1 chưa đúng')).toBeVisible();
  await expect(field.getByRole('textbox')).toHaveCount(1);
  await expect(panel.getByRole('textbox')).toHaveCount(1);
  await expect(panel.getByRole('textbox')).not.toHaveValue(/Tuần trước/);
  const stale=await page.request.get(routePath,{headers:{'X-LH-Profile':'stale-other-learner'}});
  expect(stale.status()).toBe(403);
  expect(await stale.json()).not.toHaveProperty('recent');
});
