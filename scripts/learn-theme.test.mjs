// Run from repository root. No server, persistent profile, or request passthrough.
import { build } from 'esbuild';
import { chromium, webkit } from '@playwright/test';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const out = 'private-data/theme/'+execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
await mkdir(out, { recursive: true });
const id = 'les_00000000000000000015';
const lesson = {
  id, subjectId: 'sub_dddddddddddddddddddd', subjectTitle: 'Deutsch', template: 'skill',
  title: 'Hẹn nhau ở ga tàu', objective: 'Dùng können để đề nghị một giờ gặp nhau.', estMinutes: 8,
  sections: [{ heading: 'Đổi giờ hẹn', text: 'Đặt động từ nguyên mẫu ở cuối câu.\nKönnen wir uns um zehn Uhr treffen?' }],
  draft: {}, draftRevision: 0, completedAt: null, listen_log: {}, sources: [],
  items: ['Bạn có thể đến lúc mười giờ. Viết một câu bắt đầu bằng Ich.',
    'Hỏi xem Lena có thể đợi ở ga không.', 'Đề nghị gặp nhau vào chiều mai.'].map((prompt, i) => ({
    id: 'i' + (i + 1), input: 'long', prompt, revealed: { hints: [], solutionSeen: false }, hints: [], skills: [],
  })),
};
const study = { day: '2026-12-23', seconds: {}, targetMinutes: 60 };
const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client';
    import Home from './app/home-client';
    createRoot(document.querySelector('#demo')).render(
      <Home userId="demo" userEmail="" userName="An" userRole="learner" profileMode />
    );` },
  bundle: true, write: false, outdir: out, jsx: 'automatic', external: ['/textures/*', '/cursors/*'],
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'unused-auth', setup(b) {
    b.onResolve({ filter: /components\/auth-controls$/ }, () => ({ path: 'unused', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default function Unused(){return null}' }));
  } }],
});
const asset = ext => bundle.outputFiles.find(f => f.path.endsWith(ext)).text;
const from = 'app/globals.css';
const css = (await postcss([tailwind()]).process((await readFile(from,'utf8')).replace(/^@import url.*$/m,''), { from })).css;
const origin = 'https://learn.invalid';
async function mock(route) {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  const path = url.pathname;
  if (path === '/') return route.fulfill({ contentType:'text/html', body:
    '<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/demo.css"><div id="demo"></div><script src="/demo.js"></script></html>' });
  if (path === '/demo.css') return route.fulfill({ contentType:'text/css', body: css + '\n' + asset('.css') });
  if (path === '/demo.js') return route.fulfill({ contentType:'text/javascript', body:asset('.js') });
  if (/^\/textures\/[\w-]+\.svg$/.test(path)) return route.fulfill({ path:'public'+path });
  const json = path === '/api/lessons/'+id ? { lesson, submissions: [], study }
    : path.endsWith('/tutor') ? { enabled:true, turns:[], remaining:20 }
    : path === '/api/study' ? study : null;
  return json ? route.fulfill({ json, headers:{'X-LH-Profile':'demo'} }) : route.abort();
}
// Sample the rendered pixels at DPR 1 so the backdrop, blur and alpha are included.
function pixels(png,width,height) {
  const rgb = execFileSync('magick', ['png:-', '-depth', '8', 'rgb:-'], { input: png, maxBuffer: 5000000 });
  assert.equal(rgb.length, width * height * 3);
  return (x, y) => Array.from(rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3));
}
function contrast(a, b) {
  const luminance = rgb => rgb.reduce((sum, byte, i) => {
    const v = byte / 255;
    return sum + [.2126, .7152, .0722][i] * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  }, .05);
  const ratio = luminance(a) / luminance(b);
  return Math.max(ratio, 1 / ratio);
}
async function adaptive(browser,engine,width) {
  const dir = out + '/' + engine + '-' + width;
  const height = width===390 ? 844 : 800;
  const pixelsAt = png => pixels(png,width,height);
  await mkdir(dir, {recursive:true});
  const viewport = {width,height};
  const page = await browser.newPage({viewport, isMobile:width<600, hasTouch:width<600, deviceScaleFactor:1, serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', mock);
  const cdp = engine==='chromium' ? await page.context().newCDPSession(page) : null;
  const dock = page.locator('.reader-dock');
  const bot = page.locator('.reader-bot-trigger');
  const buttons = dock.locator('button');
  const report = {version:browser.version(), viewport, samples:[], live:[]};
  const media = async (scheme, reduce = '') => {
    if (!cdp) await page.emulateMedia({colorScheme:scheme,reducedMotion:reduce==='motion'?'reduce':'no-preference'});
    else await cdp.send('Emulation.setEmulatedMedia',{features:[
      {name:'prefers-color-scheme', value:scheme},
      ...['transparency','motion'].map(key => ({name:'prefers-reduced-'+key,
        value:key === reduce ? 'reduce' : 'no-preference'})),
    ]});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const state = await dock.evaluate(el => ({
      dark:matchMedia('(prefers-color-scheme: dark)').matches,
      motion:matchMedia('(prefers-reduced-motion: reduce)').matches,
      transparencyKnown:matchMedia('(prefers-reduced-transparency:reduce)').matches ||
        matchMedia('(prefers-reduced-transparency:no-preference)').matches,
      glass:matchMedia('(prefers-reduced-transparency:no-preference) and (prefers-contrast:no-preference) and (forced-colors:none)').matches && CSS.supports('backdrop-filter','blur(8px)'),
      overflow:document.documentElement.scrollWidth-innerWidth,
      transparency:matchMedia('(prefers-reduced-transparency: reduce)').matches,
      background:getComputedStyle(el).backgroundColor, blur:getComputedStyle(el).backdropFilter,
    }));
    assert.equal(state.dark,scheme==='dark');
    assert.equal(state.motion,reduce==='motion');
    assert.equal(state.overflow,0);
    if (cdp) assert.equal(state.transparency,reduce==='transparency');
    assert.equal(state.blur,state.glass?'blur(8px)':'none');
    assert(state.background.startsWith((state.glass?'rgba(':'rgb(')+(state.dark?'66, 44, 42':'247, 236, 219')));
    assert(await bot.evaluate(el=>{
      const r=el.getBoundingClientRect();
      return r.bottom<=innerHeight && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    return state;
  };
  await page.goto(origin+'/?bai2='+id);
  await dock.waitFor();

  await page.waitForTimeout(600);
  for (const scheme of ['light','dark']) {
    for (const reduce of ['', ...(cdp?['transparency']:[]), 'motion']) {
      const state = await media(scheme, reduce);
      const name = scheme + (reduce ? '-'+reduce : '');
      await page.mouse.move(0,0);
      await page.evaluate(()=>document.activeElement?.blur());
      assert.equal(await page.locator(':focus-visible').count(),0);
      const plain = pixelsAt(await page.screenshot({path:dir+'/'+name+'.png'}));
      const labels = await buttons.evaluateAll(nodes => nodes.map(el => {
        const {x,y,width,height} = el.getBoundingClientRect();
        return {label:el.innerText, x,y,width,height, ink:getComputedStyle(el).color.match(/\d+/g).map(Number)};
      }));
      assert.equal(labels.length,3);
      assert(await buttons.evaluateAll(nodes=>nodes.every(el=>{
        const {x,y,width,height}=el.getBoundingClientRect();
        return width>=44 && height>=44 && el.contains(document.elementFromPoint(x+width/2,y+height/2));
      })));
      // Remove only ink for a clean background under the full label area.
      await buttons.evaluateAll(nodes=>nodes.forEach(el=>el.style.color='transparent'));
      const bg = pixelsAt(await page.screenshot());
      await buttons.evaluateAll(nodes=>nodes.forEach(el=>el.style.removeProperty('color')));
      await buttons.nth(1).focus();
      await page.keyboard.press(cdp?'Shift+Tab':'Alt+Shift+Tab');
      for (const [i,label] of labels.entries()) {
        if (i) await page.keyboard.press(cdp?'Tab':'Alt+Tab');
        assert(await buttons.nth(i).evaluate(el=>el.matches(':focus-visible') && getComputedStyle(el).outlineWidth==='2px'),await page.evaluate(()=>document.activeElement.outerHTML.slice(0,200)));
        const {x,y,width,height,ink} = label;
        const focused = pixelsAt(await page.screenshot());
        let min = Infinity;
        for (let j=Math.ceil(y+9);j<y+height-9;j++) {
          for (let k=Math.ceil(x+7);k<x+width-7;k++) {
            const color = bg(k,j);
            const ratio = contrast(ink,color);
            if (ratio<min) { min=ratio; label.background=color; }
          }
        }
        const mid=Math.floor(x+width/2), top=Math.round(y)-2;
        label.textRatio=+min.toFixed(3);
        label.ring=focused(mid,top);
        label.underRing=plain(mid,top);
        label.focusRatio=+contrast(label.ring,label.underRing).toFixed(3);
        assert(min>=4.5 && label.focusRatio>=3, JSON.stringify(label));
      }
      const sample = {name,state,labels};
      report.samples.push(sample);
      if (reduce || !cdp) {
        await page.keyboard.press(cdp?'Shift+Tab':'Alt+Shift+Tab');
        await page.keyboard.press(cdp?'Shift+Tab':'Alt+Shift+Tab');
        await page.evaluate(()=>{
          window.turns=[];
          window.observer = new MutationObserver(records=>window.turns.push(...records.map(r=>r.attributeName)));
          window.observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-lesson-turn']});
        });
        await page.keyboard.press('Enter');
        await dock.locator('button:first-child[aria-current="page"]').waitFor();
        await page.waitForSelector('html[data-lesson-turn]',{state:'detached'});
        sample.turn = await page.evaluate(()=>{ window.observer.disconnect(); return window.turns.length>0; });
        assert.equal(sample.turn,reduce!=='motion');
        await buttons.nth(1).click();
        await dock.locator('button:nth-child(2)[aria-current="page"]').waitFor();
        await page.waitForSelector('html[data-lesson-turn]',{state:'detached'});
      }
    }
  }
  await media('light');
  await page.getByRole('button',{name:'Bắt đầu bài'}).click();
  const field = page.locator('[data-active] textarea:visible').first();
  await field.waitFor();
  await page.waitForSelector('html[data-lesson-turn]',{state:'detached'});
  await field.focus();
  await page.keyboard.type('Ich kann um zehn Uhr kommen.');
  await page.waitForTimeout(1000);
  const handle = await field.elementHandle();
  await page.evaluate(()=>{
    window.shifts = [];
    if (!PerformanceObserver.supportedEntryTypes.includes('layout-shift')) return;
    const observer = new PerformanceObserver(list=>window.shifts.push(...list.getEntries().map(e=>e.value)));
    observer.observe({type:'layout-shift'});
  });
  for (const scheme of ['light','dark','light']) {
    const state = await media(scheme);
    const snapshot = await handle.evaluate(el=>({
      connected:el.isConnected, focused:document.activeElement===el, draft:el.value,
      question:el.closest('[data-lesson-item]')?.dataset.lessonItem,
      current:document.querySelector('.reader-dock [aria-current]').innerText,
      scroll:[scrollX,scrollY], url:location.href,
      layout:['.lesson-flow-leaf','.lesson-flow-curl','.reader-dock','.reader-bot-trigger','[data-active] textarea']
        .map(s=>document.querySelector(s).getBoundingClientRect().toJSON()),
    }));
    assert(snapshot.connected && snapshot.focused && snapshot.question && snapshot.current==='Bài làm',JSON.stringify(snapshot));
    assert.equal(snapshot.draft,'Ich kann um zehn Uhr kommen.');
    if (report.live.length) assert.deepEqual(snapshot,report.live[0].snapshot);
    report.live.push({scheme,state,snapshot});
  }
  await page.keyboard.type(' Weiter');
  assert.equal(await field.inputValue(),'Ich kann um zehn Uhr kommen. Weiter');
  report.shifts = await page.evaluate(()=>window.shifts);
  assert.deepEqual(report.shifts,[]);
  assert.deepEqual(errors,[]);
  await writeFile(dir+'/metrics.json',JSON.stringify(report,null,2)+'\n');
  console.log(dir,report.version,report.samples.map(({name,state,labels,turn})=>[name,state.blur,Math.min(...labels.map(x=>x.textRatio)),Math.min(...labels.map(x=>x.focusRatio)),turn]));
  await page.close();
}

// Exercise the real feedback poll and reader. Only the API replies and sprite pixels are synthetic.
async function motionChecks(browser,engine,mode) {
  const page = await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',
    reducedMotion:mode==='reduce'?'reduce':'no-preference'});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.log(e.message,e.stack?.slice(0,200))});
  await page.addInitScript(({id,mode})=>{
    localStorage.setItem('lh:lesson-position:'+JSON.stringify(['demo',null,id]),
      JSON.stringify({position:'item:i1',expiresAt:Date.now()+60000}));
    if (mode==='low') Object.defineProperty(navigator,'deviceMemory',{value:2});
    window.marks=[];
    const animate=Element.prototype.animate;
    Element.prototype.animate=function(frames,options) {
      const animation=animate.call(this,frames,options);
      if (this.closest('[role=status]')) window.marks.push({
        item:this.closest('[data-lesson-item]')?.dataset.lessonItem,
        active:!!this.closest('[data-active]'),duration:animation.effect.getTiming().duration,frames,
      });
      return animation;
    };
  },{id,mode});
  let ready=mode==='history';
  const submissions=()=>[{
    id:'submission', replayed:mode==='replay' && ready, status:ready?'graded':'grading',job_status:ready?'succeeded':'queued',
    attempts:['i1','i2'].map(item_id=>({id:'try'+item_id,item_id,answer:'Ich kann.',attempt_no:1,
      support:'none',status:ready?'graded':'pending',assessment_state:ready?'ready':'grading',
      feedback:ready?'Prima':null,result:ready?'correct':null})),
  }];
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if (url.origin!==origin) return route.abort();
    if (url.pathname.startsWith('/api/tutor/sprite/')) {
      if (mode==='low' && !url.pathname.includes('/v2/')) return route.abort();
      return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="40"><rect width="240" height="40" fill="brown"/></svg>'});
    }
    if ([origin+'/api/lessons/'+id,origin+'/api/lessons/'+id+'/feedback'].includes(url.origin+url.pathname)) {
      return route.fulfill({headers:{'X-LH-Profile':'demo'},json:url.searchParams.has('watch')?
        {changed:ready}:{lesson,study,submissions:submissions()}});
    }
    return mock(route);
  });
  await page.goto(origin+'/?bai2='+id);
  const status=page.locator('[data-active] .lesson-item [role=status].scroll-mt-24');
  await status.waitFor();
  const pet=page.locator('.reader-bot-trigger img');
  await pet.waitFor();
  if (mode==='low') await page.waitForSelector('img[data-pet-set=v2]');
  const idle=await pet.elementHandle();
  assert.equal(await idle.evaluate(el=>getComputedStyle(el).animationName),mode==='reduce'?'none':'tutor-frames');
  if (mode!=='reduce') assert.equal(await idle.evaluate(el=>getComputedStyle(el).animationIterationCount),'2');
  await status.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1600);
  assert(await idle.evaluate(el=>el.isConnected && !el.getAnimations().length && getComputedStyle(el).transform==='none'));
  assert.deepEqual(await page.evaluate(()=>window.marks),[]);
  ready=true;
  // Let the ordinary feedback poll run. A visibility change also revalidates and remounts the reader.
  await status.getByText('Prima').waitFor();
  await page.waitForTimeout(300);
  const marks=await page.evaluate(()=>window.marks);
  assert.equal(marks.length,['history','reduce','replay'].includes(mode)?0:1,JSON.stringify(marks));
  if (marks.length) {
    assert.equal(marks[0].duration,220);
    assert.equal(marks[0].item,'1');
    assert(marks[0].active);
    assert.deepEqual(Object.keys(marks[0].frames[0]).sort(),['opacity','transform']);
  }
  if (mode==='history' && engine==='chromium') {
    // The old delayed idle row used to restart the animation after twenty seconds.
    await page.waitForTimeout(20500);
    await page.keyboard.press('Shift');
    assert(await idle.evaluate(el=>el.isConnected && !el.getAnimations().length));
  }
  await page.screenshot({path:out+'/'+engine+'-'+mode+'.png'});
  await page.locator('[data-active] summary').filter({hasText:'Chi tiết lời phê'}).click();
  await page.locator('[data-active] [aria-label="Lời phê"]').waitFor();
  await page.locator('.reader-bot-trigger').click();
  await page.waitForSelector('.reader-bot-trigger [data-pet-state=listen]');
  if (mode==='normal') {
    const greeting=page.locator('.reader-help-header [data-pet-state=greet] img');
    assert.equal(await greeting.evaluate(el=>getComputedStyle(el).animationIterationCount),'1');
    await page.waitForTimeout(1600);
    assert(await pet.evaluate(el=>getComputedStyle(el).animationIterationCount==='2' && !el.getAnimations().length));
  }
  await page.getByRole('button',{name:'Đóng Bột'}).click();
  if (mode==='low') {
    await page.evaluate(()=>{
      window.turns=[];
      new MutationObserver(records=>window.turns.push(records.length))
        .observe(document.documentElement,{attributes:true,attributeFilter:['data-lesson-turn']});
    });
    await page.locator('.reader-dock button').first().click();
    await page.locator('.reader-dock button:first-child[aria-current]').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.turns),[]);
  }
  assert.deepEqual(await page.evaluate(()=>window.marks),marks);
  assert.deepEqual(errors,[]);
  console.log(engine,mode,JSON.stringify(marks));
  await page.close();
}

for (const type of [webkit,chromium]) {
  const browser = await type.launch(type===chromium?{channel:'chromium'}:{});
  try {
    await Promise.all(['normal','low','history','reduce','replay'].map(mode=>motionChecks(browser,type.name(),mode)));
    for (const width of [390,1280]) await adaptive(browser,type.name(),width);
  } finally { await browser.close(); }
}
