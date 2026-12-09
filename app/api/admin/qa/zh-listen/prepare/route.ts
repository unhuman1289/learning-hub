import { env } from 'cloudflare:workers';
import { storage } from '../../../../../../db/storage';
import { apiFailure } from '../../../../../../lib/api-error';
import { getHubUser } from '../../../../../../lib/auth/session';
import { privateHeaders } from '../../../../../../lib/lesson-v2/route-helpers';
import { prepareQaListening, ZH_LISTEN, type QaEnv } from '../../../../../../lib/qa/de-listen';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const result = await prepareQaListening(storage, await getHubUser(), req, env as QaEnv, undefined, undefined, ZH_LISTEN);
    return Response.json(result, { headers: privateHeaders });
  } catch (error) {
    return apiFailure(error, 'Chưa chuẩn bị được âm thanh.', privateHeaders);
  }
}
