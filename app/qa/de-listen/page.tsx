import { env } from 'cloudflare:workers';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { storage } from '../../../db/storage';
import { ApiError } from '../../../lib/api-error';
import { getHubUser } from '../../../lib/auth/session';
import { householdMode } from '../../../lib/household';
import { authorizeManageOnlyPreview, authorizeViewer, canPrepareInHousehold, type QaEnv } from '../../../lib/qa/de-listen';
import { fixture } from '../../../lib/qa/de-listen-fixture';
import { PrepareControl } from './prepare-control';
import { Preview } from './preview';

export const dynamic = 'force-dynamic';

export default async function QaListeningPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (Object.keys(await searchParams).length) notFound();
  const qaEnv = env as QaEnv;
  const household = householdMode(qaEnv);
  let preview: { title: string; canPrepare: boolean } | null = null;
  try {
    const viewer = await getHubUser();
    if (household && !viewer) {
      await authorizeManageOnlyPreview(storage, (await headers()).get('cookie'), qaEnv);
    } else {
      const { title } = await authorizeViewer(storage, viewer, qaEnv);
      const canPrepare = household
        ? await canPrepareInHousehold(storage, viewer, (await headers()).get('cookie'), qaEnv)
        : viewer?.role === 'admin';
      preview = { title, canPrepare };
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
  if (!preview) return <main className="mx-auto max-w-xl px-4 py-8">
    <div className="rounded-lg bg-paper p-4 text-ink-paper sm:p-8"><PrepareControl manageOnly /></div>
  </main>;

  return <main className="mx-auto max-w-xl px-4 py-8">
    <div className="grid gap-4 rounded-lg bg-paper p-4 text-ink-paper sm:p-8">
      <h1 className="font-hand text-3xl">Nghe tiếng Đức</h1>
      <p className="text-sm text-muted-paper">Bản xem thử — không lưu · {preview.title}</p>
      {preview.canPrepare && <PrepareControl />}
      <Preview item={fixture} />
    </div>
  </main>;
}
