import { env } from 'cloudflare:workers';
import { notFound } from 'next/navigation';
import { storage } from '../../../db/storage';
import { ApiError } from '../../../lib/api-error';
import { getHubUser } from '../../../lib/auth/session';
import { authorizeViewer, type QaEnv } from '../../../lib/qa/de-listen';
import { fixture } from '../../../lib/qa/de-listen-fixture';
import { Preview } from './preview';

export const dynamic = 'force-dynamic';

export default async function QaListeningPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (Object.keys(await searchParams).length) notFound();
  let title: string;
  try {
    ({ title } = await authorizeViewer(storage, await getHubUser(), env as QaEnv));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
  return <main className="mx-auto max-w-xl px-4 py-8">
    <div className="grid gap-4 rounded-lg bg-paper p-4 text-ink-paper sm:p-8">
      <h1 className="font-hand text-3xl">Nghe tiếng Đức</h1>
      <p className="text-sm text-muted-paper">Bản xem thử — không lưu · {title}</p>
      <Preview item={fixture} />
    </div>
  </main>;
}
