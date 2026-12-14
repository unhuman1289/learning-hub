import {expect,test} from '@playwright/test';
import {deskReady} from './room.mjs';
import {assigned,fakePeer,mailbox,offer,ownerBook} from './speaking-owner-fixture.mjs';

test.use({actionTimeout:10_000,navigationTimeout:15_000});

test('the real local Speaking route closes an expired call and keeps the exercise ready after reload',async({page,baseURL})=>{
  await page.route('/api/ambient',route=>route.fulfill({status:503,body:''}));
  await fakePeer(page);
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).tap();
  await deskReady(page);
  await page.goto('/?noi='+assigned);
  await page.getByRole('button',{name:'Mở Cài đặt Bài Nói'}).tap();
  const settings=page.getByRole('dialog',{name:'Hồ sơ'});
  await settings.getByRole('button',{name:'Gửi mã qua email'}).tap();
  const code=settings.getByLabel('Mã xác minh');
  await expect(code).toBeVisible();
  await code.fill((await mailbox(page.request)).code);
  await settings.getByRole('button',{name:'Đăng nhập Bài Nói'}).tap();
  await settings.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý.'}).check();
  await settings.getByRole('button',{name:'Bật Bài Nói'}).tap();
  await expect(settings.getByText('Bài Nói đang bật cho các sổ phù hợp của hồ sơ.')).toBeVisible();
  await page.keyboard.press('Escape');

  const headers={Origin:baseURL};
  const brief=await (await page.request.get('/api/speaking/'+assigned)).json();
  const initial=await page.request.post('/api/speaking/calls',{headers,data:{
    subjectId:ownerBook,assignmentId:assigned,offer,consentVersion:2,requestId:crypto.randomUUID(),
    scope:brief.owner?.startScope,
  }});
  expect(initial.status(),await initial.text()).toBe(200);
  const {id}=await initial.json();
  const expired=await page.request.post('/__fixture/expired-speaking',{data:{id}});
  expect(expired.status()).toBe(200);
  const requests=[];
  page.on('request',request=>{
    if (new URL(request.url()).pathname.startsWith('/api/speaking/calls') && request.method()==='POST')
      requests.push(request.postDataJSON());
  });
  await page.reload();
  const retry=page.getByRole('button',{name:'Thử đóng cuộc gọi cũ'});
  await expect(retry).toBeVisible();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
  await retry.tap();
  const confirmed=page.getByText('Đã xác nhận cuộc gọi cũ đã đóng.',{exact:true});
  await expect(confirmed).toBeVisible();
  await expect(confirmed).toBeFocused();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toBeEnabled();
  await expect(page.locator('#speaking-today')).toContainText('Còn 2/3 lượt hôm nay');
  await page.reload();
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Xem kết quả',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  expect(requests).toEqual([{action:'retry-close',callId:id}]);
  const callUrl='/api/speaking/calls/'+id;
  expect(await (await page.request.get(callUrl)).json()).toMatchObject({phase:'closed',closeOnly:true});
  for (const data of [{action:'captions',generation:1},{action:'result',answer:null,completeAssignment:false}])
    expect((await page.request.post(callUrl,{headers,data})).status()).toBe(410);
});
