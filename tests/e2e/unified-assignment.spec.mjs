import { deskReady, openShelf } from './room.mjs';
import { test,expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { domainGoal, languageGoal, openingResult } from '../fixtures/unified-assignment.mjs';
import { transferPilotCases } from '../../lib/ai-jobs/transfer-pilot-cases.ts';
import { witnessFields } from '../../lib/ai-jobs/transfer-witness.ts';

const activeSheet = page => page.locator('.lesson-flow-window-page[data-active]');
async function signIn(page,name='Người học thử') {
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/');
  await page.getByRole('button',{name}).tap();
  await deskReady(page);
}

for (const domain of [false,true]) test(`one notebook and saved reader for the ${domain?'German-medium domain':'language'} goal`,async ({page,browser,browserName,request:runnerRequest},info)=>{
  const goal = domain ? domainGoal : languageGoal;
  const title = domain ? 'Ca mô phỏng thử' : 'Lịch hẹn thử';
  await page.setViewportSize(browserName==='webkit' ? {width:390,height:844} : {width:360,height:640});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(()=>{
    window.fixtureMicRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.fixtureMicRequests++;
      throw Error('Microphone was requested');
    }}});
  });
  await signIn(page);
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('link',{name:'Tủ sách'}).tap();
  await page.getByRole('button',{name:'Sổ mới',exact:true}).tap();
  await page.getByLabel('Tên sổ').fill(title);
  await page.getByLabel('Bạn muốn học gì?').fill(goal);
  await page.getByLabel('Cho phép dùng nguồn bổ sung đã được duyệt').check();
  await page.getByRole('button',{name:'Mở sổ',exact:true}).tap();
  await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
  await expect(page.getByText('Đang chuẩn bị bài đầu tiên.',{exact:true})).toBeVisible();
  const bookId = new URL(page.url()).searchParams.get('sach');
  const origin = new URL(page.url()).origin;
  const authorization = JSON.parse(await readFile('.wrangler/demo-runner.json','utf8')).bearer;
  const call = (path,options={})=>runnerRequest.fetch(origin+'/api/automation/v2'+path,{...options,headers:{Authorization:authorization,...options.headers}});
  const capabilities=['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1'];
  const leaseInput={kinds:['plan'],purposes:['initial'],subjectIds:[bookId],max:1,runner:{name:'synthetic-browser',version:'1',model:'fixture'}};
  const old = await call('/jobs/lease',{method:'POST',data:{...leaseInput,capabilities:capabilities.slice(0,-1)}});
  expect(old.ok()).toBe(true);
  expect((await old.json()).jobs).toEqual([]);
  const leased = await call('/jobs/lease',{method:'POST',data:{...leaseInput,capabilities:[...capabilities,'tts'],
    ttsVoices:{'de-DE':{f:'synthetic-f',m:'synthetic-m'}}}});
  expect(leased.ok()).toBe(true);
  const [job] = (await leased.json()).jobs;
  expect(job).toBeTruthy();
  const headers={'X-Lease-Token':job.leaseToken};
  const context = await (await call('/jobs/'+job.jobId+'/context',{headers})).json();
  expect(context.goalAssignment).toMatchObject({protocol:1,listeningLanguages:[]});
  expect(context).not.toHaveProperty('tts');
  const audio = await call('/jobs/'+job.jobId+'/audio/'+'a'.repeat(64),{method:'PUT',headers,data:'fixture'});
  expect(audio.status()).toBe(403);
  expect((await audio.json()).error).toMatch(/ngữ liệu văn bản/);
  expect(context.subjects[0]).toMatchObject({goal,framework:{key:'milestones'}});
  expect(context.subjects[0]).not.toHaveProperty('opening');
  const data=openingResult(context,domain);
  const withAudio=structuredClone(data);
  withAudio.subjects[0].primaryLesson.items[0].audio={lang:'de-DE',rate:0.8,maxPlays:2,transcript:'after_answer',
    lines:[{speaker:'a',text:'Fiktiver Hinweis für den Browsertest.'}]};
  const dryRun=async data=>{
    const path='/jobs/'+job.jobId+'/result?dryRun=1';
    const options={method:'POST',headers,data};
    const response=await call(path,options);
    if(response.status()!==503 || !(await response.text()).startsWith('Your worker restarted mid-request.')) return response;
    const state=await call('/jobs/'+job.jobId);
    expect(state.ok(),await state.text()).toBe(true);
    expect(await state.json()).toMatchObject({status:'leased',resultHash:null,outcome:null});
    console.log(`[${info.project.name}] Wrangler restarted during the dry run; verified the lease before replay.`);
    return call(path,options);
  };
  const mediaRejected=await dryRun(withAudio);
  const mediaResponse=await mediaRejected.text();
  expect(mediaRejected.status(),mediaResponse).toBe(422);
  expect(JSON.parse(mediaResponse).errors.some(issue=>issue.code==='goal_audio')).toBe(true);
  const dry=await dryRun(data);
  expect(dry.ok(),await dry.text()).toBe(true);
  const applied = await call('/jobs/'+job.jobId+'/result',{method:'POST',headers,data});
  expect(applied.ok(),await applied.text()).toBe(true);
  const state = await (await call('/jobs/'+job.jobId)).json();
  const id = state.outcome.goalAssignment.delivery.lessonId;
  expect(state.status).toBe('succeeded');
  expect(state.outcome.goalAssignment.delivery.audioRefs).toEqual([]);
  expect(state.outcome.subjects[0].lessonIds).toEqual([id]);
  await page.goto('/');
  await openShelf(page);
  const notebook = page.getByRole('link',{name:'Mở sổ '+title,exact:true});
  await expect(notebook).toHaveCount(1);
  await notebook.tap();
  await expect(page.getByText('Tuần này · 0/1 bài đã xong',{exact:true})).toBeVisible();
  const work = page.getByRole('region',{name:'Bài cần học'});
  await expect(work.locator('a[href^="/?bai2="]')).toHaveCount(1);
  await work.locator('a[href^="/?bai2="]').tap();
  await expect(page).toHaveURL(new RegExp('bai2='+id));
  const readBack=async()=>{
    const response=await page.request.get('/api/lessons/'+id+'?view=reader');
    expect(response.ok()).toBe(true);
    return (await response.json()).lesson;
  };
  expect((await readBack()).assignment).toMatchObject({objective:goal,steps:[{id:'prepare',itemIds:['i1','i2']},{id:'deliver',itemIds:['i3','i4','i5']}]});
  expect(JSON.stringify((await readBack()).assignment)).not.toContain('modality');
  await page.getByRole('button',{name:'Bắt đầu bài'}).tap();
  const first = activeSheet(page).locator('#answer-i1');
  await expect(first).toBeEditable();
  const answer=domain?'Die fehlenden Befunde begrenzen die Aussage.':'Guten Tag, ich möchte meinen Termin ändern.';
  await first.fill(answer);
  await expect.poll(async()=> (await readBack()).draft.i1?.answer).toBe(answer);
  await page.reload();
  await expect(activeSheet(page).locator('#answer-i2')).toBeVisible();
  expect((await readBack()).draft.i1.answer).toBe(answer);
  expect((await readBack()).completedAt).toBeNull();
  expect(await page.evaluate(()=>window.fixtureMicRequests)).toBe(0);
  for (const viewport of [{width:360,height:640},{width:390,height:844},{width:1024,height:768},{width:1280,height:800}]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  }
  await page.screenshot({path:info.outputPath('saved-next-step.png')});
  const another = await browser.newContext({baseURL:origin,serviceWorkers:'block'});
  try {
    const other=await another.newPage();
    await signIn(other,'Ếch thử');
    expect((await another.request.get('/api/lessons/'+id)).status()).toBe(404);
  } finally {await another.close();}
  if (domain) {
    await page.goto('/?sach=sub_77777777777777777777');
    await page.getByRole('link',{name:'Giáo án',exact:true}).tap();
    const roadmap = page.getByRole('region',{name:'Giáo án'});
    await expect(roadmap.getByText('Tiến độ chi tiết')).toBeVisible();
    await expect(roadmap.getByText('Nguồn học',{exact:true})).toHaveCount(0);
    await expect(roadmap.getByRole('link',{name:'Nguồn tóm tắt thử'})).toHaveCount(0);
    await page.goto('/?bai2=les_00000000000000000007');
    const pageNotes = activeSheet(page);
    for (const label of ['Đã đọc toàn văn','Đã đọc một phần','Chỉ đọc tóm tắt (abstract)','Nguồn · Trang tổng quan']) {
      await expect(pageNotes.getByText(label,{exact:false})).toBeVisible();
    }
  }

});

