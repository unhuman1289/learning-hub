import { test,expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { openingResult } from '../fixtures/unified-assignment.mjs';
import { deskReady, openBook, openShelf } from './room.mjs';

test('ordinary notebook first saves its lesson, then designates separately from weekly consent', async ({page,request},info)=>{
  const title='AI & Agent thử '+info.project.name;
  await page.context().route('**/*',route=>{
    const url=new URL(route.request().url());
    return ['localhost','127.0.0.1'].includes(url.hostname) ? route.continue() : route.abort();
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openShelf(page);
  await page.getByRole('button',{name:'Sổ mới',exact:true}).click();
  await page.getByLabel('Bạn muốn học gì?').fill('Đọc và đánh giá ghi chú giả lập về cách dùng AI Agent.');
  await page.getByLabel('Tên sổ').fill(title);
  await page.getByLabel('Cho phép dùng nguồn bổ sung đã được duyệt').check();
  await page.getByRole('button',{name:'Mở sổ',exact:true}).click();
  await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
  await expect(page.getByText('Đang chuẩn bị bài đầu tiên.',{exact:true})).toBeVisible();
  const url=new URL(page.url()), id=url.searchParams.get('sach');
  const headers={'X-LH-Profile':'demo-adult',origin:url.origin};
  const subject='/api/subjects/'+id;
  const book=async()=>await (await page.request.get(subject+'?view=book',{headers})).json();
  const consent=(data)=>page.request.put(subject+'/weekly-ai-references',{headers,data});
  const runner=(await readFile('.wrangler/demo-runner.json','utf8'));
  const api=(path,options={})=>request.fetch(url.origin+'/api/automation/v2'+path,{
    ...options,headers:{Authorization:JSON.parse(runner).bearer,...options.headers},
  });
  const reply=await api('/jobs/lease',{method:'POST',data:{
    kinds:['plan'],purposes:['initial'],subjectIds:[id],max:1,runner:{name:'source-ui-fixture',version:'1',model:'synthetic'},
    capabilities:['lesson-v3','roadmap-v2','adaptive-plan','notebook-intent-v2','source-scope-v1'],
  }});
  expect(reply.ok(),await reply.text()).toBe(true);
  const [job]=(await reply.json()).jobs;
  expect(job).toBeTruthy();
  const auth={'X-Lease-Token':job.leaseToken};
  const context=await (await api('/jobs/'+job.jobId+'/context',{headers:auth})).json();
  const data=openingResult(context,false);
  delete data.goalAssignment;
  data.subjects[0].notebookSetup={
    template:'skill',goal:context.subjects[0].goal,level:'',curriculum:'',instructions:'',
    framework:{key:'milestones'},intent:{purpose:'knowledge',targetLanguage:null},
  };
  const saved=await api('/jobs/'+job.jobId+'/result',{method:'POST',headers:auth,data});
  expect(saved.ok(),await saved.text()).toBe(true);
  const before=await book();
  expect(before.subject).toMatchObject({status:'active',learningPurpose:'knowledge',framework:{key:'milestones'}});
  expect(before.book.weeklyAiReferences).toMatchObject({eligible:false,optedIn:false,canDesignate:true,version:0});
  expect(before.book.lessons).toHaveLength(1);
  const roadmap=async()=>await (await page.request.get(subject+'?view=overview',{headers})).json();
  const priorRoadmap=await roadmap();
  expect((await consent({action:'consent',enabled:true,version:0})).status()).toBe(404);

  await page.goto('/');
  await deskReady(page);
  await openBook(page,title);
  const panel=page.locator('details').filter({has:page.getByText('Nguồn tham khảo AI hằng tuần',{exact:true})});
  await panel.locator('summary').click();
  await expect(panel.getByRole('button',{name:'Đồng ý bật cho sổ này'})).toHaveCount(0);
  await panel.getByRole('button',{name:'Chọn sổ này để thử'}).click();
  await expect(panel.getByRole('button',{name:'Đồng ý bật cho sổ này'})).toBeVisible();
  const after=await book();
  expect(after.book.weeklyAiReferences).toEqual({eligible:true,optedIn:false,version:1,references:[],canDesignate:true,designated:true});
  expect(after.subject).toEqual(before.subject);
  expect(after.book.lessons).toEqual(before.book.lessons);
  expect(await roadmap()).toEqual(priorRoadmap);
  await panel.getByRole('button',{name:'Bỏ chọn sổ này'}).click();
  await expect(panel.getByRole('button',{name:'Chọn sổ này để thử'})).toBeVisible();
  expect((await book()).book.weeklyAiReferences).toEqual({eligible:false,optedIn:false,version:2,references:[],canDesignate:true});
  expect((await consent({action:'consent',enabled:true,version:1})).status()).toBe(404);
});
