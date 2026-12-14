import { deskReady } from './room.mjs';
import { assigned, mailbox, resetMail } from './speaking-owner-fixture.mjs';
import {writeFile} from 'node:fs/promises';
import {chromium,expect,test} from '@playwright/test';

// Live captions follow the newest line inside their own box on a phone-width screen, never by scrolling the page,
// and stop following while the learner reads back. Synthetic call: fake peer, mic and audio; no provider, no real mic.

const line=(n,who=n%2 ? 'learner' : 'bot')=>({who,id:'synthetic-'+n,at:n*1000,end:n*1000+500,
  text:(who==='bot' ? 'Guten Tag, wann passt es Ihnen am besten? ' : 'Am Donnerstag um halb elf, bitte. ')+'#'+n});

async function mockCall(page) {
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
}

async function openSpeakingLesson(page) {
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await page.goto('/?noi='+assigned);
  await page.getByRole('button',{name:'Mở Cài đặt Bài Nói'}).click();
  const settings=page.getByRole('dialog',{name:'Hồ sơ'});
  await settings.getByRole('button',{name:'Gửi mã qua email'}).click();
  const code=settings.getByLabel('Mã xác minh');
  await expect(code).toBeVisible();
  await code.fill((await mailbox(page.request)).code);
  await settings.getByRole('button',{name:'Đăng nhập Bài Nói'}).click();
  await expect(settings.getByRole('button',{name:'Đăng xuất trên máy này'})).toBeVisible();
  const enabled=settings.getByText('Bài Nói đang bật cho các sổ phù hợp của hồ sơ.');
  const enable=settings.getByRole('button',{name:'Bật Bài Nói',exact:true});
  await expect(enabled.or(enable)).toBeVisible();
  if (await enable.isVisible()) {
    await settings.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý.'}).check();
    await enable.click();
    await expect(enabled).toBeVisible();
  }
  await page.keyboard.press('Escape');
}

test.beforeEach(async({page})=>mockCall(page));

