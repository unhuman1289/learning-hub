import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { deskReady } from './room.mjs';
import { engineBook, enginePlan } from '../fixtures/lesson-engine.mjs';

test('normal daily authoring, two tabs and mixed grading on the local Learn desk',async ({page,context,request})=>{
  const origin = new URL(test.info().project.use.baseURL).origin;
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await deskReady(page);

  const scheduled = await page.request.post('/api/subjects/'+engineBook+'/daily-plan',{headers:{origin}});
  expect(scheduled.ok(),await scheduled.text()).toBe(true);
  const {plan} = await scheduled.json();
  const authorization = JSON.parse(await readFile('.wrangler/demo-runner.json','utf8')).bearer;
  const call = (path,options={})=>request.fetch(origin+'/api/automation/v2'+path,{...options,headers:{Authorization:authorization,...options.headers}});
  const receipt = await call('/jobs/lease',{method:'POST',data:{kinds:['plan'],purposes:['daily'],subjectIds:[engineBook],max:1,
    runner:{name:'synthetic-browser',version:'1',model:'fixture'},capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1']}});
  expect(receipt.ok(),await receipt.text()).toBe(true);
  const [job] = (await receipt.json()).jobs;
  expect(job).toBeTruthy();
  expect(job.jobId).toBe(plan.id);
  const headers={'X-Lease-Token':job.leaseToken};
  const snapshot = await (await call('/jobs/'+job.jobId+'/context',{headers})).json();
  expect(snapshot.managedEngineSubjectId).toBe(engineBook);
  const applied = await call('/jobs/'+job.jobId+'/result',{method:'POST',headers,data:enginePlan(snapshot)});
  expect(applied.ok(),await applied.text()).toBe(true);
  const state = await (await call('/jobs/'+job.jobId)).json();
  const lessonId = state.outcome.goalAssignment.delivery.lessonId;
  const api = '/api/lessons/'+lessonId;
  const read = async () => (await (await page.request.get(api+'?view=reader')).json()).lesson;
  const issued = (await read()).items.map(item=>({id:item.id,prompt:item.prompt,choices:item.choices}));
  expect((await read()).items[0]).not.toHaveProperty('key');
  const second = await context.newPage();
  for (const tab of [page,second]) {
    await tab.goto('/?bai2='+lessonId);
    const start = tab.getByRole('button',{name:'Bắt đầu bài'});
    const question = tab.locator('.lesson-flow-window-page[data-active]').getByRole('checkbox',{name:'Có',exact:true});
    await expect(start.or(question)).toBeVisible();
    if (await start.isVisible()) await start.tap();
    await expect(question).toBeVisible();
  }
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const choice = active.getByRole('checkbox',{name:'Có',exact:true});
  await active.getByText('Có',{exact:true}).tap();
  await expect(choice).toBeChecked();
  await expect.poll(async()=> (await read()).draft.i1?.answer).toMatch(/a/);
  await second.reload();
  const secondPage = second.locator('.lesson-flow-window-page[data-active]');
  await expect(secondPage.locator('#answer-i2')).toBeVisible();
  expect((await read()).items.map(item=>({id:item.id,prompt:item.prompt,choices:item.choices}))).toEqual(issued);

  await active.getByRole('button',{name:'Trang sau: Câu 2',exact:true}).tap();
  await active.locator('#answer-i2').fill('2');
  await active.getByRole('button',{name:'Trang sau: Câu 3',exact:true}).tap();
  await active.locator('#answer-i3').fill('Chia 6 kg cho 3 để được 2 kg mỗi túi.');
  await active.getByRole('button',{name:'Sang Tổng kết',exact:true}).tap();
  const review = page.getByRole('region',{name:'Tổng kết bài'});
  const requestDone = page.waitForResponse(response=>response.url().endsWith(api+'/submissions')&&response.request().method()==='POST');
  await review.getByRole('button',{name:'Nộp bài',exact:true}).tap();
  const submission = await requestDone;
  expect(submission.ok(),await submission.text()).toBe(true);
  const feedback = (await (await page.request.get(api+'/feedback')).json()).submissions;
  expect(feedback).toHaveLength(1);
  expect(feedback[0].attempts).toEqual(expect.arrayContaining([
    expect.objectContaining({item_id:'i1',result:'correct'}),
    expect.objectContaining({item_id:'i2',result:'incorrect'}),
    expect.objectContaining({item_id:'i3',status:'pending'}),
  ]));
});
