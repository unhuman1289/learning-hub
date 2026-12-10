import { Buffer } from 'node:buffer';
import { householdMode, type HouseholdBindings } from '../household.ts';
import { canPrepareInHousehold } from './de-listen.ts';
import { hasEmptyBody } from './empty-body.ts';
import { GoalBankBundleCap, goalBankSha, provisionPlan, type GoalBankPublicationAsset } from './goal-bank-package.ts';

const PAGE = '/qa/goal-bank-publish';
const POST = '/api/admin/qa/goal-bank-publish';
const bundleKey = 'qa/goal-listen-render-v1/bundle.json';
const reservation = 'qa/goal-listen-publish-v1/reserved';
const sunset = Date.UTC(2026, 11, 17);
const onlyIf = { etagDoesNotMatch: '*' };
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff' };
const result = (status: number, state: string) => Response.json({state},{status,headers});
const notFound = () => result(404,'not_found');

type PublishEnv = HouseholdBindings & Pick<Cloudflare.Env,'DB'|'UPLOADS'|'GOAL_LISTEN_PUBLISH_GRANT'>;
type Bucket = NonNullable<PublishEnv['UPLOADS']>;
type InScope = () => boolean;

function readGrant(config: string | undefined, now: number) {
  const match = /^goal-listen-publish-v1:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z):([a-f0-9]{64})$/.exec(config ?? '');
  if (!match || match[0] !== config || !Number.isSafeInteger(now) || now < 0) return null;
  const expires = Date.parse(match[1]);
  if (!Number.isSafeInteger(expires) || expires <= now || expires-now > 30*60_000 || expires > sunset ||
      new Date(expires).toISOString() !== (match[1].includes('.') ? match[1] : match[1].replace('Z','.000Z'))) return null;
  return { expires, sha256:match[2] };
}

function scopeClock(clock: () => number, now: number, until: number) {
  return () => {
    if (now >= until) return false;
    const value = clock();
    now = Number.isSafeInteger(value) && value >= now && value < until ? value : until;
    return now < until;
  };
}

