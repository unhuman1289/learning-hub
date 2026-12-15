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
  await page.goto('/?sach='+ownerBook);
  await page.getByText('Bài khác trong sổ',{exact:true}).click();
  await page.getByRole('link',{name:/Đổi giờ hẹn/}).click();
  await expect(page).toHaveURL('/?noi='+assigned);
  await expect(page.getByRole('button',{name:'Bắt đầu gọi'})).toHaveCount(0);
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

  // Ask through the ordinary prompt. A topic request alone neither queues written work nor starts a call.
  await page.goto('/?sach='+ownerBook);
  await page.locator('.lh-extra-toggle').click();
  await expect(page.getByText('Luyện nói với Bột',{exact:true})).toHaveCount(0);
  const form=page.locator('.lh-extra-practice form');
  const posts=[];
  page.on('request',req=>{if(req.method()==='POST' && req.url().endsWith('/api/requests')) posts.push(req.url());});
  await form.getByRole('textbox').fill('  Xin Bài Nói  ');
  await form.getByRole('button',{name:'Xin bài mới'}).click();
  await expect(page).toHaveURL('/?luyenNoi='+ownerBook);
  await expect(page.getByRole('heading',{name:'Mục tiêu'})).toBeVisible();
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  await expect(start).toBeEnabled();
  expect(posts).toEqual([]);
  expect(await page.evaluate(()=>window.__micRequests)).toBe(0);
  const admitted=page.waitForResponse(r=>r.url().endsWith('/api/speaking/calls') && r.request().method()==='POST',{timeout:10000});
  await start.click();
  const response=await admitted;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON().subjectId).toBe(ownerBook);
  expect(response.request().postDataJSON().assignmentId ?? null).toBeNull();
  expect(await page.evaluate(()=>window.__micRequests)).toBe(1);
  await expect.poll(()=>page.evaluate(()=>window.__peers.at(-1)?.answered)).toBe(true);
  await page.evaluate(()=>window.__link('connected'));
  await expect(page.getByRole('button',{name:'Kết thúc',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Kết thúc',exact:true}).click();
});
