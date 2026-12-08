import type { EvidenceDb } from './evidence/submit.ts';
import { berlinDay } from './daily-policy.ts';
import { sendAuthEmail, type ResendBindings } from './auth/email.ts';
import { sha256Hex } from './auth/automation.ts';
import { scheduledSubjectPredicate, type QueueBindings } from './ai-jobs/queue.ts';
import { goalDeliveryAudioVerifiedSql, goalDeliverySavedSql } from './ai-jobs/goal-receipt.ts';
import { reconcileDailyCron } from './ai-jobs/daily-journal.ts';
import { languageReceiptsCtes, hasUncheckedLanguageAudio, languageAudioProofBindings,
  languageAudioProofCtes, readVerifiedLanguageAudio } from './ai-jobs/language-receipt.ts';
export type AlertBindings = ResendBindings & QueueBindings & { AI_COST_ALERT_USD?: string; UPLOADS?:Pick<R2Bucket,'head'> };
export async function collectAlerts(db: EvidenceDb, bindings: AlertBindings, now = new Date()) {
  const day = berlinDay(now),
    conditions: { code: string; message: string }[] = [];
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(now);
  let audioAlertRetry = false;
  let checkedJournal = false;
  for (let retry=0;hour>='06' && retry<2;retry++) {
    const journalTable=await db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name='daily_cron_runs'").first<{present:number}>();
    const audio = await readVerifiedLanguageAudio(db,day,bindings.UPLOADS);
    if(journalTable) await reconcileDailyCron(db,now,bindings.UPLOADS,audio);
    const savedJournal=journalTable ? await db.prepare('SELECT snapshot,status,outcome FROM daily_cron_runs WHERE learning_day=?').bind(day).first<{snapshot:string;status:string;outcome:string|null}>() : null;
    const journal=savedJournal && !(savedJournal.outcome && JSON.parse(savedJournal.outcome).baselineMissing) ? savedJournal : null;
    const eligibility=scheduledSubjectPredicate(bindings,day);
    const rows = await db
      .prepare(
        `WITH ${languageAudioProofCtes}, ${languageReceiptsCtes}, eligible AS MATERIALIZED (
          SELECT s.id,s.learner_id,s.legacy_track
          FROM ${journal ? "json_each(?) snapshot JOIN subjects s ON s.id=json_extract(snapshot.value,'$.subjectId') JOIN user u ON u.id=s.learner_id" : 'subjects s JOIN user u ON u.id=s.learner_id'}
          WHERE ${journal ? "json_extract(snapshot.value,'$.eligible')=1 AND s.learner_id=json_extract(snapshot.value,'$.learnerId') AND s.status='active' AND u.status='active' AND s.system_kind IS NOT 'explore' AND (s.legacy_track IS NULL OR s.ai_enabled=1)" : eligibility.sql}
        ), delivered AS MATERIALIZED (
          SELECT subject_id AS id,learner_id FROM language_receipts WHERE complete=1
          UNION ALL
          SELECT s.id,s.learner_id FROM eligible s JOIN ai_jobs j ON j.learner_id=s.learner_id AND (j.subject_id=s.id OR j.subject_id IS NULL)
          WHERE j.learning_day=? AND j.kind='plan' AND j.purpose='daily' AND j.trigger='scheduled' AND j.language_plan=0
            AND ((j.status='succeeded' AND EXISTS(
              SELECT 1 FROM learning_lessons l JOIN json_each(j.outcome,'$.subjects') o
              JOIN json_each(o.value,'$.lessonIds') saved ON saved.value=l.id
              WHERE l.origin_job_id=j.id AND l.user_id=s.learner_id AND l.subject_id=s.id AND json_extract(o.value,'$.subjectId')=s.id
                AND l.assigned_date=j.learning_day AND (l.slot='primary' OR (l.slot='review' AND s.legacy_track IS NOT NULL
                  AND EXISTS(SELECT 1 FROM json_each(j.context_snapshot,'$.subjects') c WHERE json_extract(c.value,'$.subjectId')=s.id
                    AND json_extract(c.value,'$.slot.eligibleForPrimary')=0)))
                AND (j.assignment_protocol=0 OR ((${goalDeliverySavedSql}) AND (${goalDeliveryAudioVerifiedSql})))))
              OR (j.status IN ('succeeded','cancelled') AND (json_extract(j.outcome,'$.goalAssignment.protocol')=1 OR json_extract(j.context_snapshot,'$.adaptive.mode')='none' OR EXISTS(
                SELECT 1 FROM json_each(j.context_snapshot,'$.subjects') c WHERE json_extract(c.value,'$.subjectId')=s.id
                  AND json_extract(c.value,'$.slot.eligibleForPrimary')=0))
                AND EXISTS(SELECT 1 FROM json_each(j.outcome,'$.subjects') o WHERE json_extract(o.value,'$.subjectId')=s.id
                  AND json_extract(o.value,'$.status')='no_action')))
        )
        SELECT count(*) AS n,${hasUncheckedLanguageAudio('?')} AS stale
        FROM eligible s WHERE NOT EXISTS(SELECT 1 FROM delivered d WHERE d.id=s.id AND d.learner_id=s.learner_id)`,
      )
      .bind(...languageAudioProofBindings(audio),day,...(journal ? [journal.snapshot] : eligibility.bindings),day,day)
      .first<{ n: number; stale:number }>();
    audioAlertRetry=rows?.stale===1;
    checkedJournal=!!journalTable;
    if (audioAlertRetry) continue;
    if(journalTable && (!journal || journal.status==='running' || journal.status==='failed' || journal.status==='pending'))
      conditions.push({code:'nightly-check-missing',message:'Lượt kiểm tra lịch học chưa được xác nhận đầy đủ.'});
    if (rows?.n)
      conditions.push({ code: 'nightly-plan-missing', message: journal ? 'Có ' + rows.n + ' sổ chưa được soạn bài đêm qua. Bài đang học được giữ nguyên.' : 'Hiện có ' + rows.n + ' sổ đủ điều kiện chưa thấy bài theo lịch. Cần kiểm tra lượt đêm.' });
    break;
  }
  const failed = await db.prepare("SELECT count(*) AS n FROM ai_jobs WHERE learning_day=? AND status='failed'").bind(day).first<{ n: number }>();
  if (failed?.n) conditions.push({ code: 'job-failed', message: 'Có ' + failed.n + ' công việc xử lý thất bại. Xem nhật ký để kiểm tra.' });
  const unknown = await db
    .prepare("SELECT count(*) AS n FROM ai_jobs WHERE learning_day=? AND status='succeeded' AND usage IS NOT NULL AND cost_usd IS NULL")
    .bind(day)
    .first<{ n: number }>();
  if (unknown?.n) conditions.push({ code: 'price-missing', message: 'Có lượt xử lý chưa tính được chi phí vì thiếu bảng giá.' });
  const spent = await db.prepare('SELECT coalesce(sum(cost_usd),0) AS cost FROM ai_jobs WHERE learning_day=?').bind(day).first<{ cost: number }>();
  const threshold = Number(bindings.AI_COST_ALERT_USD ?? 3);
  if (spent && spent.cost >= threshold)
    conditions.push({ code: 'cost-high', message: 'Chi phí ước tính vượt ngưỡng ' + threshold + ' USD hôm nay. Kiểm tra ngân sách.' });
  for (const c of conditions)
    await db
      .prepare('INSERT OR IGNORE INTO alert_events(id,learning_day,code,message,created_at) VALUES(?,?,?,?,?)')
      .bind('alert_' + (await sha256Hex(day + ':' + c.code)).slice(0, 20), day, c.code, c.message, now.toISOString())
      .run();
  if (checkedJournal && audioAlertRetry) {
    await db.prepare(`INSERT INTO daily_cron_runs(learning_day,scheduled_at,captured_at,status,snapshot,outcome)
      VALUES(?,?,?,'failed','[]',json_object('baselineMissing',json('true'),'audioAlertRetry',1))
      ON CONFLICT(learning_day) DO UPDATE SET outcome=json_set(coalesce(daily_cron_runs.outcome,'{}'),'$.audioAlertRetry',1)`)
      .bind(day,now.toISOString(),now.toISOString()).run();
  } else if (checkedJournal) {
    await db.prepare(`UPDATE daily_cron_runs SET outcome=json_remove(outcome,'$.audioAlertRetry')
      WHERE learning_day=? AND json_extract(outcome,'$.audioAlertRetry')=1`).bind(day).run();
  }
  return conditions;
}
export async function sendPendingNightlyAlertDigest(db: EvidenceDb, bindings: AlertBindings, now: Date, fetcher: typeof fetch = fetch) {
  const pending = await db.prepare(`SELECT 1 FROM daily_cron_runs WHERE learning_day=?
    AND json_extract(outcome,'$.audioAlertRetry')=1`).bind(berlinDay(now)).first();
  return pending ? sendAlertDigest(db,bindings,now,fetcher) : {sent:false};
}

