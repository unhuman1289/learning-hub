import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { deskReady, nextReader, openBook } from './room.mjs';
import { openLessonSummary } from './lesson-summary.mjs';
import { engineAssessment, engineBook, enginePlan, extraEnginePlan, listeningEngineFixture } from '../fixtures/lesson-engine.mjs';
import { acceptanceFamilies, extraBook, legacyControl, rollbackProbe } from '../fixtures/lesson-engine-acceptance.mjs';

async function acceptanceBrowser(page, context, automation) {
  const origin = new URL(test.info().project.use.baseURL).origin;
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await deskReady(page);
  const authorization = JSON.parse(await readFile('.wrangler/demo-runner.json','utf8')).bearer;
  let issuanceOff = false;
  let extraIssuanceOff = false;
  const headers = () => ({...(issuanceOff && {'x-e2e-engine-issuance':'off'}),
    ...(extraIssuanceOff && {'x-e2e-engine-extra-issuance':'off'})});
  const call = (path,options={})=>automation.fetch(origin+'/api/automation/v2'+path,
    {...options,headers:{Authorization:authorization,...headers(),...options.headers}});
  const read = async response => {
    expect(response.ok(),await response.text()).toBe(true);
    return response.json();
  };
  const lease = async (book,kind,purpose) => {
    const {jobs:[job]} = await read(await call('/jobs/lease',{method:'POST',data:{kinds:[kind],purposes:[purpose],subjectIds:[book],max:1,
      runner:{name:'synthetic-browser',version:'1',model:'fixture'},
      capabilities:['lesson-v3','roadmap-v2','adaptive-plan','goal-assignment-v1','local-grading','lesson-engine-listening-v1']}}));
    expect(job).toBeTruthy();
    const path = '/jobs/'+job.jobId;
    const leaseHeaders = {'X-Lease-Token':job.leaseToken};
    const result = data => call(path+'/result',{method:'POST',headers:leaseHeaders,data});
    return {
      job, result, snapshot:await read(await call(path+'/context',{headers:leaseHeaders})),
      apply:async data=>{
        await read(await result(data));
        const state = await read(await call(path));
        expect(state.status).toBe('succeeded');
        return state.outcome;
      },
    };
  };
  const plan = async book => {
    const {plan} = await read(await page.request.post('/api/subjects/'+book+'/daily-plan',{headers:{origin,...headers()}}));
    const author = await lease(book,'plan','daily');
    expect(author.job.jobId).toBe(plan.id);
    expect(author.snapshot.managedEngineSubjectIds).toEqual(issuanceOff ? undefined : [book]);
    return author;
  };
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const review = page.getByRole('region',{name:'Tổng kết bài'});
  const open = async (id,question) => {
    await page.goto('/?bai2='+id);
    const start = page.getByRole('button',{name:'Bắt đầu bài'});
    await expect(start.or(question)).toBeVisible();
    if (await start.isVisible()) await start.tap();
    await expect(question).toBeVisible();
  };
  const submit = async id => {
    await active.getByRole('button',{name:'Xem tổng kết',exact:true}).tap();
    const pending = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/lessons/'+id+'/submissions'&&response.request().method()==='POST');
    await review.getByRole('button',{name:'Nộp bài',exact:true}).tap();
    return read(await pending);
  };
  const lesson = async id => (await read(await page.request.get('/api/lessons/'+id+'?view=reader',{headers:headers()}))).lesson;
  const feedback = async id => (await read(await page.request.get('/api/lessons/'+id+'/feedback',{headers:headers()}))).submissions;
  const assess = async (book, probes=1) => {
    for (let probe=0;probe<probes;probe++)
      await read(await page.request.post('/api/__e2e/engine-assessment',{headers:headers()}));
    return lease(book,'assess','submission');
  };
  const setIssuance = async off => {
    issuanceOff = off;
    await context.setExtraHTTPHeaders(headers());
  };
  const setExtraIssuance = async off => {
    extraIssuanceOff = off;
    await context.setExtraHTTPHeaders(headers());
  };
  return {active,review,open,plan,lease,lesson,feedback,submit,assess,setIssuance,setExtraIssuance};
}

