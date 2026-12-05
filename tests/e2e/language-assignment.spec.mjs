import {expect,test} from '@playwright/test';

const subject='sub_88888888888888888888';
const speaking='la_99999999999999999999';
const reader='les_88888888888888888888';

test('one notebook page opens both saved artifacts and restores the originating task',async ({page,context,browser})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  const desk=page.getByRole('region',{name:'Bài tiếp theo'});
  const card=desk.getByRole('listitem').filter({hasText:'Sổ Đức thử'});
  await expect(card.first()).toContainText('2 chưa làm');
  await expect(card.first()).toContainText('Tuần này 0/2 bài');
  await expect(card.first().getByRole('status')).toHaveText('Đang chờ soạn thêm bài');
  await expect(card.first().locator('a[href="/?bai2='+reader+'"]')).toHaveCount(1);
  await expect(card.first().locator('a[href="/?noi='+speaking+'"]')).toHaveCount(1);
  const response=await context.request.get('/api/today');
  expect(response.ok()).toBe(true);
  const summary=await response.json();
  expect(summary.items.filter(item=>item.subjectId===subject).map(item=>item.id).sort()).toEqual([speaking,reader]);

  await page.getByRole('link',{name:/Sổ Đức thử/}).click();
  await expect(page).toHaveURL(new RegExp('sach='+subject));
  const speakingLink=page.getByRole('link',{name:'Mở bài Nói · Đổi giờ hẹn'});
  await expect(speakingLink).toBeVisible();
  await expect(page.getByRole('link',{name:'Mở bài · Đọc thông báo thư viện'})).toHaveCount(1);
  await expect(page.getByRole('navigation',{name:'Trang trong sổ'})).toHaveCount(0);
  await speakingLink.focus();
  await speakingLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('noi='+speaking));
  await expect(page.getByRole('heading',{name:'Đổi giờ hẹn'})).toBeFocused();
  await expect(page.getByText('Nêu yêu cầu và xác nhận giờ hẹn')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('link',{name:'Về sổ'}).click();
  await expect(speakingLink).toBeFocused();
  const artifact=await context.request.get('/api/speaking/'+speaking);
  expect(artifact.ok()).toBe(true);
  expect((await artifact.json()).scenario).not.toHaveProperty('criteria');
  const readerLink=page.getByRole('link',{name:'Mở bài · Đọc thông báo thư viện'});
  await readerLink.focus();
  await readerLink.press('Enter');
  await expect(page).toHaveURL(new RegExp('bai2='+reader));
  await expect(page.getByRole('heading',{name:'Đọc thông báo thư viện'})).toBeVisible();
  await page.getByRole('link',{name:'Đóng sổ'}).click();
  await expect(readerLink).toBeFocused();
  await page.setViewportSize({width:1280,height:800});
  await expect(speakingLink).toBeVisible();
  await expect(readerLink).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);

  const other=await browser.newContext({baseURL:new URL(page.url()).origin});
  try {
    const child=await other.newPage();
    await child.goto('/');
    await child.getByRole('button',{name:'Ếch thử'}).tap();
    await expect(child.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
    expect((await other.request.get('/api/speaking/'+speaking)).status()).toBe(404);
    expect((await other.request.get('/api/speaking/'+speaking+'?learner=demo-adult')).status()).toBe(404);
  } finally { await other.close(); }
});
