import { deskReady } from './room.mjs';
import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

const scopeLabel = 'Chỉ dùng tài liệu đã gắn với sổ này';

async function signIn(page) {
  await page.context().route('**/*',route=>{
    const url = new URL(route.request().url());
    if (!['localhost','127.0.0.1'].includes(url.hostname)) return route.abort();
    return url.pathname==='/api/ambient' ? route.fulfill({status:503,body:''}) : route.continue();
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await deskReady(page);
}

test('new notebook suggests the scope, holds without sources and keeps the editable choice',async ({page,request})=>{
  await signIn(page);
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('link',{name:'Tủ sách'}).tap();
  await page.getByRole('button',{name:'Sổ mới',exact:true}).tap();
  await page.getByLabel('Tên sổ').fill('Sổ tài liệu thử');
  const scope = page.getByRole('checkbox',{name:scopeLabel});
  await expect(scope).not.toBeChecked();
  await page.getByLabel('Bạn muốn học gì?').fill('Use external sources too, not only my notebook documents.');
  await expect(scope).not.toBeChecked();
  await page.getByLabel('Bạn muốn học gì?').fill('Summarize only my two documents.');
  await expect(scope).toBeChecked();
  await page.getByRole('button',{name:'Mở sổ',exact:true}).tap();
  await expect(page.getByRole('heading',{name:'Sổ tài liệu thử',exact:true})).toBeVisible();
  const url = new URL(page.url());
  const id = url.searchParams.get('sach');
  const {bearer} = JSON.parse(await readFile('.wrangler/demo-runner.json','utf8'));
  const leased = await request.post(url.origin+'/api/automation/v2/jobs/lease',{
    headers:{Authorization:bearer},
    data:{subjectIds:[id],kinds:['plan'],purposes:['initial'],max:1,
      runner:{name:'source-ui-fixture',version:'1',model:'synthetic'},
      capabilities:['lesson-v3','roadmap-v2','goal-assignment-v1','notebook-intent-v2','source-scope-v1']},
  });
  expect(leased.ok()).toBe(true);
  expect((await leased.json()).jobs).toEqual([]);
  await expect(page.getByText('Sổ chưa có tài liệu để soạn bài.',{exact:true})).toBeVisible();

  await page.goto('/?sach='+id+'&trang=cai-dat');
  const dialog = page.getByRole('dialog',{name:'Cài đặt sổ'});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('checkbox',{name:scopeLabel})).toBeChecked();
  await dialog.getByRole('textbox',{name:'Mục tiêu',exact:true}).fill('Mục tiêu đã sửa');
  const firstSave = page.waitForResponse(response=>response.url().endsWith('/api/subjects/'+id) && response.request().method()==='PATCH');
  await dialog.getByRole('button',{name:'Lưu',exact:true}).tap();
  const first = await firstSave;
  expect(first.status(),await first.text()).toBe(200);
  const firstVersion = (await first.json()).subject;
  expect(firstVersion.sourceScope).toBe('notebook');
  await dialog.getByRole('checkbox',{name:scopeLabel}).uncheck();
  const nextSave = page.waitForResponse(response=>response.url().endsWith('/api/subjects/'+id) && response.request().method()==='PATCH');
  await dialog.getByRole('button',{name:'Lưu',exact:true}).tap();
  const second = await nextSave;
  expect(second.status(),await second.text()).toBe(200);
  expect((await second.json()).subject.sourceScope).toBe('supplemental');
  // A stale second tab still cannot overwrite the latest owner choice.
  const stale = await page.request.patch(url.origin+'/api/subjects/'+id,{
    headers:{origin:url.origin},data:{revision:firstVersion.revision,sourceScope:'notebook'},
  });
  expect(stale.status()).toBe(409);
  await page.reload();
  await expect(dialog.getByRole('checkbox',{name:scopeLabel})).not.toBeChecked();
});

test('personal request suggests notebook-only and sends an explicit override when unticked',async ({page})=>{
  await signIn(page);
  const api = await page.request.get('/api/subjects');
  const {subjects} = await api.json();
  const subject = subjects.find(row=>row.status==='active' && !row.systemKind && !row.legacyTrack);
  expect(subject).toBeDefined();
  await page.goto('/?sach='+subject.id);
  await page.locator('summary').filter({hasText:/^Luyện thêm$/}).tap();
  await page.getByRole('button',{name:'Tự chọn',exact:true}).tap();
  const scope = page.getByRole('checkbox',{name:scopeLabel});
  const note=page.getByRole('textbox',{name:'Hôm nay bạn muốn luyện gì?'});
  await note.fill('Không chỉ dùng tài liệu của tôi, có thể thêm nguồn ngoài.');
  await expect(scope).not.toBeChecked();
  await note.fill('Chỉ tóm tắt hai tài liệu của tôi.');
  await expect(scope).toBeChecked();
  await scope.uncheck();
  const saved = page.waitForResponse(response=>response.url().endsWith('/api/requests') && response.request().method()==='POST');
  await page.getByRole('button',{name:'Gửi',exact:true}).tap();
  const response = await saved;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON().sourceScope).toBe('supplemental');
});

