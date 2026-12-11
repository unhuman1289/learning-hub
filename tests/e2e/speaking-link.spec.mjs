import {expect,test} from '@playwright/test';

// Synthetic WebRTC link states only: no microphone, provider or real call is used.
const assigned='la_99999999999999999999';
const callId='sp_22222222222222222222';

async function fakePeer(page) {
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      const track={enabled:true,stopped:false,stop(){this.stopped=true;}};
      window.__fakeMic=track;
      if (window.__holdMic) await new Promise(resolve=>{window.__releaseOpening=resolve;});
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
      async createOffer(){
        if (window.__holdOffer) await new Promise(resolve=>{window.__releaseOpening=resolve;});
        return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};
      }
      async setLocalDescription(description){this.localDescription=description;}
      async setRemoteDescription(){this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});}
      close(){this.closed=true;this.connectionState='closed';}
    };
    window.__link=state=>{const peer=window.__peers.at(-1);peer.connectionState=state;peer.onconnectionstatechange?.();};
  });
}

async function openPractice(page) {
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?noi='+assigned);
  await page.getByRole('checkbox').check();
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();
  return start;
}

async function backgroundAndReturn(page) {
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function holdInitialStarts(page) {
  const starts=[];
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.route('/api/speaking/calls',async route=>{
    if (route.request().method()!=='POST') return route.continue();
    const outcome=Promise.withResolvers();
    starts.push({route,requestId:route.request().postDataJSON().requestId,release:outcome.resolve});
    await outcome.promise;
  });
  await fakePeer(page);
  return starts;
}

async function releaseStart(attempt,response) {
  await attempt.route.fulfill(response);
  attempt.release();
}

const isEnd=response=>response.url().includes('/api/speaking/calls/') &&
  response.request().postDataJSON()?.action==='end';

for (const timing of ['after B replies','while B is pending','before B is tapped']) {
  test(`synthetic canceled start cannot end B when A replies ${timing}`,async({page})=>{
    const starts=await holdInitialStarts(page);
    const endIds=[];
    await page.route('/api/speaking/calls/pending',route=>route.fulfill({json:{pending:false}}));
    await page.route(/\/api\/speaking\/calls\/sp_[a-f0-9]+$/,route=>{
      const id=new URL(route.request().url()).pathname.split('/').at(-1);
      if (route.request().postDataJSON()?.action==='end') endIds.push(id);
      return route.fulfill({json:{id,phase:'closed'}});
    });
    const start=await openPractice(page);
    const status=page.locator('.speaking-state');
    await start.click();
    await expect.poll(()=>starts.length).toBe(1);
    await backgroundAndReturn(page);
    await expect(start).toBeEnabled();
    expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
    const [a]=starts;
    const aId=callId;
    const reply=(attempt,id)=>{
      const now=Date.now();
      return releaseStart(attempt,{json:{id,phase:'active',generation:1,answer:'synthetic-sdp',
        startedAt:now,deadlineAt:now+300_000,serverNow:now}});
    };
    const replyA=async()=>{
      await reply(a,aId);
      await expect.poll(()=>endIds.length).toBe(1);
    };
    if (timing==='before B is tapped') await replyA();
    await start.click();
    await expect.poll(()=>starts.length).toBe(2);
    const b=starts[1];
    // Deliberately allow two successful offers here. Equal keys still replay the same call ID.
    const bId=a.requestId===b.requestId ? aId : 'sp_33333333333333333333';
    if (timing==='while B is pending') {
      await replyA();
      await expect(status).toHaveText('Đang kết nối…');
    }
    await reply(b,bId);
    await page.evaluate(()=>window.__link('connected'));
    await expect(status).toHaveText('Đang nghe');
    if (timing==='after B replies') await replyA();
    expect(endIds).toEqual([aId]);
    expect(endIds).not.toContain(bId);
    expect(b.requestId).not.toBe(a.requestId);
    await expect(status).toHaveText('Đang nghe');
    expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(false);
    await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
    await expect.poll(()=>endIds).toEqual([aId,bId]);
  });
}

test('a settled uncertain start retries with the same request ID',async({page})=>{
  const starts=await holdInitialStarts(page);
  const start=await openPractice(page);
  await start.click();
  await expect.poll(()=>starts.length).toBe(1);
  await starts[0].route.abort('failed');
  starts[0].release();
  await expect(page.getByText('Mất kết nối. Chưa lưu gì; thử lại khi có mạng.')).toBeVisible();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(()=>starts.length).toBe(2);
  expect(starts[1].requestId).toBe(starts[0].requestId);
  await releaseStart(starts[1],{json:{id:callId,phase:'closed'}});
  await expect(start).toBeEnabled();
});

test('the call is live only with connected media, rides out short drops and never creates a second call',async({page})=>{
  const commands=[];
  const preflights=[];
  let generation=0;
  let allowReconnect=true;
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.exposeFunction('syntheticLinkResponse',async (pathname,command,preflight,expectedGeneration)=>{
    if (preflight) {
      preflights.push(expectedGeneration);
      return {callAvailable:allowReconnect};
    }
    if (pathname==='/api/speaking/calls/pending') return {pending:false};
    if (command) commands.push({pathname,...command});
    const now=Date.now();
    const core={id:callId,generation,startedAt:now,deadlineAt:now+300_000,serverNow:now};
    if (command?.offer) {generation++;return {...core,generation,phase:'active',answer:'synthetic-sdp'};}
    if (command?.action==='end') return {...core,phase:'closed'};
    if (command?.action==='captions' || command?.action==='playback') return {accepted:true,captions:[]};
    return {...core,phase:'closed'};
  });
  await page.addInitScript(()=>{
    const network=window.fetch.bind(window);
    window.fetch=async (input,init)=>{
      const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
      if (url.origin!==window.location.origin || !url.pathname.startsWith('/api/speaking/calls')) return network(input,init);
      return Response.json(await window.syntheticLinkResponse(url.pathname,init?.body ? JSON.parse(init.body) : null,
        url.searchParams.get('preflight')==='1',url.searchParams.get('generation')));
    };
  });
  await fakePeer(page);
  const start=await openPractice(page);

  const status=page.locator('.speaking-state');
  const captions=page.getByRole('button',{name:'Phụ đề',exact:true});
  const reconnect=page.getByRole('button',{name:'Nối lại',exact:true});
  const micStopped=()=>page.evaluate(()=>window.__fakeMic.stopped);
  const creates=()=>commands.filter(command=>command.pathname==='/api/speaking/calls').length;
  const reconnects=()=>commands.filter(command=>command.action==='reconnect').length;
  const fits=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);

  // 1. A provider answer plus a remote track is not yet audio: stay "connecting" until ICE/DTLS connects.
  await start.click();
  await expect(status).toHaveText('Đang kết nối…');
  await expect.poll(()=>page.evaluate(()=>window.__peers.length)).toBe(1);
  await page.waitForTimeout(400);
  await expect(status).toHaveText('Đang kết nối…');
  await expect(captions).toHaveCount(0);
  await fits();
  await page.evaluate(()=>window.__link('connected'));
  await expect(status).toHaveText('Đang nghe');
  await expect(captions).toBeVisible();
  expect(creates()).toBe(1);

  // 2. A short "disconnected" keeps the mic and the provider generation, and recovers without any request.
  await page.evaluate(()=>window.__link('disconnected'));
  await expect(status).toHaveText('Kết nối chập chờn, đang chờ nối lại…');
  await expect(captions).toBeVisible();
  await page.waitForTimeout(1500);
  await page.evaluate(()=>window.__link('connected'));
  await expect(status).toHaveText('Đang nghe');
  await page.waitForTimeout(5000);
  await expect(status).toHaveText('Đang nghe');
  expect(await micStopped()).toBe(false);
  expect(await page.evaluate(()=>window.__peers.at(-1).closed ?? false)).toBe(false);
  expect([creates(),reconnects()]).toEqual([1,0]);
  await fits();

  // 3. A lasting outage ends local media after the grace period; reconnecting is explicit and reuses the call.
  await page.evaluate(()=>window.__link('disconnected'));
  await expect(status).toHaveText('Mất kết nối.',{timeout:8000});
  expect(await micStopped()).toBe(true);
  expect(await page.evaluate(()=>window.__peers.at(-1).closed)).toBe(true);
  await page.waitForTimeout(500);
  expect([creates(),reconnects()]).toEqual([1,0]);
  await fits();
  allowReconnect=false;
  await reconnect.click();
  await expect(page.getByText('Cuộc gọi đang tạm tắt.',{exact:true})).toBeVisible();
  expect(await micStopped()).toBe(true);
  expect(await page.evaluate(()=>window.__peers.length)).toBe(1);
  expect(reconnects()).toBe(0);
  allowReconnect=true;
  await reconnect.click();
  await expect(status).toHaveText('Đang kết nối…');
  await expect.poll(()=>page.evaluate(()=>window.__peers.length)).toBe(2);
  await page.evaluate(()=>window.__link('connected'));
  await expect(status).toHaveText('Đang nghe');
  expect([creates(),reconnects()]).toEqual([1,1]);
  expect(commands.find(command=>command.action==='reconnect').pathname).toBe('/api/speaking/calls/'+callId);

  // 4. "failed" is final at once; a link that never connects times out instead of pretending to be live.
  await page.evaluate(()=>window.__link('failed'));
  await expect(status).toHaveText('Mất kết nối.');
  expect(await micStopped()).toBe(true);
  await reconnect.click();
  await expect(status).toHaveText('Đang kết nối…');
  await page.waitForTimeout(6000);
  await expect(status).toHaveText('Đang kết nối…');
  await expect(captions).toHaveCount(0);
  await expect(status).toHaveText('Mất kết nối.',{timeout:10_000});
  expect(await micStopped()).toBe(true);
  expect([creates(),reconnects()]).toEqual([1,2]);
  expect(preflights).toEqual(['1','1','2']);

  // 5. Late events from a peer that was already replaced cannot revive or tear down the current state.
  await page.evaluate(()=>{for (const old of window.__peers) {old.connectionState='connected';old.onconnectionstatechange?.();}});
  await page.waitForTimeout(300);
  await expect(status).toHaveText('Mất kết nối.');

  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect.poll(()=>commands.some(command=>command.action==='end')).toBe(true);
  expect(creates()).toBe(1);
});

