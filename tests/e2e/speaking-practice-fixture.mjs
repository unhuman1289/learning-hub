import {expect} from '@playwright/test';
import {deskReady} from './room.mjs';
import {mailbox,resetMail} from './speaking-owner-fixture.mjs';

// Each case gets its own synthetic adult and notebook. Neither consent nor session
// is seeded. The child fixture remains a child and is covered as a refusal.
export function practiceAccount(index) {
  const key=(100+index).toString().padStart(20,'0');
  return {id:'prf_'+key, label:'Thử nói '+index, subjectId:'sub_'+key, assignmentId:'la_'+key,
    locale:index===8 || index===10 ? 'zh-CN' : 'de-DE'};
}

export async function enrollPractice(page,index) {
  const account=practiceAccount(index);
  const {label,assignmentId}=account;
  await page.goto('/');
  await resetMail(page.request);
  await page.getByRole('button',{name:label,exact:true}).tap();
  await deskReady(page);
  await page.goto('/?noi='+assignmentId);
  const start=page.getByRole('button',{name:'Bắt đầu gọi'});
  const open=page.getByRole('button',{name:'Mở Cài đặt Bài Nói'});
  await expect(open).toBeVisible();
  await expect(start).toHaveCount(0);
  await open.click();
  const settings=page.getByRole('dialog',{name:'Hồ sơ'});
  await settings.getByRole('button',{name:'Gửi mã qua email'}).click();
  const code=settings.getByLabel('Mã xác minh');
  await expect(code).toBeVisible();
  await code.fill((await mailbox(page.request)).code);
  await settings.getByRole('button',{name:'Đăng nhập Bài Nói'}).click();
  await expect(settings.getByRole('button',{name:'Đăng xuất trên máy này'})).toBeVisible();
  const enable=settings.getByRole('button',{name:'Bật Bài Nói',exact:true});
  await expect(enable).toBeDisabled();
  const consent=settings.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý.'});
  await expect(consent).not.toBeChecked();
  await consent.check();
  await enable.click();
  await expect(settings.getByText('Bài Nói đang bật cho các sổ phù hợp của hồ sơ.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  return account;
}