test('Luyện thêm recovers a lost reply and grades a sealed extra after issuance is disabled',async ({page,context,request})=>{
  const flow = await acceptanceBrowser(page,context,request);
  const book = extraBook.book;
  const primary = await flow.plan(book);
  const {goalAssignment:{delivery:{lessonId:primaryId}}} = await primary.apply(enginePlan(primary.snapshot));
  const primaryBefore = await flow.lesson(primaryId);
  await openBook(page,extraBook.label);
  const panel = page.locator('details.lh-extra-practice');
  await panel.locator('summary').tap();
  const note = panel.getByRole('textbox',{name:'Hôm nay bạn muốn luyện gì?'});
  await expect(note).toBeVisible();
  const receipts = async () => {
    const response = await page.request.get('/api/requests?subjectId='+book);
    expect(response.ok(),await response.text()).toBe(true);
    return (await response.json()).requests;
  };
  let posts = 0;
  const dropFirst = async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts++;
    if (posts !== 1) return route.fallback();
    const saved = await route.fetch();
    expect(saved.status(),await saved.text()).toBe(201);
    await route.abort('failed');
  };
  await page.route('**/api/requests',dropFirst);
  await panel.getByRole('button',{name:'Xin bài mới'}).tap();
  await expect(panel.getByRole('alert')).toContainText('Chưa xác nhận được lượt gửi');
  await panel.getByRole('button',{name:'Kiểm tra và thử lại'}).tap();
  await expect(panel.getByRole('status')).toContainText('Đang soạn bài');
  expect(posts).toBe(1);
  await page.unroute('**/api/requests',dropFirst);
  const [blank] = await receipts();
  expect(blank.mode).toBe('learn');
  expect(blank.resultLessonId).toBeNull();
  const blankAuthor = await flow.lease(book,'plan','request');
  expect(blankAuthor.snapshot.managedEngineExtra).toMatchObject({kind:'extra_practice',mode:'learn',requestId:blank.id,subjectId:book});
  const first = await blankAuthor.apply(extraEnginePlan(blankAuthor.snapshot,undefined,'Bài thêm trống'));
  const [lessonId] = first.extraLessonIds;
  await expect(panel.getByRole('link',{name:'Mở bài'})).toHaveAttribute('href','/?bai2='+lessonId);

  await note.fill('Ôn cách kiểm tra phép chia');
  await panel.getByRole('button',{name:'Xin bài mới'}).tap();
  await expect.poll(async()=> (await receipts()).length).toBe(2);
  const typed = (await receipts()).find(row=>row.mode==='personal');
  const typedAuthor = await flow.lease(book,'plan','request');
  expect(typedAuthor.snapshot.managedEngineExtra.requestId).toBe(typed.id);
  const typedResult = extraEnginePlan(typedAuthor.snapshot,undefined,'Bài thêm tự chọn');
  await flow.setExtraIssuance(true);
  const refused = await typedAuthor.result(typedResult);
  expect(refused.status(),await refused.text()).toBe(409);
  expect((await receipts()).find(row=>row.id===typed.id).resultLessonId).toBeNull();

  const choice = flow.active.getByRole('radio',{name:'Có',exact:true});
  await flow.open(lessonId,choice);
  await flow.active.locator('label').getByText('Có',{exact:true}).tap();
  await expect.poll(async()=> (await flow.lesson(lessonId)).draft.i1?.answer).toBe('["a"]');
  await page.reload();
  const number = flow.active.locator('#answer-i2');
  await expect(number).toBeVisible();
  await number.fill('2 kg');
  await flow.active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
  const answer = 'Chia 6 kg cho 3 để được 2 kg mỗi túi.';
  await flow.active.locator('#answer-i3').fill(answer);
  await flow.submit(lessonId);
  const grader = await flow.assess(book);
  expect(grader.snapshot.engineRevision).toBe(2);
  expect(grader.snapshot.attempts.map(a=>[a.itemId,a.answer])).toEqual([['i3',answer]]);
  await grader.apply(engineAssessment(grader.snapshot,'6 kg'));
  const [graded] = await flow.feedback(lessonId);
  expect(graded.attempts.map(item=>item.result)).toEqual(['correct','correct','correct']);
  expect(await flow.lesson(primaryId)).toEqual(primaryBefore);
});

