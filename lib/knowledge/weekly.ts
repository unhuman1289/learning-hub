import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { parse, requirePublicText, sourceSchema, text, validateSource } from './policy.ts';
import { builtInPublicBundle, bundlePrincipal, publicBundleFamilies, publicBundleFamily, publicBundleIds, publicBundleRevision, publicSharedBundleIds, publicBundles,
  publicEditionRevision, publicReferenceAllowedSql, publicReferenceTopicSql, type PublicBundleId } from './public-bundles.ts';
import { coverageNotebooksSql, selectedPublicEditions } from './service.ts';
import { dispatchWeeklyPublicRotationDiscovery } from './public-rotation-lookup.ts';
import { dispatchVersionedPublisherFeeds } from './versioned-discovery.ts';
import { evaluateWeeklyRotations, type RotationReadyScope } from './weekly-rotation.ts';
import { berlinKnowledgeWeek } from './weekly-schedule.mjs';

/**
 * Weekly internal Knowledge maintenance (owner requirement 10/12/2026).
 *
 * What runs automatically: reviewed editions. Every reviewed public reference
 * family in the fixed catalog (lib/knowledge/public-bundles.ts) has one edition
 * that the lookup and the job guards select. This job records, per family with
 * demand, the newest catalog revision that passes the checks below as that
 * edition (public_reference_editions). The row is a pointer with the exact typed
 * revision; the lookup re-validates it against its own catalog, so the text is
 * never stored twice and a row from another release or writer selects nothing.
 * A newer reviewed revision shipped in a release goes live at the next Sunday run.
 *
 * Optional gated discovery can issue one fixed public metadata probe; it does not
 * fetch content, refresh source material, call a model, or ever send a title,
 * goal, profile, notebook/learner identifier, answer or custom topic label.
 * A new or refreshed source needs a reviewed catalog revision in a release.
 *
 * Scope: every active, non-Explore notebook of every active profile, through the
 * internal all-scope denominator shared with the admin coverage overview. No
 * per-profile or per-notebook setup and no cap. Strict, pending-review and
 * sensitive notebooks create no demand and receive no public reference.
 *
 * The receipt keeps separate measures. None implies another:
 *  - scanned: notebooks enumerated this week;
 *  - matched: notebooks whose structured topic has a selected edition and whose
 *    policy allows supplementary references now;
 *  - editions changed: families whose selected edition changed this week;
 *  - saved-lesson citations: saved lessons whose sources cite the exact edition.
 */

/** Review policy per catalog family: the only host its editions may cite and how
 * long a reading stays current. A catalog family missing here is never adopted. */
export const weeklyFamilies: Readonly<Record<string, FamilyPolicy>> = {
  'german-daily-practice': {host:'www.goethe.de', maxAgeDays:365},
  'mandarin-hsk-one': {host:'www.chinesetest.cn', maxAgeDays:365},
  'english-present-simple': {host:'learnenglish.britishcouncil.org', maxAgeDays:365},
  'python-control-flow': {host:'docs.python.org', maxAgeDays:365},
  'rust-control-flow': {host:'doc.rust-lang.org', maxAgeDays:365},
};
export type FamilyPolicy = {host:string; maxAgeDays:number};

type Outcome = 'matched'|'strict-own-sources'|'public-sources-off'|'public-sources-paused'
  |'unresolved-no-topic'|'unresolved-custom-topic'|'unresolved-no-curated-source';
const outcomes: Outcome[] = ['matched','strict-own-sources','public-sources-off','public-sources-paused',
  'unresolved-no-topic','unresolved-custom-topic','unresolved-no-curated-source'];
type FamilyState = 'adopted'|'recorded'|'unchanged'|'not-needed'|'paused'|'refresh-due'|'invalid'|'failed';
export type WeeklyNotebook = {
  id:string; learner_id:string; topic:string|null; via:'topic_key'|'target_language'|null;
  custom:number; strict:number; allowed:number; opted_out:number;
};
type Check = {ok:true; refreshDue:boolean} | {ok:false; reason:string};

const fixedTopic = /^[a-z0-9][a-z0-9-]{0,63}$/;
const day = 86400000;
const leaseMs = 15*60000;
export const weeklyAttemptLimit = 10;