test('live captions follow the newest line inside the caption box and respect reading back',async ({page,browserName})=>{
  await openSpeakingLesson(page);
  await page.getByRole('button',{name:'Bắt đầu gọi'}).click();
  await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();

  const dock=page.getByRole('group',{name:'Điều khiển cuộc gọi'});
  const glass=()=>dock.evaluate(el=>getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter);
  expect(await glass()).toContain('blur');
  if (browserName==='chromium') {
    const devtools=await page.context().newCDPSession(page);
    await devtools.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
    await expect.poll(glass).toBe('none');
    await expect(dock).toHaveCSS('background-color','rgb(252, 246, 235)');
    await devtools.send('Emulation.setEmulatedMedia',{features:[]});
    await devtools.detach();
  }
  await expect(page.locator('meta[name=viewport]')).toHaveAttribute('content',/viewport-fit=cover/);
  // Earlier captions already exist when captions are switched on.
  await page.evaluate(lines=>{window.__caps=lines;},Array.from({length:12},(_,n)=>line(n)));
  const pageScroll=()=>page.evaluate(()=>[window.scrollY,document.scrollingElement.scrollTop,document.querySelector('dialog.speaking-screen').scrollTop]);
  const before=await pageScroll();
  await page.getByRole('button',{name:'Phụ đề',exact:true}).click();
  const hints=page.getByRole('button',{name:'Gợi ý',exact:true});
  await hints.click();
  const panel=page.getByRole('region',{name:'Gợi ý cho lượt nói'});
  const sample=panel.getByRole('button',{name:'Xem câu mẫu'});
  await sample.focus();
  const stableStage=await page.locator('.speaking-stage').boundingBox();
  const stableDock=await page.locator('.speaking-controls').boundingBox();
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

  await expect(sample).toBeFocused();
  expect(await page.locator('.speaking-stage').boundingBox()).toEqual(stableStage);
  expect(await page.locator('.speaking-controls').boundingBox()).toEqual(stableDock);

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

  // Nonzero notch/home-indicator insets and small browser heights. Only panel interiors may scroll.
  await page.locator('.speaking-screen').evaluate(el=>{
    el.style.setProperty('--call-safe-top','20px');
    el.style.setProperty('--call-safe-left','18px');
    el.style.setProperty('--call-safe-right','18px');
    el.style.setProperty('--call-safe-bottom','24px');
  });
  const longGerman='Am Wochenende möchte ich zuerst in die Bibliothek gehen und danach mit einer Freundin über unsere Pläne für die nächste Woche sprechen. ';
  await page.evaluate(text=>{window.__caps.push({who:'bot',id:'long-last',at:20000,end:22000,text});},longGerman.repeat(3));
  await expect(box).toContainText('über unsere Pläne');
  const dockButtons=dock.getByRole('button');
  await page.emulateMedia({reducedMotion:'reduce'});
  const textSize=await page.addStyleTag({content:'html {font-size:100% !important}'});
  for (const zoom of [100,125]) {
    await textSize.evaluate((style,percent)=>{style.textContent='html {font-size:'+percent+'% !important}';},zoom);
    for (const [width,height] of [[320,460],[320,568],[568,320],[390,590],[844,390],[1280,800]]) {
      await test.step(`${width}×${height} at ${zoom}% text`,async()=>{
        await page.setViewportSize({width,height});
        await expect(cc).toHaveAttribute('aria-pressed','true');
        await expect(hints).toHaveAttribute('aria-pressed','true');

        // Start at the top after a resize. Opening both panels leaves live text visible.
        await page.locator('.speaking-reading').evaluate(el=>{el.scrollTop=0;});
        const clientHeight=await box.evaluate(list=>list.clientHeight);
        const lineHeight=await box.evaluate(list=>parseFloat(getComputedStyle(list).lineHeight));
        expect(clientHeight).toBeGreaterThanOrEqual(lineHeight);
        await expect(box).toBeInViewport({ratio:0.99});

        await sample.click();
        await expect(panel.getByText('Wäre ein Termin … möglich?')).toBeInViewport();
        await panel.getByRole('button',{name:'Ẩn câu mẫu'}).click();
        // Keyboard focus must bring the list back into view after reading the hints.
        await box.focus();
        await expect(box).toBeFocused();
        await expect(box).toBeInViewport({ratio:0.99});

        await expect(dock).toBeInViewport({ratio:1});
        await expect(dockButtons).toHaveCount(4);
        for (const button of await dockButtons.all()) {
          const hit=await button.evaluate(el=>{
            const {x,y,width,height,right,bottom}=el.getBoundingClientRect();
            const target=document.elementFromPoint(x+width/2,y+height/2);
            return {x,width,height,right,bottom,reachable:el.contains(target)};
          });
          expect(hit.width).toBeGreaterThanOrEqual(44);
          expect(hit.height).toBeGreaterThanOrEqual(44);
          expect(hit.x).toBeGreaterThanOrEqual(18);
          expect(hit.right).toBeLessThanOrEqual(width-18);
          expect(hit.bottom).toBeLessThanOrEqual(height-24);
          expect(hit.reachable).toBe(true);
        }
        expect(await pageScroll()).toEqual(before);
      });
    }
  }
  await panel.getByRole('button',{name:'Đóng gợi ý'}).click();
  await expect(hints).toBeFocused();
  await page.keyboard.press(browserName==='webkit' ? 'Alt+Tab' : 'Tab');
  const end=page.getByRole('button',{name:'Kết thúc',exact:true});
  await expect(end).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog',{name:'Bột'})).toHaveCount(0);
  await expect(page.locator('meta[name=viewport]')).not.toHaveAttribute('content',/viewport-fit=cover/);
});

test('a legacy Mandarin brief without authored fragments keeps its own goal and omits the sample',async({page})=>{
  await page.route('/api/speaking/'+assigned,async route=>{
    const response=await route.fetch();
    const brief=await response.json();
    delete brief.scenario.aid;
    brief.scenario.locale='zh-CN';
    brief.scenario.title='Hỏi đường';
    brief.scenario.goal='Hỏi đường đến thư viện.';
    await route.fulfill({response,json:brief});
  });
  await openSpeakingLesson(page);
  await page.getByRole('button',{name:'Bắt đầu gọi'}).click();
  const screen=page.getByRole('dialog',{name:'Bột'});
  await screen.getByRole('button',{name:'Gợi ý',exact:true}).click();
  const panel=screen.getByRole('region',{name:'Gợi ý cho lượt nói'});
  await expect(panel).toContainText('Hỏi đường đến thư viện.');
  await expect(panel.getByRole('button',{name:'Xem câu mẫu'})).toHaveCount(0);
  await expect(panel.getByRole('list')).toHaveCount(0);
  await expect(screen).not.toContainText(/Deutsch|Termin|möchte/);
  await screen.getByRole('button',{name:'Kết thúc'}).click();
  await expect(screen).toHaveCount(0);
});