async function makeLegacyControl(flow) {
  await flow.setIssuance(true);
  const author = await flow.plan(legacyControl.book);
  const result = enginePlan(author.snapshot,legacyControl.family);
  const lesson = result.subjects[0].primaryLesson;
  delete lesson.engineRevision;
  for (const item of lesson.items.slice(0,2)) {
    item.input = 'short';
    delete item.key;
    delete item.choices;
    item.rubric = structuredClone(lesson.items[2].rubric);
  }
  const {goalAssignment:{delivery:{lessonId}}} = await author.apply(result);
  await flow.open(lessonId,flow.active.locator('#answer-i1'));
  for (let index=1;index<=3;index++) {
    await flow.active.locator('#answer-i'+index).fill(legacyControl.family.answer);
    if (index<3) await flow.active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
  }
  await flow.submit(lessonId);
  const grader = await flow.assess(legacyControl.book);
  expect(grader.snapshot.engineRevision).toBeUndefined();
  // Legacy rubric result shape has no managed quote field.
  const body = engineAssessment(grader.snapshot,'');
  for (const grade of body.grades) for (const criterion of grade.rubricScores) delete criterion.quote;
  await grader.apply(body);
  const old = await flow.lesson(lessonId);
  const history = await flow.feedback(lessonId);
  expect(old.draft.i3.answer).toBe(legacyControl.family.answer);
  expect(history[0].attempts.map(item=>item.result)).toEqual(['correct','correct','correct']);
  await flow.setIssuance(false);
  return {lessonId, draft:old.draft, history};
}

for (const example of acceptanceFamilies) {
  test(example.label,async ({page,context,request})=>{
    const flow = await acceptanceBrowser(page,context,request);
    const old = example === acceptanceFamilies[1] ? await makeLegacyControl(flow) : null;
    const author = await flow.plan(example.book);
    const result = enginePlan(author.snapshot,example.family);
    if (example.ordinary) {
      expect(author.snapshot.goalAssignment).toBeUndefined();
      delete result.goalAssignment;
      if (author.snapshot.adaptive?.mode === 'review') result.subjects[0].primaryLesson.kind = 'review';
    }
    const saved = await author.apply(result);
    const lessonId = example.ordinary ? saved.subjects[0].lessonIds[0] : saved.goalAssignment.delivery.lessonId;
    const choiceLabel = example.family.choices[0];
    const choice = flow.active.getByRole('radio',{name:choiceLabel,exact:true});
    await flow.open(lessonId,choice);
    await page.getByRole('button',{name:'Tài liệu',exact:true}).tap();
    const notes = page.locator('[data-reader-materials]');
    await expect(notes.getByRole('table').getByRole('cell',{name:example.family.table?.rows[0][0] ?? example.family.stimulus,exact:true})).toBeVisible();
    await page.getByRole('button',{name:'Bài làm',exact:true}).tap();
    await flow.active.locator('label').getByText(choiceLabel,{exact:true}).tap();
    await expect(choice).toBeChecked();
    await expect.poll(async()=> (await flow.lesson(lessonId)).draft.i1?.answer).toBe('["a"]');
    if (old) {
      await flow.setIssuance(true);
      await flow.plan(rollbackProbe.book);
    }
    await page.reload();
    const field = flow.active.locator('#answer-i3');
    if (example.ordinary) {
      await expect(choice).toBeChecked();
      await flow.active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
    }
    await expect(field).toBeVisible();
    const resumed = await flow.lesson(lessonId);
    expect(resumed.draft.i1.answer).toBe('["a"]');
    expect(resumed.items[0]).not.toHaveProperty('key');
    expect(resumed.items.at(-1)).not.toHaveProperty('rubric');
    if (example.family.table) expect(resumed.knowledge[0]).toEqual({kind:'table',...example.family.table});

    await field.fill(example.family.answer);
    await flow.submit(lessonId);
    const pending = await flow.feedback(lessonId);
    expect(pending).toHaveLength(1);
    expect(pending[0].attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({item_id:'i1',result:'correct'}),
      expect.objectContaining({item_id:'i3',status:'pending'}),
    ]));
    const grader = await flow.assess(example.book);
    expect(grader.snapshot.engineRevision).toBe(2);
    expect(grader.snapshot.attempts.map(a=>[a.itemId,a.answer])).toEqual([['i3',example.family.answer]]);
    const stimulus = JSON.parse(grader.snapshot.issuedStimulus);
    if (example.family.table) expect(stimulus.knowledge[0]).toEqual({kind:'table',...example.family.table});
    else expect(stimulus.sheet.explanation).toBe(example.family.stimulus);
    expect(grader.snapshot.attempts[0].rubric.map(criterion=>criterion.description)).toEqual(example.family.criteria);
    const assessment = engineAssessment(grader.snapshot,'');
    assessment.grades[0].rubricScores.forEach((criterion,index)=>{criterion.quote=example.family.quotes[index];});
    await grader.apply(assessment);

    await page.reload();
    await expect(flow.review.getByText('Đã có kết quả bài làm.')).toBeVisible();
    await expect(flow.review.getByText('Giải thích có căn cứ.')).toBeVisible();
    const graded = await flow.feedback(lessonId);
    expect(graded).toHaveLength(1);
    expect(graded[0].attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({item_id:'i1',result:'correct'}),
      expect.objectContaining({item_id:'i3',result:'correct',answer:example.family.answer}),
    ]));
    if (old) {
      expect((await flow.lesson(old.lessonId)).draft).toEqual(old.draft);
      expect(await flow.feedback(old.lessonId)).toEqual(old.history);
    }
  });
}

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
  expect(snapshot.managedEngineSubjectIds).toEqual([engineBook]);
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
    const question = tab.locator('.lesson-flow-window-page[data-active]').getByRole('radio',{name:'Có',exact:true});
    await expect(start.or(question)).toBeVisible();
    if (await start.isVisible()) await start.tap();
    await expect(question).toBeVisible();
  }
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const choice = active.getByRole('radio',{name:'Có',exact:true});
  await active.getByText('Có',{exact:true}).tap();
  await expect(choice).toBeChecked();
  await expect.poll(async()=> (await read()).draft.i1?.answer).toMatch(/a/);
  await second.reload();
  const secondPage = second.locator('.lesson-flow-window-page[data-active]');
  await expect(secondPage.locator('#answer-i2')).toBeVisible();
  expect((await read()).items.map(item=>({id:item.id,prompt:item.prompt,choices:item.choices}))).toEqual(issued);

  await active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
  await active.locator('#answer-i2').fill('2');
  await active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
  await active.locator('#answer-i3').fill('Chia 6 kg cho 3 để được 2 kg mỗi túi.');
  await active.getByRole('button',{name:'Xem tổng kết',exact:true}).tap();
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

