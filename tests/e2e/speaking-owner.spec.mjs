import {expect,test} from '@playwright/test';

// Owner-only pilot on the real local Worker and D1. The Live provider is the synthetic fixture room
// (scripts/dev-profiles.mjs, E2E_SPEAKING); microphone and peer are fakes. No audio, network call or real account.
const assigned='la_99999999999999999999';
const ownerBook='sub_88888888888888888888';
// The fixture Worker captures the one-time code e-mail in memory (scripts/dev-profiles.mjs); no mail leaves the machine.
const mailbox=async request=>(await (await request.get('/__fixture/owner-mail')).json());
const resetMail=async(request,extra={})=>expect((await request.post('/__fixture/owner-mail',{data:{reset:true,...extra}})).status()).toBe(200);
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const consent={microphone:true,retention:'openai-standard-30d'};

async function fakePeer(page) {
  await page.addInitScript(()=>{
    window.__micRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.__micRequests++;
      const track={enabled:true,stopped:false,stop(){this.stopped=true;}};
      window.__fakeMic=track;
      return {getTracks:()=>[track],getAudioTracks:()=>[track]};
    }}});
    HTMLMediaElement.prototype.play=async()=>{};
    HTMLMediaElement.prototype.pause=()=>{};
    window.AudioContext=class {
      state='running';
      createAnalyser(){return {fftSize:512,getByteTimeDomainData(samples){samples.fill(128);}};}
      createMediaStreamSource(){return {connect(){}};}
      async resume(){}
      async close(){}
    };
    window.__peers=[];
    window.RTCPeerConnection=class {
      constructor(){window.__peers.push(this);}
      iceGatheringState='complete';
      connectionState='new';
      createDataChannel(){return {};}
      addTrack(){}
      async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}
      async setLocalDescription(description){this.localDescription=description;}
      async setRemoteDescription(){this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});}
      close(){this.closed=true;this.connectionState='closed';}
    };
    window.__link=state=>{const peer=window.__peers.at(-1);peer.connectionState=state;peer.onconnectionstatechange?.();};
  });
}

test('the owner steps up with an e-mailed code, gives both consents and reaches a synthetic live call',async({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page);
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?noi='+assigned);
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('button',{name:'Gửi mã tới email'}).click();
  const code=page.getByLabel('Mã trong email',{exact:true});
  await expect(code).toBeVisible();
  const delivered=await mailbox(page.request);
  expect(delivered.to).toBe('demo-adult@example.test');
  await code.fill(String((Number(delivered.code)+1)%1e6).padStart(6,'0'));
  await page.getByRole('button',{name:'Xác minh'}).click();
  await expect(page.getByText('Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.',{exact:true})).toBeVisible();
  await code.fill(delivered.code);
  await page.getByRole('button',{name:'Xác minh'}).click();
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeDisabled();
  await page.getByRole('checkbox',{name:/bật mic cho cuộc gọi này/}).check();
  await expect(start).toBeDisabled();
  await page.getByRole('checkbox',{name:/không phải chế độ không lưu dữ liệu/}).check();
  await expect(start).toBeEnabled();
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  const admitted=page.waitForRequest(request=>request.url().endsWith('/api/speaking/calls') && request.method()==='POST');
  await start.click();
  const body=(await admitted).postDataJSON();
  expect(body.ownerConsent).toEqual(consent);
  expect(body.subjectId).toBe(ownerBook);
  await expect(page.locator('.speaking-state')).toHaveText('Đang kết nối…');
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  expect(await page.evaluate(()=>window.__micRequests)).toBe(1);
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
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect(page.getByRole('button',{name:'Lưu nhận xét'})).toBeVisible();
  expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
});

test('everyone else fails closed, and a profile switch or lock ends the owner step-up',async({page,baseURL})=>{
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
  const withoutStepUp=await start();
  expect(withoutStepUp.status()).toBe(403);
  expect((await withoutStepUp.json()).code).toBe('owner_step_up');
  expect((await briefing()).owner).toEqual({steppedUp:false});
  expect((await post('/api/speaking/owner',{action:'send'},'https://elsewhere.example')).status()).toBe(403);
  expect((await post('/api/speaking/owner',{action:'send',to:'someone@example.test'})).status()).toBe(400);
  expect((await mailbox(page.request)).code).toBe(null);

  expect((await stepUp()).status()).toBe(200);
  expect((await briefing()).owner).toEqual({steppedUp:true});
  expect((await start({})).status()).toBe(400);
  expect((await start({ownerConsent:{microphone:true,retention:'zero-data-retention'}})).status()).toBe(400);

  // Handing the device to someone who switches profiles, even back to the owner's profile, needs a new code.
  await select('demo-admin');
  await select('demo-adult');
  expect((await briefing()).owner).toEqual({steppedUp:false});
  expect((await start()).status()).toBe(403);

  expect((await stepUp()).status()).toBe(200);
  expect((await page.request.delete('/api/speaking/owner',{headers:{Origin:baseURL}})).status()).toBe(200);
  expect((await briefing()).owner).toEqual({steppedUp:false});
  expect((await start()).status()).toBe(403);
});

test('household browser cannot reconnect or read captions without the owner permit',async({page,browser,baseURL})=>{
  const origin={Origin:baseURL};
  const post=(path,data)=>page.request.post(path,{data,headers:origin});
  await page.goto('/');
  await resetMail(page.request);
  expect((await post('/api/profiles',{action:'select',id:'demo-adult'})).status()).toBe(200);
  expect((await post('/api/speaking/owner',{action:'send'})).status()).toBe(200);
  expect((await post('/api/speaking/owner',{action:'verify',code:(await mailbox(page.request)).code})).status()).toBe(200);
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
  // Step-up comes first; no consent box, start button or microphone before it.
  await expect(page.getByRole('button',{name:'Gửi mã tới email'})).toBeVisible();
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
  await expect(page.getByRole('button',{name:'Gửi mã tới email'})).toHaveCount(0);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
});

test('a failed delivery shows an honest error, sets no code and opens nothing',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/');
  await resetMail(page.request,{fail:true});
  expect((await page.request.post('/api/profiles',{data:{action:'select',id:'demo-adult'},headers:{Origin:baseURL}})).status()).toBe(200);
  await page.goto('/?noi='+assigned);
  await page.getByRole('button',{name:'Gửi mã tới email'}).click();
  await expect(page.getByRole('alert')).toHaveText('Chưa gửi được mã. Thử lại sau ít phút.');
  await expect(page.getByLabel('Mã trong email',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  expect((await page.context().cookies()).some(cookie=>cookie.name==='lh_speaking_code')).toBe(false);
  await resetMail(page.request);
});