test('the real Worker supports old preflight URLs and denies stale, terminal and revoked reconnects',async({request,playwright,baseURL})=>{
  const origin={Origin:baseURL};
  const calls='/api/speaking/calls';
  const select=async id=>expect((await request.post('/api/profiles',{headers:origin,data:{action:'select',id}})).status()).toBe(200);
  await select('demo-adult');
  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  const startCall=()=>request.post(calls,{headers:origin,data:{
    subjectId:'sub_88888888888888888888',assignmentId:assigned,requestId:crypto.randomUUID(),consentVersion:2,offer,
  }});
  const start=await startCall();
  expect(start.status()).toBe(200);
  const first=await start.json();
  expect(first).toMatchObject({phase:'active',generation:1});
  const control=calls+'/'+first.id;
  const legacy=control+'?preflight=1';
  const preflight=async (generation,available)=>{
    const response=await request.get(generation===undefined ? legacy : legacy+'&generation='+generation);
    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']).toContain('no-store');
    expect(await response.json()).toEqual({callAvailable:available});
  };
  const reconnect=generation=>request.post(control,{headers:origin,data:{action:'reconnect',generation,offer}});
  await preflight(undefined,true);
  await preflight(1,true);
  for (const invalid of [0,2,'1.0','','1&generation=2']) await preflight(invalid,false);
  // A legacy preflight cannot authorize a reconnect with a mismatched POST generation.
  expect((await reconnect(2)).status()).toBe(409);

  const signedOut=await playwright.request.newContext({baseURL});
  try {
    expect((await signedOut.get(legacy)).status()).toBe(401);
    expect((await signedOut.post(control,{headers:origin,data:{action:'reconnect',generation:1,offer}})).status()).toBe(401);
  } finally {await signedOut.dispose();}
  await select('demo-ech');
  expect((await request.get(legacy+'&generation=1')).status()).toBe(404);
  expect((await reconnect(1)).status()).toBe(404);
  await select('demo-adult');

  // The already-loaded client still redials by sending its generation on POST.
  await preflight(undefined,true);
  const replacement=await reconnect(first.generation);
  expect(replacement.status()).toBe(200);
  const current=await replacement.json();
  expect(current).toMatchObject({id:first.id,phase:'active',generation:2,deadlineAt:first.deadlineAt});
  await preflight(first.generation,false);
  expect((await reconnect(first.generation)).status()).toBe(409);
  await preflight(current.generation,false);
  await preflight(undefined,false);
  expect((await reconnect(current.generation)).status()).toBe(409);
  const end=path=>request.post(path,{headers:origin,data:{action:'end'}});
  const ended=await end(control);
  expect(ended.status()).toBe(200);
  expect(await ended.json()).toMatchObject({phase:'closed'});
  await preflight(undefined,false);
  await preflight(current.generation,false);

  // Closing a generation-one room must also deny redial with budget still available.
  const next=await startCall();
  expect(next.status()).toBe(200);
  const open=await next.json();
  expect(open).toMatchObject({phase:'active',generation:1});
  const nextControl=calls+'/'+open.id;
  expect(await (await end(nextControl)).json()).toMatchObject({phase:'closed',generation:1});
  expect(await (await request.get(nextControl+'?preflight=1&generation=1')).json()).toEqual({callAvailable:false});
});

