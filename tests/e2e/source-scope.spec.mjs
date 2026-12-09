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
  await expect(page.getByRole('region',{name:'Bài tiếp theo'})).toBeVisible();
}

test('new notebook suggests the scope, holds without sources and keeps the editable choice',async ({page,request})=>{
  await signIn(page);
  await page.getByRole('navigation',{name:'Điều hướng chính'}).getByRole('link',{name:'Tủ sách'}).tap();
  await page.getByRole('button',{name:'Sổ mới',exact:true}).tap();
  await page.getByLabel('Tên sổ').fill('Sổ tài liệu thử');
  const scope = page.getByRole('checkbox',{name:scopeLabel});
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
  await page.getByRole('button',{name:'Tự chọn',exact:true}).tap();
  const scope = page.getByRole('checkbox',{name:scopeLabel});
  await page.getByRole('textbox',{name:'Hôm nay bạn muốn luyện gì?'}).fill('Chỉ tóm tắt hai tài liệu của tôi.');
  await expect(scope).toBeChecked();
  await scope.uncheck();
  const saved = page.waitForResponse(response=>response.url().endsWith('/api/requests') && response.request().method()==='POST');
  await page.getByRole('button',{name:'Gửi',exact:true}).tap();
  const response = await saved;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON().sourceScope).toBe('supplemental');
});
