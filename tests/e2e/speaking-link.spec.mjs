import {expect,test} from '@playwright/test';

// Synthetic WebRTC link states only: no microphone, provider or real call is used.
const assigned='la_99999999999999999999';
const callId='sp_22222222222222222222';

test('the call is live only with connected media, rides out short drops and never creates a second call',async({page})=>{
  const commands=[];
  let generation=0;
  let allowReconnect=true;
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.exposeFunction('syntheticLinkResponse',async (pathname,command,preflight)=>{
    if (preflight) return {callAvailable:allowReconnect};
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
    window.__manualPeer=true;
    const network=window.fetch.bind(window);
    window.fetch=async (input,init)=>{
      const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
      if (url.origin!==window.location.origin || !url.pathname.startsWith('/api/speaking/calls')) return network(input,init);
      return Response.json(await window.syntheticLinkResponse(url.pathname,init?.body ? JSON.parse(init.body) : null,url.searchParams.get('preflight')==='1'));
    };
    window.__fakeMic={enabled:true,stopped:false,stop(){this.stopped=true;}};
    const stream={getTracks:()=>[window.__fakeMic],getAudioTracks:()=>[window.__fakeMic]};
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{window.__fakeMic.stopped=false;return stream;}}});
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

  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?noi='+assigned);
  await page.getByRole('checkbox').check();
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();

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

  // 5. Late events from a peer that was already replaced cannot revive or tear down the current state.
  await page.evaluate(()=>{for (const old of window.__peers) {old.connectionState='connected';old.onconnectionstatechange?.();}});
  await page.waitForTimeout(300);
  await expect(status).toHaveText('Mất kết nối.');

  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
  await expect.poll(()=>commands.some(command=>command.action==='end')).toBe(true);
  expect(creates()).toBe(1);
});
