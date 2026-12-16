import { expect,test } from '@playwright/test';
import { deskReady,openBook } from './room.mjs';
import { mailbox,resetMail } from './speaking-owner-fixture.mjs';

const owner='demo-adult';
test.use({serviceWorkers:'block'});

test('one notebook Memory editor saves no settings, hides on landing and fences stale tabs', async ({page, baseURL}) => {
  const origin = new URL(baseURL).origin;
  const observed = [];
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.endsWith('/memory')) observed.push([url.pathname,route.request().method()]);
    return route.continue();
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Sổ Đức thử');
  await expect(page.getByRole('button',{name:'Hồ sơ học',exact:true})).toHaveCount(0);
  expect(observed).toEqual([]);

  async function editor() {
    await page.getByRole('navigation',{name:'Trang trong sổ'}).getByRole('link',{name:'Giáo án'}).click();
    await expect(page.getByRole('heading',{name:'Các bước học'})).toBeVisible();
    await expect(page.getByRole('button',{name:'Hồ sơ học',exact:true})).toHaveCount(1);
    await expect(page.getByText('Mục tiêu riêng được giữ nguyên.',{exact:true})).toHaveCount(0);
    await expect(page.getByRole('region',{name:'Mục tiêu của sổ'})).toHaveCount(0);
    await expect(page.getByRole('link',{name:'Mục tiêu và cài đặt sổ'})).toHaveCount(0);
    await page.getByRole('button',{name:'Hồ sơ học',exact:true}).click();
    return page.getByRole('dialog',{name:'Hồ sơ học'});
  }
  let memory = await editor();
  await expect(memory.getByRole('alert')).toContainText('Không cần bật Bài Nói');
  await expect(memory.getByRole('textbox')).toHaveCount(0);
  await expect(memory.getByRole('link',{name:'Mục tiêu và cài đặt sổ'})).toBeVisible();
  await memory.getByRole('button',{name:'Đóng Hồ sơ học'}).click();

  await resetMail(page.request); // reset only the synthetic browser mailbox and its local rate window
  const identityPath='/api/speaking/owner';
  const identity=await (await page.request.get(identityPath)).json();
  const proof={scope:identity.scope,revision:identity.revision};
  const verify=data=>page.request.post(identityPath,{headers:{origin},data:{...proof,...data}});
  const sent=await verify({action:'send'});
  expect(sent.ok(),await sent.text()).toBe(true);
  const delivery=await mailbox(page.request);
  expect(delivery.to).toBe('demo-adult@example.test');
  expect((await verify({action:'verify',code:delivery.code})).ok()).toBe(true);
  expect((await (await page.request.get(identityPath)).json()).granted).toBe(false);

  await page.getByRole('button',{name:'Hồ sơ học',exact:true}).click();
  memory=page.getByRole('dialog',{name:'Hồ sơ học'});
  const field = memory.getByRole('textbox',{name:'Ghi nhớ',exact:true});
  await expect(memory.getByRole('textbox')).toHaveCount(1);
  await expect(memory.getByRole('textbox',{name:'Mục tiêu'})).toHaveCount(0);
  await expect(field).toBeEditable();
  const noteRoute = observed.find(([p]) => p.endsWith('/memory'))[0];
  const headers = {origin,'X-LH-Profile':owner};
  const baseline = await (await page.request.get(noteRoute,{headers})).json();
  const note = 'Theo dõi cách nghe ngày giờ.\nGiữ hai dòng. ('+baseline.revision+')';
  await field.fill(note);
  await memory.getByRole('button',{name:'Lưu',exact:true}).click();
  await expect(memory.getByText('Đã lưu.',{exact:true})).toBeVisible();
  expect(await (await page.request.get(noteRoute,{headers})).json()).toEqual({body:note,revision:baseline.revision+1});

  await field.fill('Bản đang gõ trong tab cũ');
  expect((await page.request.patch(noteRoute,{headers,data:{body:note+' Bản mới',revision:baseline.revision+1}})).ok()).toBe(true);
  await memory.getByRole('button',{name:'Lưu',exact:true}).click();
  await expect(memory.getByRole('alert')).toContainText('Bản đang gõ vẫn còn');
  await expect(field).toHaveValue('Bản đang gõ trong tab cũ');
  await expect(memory.getByRole('button',{name:'Lưu',exact:true})).toBeDisabled();
  await memory.getByRole('button',{name:'Tải bản đã lưu'}).click();
  await expect(field).toHaveValue(note+' Bản mới');
  const preview=memory.getByRole('button',{name:'Xem gợi ý từ bài đã làm'});
  const apply=memory.getByRole('button',{name:'Thêm vào ghi nhớ'});
  await expect(apply).toHaveCount(0);
  await preview.click();
  // The standard German fixture contributes one further correct, independently graded result today.
  const proposal=memory.getByText(/^Kết quả đến .+: 7 câu tự làm lần đầu trong 3 ngày, 5 đúng, 1 đúng một phần, 1 chưa đúng\.$/);
  await expect(proposal).toBeVisible();
  const suggested=await proposal.textContent();
  await expect(apply).toBeVisible();
  expect(await (await page.request.get(noteRoute,{headers})).json()).toEqual({body:note+' Bản mới',revision:baseline.revision+2});
  await apply.click();
  await expect(field).toHaveValue(note+' Bản mới\n\n'+suggested);
  await expect(memory.getByText('Đã thêm kết quả vào ghi nhớ.',{exact:true})).toBeVisible();
  await preview.click();
  await expect(memory.getByText('Kết quả này đã có trong ghi nhớ.',{exact:true})).toBeVisible();
  await expect(apply).toHaveCount(0);
  await memory.getByRole('link',{name:'Mục tiêu và cài đặt sổ'}).click();
  const settings=page.getByRole('dialog',{name:'Cài đặt sổ',exact:true});
  await expect(settings.getByRole('textbox',{name:'Mục tiêu',exact:true})).toHaveValue('Mục tiêu riêng được giữ nguyên.');
  await expect(settings.getByRole('textbox',{name:'Ghi nhớ',exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Hồ sơ học',exact:true})).toBeFocused();
  await expect(page.getByText('Mục tiêu riêng được giữ nguyên.',{exact:true})).toHaveCount(0);
  await page.getByRole('link',{name:'Bài học',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Hồ sơ học'})).toHaveCount(0);
  await expect(page.getByText(note,{exact:true})).toHaveCount(0);

  await page.goto('/');
  await deskReady(page);
  await openBook(page,'Đọc về hệ thống');
  const otherMemory = await editor();
  await expect(otherMemory.getByRole('textbox',{name:'Ghi nhớ',exact:true})).toHaveValue('');
  await expect(otherMemory.getByRole('button',{name:'Lưu',exact:true})).toBeDisabled();
  await otherMemory.getByRole('button',{name:'Đóng Hồ sơ học'}).click();
  expect((await page.request.delete(identityPath,{headers:{origin}})).ok()).toBe(true);
  expect((await page.request.get(noteRoute,{headers})).status()).toBe(403);
  expect((await page.request.post('/api/profiles',{headers:{origin},data:{action:'select',id:'demo-ech'}})).ok()).toBe(true);
  expect((await page.request.get(noteRoute,{headers:{origin,'X-LH-Profile':'demo-ech'}})).status()).toBe(404);
});