async function bodyBytes(body: ReadableStream<Uint8Array>, size: number, inScope: InScope) {
  const bytes = new Uint8Array(size);
  const reader = body.getReader();
  let length = 0;
  let completed = false;
  try {
    while (inScope()) {
      const chunk = await reader.read();
      if (!inScope()) return null;
      if (chunk.done) {
        completed = true;
        return length === size ? bytes : null;
      }
      if (!chunk.value.length || chunk.value.length > size-length) return null;
      bytes.set(chunk.value,length);
      length += chunk.value.length;
    }
  } finally {
    if (!completed) void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  return null;
}

async function pinnedBytes(bucket: Bucket, head: R2Object, inScope: InScope) {
  if (!inScope() || !head.etag || !head.version) return null;
  const object = await bucket.get(head.key,{onlyIf:{etagMatches:head.etag}});
  if (!inScope() || !object || !('body' in object) || object.key !== head.key || object.version !== head.version ||
      object.etag !== head.etag || object.size !== head.size ||
      object.httpMetadata?.contentType !== head.httpMetadata?.contentType) return null;
  return bodyBytes(object.body,head.size,inScope);
}

async function readBundle(bucket: Bucket, digest: string, inScope: InScope) {
  if (!inScope()) return null;
  const head = await bucket.head(bundleKey);
  const checksum = head?.checksums.sha256;
  if (!inScope() || !head || head.key !== bundleKey || head.httpMetadata?.contentType !== 'application/json' ||
      !Number.isSafeInteger(head.size) || head.size <= 0 || head.size > GoalBankBundleCap ||
      !checksum || Buffer.from(checksum).toString('hex') !== digest) return null;
  const bytes = await pinnedBytes(bucket,head,inScope);
  return bytes ? provisionPlan(bytes,digest) : null;
}

async function assetStatus(bucket: Bucket, asset: GoalBankPublicationAsset, inScope: InScope) {
  if (!inScope()) return 'conflict';
  const head = await bucket.head(asset.r2Key);
  if (!inScope()) return 'conflict';
  if (!head) return 'absent';
  if (head.key !== asset.r2Key || head.size !== asset.size || head.httpMetadata?.contentType !== asset.contentType) return 'conflict';
  const bytes = await pinnedBytes(bucket,head,inScope);
  return bytes && goalBankSha(bytes) === asset.byteSha256 ? 'ready' : 'conflict';
}

async function publish(bucket: Bucket, digest: string, inScope: InScope) {
  const plan = await readBundle(bucket,digest,inScope);
  if (!inScope()) return notFound();
  if (!plan) return result(409,'bundle_unconfirmed');
  // Preflight even relevant existing keys before reserving; do not partly publish a known conflict.
  const states = await Promise.all(plan.assets.map(asset=>assetStatus(bucket,asset,inScope)));
  if (!inScope()) return notFound();
  if (states.includes('conflict')) return result(409,'storage_conflict');
  const allReady = states.every(state=>state==='ready');
  const prior = allReady && await bucket.head(reservation);
  if (!inScope()) return notFound();
  if (prior) return result(200,'verified');

  // R2 owns the cross-isolate fence, even if a first verified invocation has nothing to copy.
  // Never reset the reservation after an uncertain result or subsequent storage loss.
  const opened = await bucket.put(reservation,digest,{onlyIf});
  if (!inScope()) return notFound();
  if (allReady) return result(200,'verified');
  if (!opened) return result(409,'reserved');

  for (const [index,asset] of plan.assets.entries()) {
    if (!inScope()) return notFound();
    if (states[index] === 'ready') continue;
    try {
      await bucket.put(asset.r2Key,asset.wav,{onlyIf,sha256:asset.byteSha256,
        httpMetadata:{contentType:asset.contentType}});
    } catch { /* A lost response is not proof of failure; never repeat that put. */ }
    if (await assetStatus(bucket,asset,inScope) !== 'ready')
      return inScope() ? result(409,'storage_conflict') : notFound();
  }
  const verified = await Promise.all(plan.assets.map(asset=>assetStatus(bucket,asset,inScope)));
  if (!inScope()) return notFound();
  return verified.every(state=>state==='ready') ? result(200,'verified') : result(409,'storage_conflict');
}

function page() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Chuẩn bị âm thanh bài Nghe</title><main><h1>Chuẩn bị âm thanh bài Nghe</h1>
<p>Lưu đúng bốn bản âm thanh mẫu đã tạo. Không tạo bài, dùng micro hay bật cho hồ sơ nào.</p>
<button id="publish" type="button">Lưu bốn bản âm thanh</button><p id="status" role="status"></p></main>
<script nonce="${nonce}">
const button = document.getElementById('publish');
const status = document.getElementById('status');
button.addEventListener('click',async ()=>{
  button.disabled=true;
  status.textContent='Đang kiểm tra và lưu…';
  let message='Chưa xác nhận đủ bốn bản. Không nên bấm lại; hãy kiểm tra lưu trữ.';
  try {
    const reply=await fetch('${POST}',{method:'POST',credentials:'same-origin',redirect:'error'});
    const receipt=await reply.json();
    if(reply.ok && receipt.state==='verified') message='Đã kiểm tra đủ bốn bản trong kho riêng. Chưa bật bài Nghe.';
  } catch {}
  status.textContent=message;
},{once:true});
</script></html>`,{headers:{
    ...headers,'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
  }});
}

/** Separate dormant one-shot operation; the Worker's existing household gate always runs first. */
export async function goalBankPublishRoute(req: Request, env: PublishEnv, clock = Date.now) {
  const {pathname,origin} = new URL(req.url);
  if (pathname !== PAGE && pathname !== POST) return null;
  if (req.url.includes('?') || req.method !== (pathname===PAGE?'GET':'POST')) return notFound();
  const now=clock();
  const grant=readGrant(env.GOAL_LISTEN_PUBLISH_GRANT,now);
  if (!grant || !householdMode(env) || !env.DB) return notFound();
  if (pathname === POST && req.headers.get('Origin') !== origin) return notFound();

  const db = env.DB;
  const inScope = scopeClock(clock,now,grant.expires);
  if (!await canPrepareInHousehold(()=>db,null,req.headers.get('cookie'),env,now).catch(()=>false) || !inScope()) return notFound();
  if (pathname === PAGE) return page();
  const length = req.headers.get('Content-Length');
  if ((length !== null && length !== '0') || req.headers.has('Transfer-Encoding') || !await hasEmptyBody(req.body) ||
      !inScope()) return notFound();
  if (!env.UPLOADS) return result(503,'unconfirmed');
  try {
    return await publish(env.UPLOADS,grant.sha256,inScope);
  } catch {
    return inScope() ? result(503,'unconfirmed') : notFound();
  }
}