/** Accept only a catalog edition with typed public metadata on its family's host. */
export function checkEdition(id:string, policy:FamilyPolicy|undefined, now:Date): Check {
  const invalid = (reason:string) => ({ok:false as const, reason});
  if (!Object.hasOwn(publicBundles, id) || !publicBundleFamily(id)) return invalid('not-in-reviewed-catalog');
  if (!policy) return invalid('no-family-policy');
  const bundle = publicBundles[id as PublicBundleId];
  try {
    const source = parse(sourceSchema, bundle.source);
    validateSource(source, false);
    if (new URL(source.url).hostname !== policy.host) return invalid('host-not-allowlisted');
    if (source.readScope !== 'full') return invalid('not-fully-read');
    if (!fixedTopic.test(bundle.topicKey)) return invalid('topic-not-fixed');
    if (!Number.isInteger(policy.maxAgeDays) || policy.maxAgeDays < 1) return invalid('no-freshness-policy');
    if (!bundle.notes.length || bundle.notes.length > 12 || bundle.focus.length !== bundle.notes.length) return invalid('note-count');
    for (const note of bundle.notes) {
      parse(text(180), note.heading);
      parse(text(1500), note.body);
    }
    requirePublicText([source.title, source.publisher, source.versionLabel, ...bundle.notes.flatMap(note => [note.heading, note.body])]);
    // Citations name an edition by URL and reading time; two revisions must differ there.
    if (publicBundleIds.some(other => other !== id && publicBundles[other].source.url === source.url
      && publicBundles[other].source.retrievedAt === bundle.source.retrievedAt)) return invalid('revision-not-distinct');
    if (publicBundleIds.some(other => publicBundleFamily(other) === publicBundleFamily(id) && publicBundles[other].topicKey !== bundle.topicKey))
      return invalid('family-topic-changed');
    const retrieved = Date.parse(source.retrievedAt);
    if (retrieved > now.getTime() + 5*60000) return invalid('retrieved-in-future');
    return {ok:true, refreshDue: now.getTime() - retrieved > policy.maxAgeDays*day};
  } catch {
    return invalid('typed-validation-failed');
  }
}

/** Every notebook of the shared denominator, with the lookup's own topic and
 * policy expressions; free text such as titles or goals is never selected. */
export async function scanWeeklyNotebooks(db:Db) {
  const topic = publicReferenceTopicSql('subject');
  const {results=[]} = await db.prepare(`SELECT subject.id,subject.learner_id,${topic} AS topic,
      CASE WHEN subject.topic_key IS NOT NULL THEN 'topic_key' WHEN ${topic} IS NOT NULL THEN 'target_language' END AS via,
      coalesce(subject.topic_key LIKE 'custom:%',0) AS custom,
      (subject.sensitivity IS NOT 'normal' OR subject.source_scope IS 'notebook' OR subject.source_scope_review_pending=1) AS strict,
      ${publicReferenceAllowedSql('subject')} AS allowed,
      EXISTS(SELECT 1 FROM reviewed_public_source_grants g WHERE g.learner_id=subject.learner_id AND g.approved=0) AS opted_out
    ${coverageNotebooksSql} ORDER BY subject.id`).bind().all<WeeklyNotebook>();
  return results;
}

/** Notebooks the reference lane could serve for their topic, ignoring a global pause. */
const wantsReferences = (row:WeeklyNotebook) => !row.strict && !row.custom && !!row.topic && fixedTopic.test(row.topic) && !row.opted_out;

export function classifyNotebook(row:WeeklyNotebook, servedTopics:ReadonlySet<string>, paused:boolean): Outcome {
  if (row.strict) return 'strict-own-sources';
  if (row.custom) return 'unresolved-custom-topic';
  if (!row.topic || !fixedTopic.test(row.topic)) return 'unresolved-no-topic';
  if (row.opted_out) return 'public-sources-off';
  if (!servedTopics.has(row.topic)) return 'unresolved-no-curated-source';
  if (paused) return 'public-sources-paused';
  return row.allowed ? 'matched' : 'strict-own-sources';
}

type Adoption = {family:string; edition_id:string; previous_edition_id:string|null; adopted_week:string};
const adoptions = async (db:Db) => new Map((await db.prepare(`SELECT family,edition_id,previous_edition_id,adopted_week
  FROM public_reference_editions`).bind().all<Adoption>()).results?.map(row => [row.family, row]) ?? []);
/** The edition id selected now for each family (absent: the family serves nothing). */
const servedByFamily = (selected:ReadonlySet<string>) => new Map(publicBundleIds
  .filter(id => selected.has(bundlePrincipal(id))).map(id => [publicBundleFamily(id)!, id as string]));