test('two notebook editors keep the newer goal and can save the still-unsent level',async ({page,context})=>{
  await signIn(page);
  const {subjects}=await (await page.request.get('/api/subjects')).json();
  const id=subjects.find(s=>s.status==='active' && !s.systemKind && !s.legacyTrack).id;
  const settings='/?sach='+id+'&trang=cai-dat';
  await page.goto(settings);
  const editor=p=>p.getByRole('dialog',{name:'Cài đặt sổ'});
  const committed=Promise.withResolvers(), deliver=Promise.withResolvers();
  let first=true;
  const path='/api/subjects/'+id;
  await page.route('**'+path+'*',async route=>{
    if(route.request().method()!=='PATCH' || !first) return route.continue();
    first=false;
    const response=await route.fetch();
    committed.resolve(response);
    // Model the supported server read-after-write interleaving: the response
    // observed by A can contain the newer row read after B's successful PATCH.
    const newer=await deliver.promise;
    await route.fulfill({response,json:newer});
  });
  const a=editor(page);
  await a.getByRole('textbox',{name:'Mục tiêu',exact:true}).fill('Mục tiêu từ A');
  await a.getByRole('button',{name:'Lưu',exact:true}).tap();
  const firstCommit=await committed.promise;
  expect(firstCommit.status(),await firstCommit.text()).toBe(200);
  await a.getByRole('textbox',{name:'Trình độ hiện tại'}).fill('Mức A chưa gửi');

  const tabB=await context.newPage();
  await tabB.goto(new URL(settings,page.url()).href);
  const b=editor(tabB);
  const goalB=b.getByRole('textbox',{name:'Mục tiêu',exact:true});
  await expect(goalB).toHaveValue('Mục tiêu từ A');
  await goalB.fill('Mục tiêu mới từ B');
  const saveB=tabB.waitForResponse(r=>new URL(r.url()).pathname===path && r.request().method()==='PATCH');
  await b.getByRole('button',{name:'Lưu',exact:true}).tap();
  const respB=await saveB;
  expect(respB.status(),await respB.text()).toBe(200);
  deliver.resolve(await respB.json());

  await expect(a.getByRole('button',{name:'Lưu',exact:true})).toBeDisabled();
  await a.getByRole('button',{name:'Đã xem, tiếp tục sửa'}).tap();
  await expect(a.getByRole('textbox',{name:'Mục tiêu',exact:true})).toHaveValue('Mục tiêu mới từ B');
  await expect(a.getByRole('textbox',{name:'Trình độ hiện tại'})).toHaveValue('Mức A chưa gửi');
  const saveA=page.waitForResponse(r=>new URL(r.url()).pathname===path && r.request().method()==='PATCH');
  await a.getByRole('button',{name:'Lưu',exact:true}).tap();
  const final=await saveA;
  expect(final.status(),await final.text()).toBe(200);
  expect(final.request().postDataJSON()).not.toHaveProperty('goal');
  expect((await final.json()).subject).toMatchObject({goal:'Mục tiêu mới từ B',level:'Mức A chưa gửi'});
  await tabB.close();
});
