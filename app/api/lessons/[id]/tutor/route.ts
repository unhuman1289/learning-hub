import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { getTutor, postTutorConfirmation } from '../../../../../lib/tutor/http';

export const dynamic = 'force-dynamic';

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  return getTutor(req, await getHubUser(), storage, (await context.params).id, env.OPENAI_ENABLED === 'true');
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  return postTutorConfirmation(req, await getHubUser(), storage, (await context.params).id);
}
