import { expect, test } from '@playwright/test';
import { mailbox } from './speaking-owner-fixture.mjs';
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
  await page.goto('/?sach='+bookId+'&trang=tien-do');
  const openPermissions=()=>page.getByText("Quyền dùng kết quả học",{exact:true}).click();
  await openPermissions();
  const control=page.getByRole('checkbox',{name:'Thử câu ôn tự làm trong sổ này'});

  const read=async()=> {
    const response=await page.request.get(path+'?view=book');
    expect(response.ok()).toBe(true);
    return (await response.json()).book.transferReview;
  };
  const origin=new URL(page.url()).origin;
  const patch=(at,data,request=page.request,actor='demo-adult')=>request.patch(at,{headers:{origin,'X-LH-Profile':actor},data});
  await expect(control).toHaveCount(0);
  expect(await read()).toEqual({personalSignInRequired:true});
  expect((await patch(path+'/transfer-review',{enabled:true,revision:'a'.repeat(64)})).status()).toBe(403);

  // The local Worker captures the one-time code in memory. This verifies identity
  // through the existing API without granting Speaking consent or opening a call.
  const identityPath='/api/speaking/owner';
  const identity=await (await page.request.get(identityPath)).json();
  const proof={scope:identity.scope,revision:identity.revision};
  const verify=data=>page.request.post(identityPath,{headers:{origin},data:{...proof,...data}});
  expect((await verify({action:'send'})).ok()).toBe(true);
  const delivery=await mailbox(page.request);
  expect(delivery.to).toBe('demo-adult@example.test');
  expect((await verify({action:'verify',code:delivery.code})).ok()).toBe(true);
  expect((await (await page.request.get(identityPath)).json()).granted).toBe(false);

  await page.reload();
  await openPermissions();
  await expect(control).toBeVisible();
  await expect(control).not.toBeChecked();
  const initial=await read();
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
    const otherPage=await another.newPage();
    await signIn(otherPage,'Người học thử');
    await otherPage.goto('/?sach='+bookId+'&trang=cai-dat');
    await otherPage.getByRole("button",{name:"Đóng Hồ sơ học"}).click();
    await otherPage.getByText("Quyền dùng kết quả học",{exact:true}).click();
    await expect(otherPage.getByRole('checkbox',{name:'Thử câu ôn tự làm trong sổ này'})).toHaveCount(0);
    expect((await patch(path+'/transfer-review',{enabled:false,revision:active.revision},another.request)).status()).toBe(403);
  } finally { await another.close(); }
  const child=await browser.newContext({baseURL:origin,serviceWorkers:'block'});
  try {
    await signIn(await child.newPage(),'Ếch thử');
    expect((await patch(path+'/transfer-review',{enabled:false,revision:active.revision},child.request,'demo-ech')).status()).toBe(404);
  } finally { await child.close(); }
  await page.reload();
  await openPermissions();
  await expect(control).toBeChecked();
  await control.click();
  await expect(control).not.toBeChecked();
  expect((await read()).enabled).toBe(false);
  expect((await page.request.delete(identityPath,{headers:{origin}})).ok()).toBe(true);
  await page.reload();
  await openPermissions();
  await expect(control).toHaveCount(0);
  expect(await read()).toEqual({personalSignInRequired:true});
});
