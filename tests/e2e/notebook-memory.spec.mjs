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
    if(url.pathname.endsWith('/memory')) observed.push(url.pathname);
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
  const memoryPath=observed[0];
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
  await panel.getByText('Ghi nhớ riêng đã lưu trước đây').click();
  await expect(panel.getByText('PHIEN BAN RIENG',{exact:true})).toBeVisible();
  expect((await readSubject()).goal).toBe('Bản cập nhật từ nơi khác');
  await panel.getByRole('link',{name:'Cài đặt sổ',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Cài đặt sổ',exact:true});
  await expect(settings.getByRole('textbox',{name:'Mục tiêu',exact:true})).toHaveCount(0);
  await expect(settings.getByRole('textbox',{name:'Cách học trong sổ'})).toHaveCount(0);
  await settings.getByRole('button',{name:'Đóng cài đặt'}).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Hồ sơ học',exact:true})).toBeVisible();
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
