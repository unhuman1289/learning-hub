import { expect, test } from '@playwright/test';
import { deskReady } from './room.mjs';

const bookId='sub_45454545454545454545';
const path='/api/subjects/'+bookId;

async function signIn(page,name) {
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await page.goto('/');
  await page.getByRole('button',{name}).tap();
  await deskReady(page);
}

test('the signed-in adult owner controls just the pinned notebook', async ({page,browser}) => {
  await signIn(page,'Người học thử');
  await page.goto('/?sach='+bookId+'&trang=cai-dat');
  const control=page.getByRole('checkbox',{name:'Thử câu ôn tự làm trong sổ này'});
  await expect(control).toBeVisible();
  await expect(control).not.toBeChecked();

  const read=async()=> {
    const response=await page.request.get(path+'?view=book');
    expect(response.ok()).toBe(true);
    return (await response.json()).book.transferReview;
  };
  const initial=await read();
  const origin=new URL(page.url()).origin;
  const patch=(at,data,request=page.request)=>request.patch(at,{headers:{origin},data});
  await control.click();
  await expect(control).toBeChecked();
  const active=await read();
  expect(active.enabled).toBe(true);
  expect(active.revision).not.toBe(initial.revision);
  expect((await patch(path+'/transfer-review',{enabled:false,revision:initial.revision})).status()).toBe(409);
  expect((await patch('/api/subjects/sub_77777777777777777777/transfer-review',{enabled:true,revision:active.revision})).status()).toBe(404);
  expect((await patch(path+'/transfer-review?learner=demo-adult',{enabled:false,revision:active.revision})).status()).toBe(404);
  expect((await patch('/api/learners/me/settings',{preferences:{independentTransferConsent:{enabled:false}}})).status()).toBe(400);
  const settings=await (await page.request.get('/api/learners/me/settings')).json();
  expect(settings.settings.preferences).not.toHaveProperty('independentTransferConsent');
  const another=await browser.newContext({baseURL:origin,serviceWorkers:'block'});
  try {
    await signIn(await another.newPage(),'Ếch thử');
    expect((await patch(path+'/transfer-review',{enabled:false,revision:active.revision},another.request)).status()).toBe(404);
  } finally { await another.close(); }
  await page.reload();
  await expect(control).toBeChecked();
  await control.click();
  await expect(control).not.toBeChecked();
  expect((await read()).enabled).toBe(false);
});
