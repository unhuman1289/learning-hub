import { getHubUser } from '../../../../lib/auth/session';
import { nightlyResponse, requireAdmin, statusUnavailable } from '../backup/shared';

export const dynamic = 'force-dynamic';

// This path has no export, download or write mode, with or without a query string.
export async function GET() {
  try {
    const access = requireAdmin(await getHubUser());
    if ('response' in access) return access.response;
    return nightlyResponse(access.bucket);
  } catch {
    return statusUnavailable();
  }
}
