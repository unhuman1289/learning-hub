import { env } from 'cloudflare:workers';
import { getHubUser } from '../../../../lib/auth/session';
import { headers, nightlyResponse, requireAdmin } from './shared';
import { backupForUiDownload,backupUiProjection,createStoredBackup,getLatestStoredBackup,type LearningBackup } from '../../../../lib/backup-store';
import { apiFailure } from '../../../../lib/api-error';
import { storage } from '../../../../db/storage';

export const dynamic = 'force-dynamic';

export async function GET(request?: Request) {
  const access = requireAdmin(await getHubUser());
  if ('response' in access) return access.response;
  try {
    // Keep old status links read-only. Only a bare GET may download a file.
    if (request?.url.includes('?')) {
      const query = new URL(request.url).searchParams;
      if (query.size === 1 && query.get('status') === 'nightly') return nightlyResponse(access.bucket);
      return Response.json({ error: 'Yêu cầu không hợp lệ.' }, { status: 400, headers });
    }
    const environment = (env as unknown as Cloudflare.Env).ENVIRONMENT ?? 'unknown';
    const latest = await getLatestStoredBackup(access.bucket, environment);
    if (!latest) return Response.json({ error: 'Chưa có bản sao trong R2.' }, { status: 404, headers });
    // This route only looks under backups/, never the protected recovery
    // namespace. Stream copies explicitly stamped by our redacting writer.
    // Old stamps and unmarked objects are scrubbed before any bytes are returned.
    const stamped=latest.object.customMetadata?.uiProjection===backupUiProjection;
    if(!stamped && latest.object.size>8*1024*1024)
      return Response.json({error:'Bản cũ quá lớn để kiểm tra. Hãy tạo bản xuất mới.'},{status:409,headers});
    const download=stamped?null:backupForUiDownload(await new Response(latest.object.body).json() as LearningBackup);
    const scope=(stamped?latest.object.customMetadata?.downloadScope:download?.downloadScope)==='redacted-ui-download'
      ?'redacted-ui-download':undefined;
    return new Response(download?JSON.stringify(download):latest.object.body, {
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="learning-hub-${scope?'r2-export-redacted':'r2'}-${latest.uploadedAt?.slice(0, 10) ?? 'latest'}.json"`,
        'X-Content-Type-Options': 'nosniff',
        ...(scope?{'X-LH-Backup-Scope':scope}:{}),
      },
    });
  } catch (error) {
    return apiFailure(error, 'Không tải được bản sao R2.', headers);
  }
}

export async function POST(request: Request) {
  const access = requireAdmin(await getHubUser());
  if ('response' in access) return access.response;
  if (request.headers.get('origin') !== new URL(request.url).origin) {
    return Response.json({ error: 'Origin rejected' }, { status: 403, headers });
  }

  try {
    const backup = await createStoredBackup(storage(), access.bucket, {
      environment: (env as unknown as Cloudflare.Env).ENVIRONMENT ?? 'unknown',
      deploymentId: (env as unknown as Cloudflare.Env).DEPLOYMENT_ID ?? 'learning-hub',
      createdBy: access.user.id,
      audioUploads: (env as unknown as Cloudflare.Env).UPLOADS,
    });
    return Response.json({ ...backup, retentionWarning: backup.retentionWarning || undefined }, { headers });
  } catch (error) {
    return apiFailure(error, 'Không tạo được bản sao lưu R2. Chưa xác nhận hoàn tất; hãy kiểm tra trạng thái trước khi thử lại.', headers);
  }
}