test('existing Toán 7 notebook uses the same reader, local grade and review controls', async ({page, context, browser}) => {
  const origin = new URL(test.info().project.use.baseURL).origin;
  const offline = target => target.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await offline(context);
  await page.goto('/');
  await page.getByRole('button', {name:'Ếch thử', exact:true}).tap();
  await deskReady(page);
  await openBook(page,'Toán 7');
  const link = nextReader(page);
  const id = new URL(await link.getAttribute('href'),origin).searchParams.get('bai2');
  const api = '/api/lessons/' + id;
  await link.tap();
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const input = active.locator('#answer-i1');
  const start = page.getByRole('button',{name:'Bắt đầu bài'});
  await expect(start.or(input)).toBeVisible();
  if (await start.isVisible()) await start.tap();
  await input.fill('2');
  await expect.poll(async()=> (await (await page.request.get(api)).json()).lesson.draft.i1?.answer).toBe('2');
  await page.reload();
  await expect(input).toHaveValue('2');
  const summary = await openLessonSummary(page);
  const submitted = page.waitForResponse(response=>new URL(response.url()).pathname===api+'/submissions' && response.request().method()==='POST');
  await summary.getByRole('button',{name:/^Nộp bài/}).tap();
  const response = await submitted;
  expect(response.ok(), await response.text()).toBe(true);
  const {submission} = await response.json();
  expect(submission.attempts).toMatchObject([{item_id:'i1',result:'incorrect',support:'none',attempt_no:1}]);
  expect(submission.aiPending).toBe(false);
  const prepared=await page.request.get('/api/__e2e/engine-prepared?lesson='+id);
  expect(await prepared.json()).toMatchObject({job:{ref_id:id,status:'queued'}});
  await summary.getByRole('button',{name:/^Câu 1\b/}).tap();
  await expect(input).toBeVisible();
  await active.locator('summary').filter({hasText:'Chi tiết lời phê'}).tap();
  await active.getByRole('button',{name:'Chấm sai?', exact:true}).tap();
  const review = page.getByRole('dialog',{name:'Chấm sai?'});
  const dock = page.getByRole('navigation', {name:'Điều hướng bài học'});
  await expect(dock).toBeHidden();
  await review.getByRole('checkbox',{name:'Yêu cầu chấm lại'}).uncheck();
  await review.getByRole('button',{name:'Gửi', exact:true}).tap();
  await expect(dock).toBeVisible();
  await active.getByRole('button',{name:'Nhờ người phụ trách xem',exact:true}).tap();
  await expect(active.getByText('Đang chờ người phụ trách xem lại.')).toBeVisible();

  const unrelated = await browser.newContext({baseURL:origin});
  try {
    await offline(unrelated);
    const other = await unrelated.newPage();
    await other.goto('/');
    await other.getByRole('button',{name:'Người học thử', exact:true}).click();
    await deskReady(other);
    expect((await other.request.get(api+'?learner=demo-ech')).status()).toBe(404);
    await openBook(other,'Đọc về hệ thống');
    await nextReader(other).click();
    await expect(other.getByRole('button',{name:'Bắt đầu bài'})).toBeVisible();
    const guardian = await other.request.post('/api/profiles',{headers:{origin},data:{action:'select',id:'demo-admin'}});
    expect(guardian.ok()).toBe(true);
    const shared = await other.request.get(api+'/feedback?learner=demo-ech');
    expect(shared.ok()).toBe(true);
    expect((await shared.json()).submissions[0].attempts[0].dispute.status).toBe('needs_human');
    const edit = await other.request.put(api+'/draft?learner=demo-ech',{headers:{origin},data:{revision:1,answers:{}}});
    expect(edit.status()).toBe(404);
  } finally {
    await unrelated.close();
  }
});

