# Stage a reviewed Goal Listening bank without overwriting media

This utility is offline-only. It does not authenticate, query Cloudflare, upload bytes, run SQL, or turn on the writer. It accepts exactly the fixed German bakery and Mandarin café bundle, bound to its independently recorded full SHA-256. It generates an unapproved candidate only. Do not copy its WAVs, digests or candidate manifests into Git or chat.

```sh
umask 077
node --experimental-strip-types scripts/goal-listen-provision-plan.mjs \
  "$PRIVATE_BUNDLE_FILE" "$RECORDED_BUNDLE_SHA256" "$NEW_PRIVATE_DIRECTORY"
```

## Pulse before publication

- Confirm the artifact review and approval is for this exact digest and all four recordings, independently of the provider's self-reported transcript. A local metadata/WAV verification is not a content or physical-device sign-off.
- Keep the ordinary manifest, both Goal Listening allowlists and any video/audio-sending profile configuration unchanged while provisioning. The candidate manifest must not be installed until both stores agree. The pre-existing one-shot render reservation is never reset. This publication does not call OpenAI.
- Verify that the exact operator route can atomically create an object only if absent, never overwrite. The standard Wrangler `r2 object put` does not expose a conditional guard; separate existence check followed by it is unsafe.

## Immutable R2 phase

Use only a previously approved writer confined to the required private objects; do not make a wider bucket credential for this run. The proper [Cloudflare R2 S3 API conditional operation](https://developers.cloudflare.com/r2/api/s3/conditional-operations/) is **single-object `PutObject` with `If-None-Match: *`**, not a copy or multipart command. A trusted Worker bound to the private bucket can instead use [Workers R2 `put` conditions](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), `onlyIf: {etagDoesNotMatch: '*'}`. Use the four exact recipe-derived `audio/<hash>.wav` keys from the plan with `Content-Type: audio/wav`. Never alter legacy objects.

On an existing key or uncertain upload, stop the write path and independently download that exact immutable object: require the expected MIME type, bytes and SHA-256. An exact match is an idempotent success; a mismatch is a hard stop, never an overwrite/delete. Verify all four with HEAD, conditional GET at its ETag or stable single object version, and SHA-256 of actual bytes. If some objects were added before a failure, leave them private and unreachable: no D1 publication or settings changes. A close-to-completion network error is not proof of failure.

If the authorized path is download-only or cannot send the atomic precondition, do not substitute Wrangler or request a broad key. The smallest bounded alternative is a reviewed dormant one-shot Worker handler with existing private R2 binding, signed household management/no active profile/PIN, exact empty same-origin POST and fixed short-lived version/digest grant. It may read only the already rendered bundle at its single exact private key, verify the recorded digest and exact four recipes, and do conditional four-key creates with full read-back, without new TTS, uploads from the request, or user inputs. D1 must not register until all four remote proofs succeed; if the delegated handler also registers, use only the one atomic write plus verification below. Existing grant, runtime, domains and unrelated routes must remain unchanged. Such a handler is not included in this offline utility and needs separate review/approval before being used.

## D1 phase

After recording the exact four private remote byte verifications, the approved D1 operator may run the single `register-only-after-r2-verification.sql` statement against the exact target DB. It adds missing rows only if all existing matching keys/hashes have exactly the expected metadata. It adds zero if any conflict exists. It never uses replacement or update. Concurrent registration or replay can yield zero writes: **that is not a success claim**. Run `read-only-d1-proof.sql` separately and require `matched=4` and `conflicts=0`. It never reads learner data. Keep the candidate manifest private and dormant until its separate activation authorization; no setting is made by this runbook.

Ordinary Goal Listening remains optional: correctness requires a persisted `listen` step and two exact owned variants, not a successful planner job alone. Keep whole-profile writer enablement outside this procedure.
