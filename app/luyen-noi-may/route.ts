import { env } from "cloudflare:workers";
import { getHubUser } from "../../lib/auth/session";
import { localSpeakingDocument } from "../../lib/local-speaking/document";

export const dynamic = "force-dynamic";

async function serve(req: Request) {
  const config = env.LOCAL_SPEAKING_PROFILE_IDS;
  const user = config ? await getHubUser().catch(() => null) : null;
  return localSpeakingDocument(req.method, config, user);
}

function methodNotAllowed(req: Request) {
  return localSpeakingDocument(req.method, undefined, null);
}

export { serve as GET, serve as HEAD, methodNotAllowed as POST, methodNotAllowed as PUT,
  methodNotAllowed as PATCH, methodNotAllowed as DELETE, methodNotAllowed as OPTIONS };
