import {expect,test} from '@playwright/test';
import {assigned,fakePeer,mailbox,resetMail} from './speaking-owner-fixture.mjs';

// Runs on its own fresh local Workers (playwright.speaking-owner-device.config.mjs). The code e-mail is captured in
// memory by the fixture; no mail, provider or network call leaves the machine.
// Profile menu "Xác minh bài Nói": only the pilot owner sees it; "Ghi nhớ thiết bị này" is an explicit, unticked box;
// a remembered browser renews the short permit on the exercise without a new e-mail and without touching the mic;
// "Đăng xuất trên máy này" ends it on the server before the page says so.
test('the profile menu remembers a private browser, renews the permit without mail or mic, and forgets it',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page);
  const select=id=>page.request.post('/api/profiles',{data:{action:'select',id},headers:{Origin:baseURL}});
  const media=()=>page.evaluate(()=>({mic:window.__micRequests,peers:window.__peers.length}));
  const deviceCookie=async()=>(await page.context().cookies()).find(cookie=>cookie.name==='lh_speaking_device');
  const openMenu=async()=>{
    const state=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/speaking/owner' && response.request().method()==='GET');
    await page.getByRole('button',{name:'Đổi biểu tượng hồ sơ'}).click();
    return (await state).status();
  };
  await page.goto('/');
  await resetMail(page.request);

  // Another adult profile: the server answers 404 and the menu has no entry.
  expect((await select('demo-admin')).status()).toBe(200);
  await page.goto('/');
  expect(await openMenu()).toBe(404);
  await expect(page.getByRole('button',{name:/Xác minh bài Nói/})).toHaveCount(0);

  expect((await select('demo-adult')).status()).toBe(200);
  await page.goto('/');
  expect(await openMenu()).toBe(200);
  await page.getByRole('button',{name:'Xác minh bài Nói'}).click();
  const dialog=page.getByRole('dialog',{name:'Xác minh bài Nói'});
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  const code=dialog.getByLabel('Mã trong email',{exact:true});
  // The field shows once the send has finished, so the captured mail is there.
  await expect(code).toBeVisible();
  await code.fill((await mailbox(page.request)).code);
  const remember=dialog.getByRole('checkbox',{name:/Ghi nhớ thiết bị này/});
  await expect(remember).not.toBeChecked();
  await expect(dialog.getByText(/không chọn trên máy dùng chung/)).toBeVisible();
  await remember.check();
  await dialog.getByRole('button',{name:'Xác minh'}).click();
  await expect(dialog.getByText(/Đã đăng nhập bài Nói trên máy này, không cần mã lại. Tự gia hạn mỗi lần dùng; nếu bỏ không, đến \d{2}\/\d{2}\/\d{4}/)).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Đăng xuất trên mọi máy'})).toBeVisible();
  // Phone layout: the dialog fits the screen and the action is a full-size target.
  const width=page.viewportSize().width;
  const box=await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x+box.width).toBeLessThanOrEqual(width+1);
  expect((await dialog.getByRole('button',{name:'Đăng xuất trên máy này'}).boundingBox()).height).toBeGreaterThanOrEqual(44);
  expect(await deviceCookie()).toMatchObject({httpOnly:true,sameSite:'Strict',path:'/api'});
  const delivered=await mailbox(page.request);
  await page.keyboard.press('Escape');

  // The 15-minute permit has ended; the remembered browser renews it on the exercise. No new e-mail, and the mic
  // still waits for both consents and Start.
  await page.context().clearCookies({name:'lh_speaking_owner'});
  await page.goto('/?noi='+assigned);
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeVisible();
  await expect(start).toBeDisabled();
  await expect(page.getByRole('checkbox',{name:/bật mic cho cuộc gọi này/})).not.toBeChecked();
  await expect(page.getByRole('button',{name:'Gửi mã tới email'})).toHaveCount(0);
  expect(await mailbox(page.request)).toEqual(delivered);
  expect(await media()).toEqual({mic:0,peers:0});

  // "Đăng xuất trên máy này": the server ends the sign-in and the permit; the exercise asks for an e-mailed code again.
  await page.goto('/');
  await openMenu();
  await page.getByRole('button',{name:'Xác minh bài Nói · đã đăng nhập trên máy này'}).click();
  await dialog.getByRole('button',{name:'Đăng xuất trên máy này'}).click();
  await expect(dialog.getByRole('button',{name:'Gửi mã tới email'})).toBeVisible();
  expect(await deviceCookie()).toBeUndefined();
  await page.keyboard.press('Escape');
  await page.goto('/?noi='+assigned);
  await expect(page.getByRole('button',{name:'Gửi mã tới email'})).toBeVisible();
  await expect(start).toHaveCount(0);
  expect(await media()).toEqual({mic:0,peers:0});
});
