import { deskReady, openReader } from './room.mjs';
import { expect, test } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';

const lessonId = 'les_00000000000000000005';
const lessonPath = '/api/lessons/' + lessonId;
const child = 'demo-ech';

test('Quản trị tắt gia sư, trẻ em hỏi qua SSE và người giám hộ đọc nhận xét', async ({ page, baseURL }) => {
  const local = new URL(baseURL);
  expect(['localhost', '127.0.0.1']).toContain(local.hostname);
  const headers = { origin: local.origin };
  const profile = data => page.request.post('/api/profiles', { headers, data });
  const toggle = enabled => page.request.post('/api/admin/family', {
    headers, data: { action: 'tutor', userId: child, enabled },
  });
  const address = data => page.request.post('/api/admin/family', {
    headers, data: { action: 'tutor-address', userId: child, ...data },
  });
  const ask = question => page.request.post('/api/tutor', {
    headers, data: { lessonId, itemId: 'i1', question },
  });
  const learnerView = lessonPath + '/tutor?learner=' + child;

  await page.goto('/');
  const childProfile = page.getByRole('button', { name: /Ếch thử/ });
  await expect(childProfile).toBeVisible();
  expect((await ask('Em nên bắt đầu từ đâu?')).status()).toBe(401);
  expect((await address({ self: 'em' })).status()).toBe(401);
  await childProfile.tap();
  await deskReady(page);
  expect((await page.request.get('/api/admin/ai-controls')).status()).toBe(403);
  expect((await page.request.put('/api/admin/ai-controls', {headers, data:{subjectId:'sub_11111111111111111111',ttsEnabled:true}})).status()).toBe(403);
  expect((await toggle(false)).status()).toBe(403);
  expect((await address({ self: 'em' })).status()).toBe(403);

  expect((await profile({ action: 'select', id: 'demo-admin' })).status()).toBe(200);
  expect((await profile({ action: 'manage' })).status()).toBe(200);
  await page.goto('/?trang=quan-tri');
  await page.getByRole('button', { name: 'Sổ', exact: true }).tap();
  const controlResponse = await page.request.get('/api/admin/ai-controls');
  expect(controlResponse.status()).toBe(200);
  const before = (await controlResponse.json()).controls[0];
  expect(before).not.toHaveProperty('openai_enabled');
  expect((await page.request.put('/api/admin/ai-controls', {headers, data:{subjectId:before.id,openaiEnabled:false,ttsEnabled:!!before.tts_enabled}})).status()).toBe(400);
  await expect(page.getByRole('checkbox', { name: 'OpenAI', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Giọng đọc TTS' }).first()).toBeVisible();
  const ttsOnly = ttsEnabled => page.request.put('/api/admin/ai-controls', {headers, data:{subjectId:before.id,ttsEnabled}});
  const ttsSaved = await ttsOnly(!before.tts_enabled);
  expect(ttsSaved.status()).toBe(200);
  expect((await ttsSaved.json()).controls.find(x=>x.id===before.id)).toMatchObject({
    tts_enabled: Number(!before.tts_enabled),
  });
  expect((await ttsOnly(!!before.tts_enabled)).status()).toBe(200);
  await page.getByRole('button', { name: 'Gia đình', exact: true }).tap();
  const member = page.getByRole('listitem').filter({ hasText: 'demo-ech@example.test' });
  const checkbox = member.getByRole('checkbox', { name: 'Cho phép dùng gia sư' });
  await expect(checkbox).toBeChecked();
  const self = member.getByLabel('Bột xưng');
  await self.selectOption('em');
  await expect(self).toHaveValue('em');
  await member.getByLabel('Bột gọi').fill('chị Ếch');
  await member.getByRole('button', { name: 'Lưu cách gọi' }).tap();
  await expect(member.getByRole('button', { name: 'Lưu cách gọi' })).toBeDisabled();
  const savedAddress = await page.request.get('/api/admin/family');
  expect((await savedAddress.json()).members.find(entry => entry.id === child)).toMatchObject({ tutorSelf:'em', tutorCall:'chị Ếch' });
  const save = page.waitForResponse(response => response.url().endsWith('/api/admin/family') && response.request().method() === 'POST');
  await checkbox.tap();
  expect((await save).status()).toBe(200);
  await expect(checkbox).not.toBeChecked();

  expect((await profile({ action: 'select', id: child })).status()).toBe(200);
  expect((await ask('Em nên bắt đầu từ đâu?')).status()).toBe(403);
  const disabled = await (await page.request.get(lessonPath+'/tutor')).json();
  expect(disabled).toMatchObject({enabled:false,self:'em',call:'chị Ếch'});
  await page.goto('/?bai2='+lessonId);
  const active = page.locator('.lesson-flow-window-page[data-active]');
  await expect(active).toBeVisible();
  const start = active.getByRole('button',{name:'Bắt đầu bài'});
  if (await start.isVisible()) await start.tap();
  await active.getByRole('button',{name:'Trợ giúp',exact:true}).tap();
  const help = page.getByRole('dialog');
  await help.getByRole('button',{name:'Hỏi Bột',exact:true}).tap();
  await expect(help.getByText('Hỏi Bột hiện chưa khả dụng cho hồ sơ này.')).toBeVisible();
  await expect(help.getByRole('textbox')).toHaveCount(0);
  expect((await profile({ action: 'select', id: 'demo-admin' })).status()).toBe(200);
  expect((await profile({ action: 'manage' })).status()).toBe(200);
  expect((await toggle(true)).status()).toBe(200);
  expect((await profile({ action: 'select', id: child })).status()).toBe(200);

  const response = await ask('Em nên bắt đầu từ đâu? test@example.test');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('text/event-stream');
  const events = await response.text();
  expect(events).toMatch(/event: delta[\s\S]*event: delta[\s\S]*event: done/);
  expect(events).toContain('Em gợi ý tìm từ khóa trước nha.');
  const turnId = JSON.parse(events.split('\n')[1].slice('data: '.length)).id;

  expect((await profile({ action: 'select', id: 'demo-adult' })).status()).toBe(200);
  expect((await page.request.get(learnerView)).status()).toBe(404);
  expect((await profile({ action: 'select', id: 'demo-admin' })).status()).toBe(200);
  const { turns, self: tutorSelf, call } = await (await page.request.get(learnerView)).json();
  expect({ tutorSelf, call }).toEqual({ tutorSelf:'em', call:'chị Ếch' });
  const turn = turns.find(entry => entry.id === turnId);
  expect(turn).toMatchObject({ status: 'answered', question: 'Em nên bắt đầu từ đâu? [email redacted]' });

  await page.goto('/');
  await page.getByLabel('Chọn sổ của người học').selectOption(child);
  await deskReady(page);
  await openReader(page, 'Toán 7');
  await openLessonSummary(page);
  const remarks = page.getByRole('region', { name: 'Nhận xét của gia sư' });
  await expect(remarks.getByText(turn.question).last()).toBeVisible();
  await expect(remarks.getByText(turn.answer).last()).toBeVisible();
});
