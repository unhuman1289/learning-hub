import { env } from 'cloudflare:workers';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { storage } from '../../db/storage';
import { ApiError } from '../../lib/api-error';
import { getHubUser } from '../../lib/auth/session';
import { householdMode } from '../../lib/household';
import { authorizeManageOnlyPreview, authorizeViewer, canPrepareInHousehold, type ListeningCanary, type QaEnv } from '../../lib/qa/de-listen';
import { fixture, type PreviewFixture } from '../../lib/qa/de-listen-fixture';
import { PrepareControl, type PreparePath } from './de-listen/prepare-control';
import { Preview, type AudioPath } from './de-listen/preview';

export type ListeningPageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function renderListeningPage(
  { searchParams }: ListeningPageProps,
  { canary, item = fixture, heading = 'Nghe tiếng Đức', audioPath, preparePath, lang }: {
    canary?: ListeningCanary; item?: PreviewFixture; heading?: string;
    audioPath?: AudioPath; preparePath?: PreparePath; lang?: 'de' | 'zh-CN';
  } = {},
) {
  if (Object.keys(await searchParams).length) notFound();
  const qaEnv = env as QaEnv;
  const household = householdMode(qaEnv);
  let preview: { title: string; canPrepare: boolean } | null = null;
  try {
    const viewer = await getHubUser();
    if (household && !viewer) {
      await authorizeManageOnlyPreview(storage, (await headers()).get('cookie'), qaEnv, undefined, canary);
    } else {
      const { title } = await authorizeViewer(storage, viewer, qaEnv, undefined, canary);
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
    <div className="rounded-lg bg-paper p-4 text-ink-paper sm:p-8"><PrepareControl manageOnly preparePath={preparePath} /></div>
  </main>;

  return <main className="mx-auto max-w-xl px-4 py-8">
    <div className="grid gap-4 rounded-lg bg-paper p-4 text-ink-paper sm:p-8">
      <h1 className="font-hand text-3xl">{heading}</h1>
      <p className="text-sm text-muted-paper">Bản xem thử — không lưu · {preview.title}</p>
      {preview.canPrepare && <PrepareControl preparePath={preparePath} />}
      <Preview item={item} audioPath={audioPath} lang={lang} />
    </div>
  </main>;
}
