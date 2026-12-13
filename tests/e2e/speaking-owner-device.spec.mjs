import {expect,test} from '@playwright/test';
import {assigned,chooseProfile,fakePeer,mailbox,openSpeakingSettings,resetMail,signInInSettings,switchOn} from './speaking-owner-fixture.mjs';

// Runs on its own fresh local Workers (playwright.speaking-owner-device.config.mjs), so today's three calls start at 0.
// The code e-mail is captured in memory by the fixture; the Live provider is synthetic; mic and peer are fakes.
// Hồ sơ → Cài đặt cá nhân → Bài Nói is the one place for sign-in, consent and both sign-outs. The lesson counts a call
// only once it is admitted after Start: opening the lesson or a refused microphone never counts; Hang Up, leaving the
// page and reaching the 5-minute limit each count exactly one; the fourth Start is refused before the microphone is asked.
test('Settings remembers a private browser; three calls end three ways and count once each; the fourth never asks for the mic',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  // The page's clock runs normally; the third call fast-forwards it to the 5-minute limit.
  await page.clock.install();
  await fakePeer(page);
  const select=id=>chooseProfile(page,baseURL,id);
  const media=()=>page.evaluate(()=>({mic:window.__micRequests,peers:window.__peers.length}));
  const deviceCookie=async()=>(await page.context().cookies()).find(cookie=>cookie.name==='lh_speaking_device');
  const today=page.locator('#speaking-today');
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  const admissions=[];
  page.on('request',request=>{
    if (request.method()==='POST' && new URL(request.url()).pathname==='/api/speaking/calls') admissions.push(request.url());
  });
  await page.goto('/');
  await resetMail(page.request);

  // Another adult profile: Settings has no owner section and the server answers 404.
  expect((await select('demo-admin')).status()).toBe(200);
  expect((await page.request.get('/api/speaking/owner')).status()).toBe(404);
  await page.goto('/?noi='+assigned);
  await expect(page.getByRole('button',{name:'Mở Cài đặt Bài Nói'})).toHaveCount(0);

  expect((await select('demo-adult')).status()).toBe(200);
  await page.goto('/?noi='+assigned);
  let dialog=await openSpeakingSettings(page);
  await signInInSettings(page,dialog,{remember:true});
  await expect(dialog.getByText(/Đã đăng nhập, không cần mã cho từng cuộc gọi. Tự gia hạn mỗi lần dùng; nếu bỏ không, hết hạn ngày \d{2}\/\d{2}\/\d{4}/)).toBeVisible();
  await switchOn(dialog);
  // Layout: the dialog fits the screen and the actions are full-size targets on phone and desktop alike.
  const width=page.viewportSize().width;
  const box=await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x+box.width).toBeLessThanOrEqual(width+1);
  for (const name of ['Đăng xuất trên máy này','Tắt Bài Nói','Đăng xuất trên mọi máy'])
    expect((await dialog.getByRole('button',{name}).boundingBox()).height,name).toBeGreaterThanOrEqual(44);
  expect(await deviceCookie()).toMatchObject({httpOnly:true,sameSite:'Strict',path:'/api'});
  const delivered=await mailbox(page.request);
  await page.keyboard.press('Escape');

  // The 15-minute permit ends; the remembered browser renews it on Start without a new e-mail.
  await page.context().clearCookies({name:'lh_speaking_owner'});
  await page.reload();
  await expect(start).toBeEnabled();
  await expect(today).toHaveText('Còn 3/3 lượt hôm nay · tối đa 5 phút');
  expect(await mailbox(page.request)).toEqual(delivered);
  expect(await media()).toEqual({mic:0,peers:0});

  // Opening the lesson again and a refused microphone count nothing.
  await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=async()=>{window.__micRequests++;throw new DOMException('denied','NotAllowedError');};});
  await start.click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(admissions).toHaveLength(0);
  await page.reload();
  await expect(today).toHaveText('Còn 3/3 lượt hôm nay · tối đa 5 phút');

  const live=async()=>{
    await expect(start).toBeEnabled();
    const before=(await media()).peers;
    await start.click();
    await expect(page.locator('.speaking-state')).toHaveText('Đang kết nối…');
    await expect.poll(async()=>(await media()).peers).toBe(before+1);
    await page.evaluate(()=>window.__link('connected'));
    await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  };
  const result=async()=>{
    await page.getByRole('radio',{name:'Chưa nghe rõ'}).check();
    await page.getByRole('button',{name:'Xem kết quả'}).click();
    await expect(page.getByRole('heading',{name:'Kết quả bài Nói'})).toBeFocused();
  };
  // 1: Hang Up.
  await live();
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await result();
  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await expect(today).toHaveText('Còn 2/3 lượt hôm nay · tối đa 5 phút');
  // 2: navigating away mid-call; coming back shows that call's result question, not a new call.
  await live();
  await page.goto('/');
  await page.goto('/?noi='+assigned);
  await result();
  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await expect(today).toHaveText('Còn 1/3 lượt hôm nay · tối đa 5 phút');
  // 3: the learner keeps talking until the 5-minute limit. The page's synthetic clock reaches 0:00 and the page ends
  // the call itself (the server's own deadline alarm is covered in tests/speaking-owner.test.mjs).
  await live();
  const ended=page.waitForRequest(request=>request.method()==='POST' && request.postDataJSON()?.action==='end');
  await page.clock.fastForward('05:01');
  await ended;
  await expect.poll(()=>page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
  await result();
  expect(admissions).toHaveLength(3);
  const used=await media();

  // The fourth Start is refused before the microphone, with the reset time.
  await page.getByRole('button',{name:'Gọi lượt mới'}).click();
  await expect(page.getByText(/^Hôm nay đã dùng 3\/3 lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin/)).toBeVisible();
  await expect(start).toBeDisabled();
  await page.reload();
  await expect(page.getByText(/^Hôm nay đã dùng 3\/3 lượt gọi/)).toBeVisible();
  await expect(start).toBeDisabled();
  expect(await media()).toEqual({mic:0,peers:0});
  expect(used.mic).toBe(1);
  expect(admissions).toHaveLength(3);

  // "Tắt Bài Nói", then "Đăng xuất trên máy này": the lesson goes back to the one Settings link.
  dialog=await (async()=>{
    await page.getByRole('button',{name:'Đổi biểu tượng hồ sơ'}).click();
    await page.getByRole('button',{name:'Hồ sơ',exact:true}).click();
    return page.getByRole('dialog',{name:'Hồ sơ'});
  })();
  await dialog.getByRole('button',{name:'Tắt Bài Nói'}).click();
  await expect(dialog.getByText(/^Đã tắt Bài Nói/)).toBeVisible();
  await dialog.getByRole('button',{name:'Đăng xuất trên máy này'}).click();
  await expect(dialog.getByRole('button',{name:'Gửi mã tới email'})).toBeVisible();
  expect(await deviceCookie()).toBeUndefined();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Mở Cài đặt Bài Nói'})).toBeVisible();
  await expect(start).toHaveCount(0);
});