test('native 200% desktop zoom reflows both panels and leaves the dock reachable',async({browserName,baseURL},testInfo)=>{
  test.skip(browserName!=='chromium','Native Chrome zoom is exercised in a disposable desktop profile.');
  // Clear the phone project's emulation so that the layout viewport and Chrome's drawable surface agree.
  const context=await chromium.launchPersistentContext('',{
    channel:'chromium',headless:true,baseURL,viewport:null,screen:undefined,deviceScaleFactor:undefined,
    isMobile:false,hasTouch:false,userAgent:undefined,args:['--window-size=1280,920'],
  });
  try {
    const page=await context.newPage();
    await mockCall(page);
    await openSpeakingLesson(page);
    const original=await page.evaluate(()=>innerWidth);
    const settings=await context.newPage();
    await settings.goto('chrome://settings/appearance');
    await settings.evaluate(()=>chrome.settingsPrivate.setDefaultZoom(2));
    await settings.close();
    await page.bringToFront();
    await expect.poll(()=>page.evaluate(()=>innerWidth)).toBe(Math.round(original/2));
    await page.getByRole('button',{name:'Bắt đầu gọi'}).click();
    const screen=page.getByRole('dialog',{name:'Bột'});
    await expect(screen.getByRole('button',{name:'Tắt mic'})).toBeEnabled();
    const status=await screen.locator('.speaking-state').boundingBox();
    const dock=await screen.locator('.speaking-controls').boundingBox();
    expect(status.y+status.height).toBeLessThanOrEqual(dock.y);
    await page.evaluate(()=>{window.__caps=[{who:'bot',id:'greeting',at:100,end:500,text:'Was möchtest du am Wochenende zusammen mit deinen Freunden unternehmen?'}];});
    await screen.getByRole('button',{name:'Phụ đề'}).click();
    await screen.getByRole('button',{name:'Gợi ý',exact:true}).click();
    await screen.getByRole('button',{name:'Xem câu mẫu'}).click();
    const geometry=await screen.evaluate(el=>{
      const buttons=[...el.querySelectorAll('.speaking-controls button')];
      const rects=buttons.map(button=>button.getBoundingClientRect());
      return {width:el.scrollWidth-el.clientWidth,height:el.scrollHeight-el.clientHeight,
        row:rects.every(r=>r.y===rects[0].y && r.width>=44 && r.height>=44),
        fits:rects.every(r=>r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight),
        reachable:buttons.every((button,i)=>button.contains(document.elementFromPoint(rects[i].x+rects[i].width/2,rects[i].y+rects[i].height/2)))};
    });
    expect(geometry).toEqual({width:0,height:0,row:true,fits:true,reachable:true});
    await expect(screen.getByText('Wäre ein Termin … möglich?')).toBeInViewport();
    // Capture Chrome's visible surface directly. A document-coordinate clip can shift a zoomed viewport.
    const devtools=await context.newCDPSession(page);
    const shot=await devtools.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    const png=Buffer.from(shot.data,'base64');
    const pixels=await page.evaluate(()=>[innerWidth*devicePixelRatio,innerHeight*devicePixelRatio]);
    expect(Math.abs(png.readUInt32BE(16)-pixels[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(png.readUInt32BE(20)-pixels[1])).toBeLessThanOrEqual(1);
    await writeFile(testInfo.outputPath('native-200-percent.png'),png);
    await devtools.detach();
    await screen.getByRole('button',{name:'Đóng gợi ý'}).click();
    await expect(screen.getByRole('button',{name:'Gợi ý',exact:true})).toBeFocused();
    await screen.getByRole('button',{name:'Kết thúc'}).click();
    await expect(screen).toHaveCount(0);
  } finally {await context.close();}
});
