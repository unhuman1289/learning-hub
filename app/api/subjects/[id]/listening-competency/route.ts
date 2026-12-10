import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { addListeningCompetency } from '../../../../../lib/subjects/listening-competency';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const url = new URL(req.url);
    if (req.headers.get('origin') !== url.origin) throw new ApiError(403, 'Không gửi được từ trang này.');
    const db = storage();
    const user = await getHubUser(db, req.headers);
    if (!user) throw new ApiError(401, 'Cần đăng nhập.');
    const { id } = await params;
    if (!/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404, 'Không tìm thấy sổ.');
    if (url.search) throw new ApiError(400, 'Địa chỉ sổ chưa hợp lệ.');
    const input = await req.json() as { revision?: unknown } | null;
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 ||
        typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0)
      throw new ApiError(400, 'Yêu cầu thêm kỹ năng chưa hợp lệ.');
    return Response.json(await addListeningCompetency(db, user.id, id, input.revision), { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa lưu được kỹ năng Nghe hiểu.', headers);
  }
}
