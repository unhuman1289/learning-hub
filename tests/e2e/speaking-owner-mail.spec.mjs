import {expect,test} from '@playwright/test';
import {assigned,chooseProfile,fakePeer,mailbox,openSpeakingSettings,resetMail,switchOn} from './speaking-owner-fixture.mjs';

// Runs on its own fresh local Workers (playwright.speaking-owner-mail.config.mjs) so the owner step-up rate limit
// starts empty. The code e-mail is captured in memory by the fixture; no mail, provider or network call leaves.
// iPhone Safari → Mail → Safari before a call: the code step survives backgrounding, a bfcache return and a tab reload,
// nothing touches the mic or the provider until the explicit Start, and backgrounding still ends an opening or live call.
test('a trip to the mail app keeps the code step, opens no media before Start, and backgrounding still ends calls',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page);
  await page.addInitScript(()=>{
    const devices=navigator.mediaDevices, original=devices.getUserMedia;
    devices.getUserMedia=async(...args)=>{
      if (!window.__deferMic) return original(...args);
      window.__micRequests++;
      const track={enabled:true,stopped:false,stop(){this.stopped=true;}};
      window.__fakeMic=track;
      await new Promise(resolve=>{window.__releaseMic=resolve;});
      return {getTracks:()=>[track],getAudioTracks:()=>[track]};
    };
  });
  const admissions=[];
  page.on('request',request=>{
    if (request.method()==='POST' && new URL(request.url()).pathname.startsWith('/api/speaking/calls')) admissions.push(request.postDataJSON());
  });
  const away=persisted=>page.evaluate(persisted=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
    if (persisted) window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
  },persisted);
  const back=persisted=>page.evaluate(persisted=>{
    delete document.hidden;
    delete document.visibilityState;
    if (persisted) window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  },persisted);
  const media=()=>page.evaluate(()=>({mic:window.__micRequests,peers:window.__peers.length}));

  await page.goto('/');
  await resetMail(page.request);
  expect((await chooseProfile(page,baseURL,'demo-adult')).status()).toBe(200);
  await page.goto('/?noi='+assigned);
  let dialog=await openSpeakingSettings(page);
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  const code=page.getByRole('dialog',{name:'Hồ sơ'}).getByLabel('Mã trong email',{exact:true});
  await expect(code).toBeVisible();
  const delivered=await mailbox(page.request);

  // To Mail and back: first a plain app switch, then a bfcache round trip.
  for (const persisted of [false,true]) {
    await away(persisted);
    await back(persisted);
    await expect(code).toBeVisible();
    await expect(page.getByRole('button',{name:'Gửi mã tới email'})).toHaveCount(0);
  }
  // iOS may have discarded the tab meanwhile: after the reload the same Settings link shows the waiting code, with no
  // new e-mail.
  await page.reload();
  dialog=await openSpeakingSettings(page);
  await expect(code).toBeVisible();
  expect(await mailbox(page.request)).toEqual(delivered);
  expect(await media()).toEqual({mic:0,peers:0});
  expect(admissions).toHaveLength(0);

  await code.fill(delivered.code);
  await dialog.getByRole('button',{name:'Xác minh'}).click();
  await switchOn(dialog);
  await page.keyboard.press('Escape');
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();
  // Switched on but no Start yet: another trip away still opens nothing.
  await away(false);
  await back(false);
  await expect(start).toBeEnabled();
  expect(await media()).toEqual({mic:0,peers:0});
  expect(admissions).toHaveLength(0);

  // Opening: the mic prompt is still pending when the page goes to the background. The call never reaches the server.
  await page.evaluate(()=>{window.__deferMic=true;});
  await start.click();
  await expect.poll(()=>page.evaluate(()=>typeof window.__releaseMic)).toBe('function');
  await away(false);
  await page.evaluate(()=>window.__releaseMic());
  await back(false);
  await expect(start).toBeVisible();
  expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
  expect(admissions).toHaveLength(0);

  // Live: backgrounding ends the call, stops the mic and closes the peer.
  await page.evaluate(()=>{window.__deferMic=false;});
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(()=>admissions.length).toBe(1);
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  await away(false);
  await expect.poll(()=>page.evaluate(()=>[window.__fakeMic.stopped,window.__peers.at(-1).closed])).toEqual([true,true]);
  await back(false);
  await expect(page.locator('.speaking-state')).not.toHaveText('Đang nghe');
  expect(await page.evaluate(()=>window.__micRequests)).toBe(2);
});
