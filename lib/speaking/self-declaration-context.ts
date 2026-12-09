import { readCookie, signValue, verifyValue } from '../household.ts';
import { declarationDigest } from './self-declaration-protocol.ts';

const NAME = 'lh_speaking_form';
const PREFIX = 'speaking-context:v1:';
const maxAge = 30 * 60;
const random = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
type ContextCookie = { lineage: string; token: string };
export type DeclarationContext = { lineageDigest: string; contextDigest: string; expiresAt: number };

function header(value: string, age: number, secure: boolean) {
  return `${NAME}=${encodeURIComponent(value)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
}
async function parsed(cookies: string | null, secret: string | undefined): Promise<ContextCookie | null> {
  const value = await verifyValue(secret, readCookie(cookies, NAME));
  const parts = value && /^speaking-context:v1:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(value);
  return parts ? { lineage: parts[1], token: parts[2] } : null;
}
async function digests(data: ContextCookie) {
  return {
    lineageDigest: await declarationDigest(PREFIX + 'browser:' + data.lineage),
    contextDigest: await declarationDigest(PREFIX + 'context:' + data.token),
  };
}

export async function getDeclarationContext(db: D1Database, cookies: string | null, secret: string | undefined, profile: string, now: number): Promise<DeclarationContext | null> {
  const old = await parsed(cookies, secret);
  if (!old) return null;
  const keys = await digests(old);
  const own = await db.prepare(`SELECT expires_at FROM speaking_declaration_contexts
    WHERE lineage_digest=? AND context_digest=? AND profile_id=? AND expires_at>?`)
    .bind(keys.lineageDigest, keys.contextDigest, profile, now).first<{ expires_at: number }>();
  return own ? { ...keys, expiresAt: own.expires_at } : null;
}

/** Profile auth stays unchanged. Rotate only the additional declaration context, before profile cookies change. */
export async function changeDeclarationContext(
  db: D1Database, cookies: string | null, secret: string | undefined, profile: string | null, secure: boolean, now = Date.now(),
) {
  const previous = await parsed(cookies, secret);
  if (!profile) {
    if (previous) await db.prepare('DELETE FROM speaking_declaration_contexts WHERE lineage_digest=?')
      .bind((await digests(previous)).lineageDigest).run();
    return header('', 0, secure);
  }
  const next = { lineage: previous?.lineage ?? random(), token: random() };
  const signed = await signValue(secret, PREFIX + next.lineage + ':' + next.token);
  const keys = await digests(next);
  try {
    await db.batch([
      db.prepare('DELETE FROM speaking_declaration_contexts WHERE expires_at<=?').bind(now),
      db.prepare(`INSERT INTO speaking_declaration_contexts (lineage_digest,context_digest,profile_id,expires_at)
        VALUES(?,?,?,?) ON CONFLICT(lineage_digest) DO UPDATE SET
          context_digest=excluded.context_digest,profile_id=excluded.profile_id,expires_at=excluded.expires_at`)
        .bind(keys.lineageDigest, keys.contextDigest, profile, now + maxAge * 1000),
    ]);
  } catch (error) {
    // Before the additive migration exists there cannot be a previously issued context to invalidate.
    if (!previous && String(error).includes('no such table: speaking_declaration_contexts')) return header('', 0, secure);
    throw error;
  }
  return header(signed, maxAge, secure);
}