async function savedLessonCitations(db:Db, id:PublicBundleId) {
  const {url, retrievedAt} = publicBundles[id].source;
  const {results=[]} = await db.prepare(`SELECT l.id,l.subject_id FROM learning_lessons l
    JOIN subjects subject ON subject.id=l.subject_id AND subject.learner_id=l.user_id
    JOIN user u ON u.id=subject.learner_id
    WHERE subject.status='active' AND subject.system_kind IS NOT 'explore' AND u.status='active'
      AND l.package_version IN ('2','3') AND instr(l.payload,?)>0
      AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(l.payload) THEN l.payload ELSE '{}' END,'$.sources') src
        WHERE json_extract(src.value,'$.url')=? AND datetime(json_extract(src.value,'$.retrievedAt'))=datetime(?))
    ORDER BY l.assigned_date DESC,l.id`).bind(url,url,retrievedAt).all<{id:string;subject_id:string}>();
  return {savedLessons:results.length, savedLessonNotebooks:new Set(results.map(row=>row.subject_id)).size,
    savedLessonIds:results.slice(0,20).map(row=>row.id)};
}

type Options = {now?:()=>Date; families?:Readonly<Record<string, FamilyPolicy>>; permitNotebookRotationWrites?:boolean;
  permitPublicDiscovery?:boolean; permitVersionedPublicFeeds?:boolean; discoveryFetcher?:typeof fetch};

