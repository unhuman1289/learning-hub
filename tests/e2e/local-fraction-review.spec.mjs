import {expect,test} from '@playwright/test';
import {deskReady,openBook} from './room.mjs';
import {childFractionBook} from './local-fraction-review-fixture.mjs';

test('child sees fixed fraction practice in own notebook; grading stays in browser and guardian view has no utility',async({page,browser,baseURL})=>{
  const writes=[],telemetry=[];
  const path='/api/subjects/'+childFractionBook+'?view=book';
  await page.goto('/');
  await page.getByRole('button',{name:'Ếch thử'}).click();
  await deskReady(page);
  await openBook(page,'Phân số thử');
  await page.getByText('Ôn lỗi phân số',{exact:true}).click();
  const info=(await (await page.request.get(path)).json()).book.localFractionReview;
  expect(Object.keys(info).sort()).toEqual(['id','left','right']);
  const [a,b]=info.left,[c,d]=info.right;
  page.on('request',req=>{
    if(req.method()==='GET') return;
    if(new URL(req.url()).pathname==='/api/rum') telemetry.push(req.postData() ?? '');
    else writes.push(req.url());
  });
  await page.getByRole('textbox',{name:`${a} × ${d}`}).fill(String(a*d));
  await page.getByRole('textbox',{name:`${c} × ${b}`}).fill(String(c*b));
  await page.getByRole('combobox',{name:'Dấu giữa hai phân số'}).selectOption(a*d<c*b?'<':'>');
  await page.getByRole('button',{name:'Kiểm tra',exact:true}).click();
  await expect(page.getByText('Đúng rồi!',{exact:false})).toBeVisible();
  expect(writes).toEqual([]);
  expect(telemetry.every(payload=>!payload.includes(info.id) && !payload.includes('fraction'))).toBe(true);

  const guardian=await browser.newContext({baseURL,serviceWorkers:'block'});
  try {
    const other=await guardian.newPage();
    await other.goto('/');
    await other.getByRole('button',{name:'Quản trị thử'}).click();
    await deskReady(other);
    const response=await other.request.get(path+'&learner=demo-ech');
    expect(response.ok()).toBe(true);
    expect((await response.json()).book).not.toHaveProperty('localFractionReview');
  } finally {await guardian.close();}
});
