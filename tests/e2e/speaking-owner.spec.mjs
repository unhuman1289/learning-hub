import {expect,test} from '@playwright/test';
import {OWNER_CONSENT_VERSION,ownerConsentHash} from '../../lib/speaking/owner-consent-notice.ts';
import {assigned,chooseProfile,consent,fakePeer,mailbox,offer,openSpeakingSettings,ownerBook,resetMail,switchOn} from './speaking-owner-fixture.mjs';

// Owner-only pilot on the real local Worker and D1. The Live provider is the synthetic fixture room
// (scripts/dev-profiles.mjs, E2E_SPEAKING); microphone and peer are fakes. No audio, network call or real account.

// Runs first: every owner POST counts against the per-account limiter shared by the tests below.
test('a failed delivery shows an honest error, sets no code and opens nothing',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/');
  await resetMail(page.request,{fail:true});
  expect((await chooseProfile(page,baseURL,'demo-adult')).status()).toBe(200);
  await page.goto('/?noi='+assigned);
  const dialog=await openSpeakingSettings(page);
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  await expect(dialog.getByRole('alert')).toHaveText('Chưa gửi được mã. Thử lại sau ít phút.');
  await expect(dialog.getByLabel('Mã trong email',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  expect((await page.context().cookies()).some(cookie=>cookie.name==='lh_speaking_code')).toBe(false);
  await resetMail(page.request);
});

test('the exercise links once to Settings; sign-in and consent live there; a ready call shows only topic, goal, hints and Start',async({page},testInfo)=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page,{voiced:true});
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?sach='+ownerBook);
  await page.getByRole('list',{name:'Bài học hiện có'}).getByRole('link',{name:/^Mở bài Nói · Đổi giờ hẹn/}).click();
  // Not set up: one sentence and one link. No consent boxes, no Start, no microphone.
  await expect(page.getByText('Bài Nói chưa bật trên máy này. Bật trong Hồ sơ → Cài đặt cá nhân → Bài Nói.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  const dialog=await openSpeakingSettings(page);
  // The notice says what is sent, kept and not kept; agreeing needs this browser's own sign-in first.
  await expect(dialog.getByText(/Đây không phải chế độ không lưu dữ liệu \(ZDR\)/)).toBeVisible();
  await expect(dialog.getByText(/Learning Hub không ghi âm và không lưu bản chép lời/)).toBeVisible();
  const agree=dialog.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý với các điều trên.'});
  await expect(agree).toBeDisabled();
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  const code=dialog.getByLabel('Mã trong email',{exact:true});
  await expect(code).toBeVisible();
  const delivered=await mailbox(page.request);
  expect(delivered.to).toBe('demo-adult@example.test');
  await code.fill(String((Number(delivered.code)+1)%1e6).padStart(6,'0'));
  await dialog.getByRole('button',{name:'Xác minh'}).click();
  await expect(dialog.getByText('Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.',{exact:true})).toBeVisible();
  await code.fill(delivered.code);
  await dialog.getByRole('button',{name:'Xác minh'}).click();
  await expect(dialog.getByText('Đã xác minh trong 15 phút; trình duyệt này không được ghi nhớ.')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Bật Bài Nói'})).toBeDisabled();
  await switchOn(dialog);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  await page.keyboard.press('Escape');

  // Ready: topic, goal, hints and Start. Today's count is a quiet line, not a prompt.
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Mục tiêu'})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Gợi ý'})).toBeVisible();
  await expect(page.locator('#speaking-today')).toHaveText('Còn 3/3 lượt hôm nay · tối đa 5 phút');
  await expect(page.getByRole('button',{name:'Mở Cài đặt Bài Nói'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  const admitted=page.waitForRequest(request=>request.url().endsWith('/api/speaking/calls') && request.method()==='POST');
  await start.click();
  const body=(await admitted).postDataJSON();
  expect(body.ownerConsent).toBeUndefined();
  expect(body.subjectId).toBe(ownerBook);
  await expect(page.locator('.speaking-state')).toHaveText('Đang kết nối…');
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  expect(await page.evaluate(()=>window.__micRequests)).toBe(1);
  const screen=page.getByRole('dialog',{name:'Bột'});
  const hints=screen.getByRole('button',{name:'Gợi ý',exact:true});
  const cc=screen.getByRole('button',{name:'Phụ đề',exact:true});
  await expect(hints).toHaveAttribute('aria-pressed','false');
  await expect(cc).toHaveAttribute('aria-pressed','false');
  await expect(screen.getByText('Xem câu mẫu')).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('call-off.png')});
  await hints.focus();
  await page.keyboard.press('Enter');
  const panel=screen.getByRole('region',{name:'Gợi ý cho lượt nói'});
  await expect(panel.getByRole('heading')).toBeFocused();
  await expect(panel).toContainText('Đề nghị đổi giờ và xác nhận lại lịch đã nghe.');
  await expect(panel).not.toContainText(/Donnerstag|halb elf|10:30|thu-5|Nêu yêu cầu đổi giờ/);
  const reveal=panel.getByRole('button',{name:'Xem câu mẫu'});
  await reveal.click();
  await expect(panel.getByText('Wäre ein Termin … möglich?')).toBeVisible();
  await panel.getByRole('button',{name:'Ẩn câu mẫu'}).click();
  await expect(panel.getByText('Wäre ein Termin … möglich?')).toHaveCount(0);
  await expect(cc).toHaveAttribute('aria-pressed','false');
  await cc.click();
  await expect(screen.getByRole('list',{name:'Phụ đề đang chạy'}).locator('li').first()).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('call-both.png')});
  await panel.getByRole('button',{name:'Đóng gợi ý'}).click();
  await expect(hints).toBeFocused();
  await expect(cc).toHaveAttribute('aria-pressed','true');
  await cc.click();
  await hints.click();
  await reveal.click();
  await screen.getByRole('button',{name:'Tắt mic'}).click();
  await expect(screen.locator('.speaking-state')).toHaveText('Mic đang tắt');
  await screen.getByRole('button',{name:'Bật mic'}).click();
  await page.evaluate(()=>window.__link('failed'));
  const rejoin=page.getByRole('button',{name:'Nối lại',exact:true});
  await expect(rejoin).toBeVisible();
  const second=page.waitForResponse(response=>response.request().method()==='POST'
    && response.request().postDataJSON()?.action==='reconnect');
  await rejoin.click();
  const reconnected=await second;
  expect(reconnected.status()).toBe(200);
  expect((await reconnected.json()).generation).toBe(2);
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  expect(await page.evaluate(()=>window.__micRequests)).toBe(2);
  await expect(hints).toHaveAttribute('aria-pressed','false');
  await hints.click();
  await expect(reveal).toHaveAttribute('aria-expanded','false');
  await expect.poll(()=>page.evaluate(()=>window.__micFrames),{timeout:30_000}).toBeGreaterThan(270);
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);

  // Result: the listening question, then the two kinds of feedback, each saying where it comes from.
  await page.getByRole('radio',{name:'Chưa nghe rõ'}).check();
  await page.getByRole('button',{name:'Xem kết quả'}).click();
  const heading=page.getByRole('heading',{name:/^Kết quả: /});
  await expect(heading).toBeFocused();
  await expect(page.getByText(/CEFR A2/)).toBeVisible();
  await expect(page.getByText(/Tự đề nghị đổi hẹn/)).toBeVisible();
  await expect(page.getByText(/hạ giọng.*lên giọng.*giữ ngang/)).toBeVisible();
  await expect(page.getByText(/âm tiết mỗi giây/)).toBeVisible();
  await expect(page.getByText(/khoảng nghỉ từ 1 đến 8 giây/)).toBeVisible();
  await expect(page.getByText(/Chưa đo được mức người nghe hiểu/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Gọi lượt mới'})).toBeVisible();
  expect(await page.evaluate(()=>window.__micRequests)).toBe(2);

  await page.getByRole('link',{name:'Về sổ'}).click();
  await page.getByRole('link',{name:/^Mở bài Nói · Trò chuyện/}).click();
  await page.getByRole('button',{name:'Bắt đầu gọi'}).click();
  await expect.poll(()=>page.evaluate(()=>window.__peers[2]?.answered)).toBe(true);
  const heard=page.waitForResponse(response=>response.request().method()==='POST'
    && response.request().postDataJSON()?.action==='playback' && response.request().postDataJSON().toMs>=3000);
  await page.evaluate(()=>{
    window.__link('connected');
    window.__fixtureEvents.onmessage({data:JSON.stringify({type:'session.started'})});
    window.__discussionStart=performance.now();
  });
  expect((await heard).status()).toBe(200);
  // Only the two local disclosures are opened. The existing independent result still follows the spoken evidence.
  await hints.click();
  await reveal.click();
  await expect(panel.getByText('Am Wochenende möchte ich …, weil …')).toBeVisible();
  await expect(cc).toHaveAttribute('aria-pressed','false');
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Kết quả: Độc lập'})).toBeFocused();
  await expect(page.getByText(/CEFR A2–B1/)).toBeVisible();
  await expect(page.getByText(/3 lượt nghe và đáp/)).toBeVisible();
  await expect(page.getByText(/Bản chép có từ nối chỉ lý do/)).toBeVisible();
  await expect(page.getByText(/Chưa đủ âm thanh rõ/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Xong bài'})).toBeVisible();
});

test('everyone else fails closed, and a profile switch or lock ends the owner step-up',async({page,baseURL})=>{
  await page.waitForTimeout(61_000); // the local per-account limiter (10 owner requests a minute) starts afresh
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/');
  await resetMail(page.request);
  const post=(path,data,origin=baseURL)=>page.request.post(path,{data,headers:{Origin:origin}});
  const select=async id=>expect((await post('/api/profiles',{action:'select',id})).status()).toBe(200);
  // Each step-up asks for a fresh code; clearing the fixture row skips the one-minute resend hold between steps.
  const stepUp=async()=>{
    const sent=await post('/api/speaking/owner',{action:'send'});
    if (sent.status()!==200) return sent;
    const verified=await post('/api/speaking/owner',{action:'verify',code:(await mailbox(page.request)).code});
    await resetMail(page.request);
    return verified;
  };
  const start=(extra={ownerConsent:consent})=>post('/api/speaking/calls',
    {requestId:crypto.randomUUID(),subjectId:ownerBook,assignmentId:null,consentVersion:2,offer,...extra});
  const briefing=async()=>(await (await page.request.get('/api/speaking/'+assigned)).json());

  // Another adult and a child: same refusal as an unconfigured deploy, and no e-mail.
  for (const profile of ['demo-admin','demo-ech']) {
    await select(profile);
    expect((await stepUp()).status()).toBe(404);
    expect((await start()).status()).toBe(503);
  }
  expect((await mailbox(page.request)).code).toBe(null);

  await select('demo-adult');
  // An earlier test switched Speaking on; switching it off needs only the profile.
  expect((await post('/api/speaking/owner',{action:'withdraw-consent'})).status()).toBe(200);
  const withoutStepUp=await start();
  expect(withoutStepUp.status()).toBe(403);
  expect((await withoutStepUp.json()).code).toBe('owner_step_up');
  expect((await briefing()).owner).toMatchObject({steppedUp:false,ready:false});
  expect((await post('/api/speaking/owner',{action:'send'},'https://elsewhere.example')).status()).toBe(403);
  expect((await post('/api/speaking/owner',{action:'send',to:'someone@example.test'})).status()).toBe(400);
  expect((await mailbox(page.request)).code).toBe(null);

  expect((await stepUp()).status()).toBe(200);
  expect((await briefing()).owner).toMatchObject({steppedUp:true,consent:false,ready:false});
  // Signed in but not switched on in Settings: a request flag cannot stand in for the stored consent.
  const notOn=await start();
  expect(notOn.status()).toBe(403);
  expect((await notOn.json()).code).toBe('owner_setup');
  expect((await briefing()).callBlocked).toEqual({reason:'setup'});
  expect((await post('/api/speaking/owner',{action:'consent',version:OWNER_CONSENT_VERSION,hash:await ownerConsentHash()})).status()).toBe(200);
  expect((await briefing()).owner).toMatchObject({steppedUp:true,consent:true,ready:true});
  // "Tắt Bài Nói" works from the profile alone and takes effect at once.
  expect((await post('/api/speaking/owner',{action:'withdraw-consent'})).status()).toBe(200);
  expect((await briefing()).owner).toMatchObject({consent:false,ready:false});

  // Handing the device to someone who switches profiles, even back to the owner's profile, needs a new code.
  await select('demo-admin');
  await select('demo-adult');
  expect((await briefing()).owner).toMatchObject({steppedUp:false});
  expect((await start()).status()).toBe(403);

  expect((await stepUp()).status()).toBe(200);
  expect((await page.request.delete('/api/speaking/owner',{headers:{Origin:baseURL}})).status()).toBe(200);
  expect((await briefing()).owner).toMatchObject({steppedUp:false});
  expect((await start()).status()).toBe(403);
});

test('household browser cannot reconnect or read captions without the owner permit',async({page,browser,baseURL})=>{
  await page.waitForTimeout(61_000); // the local per-account limiter (10 owner requests a minute) starts afresh
  const origin={Origin:baseURL};
  const post=(path,data)=>page.request.post(path,{data,headers:origin});
  await page.goto('/');
  await resetMail(page.request);
  expect((await post('/api/profiles',{action:'select',id:'demo-adult'})).status()).toBe(200);
  expect((await post('/api/speaking/owner',{action:'send'})).status()).toBe(200);
  expect((await post('/api/speaking/owner',{action:'verify',code:(await mailbox(page.request)).code})).status()).toBe(200);
  expect((await post('/api/speaking/owner',{action:'consent',version:OWNER_CONSENT_VERSION,hash:await ownerConsentHash()})).status()).toBe(200);
  const started=await post('/api/speaking/calls',{requestId:crypto.randomUUID(),subjectId:ownerBook,
    assignmentId:null,consentVersion:2,offer,ownerConsent:consent});
  expect(started.status()).toBe(200);
  const {id,generation}=await started.json();
  const path='/api/speaking/calls/'+id;
  const guest=await browser.newContext({baseURL});
  try {
    expect((await guest.request.post('/api/profiles',{headers:origin,data:{action:'select',id:'demo-adult'}})).status()).toBe(200);
    expect(await (await guest.request.get(path+'?preflight=1&generation='+generation)).json()).toEqual({callAvailable:false});
    expect((await guest.request.post(path,{headers:origin,data:{action:'reconnect',generation,offer}})).status()).toBe(403);
    expect((await guest.request.post(path,{headers:origin,data:{action:'captions',generation}})).status()).toBe(403);
    const copied=(await page.context().cookies()).find(cookie=>cookie.name==='lh_speaking_owner');
    expect(copied).toBeTruthy();
    expect((await post('/api/profiles',{action:'select',id:'demo-admin'})).status()).toBe(200);
    await guest.addCookies([copied]);
    expect((await guest.request.post(path,{headers:origin,data:{action:'captions',generation}})).status()).toBe(403);
  } finally {await guest.close();}
});

test('the owner opens the Speak exercise from the notebook lesson list and returns there; other profiles stay suspended',async({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page);
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?sach='+ownerBook);
  const lessons=page.getByRole('list',{name:'Bài học hiện có'});
  const exercise=lessons.getByRole('link',{name:/^Mở bài Nói · Đổi giờ hẹn/});
  await expect(exercise).toBeVisible();
  await expect(lessons.getByRole('link',{name:/Cuộc gọi đang tạm tắt/})).toHaveCount(0);
  await exercise.click();
  await expect(page).toHaveURL(new RegExp('noi='+assigned));
  // This browser is not signed in: one link to Settings; no consent box, start button or microphone.
  await expect(page.getByRole('button',{name:'Mở Cài đặt Bài Nói'})).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  await page.getByRole('link',{name:'Về sổ'}).click();
  await expect(page).toHaveURL(new RegExp('sach='+ownerBook));
  await expect(exercise).toBeVisible();

  // A child profile's own Speak row in its own notebook stays suspended and opens without any step-up.
  await page.goto('/');
  await page.request.post('/api/profiles',{data:{action:'select',id:'demo-ech'},headers:{Origin:new URL(page.url()).origin}});
  await page.goto('/?sach=sub_99999999999999999999');
  const suspended=page.getByRole('list',{name:'Bài học hiện có'}).getByRole('link',{name:/^Cuộc gọi đang tạm tắt · /});
  await expect(suspended).toBeVisible();
  await suspended.click();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Mở Cài đặt Bài Nói'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
});
