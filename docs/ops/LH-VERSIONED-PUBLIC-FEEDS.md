# Versioned external proposals, separate from automatic installation

This is a dormant publisher feed and an offline review handoff, not permission to fetch or install source text.

| Topic | Versioned public metadata feed | Exact scope |
|---|---|---|
| Python | Fixed official CPython project tags API. Generated links are the PSF Python 3.14 archive's Control Flow chapter, not raw links supplied by a response. | 3.14 stable patch > the staged 3.14.11 baseline; actual selected, used, unpinned Control Flow-family edition. |
| Rust | Fixed official Rust project tags API. Generated links are the exact toolchain release's rendered Book chapter. | Newer stable Rust 1.x release > staged 1.98.0; actual selected, used, unpinned Control Flow-family edition. |
| SDK | Reads stable release-link metadata from the existing authorized one-notebook Agents SDK Python pilot's verified local cache. No second request or schedule. | Requires an actual selected, finalized SDK-specific baseline family and separate public metadata reuse grant. No such vetted ordinary AI baseline is in production; general AI is deliberately not covered. No AI manuscript or release-note text is imported. |

The two tag feeds send at most one unauthenticated GET per publisher per Berlin week across all qualifying notebooks, no redirects, 5-second timeout, at most 30 records/256 KiB and three valid proposals. They send no notebook IDs, names, profiles, goals, answers, scores, keywords, requests or private usage data. Versions come from fixed stable tags with immutable upstream tag commit identifiers, not provider URLs or free text. Semver/version-template validation, known URL dedupe, and rejecting disagreeing duplicate tag commits happen before saving. One page is intentionally bounded; it is not an exhaustive index and an archive link can be proposed before rendered docs are published. SDK reads at most 30 cached verified rows and produces at most three canonical new links.

### Evidence, authority and reporting

Explicit supplemental scope, owner stop or global pause, active subject+owner, source scope review, source family/edition, and strict **>50%** of all current attached/visible sources (including any stored source) with only unambiguously attributed finalized public reading exercises in the numerator are checked again in D1 when claiming, just before sending, and before settlement. Zero sources, exactly half, pinned-only family, unsupported, clinical, private, missing or rejected scopes result in no lookup. Cached proposals are rechecked per notebook. Every publisher name has an independent, finite operator grant with its own immutable approval epoch. Revocation+regrant cannot resurrect the old response, its weekly quota still stands, and restored backups cannot reinstate old approvals. The UI distinguishes locally eligible forecast counts from notebooks with actual verified public proposals; neither means licensed, installed or used in a lesson.

The final dispatch wall-clock/expiry check runs after the D1 pre-flight returns and synchronously before transport. A D1 response held across the scheduled tick cutoff, across approval expiry, or a regressing clock cancels the journal row without sending anything.

No production flags set by this patch. Apply only reviewed additive 0096 and 0097 if not already present after confirming the installation ledger. Verify dormant version first. Enable only exact approved grant IDs (cpython-release-tags, rust-release-tags, openai-sdk-release-cache; v1 / public-link-metadata-only) and then explicitly set LH_WEEKLY_VERSIONED_PUBLIC_FEEDS=true in a separate release decision; the new path supersedes the older fixed HEAD path when both flags are set. No source-write permission is implied. Source rotation keeps its separate flag. Stop by revoking the affected grant and turning off the flag; the narrow one-notebook SDK pilot is unaffected. Global pause affects public source use broadly and should be used only when intended.

### From proposal to source

A tag/link is metadata only. In an independent review, open the exact archive, confirm no account, match edition and curriculum fit, verify the publisher's licence/notice and original/source-only scope, then write a short independent factual summary. Python uses the corresponding archive's PSF licence page. Rust cross-checks the exact release tree's Book submodule commit, COPYRIGHT and both licence files. Do not copy upstream prose, code, images or release notes. The operator can pass one reviewed local JSON record to:

    node scripts/review-versioned-public-source.mjs ONE_REVIEW.json

Fields are defined by the strict schema: proposal, confirmed exact rendered URL, normalized date, actual predecessor digest, separate public access/curriculum/original-summary/no copied prose or code confirmations, and route-specific licence evidence. It prints an unpublished same-family edition and two SHA-256 receipts, not an installed source. It does not retrieve the link, send, write to the repo, author, publish, or deploy. A separate exact catalogue release must be reviewed before that edition could be admitted. SDK lacks an approved lesson-source intake in this patch.

Held out: Goethe German and British Council English need discrete official metadata routes and exact terms for any processing; HSK test format is not a general Mandarin reading/speaking corpus. THCS/other math need level and curriculum-specific authoritative sources with reuse/attribution, not generic web materials. Clinical topics require separate authority, local jurisdiction, specific material/AI-use licence, clinician review and no learner/patient data; this lane does not attempt them. Unmapped books remain unchanged and no sweeping “all notebooks use new sources” claim is justified.

See the [source coverage roadmap](LH-SOURCE-COVERAGE-ROADMAP.md) for the next exact ordinary AI baseline and held-out course families.
