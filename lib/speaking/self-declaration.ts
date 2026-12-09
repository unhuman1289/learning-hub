import { signValue, verifyValue } from '../household.ts';
import type { DeclarationContext } from './self-declaration-context.ts';
import { declarationDigest, declarationNoticeHash, DECLARATION_NOTICE_VERSION, type DeclarationAction, type DeclarationStatus } from './self-declaration-protocol.ts';

type Scope = { profile: string; legacyVisible: boolean; context: DeclarationContext | null; secret: string | undefined };
type Head = { revision: number; action: DeclarationAction | null; notice_version: string | null; notice_hash: string | null; blocked: number };
const life = 2 * 60 * 1000;
const visible = `u.status='active' AND (
  ?=1 OR (length(u.id)=24 AND substr(u.id,1,4)='prf_' AND substr(u.id,5) NOT GLOB '*[^0-9a-f]*'
    AND u.email='profile+' || u.id || '@local.invalid'))`;
const blocked = `(COALESCE(u.role,'') IN ('guardian','child') OR EXISTS (SELECT 1 FROM learner_settings s WHERE s.user_id=u.id AND s.role NOT IN ('adult'))
  OR EXISTS (SELECT 1 FROM guardians g WHERE g.learner_id=u.id))`;
const scopeValue = (scope: Scope, proof: string) =>
  `speaking-form-action:v1:${scope.profile}:${scope.context?.contextDigest}:${proof}`;

async function head(db: D1Database, scope: Scope, c: DeclarationContext, now: number) {
  return db.prepare(`SELECT COALESCE(d.revision,0) AS revision,d.action,d.notice_version,d.notice_hash,
    ${blocked} AS blocked FROM user u JOIN speaking_declaration_contexts c
      ON c.profile_id=u.id AND c.lineage_digest=? AND c.context_digest=? AND c.expires_at>?
        AND c.expires_at>unixepoch('subsec')*1000
    LEFT JOIN speaking_self_declarations d
      ON d.profile_id=u.id AND d.revision=(SELECT max(x.revision) FROM speaking_self_declarations x WHERE x.profile_id=u.id)
    WHERE u.id=? AND ${visible}`)
    .bind(c.lineageDigest, c.contextDigest, now, scope.profile, Number(scope.legacyVisible)).first<Head>();
}
async function issue(scope: Scope, action: DeclarationAction, rev: number, hash: string, now: number) {
  if (!scope.context) return null;
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const expires = Math.min(now + life, scope.context.expiresAt);
  const proof = [action, nonce, rev, expires, DECLARATION_NOTICE_VERSION, hash].join('.');
  const signed = await signValue(scope.secret, scopeValue(scope, proof));
  return proof + signed.slice(signed.lastIndexOf('.'));
}
export async function readDeclaration(db: D1Database, scope: Scope, now = Date.now()): Promise<DeclarationStatus> {
  // A displaced full cookie pair can still name an active profile but is not authorized to read its declaration.
  if (!scope.context || scope.context.expiresAt <= now) return { reselect: true };
  const state = await head(db, scope, scope.context, now);
  if (!state) return { reselect: true };
  const hash = await declarationNoticeHash();
  const recorded = state.action === 'declare';
  const current = recorded && state.notice_version === DECLARATION_NOTICE_VERSION && state.notice_hash === hash;
  return {
    recorded, blocked: !!state.blocked, reselect: false,
    declare: state.blocked || current ? null : await issue(scope, 'declare', state.revision, hash, now),
    withdraw: recorded ? await issue(scope, 'withdraw', state.revision, hash, now) : null,
  };
}
export async function saveDeclaration(db: D1Database, scope: Scope, action: DeclarationAction, token: string, now = Date.now()) {
  const c = scope.context;
  if (!c || token.length > 300) return false;
  const [act, nonce, revisionText, expiresText, version, hash, mac, extra] = token.split('.');
  const revision = Number(revisionText), expires = Number(expiresText);
  if (extra !== undefined || act !== action || !/^[a-f0-9]{32}$/.test(nonce ?? '')
    || !/^(?:0|[1-9]\d*)$/.test(revisionText ?? '') || !Number.isSafeInteger(revision)
    || !/^[1-9]\d*$/.test(expiresText ?? '') || !Number.isSafeInteger(expires)
    || expires <= now || expires > now + life || expires > c.expiresAt
    || version !== DECLARATION_NOTICE_VERSION || hash !== await declarationNoticeHash()
    || !/^[A-Za-z0-9_-]{43}$/.test(mac ?? '')) return false;
  const proof = [act, nonce, revisionText, expiresText, version, hash].join('.');
  const bound = scopeValue(scope, proof);
  if (await verifyValue(scope.secret, bound + '.' + mac) !== bound) return false;
  // D1 executes one bounded statement: recheck context, identity visibility, policy, last action and
  // revision, then consume the digest exactly once as part of the only append. No read/modify gap.
  const appended = await db.prepare(`INSERT INTO speaking_self_declarations
    (profile_id,revision,action,notice_version,notice_hash,acted_at,action_digest)
    SELECT u.id, ?, ?, ?, ?, ?, ?
      FROM user u
      LEFT JOIN speaking_self_declarations d ON d.profile_id=u.id
        AND d.revision=(SELECT max(x.revision) FROM speaking_self_declarations x WHERE x.profile_id=u.id)
      JOIN speaking_declaration_contexts c ON c.profile_id=u.id
        AND c.lineage_digest=? AND c.context_digest=? AND c.expires_at>?
      WHERE u.id=? AND ${visible} AND COALESCE(d.revision,0)=?
        AND c.expires_at>unixepoch('subsec')*1000 AND ?>unixepoch('subsec')*1000
        AND ((?='withdraw' AND d.action='declare') OR (?='declare' AND NOT ${blocked}
          AND (d.action IS NULL OR d.action='withdraw' OR d.notice_version<>? OR d.notice_hash<>?)))
    ON CONFLICT DO NOTHING`)
    .bind(revision + 1, action, version, hash, now, await declarationDigest(token),
      c.lineageDigest, c.contextDigest, now, scope.profile, Number(scope.legacyVisible), revision, expires,
      action, action, version, hash).run();
  return appended.meta.changes === 1;
}