/** Claim this week's run, adopt reviewed editions, verify by re-reading, and save the receipt. */
export async function runWeeklyKnowledgeMaintenance(db:Db, scheduledAt:Date, options:Options = {}) {
  const now = options.now ?? (() => new Date());
  const policies = options.families ?? weeklyFamilies;
  const week = berlinKnowledgeWeek(scheduledAt);
  const lease = crypto.randomUUID();
  const claimedAt = now();
  let claim;
  try {
    claim = await db.prepare(`INSERT INTO knowledge_weekly_runs(week,scheduled_at,status,attempts,lease,created_at,started_at)
      VALUES(?,?,'running',1,?,?,?)
      ON CONFLICT(week) DO UPDATE SET status='running',attempts=knowledge_weekly_runs.attempts+1,
        lease=excluded.lease,started_at=excluded.started_at,error=NULL
      WHERE knowledge_weekly_runs.attempts<? AND (knowledge_weekly_runs.status IN ('partial','failed')
        OR (knowledge_weekly_runs.status='running' AND knowledge_weekly_runs.started_at<=?))
      RETURNING lease`)
      .bind(week, scheduledAt.toISOString(), lease, claimedAt.toISOString(), claimedAt.toISOString(),
        weeklyAttemptLimit, new Date(claimedAt.getTime()-leaseMs).toISOString())
      .first<{lease:string}>();
  } catch {
    // D1 may have written the lease before its response failed. Let the next tick check it.
    return {week, status:'claim_unconfirmed' as const};
  }
  if (claim?.lease !== lease) {
    const row = await db.prepare('SELECT status FROM knowledge_weekly_runs WHERE week=?').bind(week).first<{status:string}>();
    return {week, status:'skipped' as const, current:row?.status ?? null};
  }
  try {
    const checkedAt = now();
    const paused = Boolean(await db.prepare('SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1').bind().first());
    const notebooks = await scanWeeklyNotebooks(db);
    const demand = new Map<string, number>();
    for (const row of notebooks) if (wantsReferences(row) && (row.allowed || paused)) demand.set(row.topic!, (demand.get(row.topic!) ?? 0)+1);
    const before = servedByFamily(await selectedPublicEditions(db));
    const rows = await adoptions(db);

    const families = [];
    for (const family of publicBundleFamilies) {
      const editions = publicSharedBundleIds.filter(id => publicBundleFamily(id) === family)
        .sort((a, b) => publicBundleRevision(b) - publicBundleRevision(a));
      const topic = publicBundles[editions[0]].topicKey as string;
      const checks = editions.map(id => ({id, check:checkEdition(id, Object.hasOwn(policies, family) ? policies[family] : undefined, checkedAt)}));
      const target = checks.find(({check}) => check.ok && !check.refreshDue)?.id;
      const served = before.get(family) ?? null;
      const row = rows.get(family);
      const wanted = demand.get(topic) ?? 0;
      let state: FamilyState;
      let reason: string|undefined;
      if (!wanted) state = 'not-needed';
      else if (paused) state = 'paused';
      else if (!target) {
        state = checks.some(({check}) => check.ok) ? 'refresh-due' : 'invalid';
        reason = checks.flatMap(({check}) => check.ok ? [] : [check.reason])[0];
      } else if (row?.edition_id === target && served === target) state = 'unchanged';
      else if (row && served && served === row.edition_id && publicBundleRevision(served) > publicBundleRevision(target)) state = 'unchanged';
      else {
        const revision = publicEditionRevision(target as PublicBundleId);
        // Lease-fenced compare-and-set on the row this tick read; paused stops it too.
        await db.prepare(`INSERT INTO public_reference_editions(family,edition_id,revision,topic_key,source_url,retrieved_at,version_label,
            previous_edition_id,adopted_week,adopted_at)
          SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM knowledge_weekly_runs WHERE week=? AND lease=?)
            AND NOT EXISTS(SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1)
          ON CONFLICT(family) DO UPDATE SET edition_id=excluded.edition_id,revision=excluded.revision,topic_key=excluded.topic_key,
            source_url=excluded.source_url,retrieved_at=excluded.retrieved_at,version_label=excluded.version_label,
            previous_edition_id=excluded.previous_edition_id,adopted_week=excluded.adopted_week,adopted_at=excluded.adopted_at
          WHERE public_reference_editions.edition_id=?`)
          .bind(family, revision.editionId, revision.revision, revision.topicKey, revision.sourceUrl, revision.retrievedAt, revision.versionLabel,
            served, week, now().toISOString(), week, lease, row?.edition_id ?? null)
          .run().catch(error => { reason = 'write-failed:' + (error instanceof Error ? error.message : 'unknown').slice(0, 120); });
        state = 'failed'; // Settled below by a fresh read; the write response is never the proof.
      }
      const current = checks.find(({id}) => id === (served ?? target))?.check;
      families.push({family, topic, state, reason, target:target ?? null, served, wanted,
        refreshDue:current?.ok ? current.refreshDue : false,
        editions:checks.map(({id, check}) => ({id, revision:publicBundleRevision(id), builtIn:builtInPublicBundle(family) === id,
          valid:check.ok, ...(check.ok ? {refreshDue:check.refreshDue} : {reason:check.reason})}))});
    }

    // Verification and the "changed this week" measure are read back from D1, so
    // an adoption made by a tick whose receipt write failed is still counted.
    const after = servedByFamily(await selectedPublicEditions(db));
    const recorded = await adoptions(db);
    const familyReceipts = [];
    for (const entry of families) {
      const selected = after.get(entry.family) ?? null;
      const row = recorded.get(entry.family);
      const thisWeek = row?.adopted_week === week && row.edition_id === selected;
      let state: FamilyState = entry.state;
      if (state === 'failed' && selected === entry.target && row?.edition_id === entry.target)
        state = row.previous_edition_id === selected ? 'recorded' : 'adopted';
      const changed = Boolean(thisWeek && row!.previous_edition_id !== selected);
      familyReceipts.push({family:entry.family, topic:entry.topic, state:changed && state === 'unchanged' ? 'adopted' : state,
        selectedEdition:selected, previousEdition:thisWeek ? row!.previous_edition_id : null, changed,
        refreshDue:entry.refreshDue, wantedNotebooks:entry.wanted, editions:entry.editions,
        ...(state === 'failed' || state === 'invalid' || state === 'refresh-due' ? {reason:entry.reason ?? 'not-verified'} : {}),
        citations:await Promise.all(entry.editions.map(async ({id}) => ({id, ...(await savedLessonCitations(db, id as PublicBundleId))})))});
    }

    const servedTopics = new Set(publicBundleIds.filter(id => after.get(publicBundleFamily(id)!) === id)
      .map(id => publicBundles[id].topicKey as string));
    const items = notebooks.map(row => ({row, outcome:classifyNotebook(row, servedTopics, paused)}));
    const count = (outcome:Outcome) => items.filter(item => item.outcome === outcome).length;
    const topicCounts = new Map<string, number>();
    for (const {row} of items) if (row.topic && !row.custom) topicCounts.set(row.topic, (topicCounts.get(row.topic) ?? 0)+1);
    const unfinished = familyReceipts.some(entry => entry.state === 'failed');
    const readyForDiscovery:RotationReadyScope[]=[];
    const rotation=await evaluateWeeklyRotations(db,{books:notebooks,shared:[...after.values()],week,lease,now:checkedAt,
      permitWrites:options.permitNotebookRotationWrites===true && !paused,onLookupReady:scope=>readyForDiscovery.push(scope)});
    const discovery=await dispatchWeeklyPublicRotationDiscovery(db,readyForDiscovery,scheduledAt,
      {enabled:options.permitVersionedPublicFeeds!==true&&options.permitPublicDiscovery===true&&!paused,clock:now,fetcher:options.discoveryFetcher});
    const versionedDiscovery=options.permitVersionedPublicFeeds===true ?
      await dispatchVersionedPublisherFeeds(db,readyForDiscovery,scheduledAt,
        {enabled:!paused,clock:now,fetcher:options.discoveryFetcher}) : undefined;
    const receipt = {
      contract:'knowledge-weekly/2', week, scheduledAt:scheduledAt.toISOString(), checkedAt:checkedAt.toISOString(),
      measures:{
        scannedNotebooks:items.length,
        scannedProfiles:new Set(items.map(({row}) => row.learner_id)).size,
        matchedNotebooks:count('matched'),
        editionsChangedThisWeek:familyReceipts.filter(entry => entry.changed).length,
        // Rows written this week, including a first record of the edition already served.
        editionsRecordedThisWeek:[...recorded.values()].filter(row => row.adopted_week === week).length,
        savedLessonsCitingEditions:familyReceipts.reduce((sum, entry) =>
          sum + (entry.citations.find(citation => citation.id === entry.selectedEdition)?.savedLessons ?? 0), 0),
      },
      outcomes:Object.fromEntries(outcomes.map(outcome => [outcome, count(outcome)])),
      topics:{
        fixed:[...topicCounts].map(([topic, total]) => ({topic, notebooks:total, curated:servedTopics.has(topic),
          matched:items.filter(({row, outcome}) => row.topic === topic && outcome === 'matched').length}))
          .filter(row => fixedTopic.test(row.topic)).sort((a, b) => a.topic.localeCompare(b.topic)),
        // Counted in memory only; a learner-typed label is never written.
        customDistinct:new Set(items.filter(({row}) => row.custom).map(({row}) => row.topic)).size,
      },
      publicSourcesPaused:paused,
      rotation,
      discovery,
      ...(versionedDiscovery ? {versionedDiscovery} : {}),
      families:familyReceipts,
      // Work this job does not do (no fetch, no model, no inference from notebook text).
      remaining:[
        ...((versionedDiscovery?.status??discovery.status)==='disabled' ? ['new-source-discovery-off'] : ['discovery-metadata-only']),
        'source-refresh-needs-reviewed-revision',
        ...(count('unresolved-no-curated-source') ? ['fixed-topic-needs-curated-source'] : []),
        ...(count('unresolved-no-topic') + count('unresolved-custom-topic') ? ['notebook-topic-unresolved'] : []),
      ],
    };
    await db.prepare(`UPDATE knowledge_weekly_runs SET status=?,receipt=?,finished_at=? WHERE week=? AND lease=?`)
      .bind(unfinished ? 'partial' : 'verified', JSON.stringify(receipt), now().toISOString(), week, lease).run();
    const saved = await db.prepare('SELECT status,receipt FROM knowledge_weekly_runs WHERE week=? AND lease=?')
      .bind(week, lease).first<{status:'partial'|'verified';receipt:string|null}>();
    if (!saved?.receipt) return {week, status:'superseded' as const};
    return {week, status:saved.status, receipt:JSON.parse(saved.receipt) as typeof receipt};
  } catch (error) {
    const message = (error instanceof Error ? error.message : 'unknown').slice(0, 300);
    await db.prepare(`UPDATE knowledge_weekly_runs SET status='failed',error=?,finished_at=? WHERE week=? AND lease=?`)
      .bind(message, now().toISOString(), week, lease).run().catch(() => undefined);
    return {week, status:'failed' as const, error:message};
  }
}

/** Admin view only: the latest receipt and its run state. */
export async function latestKnowledgeWeekly(db:Db) {
  // Before migration 0057 is applied, the admin page keeps working without this section.
  const row = await db.prepare(`SELECT week,status,attempts,started_at AS startedAt,finished_at AS finishedAt,error,receipt
    FROM knowledge_weekly_runs ORDER BY week DESC LIMIT 1`).bind().first<{week:string;status:string;attempts:number;
      startedAt:string;finishedAt:string|null;error:string|null;receipt:string|null}>()
    .catch(error => { if (error instanceof Error && /no such table/i.test(error.message)) return null; throw error; });
  return row ? {...row, receipt:row.receipt ? JSON.parse(row.receipt) : null} : null;
}