test('structured fields save through the normal reader draft endpoint', async ({page}) => {
  const id = 'les_00000000000000000007';
  const family = 'fraction-comparison';
  const prompt = transferPilotCases[family].cases[1].prompt;
  await signIn(page);
  // Inject the public item shape to isolate the browser and draft path. The
  // SQLite integration tests exercise the writer, receipt and scoring.
  await page.route(url=>url.pathname==='/api/lessons/'+id && url.searchParams.get('view')==='reader', async route=>{
    const response=await route.fetch();
    const body=await response.json();
    Object.assign(body.lesson.items[0],{prompt,helpLocked:true,witness:witnessFields(family,prompt)});
    body.lesson.tutorLocked=true;
    await route.fulfill({response,json:body});
  });
  await page.goto('/?bai2='+id);
  await page.getByRole('button',{name:'Bắt đầu bài'}).tap();
  const item=activeSheet(page);
  await expect(item.getByText(prompt,{exact:false})).toBeVisible();
  await item.getByLabel('Kết luận').selectOption('Nam');
  await item.getByLabel('Căn cứ').fill('50 56');
  const answer=JSON.stringify(['Nam','50 56']);
  await expect.poll(async ()=>{
    const {lesson}=await (await page.request.get('/api/lessons/'+id)).json();
    return lesson.draft[lesson.items[0].id]?.answer;
  }).toBe(answer);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(()=>innerWidth));
});
