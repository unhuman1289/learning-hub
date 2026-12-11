import {expect,test} from '@playwright/test';

// Live captions follow the newest line inside their own box on a phone-width screen, never by scrolling the page,
// and stop following while the learner reads back. Synthetic call: fake peer, mic and audio; no provider, no real mic.
const assigned='la_99999999999999999999';

const line=(n,who=n%2 ? 'learner' : 'bot')=>({who,id:'synthetic-'+n,at:n*1000,end:n*1000+500,
  text:(who==='bot' ? 'Guten Tag, wann passt es Ihnen am besten? ' : 'Am Donnerstag um halb elf, bitte. ')+'#'+n});

test('live captions follow the newest line inside the caption box and respect reading back',async ({page})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.addInitScript(()=>{
    window.__caps=[];
    const network=window.fetch.bind(window);
    window.fetch=async (input,init)=>{
      const url=new URL(typeof input==='string' ? input : input.url ?? input,window.location.href);
      if (url.origin===window.location.origin && url.pathname.startsWith('/api/speaking/calls')) {
        const body=init?.body ? JSON.parse(init.body) : null;
        const now=Date.now();
        const core={id:'sp_22222222222222222222',phase:'active',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now};
        if (url.pathname==='/api/speaking/calls/pending') return Response.json({pending:false});
        if (url.pathname==='/api/speaking/calls') return Response.json({...core,answer:'synthetic-sdp'});
        if (body?.action==='captions') return Response.json({accepted:true,captions:window.__caps});
        if (body?.action==='playback') return Response.json({accepted:true});
        return Response.json({...core,phase:'closed'});
      }
      return network(input,init);
    };
    window.__mic={enabled:true,stop(){}};
    const stream={getTracks:()=>[window.__mic],getAudioTracks:()=>[window.__mic]};
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>stream}});
    HTMLMediaElement.prototype.play=async()=>{};
    HTMLMediaElement.prototype.pause=()=>{};
    window.AudioContext=class {
      state='running';
      createAnalyser(){return {fftSize:512,getByteTimeDomainData(samples){samples.fill(128);}};}
      createMediaStreamSource(){return {connect(){}};}
      async resume(){}
      async close(){}
    };
    window.RTCPeerConnection=class {
      iceGatheringState='complete';
      connectionState='new';
      createDataChannel(){return {};}
      addTrack(){}
      async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}
      async setLocalDescription(description){this.localDescription=description;}
      async setRemoteDescription(){
        this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});
        setTimeout(()=>{this.connectionState='connected';this.onconnectionstatechange?.();},50);
      }
      close(){this.connectionState='closed';}
    };
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
  await page.goto('/?noi='+assigned);
  await page.getByRole('checkbox').check();
  await page.getByRole('button',{name:'Bắt đầu gọi'}).click();
  await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();

  // Earlier captions already exist when captions are switched on.
  await page.evaluate(lines=>{window.__caps=lines;},Array.from({length:12},(_,n)=>line(n)));
  const pageScroll=()=>page.evaluate(()=>[window.scrollY,document.scrollingElement.scrollTop,document.querySelector('dialog.speaking-screen').scrollTop]);
  const before=await pageScroll();
  await page.getByRole('button',{name:'Phụ đề',exact:true}).click();
  const box=page.getByRole('list',{name:'Phụ đề đang chạy'});
  await expect(box).toContainText('#11');
  const metrics=()=>box.evaluate(list=>({top:list.scrollTop,gap:list.scrollHeight-list.scrollTop-list.clientHeight,
    height:list.scrollHeight,client:list.clientHeight}));
  const first=await metrics();
  expect(first.height).toBeGreaterThan(first.client);
  expect(first.gap).toBeLessThanOrEqual(8);

  // A longer last line (same line count) and new lines both keep the newest text in view.
  await page.evaluate(next=>{
    const last=window.__caps.at(-1);
    window.__caps=[...window.__caps,{...last,id:'synthetic-grow',at:last.end+100,end:last.end+900,text:' und noch ein langer Nachsatz, damit die Zeile umbricht'}];
    window.__next=next;
  },line(12));
  await expect(box).toContainText('Nachsatz');
  await expect.poll(async()=>(await metrics()).gap).toBeLessThanOrEqual(8);
  const grown=await metrics();
  expect(grown.height).toBeGreaterThan(first.height);
  await page.evaluate(()=>{window.__caps=[...window.__caps,window.__next];});
  await expect(box).toContainText('#12');
  await expect.poll(async()=>(await metrics()).gap).toBeLessThanOrEqual(8);

  // Reading back: following stops, new lines do not pull the box down, and "Mới nhất" brings it back.
  await box.evaluate(list=>{list.scrollTop=0;list.dispatchEvent(new Event('scroll'));});
  const latest=page.getByRole('button',{name:'Mới nhất ↓'});
  await expect(latest).toBeVisible();
  await page.evaluate(more=>{window.__caps=[...window.__caps,...more];},[line(13),line(14)]);
  await expect(box).toContainText('#14');
  await page.waitForTimeout(1200);
  expect((await metrics()).top).toBe(0);
  await latest.click();
  await expect(latest).toHaveCount(0);
  await expect.poll(async()=>(await metrics()).gap).toBeLessThanOrEqual(8);
  await page.evaluate(more=>{window.__caps=[...window.__caps,...more];},[line(15)]);
  await expect(box).toContainText('#15');
  await expect.poll(async()=>(await metrics()).gap).toBeLessThanOrEqual(8);

  // Switched off and on again later: it opens at the newest line.
  const cc=page.getByRole('button',{name:'Phụ đề',exact:true});
  await cc.click();
  await expect(box).toHaveCount(0);
  await page.evaluate(more=>{window.__caps=[...window.__caps,...more];},[line(16),line(17)]);
  await cc.click();
  await expect(box).toContainText('#17');
  await expect.poll(async()=>(await metrics()).gap).toBeLessThanOrEqual(8);

  // Only the caption box moved: not the page, not the call screen, and nothing wider than the phone.
  expect(await pageScroll()).toEqual(before);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  const rect=await box.boundingBox();
  const viewport=page.viewportSize();
  expect(rect.x).toBeGreaterThanOrEqual(0);
  expect(rect.x+rect.width).toBeLessThanOrEqual(viewport.width+1);
  expect(rect.y+rect.height).toBeLessThanOrEqual(viewport.height+1);
});