test('sealed listening resumes a draft and grades only the recorded text response with the issued transcript',async ({page,context,request})=>{
  const flow = await acceptanceBrowser(page,context,request);
  const {book,lesson,hashF,hashM,transcript,answer} = listeningEngineFixture;
  // Simulate playback events on both engines. No media bytes or provider calls are needed.
  await page.route('**/api/audio/**',route=>route.fulfill({status:404}));
  await page.addInitScript(()=>{
    HTMLMediaElement.prototype.play = async function () { this.dispatchEvent(new Event('playing')); };
  });
  const choice = flow.active.getByRole('radio',{name:'Um neun Uhr',exact:true});
  await flow.open(lesson,choice);
  await flow.active.locator('label').getByText('Um neun Uhr',{exact:true}).tap();
  await flow.active.getByRole('button',{name:'Câu tiếp',exact:true}).tap();
  const audio = flow.active.locator('audio');
  await expect(audio).toHaveAttribute('src','/api/audio/'+hashF);
  await expect(flow.active.getByRole('button',{name:'Lời thoại'})).toHaveCount(0);
  await expect(page.getByText(transcript,{exact:true})).toHaveCount(0);
  await flow.active.getByRole('button',{name:'Giọng nam',exact:true}).tap();
  await expect(audio).toHaveAttribute('src','/api/audio/'+hashM);
  await flow.active.getByRole('button',{name:'Phát âm thanh',exact:true}).tap();
  await expect(flow.active.getByText('Đang phát',{exact:true})).toBeVisible();
  expect((await flow.lesson(lesson)).listen_log).toEqual({});
  await audio.dispatchEvent('ended');
  await expect.poll(async()=> (await flow.lesson(lesson)).listen_log.i3).toBe(1);
  const field = flow.active.locator('#answer-i3');
  await field.fill(answer);
  await expect.poll(async()=> (await flow.lesson(lesson)).draft.i3?.answer).toBe(answer);
  await page.reload();
  await expect(field).toHaveValue(answer);
  await expect(flow.active.getByText('Còn 1 lượt nghe',{exact:true})).toBeVisible();
  await flow.submit(lesson);
  // The earlier text control can leave one deferred assessment before this submission.
  const grader = await flow.assess(book,2);
  expect(grader.snapshot).not.toHaveProperty('listeningRevision');
  expect(grader.snapshot.attempts).toEqual([expect.objectContaining({itemId:'i3',answer,
    transcript:[{speaker:'a',text:transcript}]})]);
  for (const key of ['listening','stimulus','plays','hashF']) expect(grader.snapshot.attempts[0]).not.toHaveProperty(key);
  const grade = engineAssessment(grader.snapshot,'bis zum Markt');
  const outcome = await grader.apply(grade);
  const [graded] = await flow.feedback(lesson);
  expect(graded.attempts.map(a=>[a.item_id,a.result])).toEqual([['i1','correct'],['i3','correct']]);
  const replay = await grader.result(grade);
  expect(replay.ok(),await replay.text()).toBe(true);
  expect(await replay.json()).toMatchObject({outcome,replayed:true});
  expect(await flow.feedback(lesson)).toEqual([graded]);
});
