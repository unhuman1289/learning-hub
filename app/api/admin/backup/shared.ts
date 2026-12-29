import { env } from 'cloudflare:workers';
import type { HubUser } from '../../../../lib/auth/session';
import { nightlyCustodyStatus } from '../../../../lib/backup-store';
import { isNightlyStatus } from '../../../../lib/backup-status';
import { storage } from '../../../../db/storage';

export const headers = { 'Cache-Control': 'private, no-store' };

export function requireAdmin(user: HubUser | null) {
  if (!user) return { response: Response.json({ error: 'Sign in required' }, { status: 401, headers }) };
  if (user.role !== 'admin') return { response: Response.json({ error: 'Admin access required' }, { status: 403, headers }) };
  const bucket = (env as unknown as Cloudflare.Env).BUCKET;
  if (!bucket) return { response: Response.json({ error: 'Backup storage is unavailable.' }, { status: 503, headers }) };
  return { user, bucket };
}

export function statusUnavailable() {
  return Response.json({ error: 'Chưa đọc được tình trạng sao lưu.' }, { status: 503, headers });
}

export async function nightlyResponse(bucket: R2Bucket) {
  try {
    const environment = (env as unknown as Cloudflare.Env).ENVIRONMENT ?? 'unknown';
    const status = await nightlyCustodyStatus(storage(), bucket, environment);
    if (!isNightlyStatus(status)) throw new Error('Invalid nightly status');
    const { lastRecordedDay, lastIncompleteDay, unresolved } = status;
    return Response.json({ lastRecordedDay, lastIncompleteDay, unresolved }, { headers });
  } catch {
    return statusUnavailable();
  }
}
