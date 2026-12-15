// Publisher and repository are fixed. The API response cannot select another endpoint.
export const aiReleaseIndex = 'https://api.github.com/repos/openai/openai-agents-python/releases?per_page=30';
const releaseBase = 'https://github.com/openai/openai-agents-python/releases/tag/';
const stableTag = /^v(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/;
const publicationDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const maxBytes = 1024 * 1024;

type ReleaseCitation = { id: number; tag: string; url: string; publishedAt: string };
export async function collectAiReleaseIndex(fetcher: typeof fetch, clock: () => Date) {
  const response = await fetcher(aiReleaseIndex, {
    method: 'GET', credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(8_000),
  });
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
  if (response.status !== 200 || !response.body || response.redirected || (response.url && response.url !== aiReleaseIndex)
    || (contentType !== 'application/json' && contentType !== 'application/vnd.github+json')) {
    await response.body?.cancel();
    throw new Error('Public release index unavailable');
  }

  const bytes = new Uint8Array(maxBytes);
  const reader = response.body.getReader();
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (length + part.value.length > maxBytes) {
        await reader.cancel();
        throw new Error('Public release index exceeded size limit');
      }
      bytes.set(part.value, length);
      length += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  if (!Array.isArray(input) || input.length > 30) throw new Error('Invalid public release index');

  const retrieved = clock();
  const citations: ReleaseCitation[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== 'object' || typeof entry.draft !== 'boolean' || typeof entry.prerelease !== 'boolean')
      throw new Error('Invalid public release record');
    if (entry.draft || entry.prerelease) continue;
    const { id, tag_name: tag, html_url: url, published_at: published } = entry;
    if (typeof tag !== 'string' || typeof url !== 'string' || !Number.isSafeInteger(id) || id <= 0 ||
        typeof published !== 'string' || !publicationDate.test(published))
      throw new Error('Invalid public release metadata');
    if (!stableTag.test(tag) || url !== releaseBase + tag) continue;
    const time = new Date(published);
    if (!Number.isFinite(time.getTime()) || time.toISOString().replace('.000Z', 'Z') !== published || time > retrieved) continue;
    citations.push({ id, tag, url, publishedAt: time.toISOString() });
  }
  return { citations, retrievedAt: retrieved.toISOString() };
}