export async function sendAlertDigest(db: EvidenceDb, bindings: AlertBindings, now = new Date(), fetcher: typeof fetch = fetch) {
  await collectAlerts(db, bindings, now);
  const day = berlinDay(now),
    { results: alerts = [] } = await db
      .prepare("SELECT id,message,code FROM alert_events WHERE learning_day=? AND email_state='pending' ORDER BY code")
      .bind(day)
      .all<{ id: string; message: string; code: string }>();
  if (!alerts.length || !bindings.RESEND_API_KEY || !bindings.EMAIL_FROM) return { sent: false };
  const admin = await db
    .prepare("SELECT email FROM user WHERE role='admin' AND status='active' ORDER BY created_at LIMIT 1")
    .first<{ email: string }>();
  if (!admin) return { sent: false };
  // The 06:00 missing-plan warning has its own delivery claim; other alerts share a digest.
  // Each alert code is emailed at most once a day, so a failure later in the day still gets its own email.
  // Claim before sending; after an uncertain delivery nothing more is sent that day.
  let sent = false;
  for (const urgent of [true, false]) {
    const selected = alerts.filter((a) => (a.code === 'nightly-plan-missing' || a.code === 'nightly-check-missing') === urgent);
    if (!selected.length) continue;
    const condition = urgent ? "code IN ('nightly-plan-missing','nightly-check-missing')" : "code NOT IN ('nightly-plan-missing','nightly-check-missing')";
    const placeholders=selected.map(()=>'?').join(',');
    const claimed = await db
      .prepare(
        `UPDATE alert_events SET email_state='sending' WHERE learning_day=? AND email_state='pending' AND id IN (${placeholders}) AND NOT EXISTS(SELECT 1 FROM alert_events WHERE learning_day=? AND ${condition} AND email_state IN ('sending','failed')) RETURNING id,message`,
      )
      .bind(day,...selected.map(a=>a.id),day)
      .all<{id:string;message:string}>();
    const sending=claimed.results ?? [];
    if (!sending.length) continue;
    const sendingPlaceholders=sending.map(()=>'?').join(',');
    try {
      const text = sending.map((a) => a.message).join('\n');
      await sendAuthEmail(
        bindings,
        {
          to: admin.email,
          subject: 'Learning Hub · cần kiểm tra ' + day,
          text,
          html: '<p>' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('\n', '</p><p>') + '</p>',
        },
        fetcher,
      );
      await db
        .prepare(`UPDATE alert_events SET email_state='sent',sent_at=? WHERE learning_day=? AND email_state='sending' AND id IN (${sendingPlaceholders})`)
        .bind(now.toISOString(), day,...sending.map(a=>a.id))
        .run();
      sent = true;
    } catch {
      await db
        .prepare(`UPDATE alert_events SET email_state='failed' WHERE learning_day=? AND email_state='sending' AND id IN (${sendingPlaceholders})`)
        .bind(day,...sending.map(a=>a.id))
        .run();
      return { sent, error: 'Email chưa được xác nhận; không tự gửi lại.' };
    }
  }
  return { sent };
}
