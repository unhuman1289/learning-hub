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

If the authorized path is download-only or cannot send the atomic precondition, do not substitute Wrangler or request a broad key. The dormant bounded publisher is the alternative using the existing R2 binding:

1. Deploy only the reviewed code. Keep `GOAL_LISTEN_PUBLISH_GRANT` unset until scope is approved and the old `GOAL_LISTEN_RENDER_GRANT` stays unset. Check both new paths deny access without a grant. Confirm R2 is private and no lifecycle expiry covers the reservation.
2. Use only a temporary Worker secret scoped to the exact independently recorded existing bundle SHA-256: `GOAL_LISTEN_PUBLISH_GRANT=goal-listen-publish-v1:<UTC expiration>:<64 lowercase hex>`. Set expiry no more than 30 minutes ahead and at or before Dec 17, 2026 00:00 UTC. Do not copy the bundle digest into Git or use a client-supplied digest.
3. In the existing signed household UI, leave the profile picker unselected and sign into management with the existing PIN. Open `/qa/goal-bank-publish`; GET shows an operator-only control, no R2 reads/writes. Click “Lưu bốn bản âm thanh” once. The empty same-origin POST verifies one fixed bundle snapshot, allocates a single permanent R2 reservation at `qa/goal-listen-publish-v1/reserved` and conditionally creates only any missing exact objects. `verified` means all four R2 objects are present, pinned and byte-checked. It does not publish D1 rows or enable ordinary listening.
4. Remove the publish grant and verify the paths revert to 404. Any conflict or uncertain result is not grounds to reset the reservation or click again. Check all four objects read-only. Do not remove private fixture files/markers or reset them as part of this operation. An eventual complete immutable publication can be verified without another write.

The publisher never reads learner data or calls OpenAI. It does not accept uploads and returns no WAVs, manifest, digests or profile details. Verify all four R2 objects separately before D1. Handle partial supply and opaque failures under the same no-overwrite rules above.

## D1 phase

After recording the exact four private remote byte verifications, the approved D1 operator may run the single `register-only-after-r2-verification.sql` statement against the exact target DB. It adds missing rows only if all existing matching keys/hashes have exactly the expected metadata. It adds zero if any conflict exists. It never uses replacement or update. Concurrent registration or replay can yield zero writes: **that is not a success claim**. Run `read-only-d1-proof.sql` separately and require `matched=4` and `conflicts=0`. It never reads learner data. Keep the candidate manifest private and dormant until its separate activation authorization; no setting is made by this runbook.

Ordinary Goal Listening remains optional: correctness requires a persisted `listen` step and two exact owned variants, not a successful planner job alone. Keep whole-profile writer enablement outside this procedure.
