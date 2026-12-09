import { env } from 'cloudflare:workers';
import { storage } from '../../../../../../db/storage';
import { apiFailure } from '../../../../../../lib/api-error';
import { getHubUser } from '../../../../../../lib/auth/session';
import { privateHeaders } from '../../../../../../lib/lesson-v2/route-helpers';
import { serveAudio, ZH_LISTEN, type QaEnv } from '../../../../../../lib/qa/de-listen';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, context: { params: Promise<{ voice: string }> }) {
  try {
    return await serveAudio(storage, await getHubUser(), env as QaEnv, req, (await context.params).voice, undefined, ZH_LISTEN);
  } catch (error) {
    return apiFailure(error, 'Chưa mở được âm thanh.', privateHeaders);
  }
}