test('hiding or leaving during mic or offer opening cancels the attempt through foreground return',async({page})=>{
  const starts=[];
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.exposeFunction('recordOpeningStart',command=>{starts.push(command);});
  await page.addInitScript(()=>{
    const network=window.fetch.bind(window);
    window.fetch=async (input,init)=>{
      const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
      if (url.pathname==='/api/speaking/calls' && init?.method==='POST') {
        await window.recordOpeningStart(JSON.parse(init.body));
        return Response.json({error:'Unexpected start'},{status:503});
      }
      return network(input,init);
    };
  });
  await fakePeer(page);
  const start=await openPractice(page);
  for (const event of ['visibilitychange','pagehide']) {
    for (const hold of ['__holdMic','__holdOffer']) {
      await page.evaluate(hold=>{window[hold]=true;delete window.__releaseOpening;},hold);
      await start.click();
      await expect.poll(()=>page.evaluate(()=>typeof window.__releaseOpening)).toBe('function');
      await page.evaluate(event=>{
        if (event==='pagehide') {
          window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
        } else {
          Object.defineProperty(document,'hidden',{configurable:true,value:true});
          document.dispatchEvent(new Event('visibilitychange'));
          delete document.hidden;
          document.dispatchEvent(new Event('visibilitychange'));
        }
      },event);
      await expect(start).toBeEnabled();
      if (hold==='__holdOffer') {
        expect(await page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
        expect(await page.evaluate(()=>window.__peers.at(-1).closed)).toBe(true);
      }
      await page.evaluate(hold=>{window[hold]=false;window.__releaseOpening();},hold);
      await expect.poll(()=>page.evaluate(()=>window.__fakeMic.stopped)).toBe(true);
      await expect(start).toBeEnabled();
      expect(starts).toHaveLength(0);
    }
  }
  expect(await page.evaluate(()=>window.__peers.length)).toBe(2);
});

test('the real Worker applies one-open admission during an invalidated initial start',async({page,browserName})=>{
  // Split the two real orders across projects to stay within the fixture's per-learner quota.
  const admitAFirst=browserName==='webkit';
  const starts=await holdInitialStarts(page);
  const start=await openPractice(page);
  await start.click();
  await expect.poll(()=>starts.length).toBe(1);
  await backgroundAndReturn(page);
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(()=>starts.length).toBe(2);
  const [a,b]=starts;
  expect(a.requestId).not.toBe(b.requestId);
  const admitted=await (admitAFirst ? a : b).route.fetch();
  expect(admitted.status()).toBe(200);
  const admittedId=(await admitted.json()).id;
  const denied=await (admitAFirst ? b : a).route.fetch();
  expect(denied.status()).toBe(409);
  expect(await denied.json()).toMatchObject({error:'Cuộc gọi trước chưa đóng xong. Đợi vài giây rồi bấm Bắt đầu gọi lại.'});

  let liveId=admittedId;
  if (admitAFirst) {
    const staleEnd=page.waitForResponse(isEnd);
    await releaseStart(a,{response:admitted});
    const closed=await staleEnd;
    expect(new URL(closed.url()).pathname).toBe('/api/speaking/calls/'+admittedId);
    expect(await closed.json()).toMatchObject({id:admittedId,phase:'closed'});
    await releaseStart(b,{response:denied});
    await expect(start).toBeEnabled();
    await start.click();
    await expect.poll(()=>starts.length).toBe(3);
    const retry=starts[2];
    expect(retry.requestId).toBe(b.requestId);
    const reopened=await retry.route.fetch();
    expect(reopened.status()).toBe(200);
    liveId=(await reopened.json()).id;
    expect(liveId).not.toBe(admittedId);
    await releaseStart(retry,{response:reopened});
  } else {
    await releaseStart(b,{response:admitted});
    await releaseStart(a,{response:denied});
  }
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.locator('.speaking-state')).toHaveText('Đang nghe');
  const live=await page.request.get('/api/speaking/calls/'+liveId);
  expect(live.status()).toBe(200);
  expect(await live.json()).toMatchObject({id:liveId,phase:'active'});
  const currentEnd=page.waitForResponse(isEnd);
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  const closed=await currentEnd;
  expect(new URL(closed.url()).pathname).toBe('/api/speaking/calls/'+liveId);
  expect(await closed.json()).toMatchObject({id:liveId,phase:'closed'});
});
