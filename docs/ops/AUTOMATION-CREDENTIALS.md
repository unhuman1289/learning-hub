# Automation credential setup and rotation

The Worker accepts only SHA-256 hashes of the Learning Hub bearer secret. The service-token secret stays at the runner and is never copied into `AUTOMATION_CLIENTS`.

## Credential shape

`AUTOMATION_CLIENTS` is a Cloudflare Worker secret containing JSON like this. The sample hash and IDs are placeholders:

```json
[
  {
    "id": "test-runner-v1",
    "keySha256": "<64 lowercase hex characters>",
    "scopes": ["runs:create", "context:read", "result:write"],
    "accessClientId": "<Cloudflare Access service-token ID>"
  }
]
```

Generate the random bearer secret in a password manager. Calculate only its hash locally, without putting the secret in shell history, then enter the resulting JSON at Wrangler's hidden prompt. Never paste either value into chat. `AUTOMATION_ACCESS_AUD` is the non-secret audience tag for the Access application and belongs in the environment variables; `AUTOMATION_CLIENTS` belongs in Worker secrets.

## Rotation with overlap

1. Create a new Cloudflare Access service token and a new random Learning Hub bearer secret.
2. Add a second client entry with a new ID (for example `test-runner-v2`) and its new bearer hash and Access service-token ID. Keep the existing entry temporarily so the old runner can still finish an in-flight run.
3. Update the runner's two credentials and perform one test run against staging.
4. Remove the old client entry and rotate the Worker secret. Confirm the old bearer + service token now return `401`, while the new pair still works.
5. Revoke the old Cloudflare Access service token. Store only the new values in the password manager/runner secret store.

Cloudflare Worker secrets replace the previous value, so prepare the complete JSON array before running `wrangler secret put AUTOMATION_CLIENTS --env staging`. The prompt hides the secret; do not use `--value`, command-line literals, shell tracing, or checked-in files.

This rotation procedure is documentation only until the Access application, audience, Worker secret, migration, and staging deployment have been configured and verified.

## Independent Knowledge preview reader

Deploy the reviewed Worker before provisioning the reader. Create a separate exact-path Access application as described in [Access for the preview reader](ACCESS.md#separate-knowledge-preview-application). Set that app's audience in the non-secret Worker binding `KNOWLEDGE_READER_ACCESS_AUD` for the intended environment; it must differ from `AUTOMATION_ACCESS_AUD`. Keep the broad app, `AUTOMATION_ACCESS_AUD` and `AUTOMATION_CLIENTS` unchanged. The dedicated secret is `KNOWLEDGE_READER_CLIENT`.

```json
{
  "id": "knowledge-reader",
  "keySha256": "<64 lowercase hex characters>",
  "accessClientId": "<Cloudflare Access service-token Client ID>"
}
```

The secret accepts one object with exactly those three fields. The ID is `knowledge-reader` or `knowledge-reader-<suffix>`, with 1–16 lowercase letters or digits in the suffix. Hash only the random suffix of the bearer value. Use the existing Access issuer, the exact preview application's audience, and its own named service token. Do not copy the dedicated ID, digest or token into the broad configuration. Enter the JSON at the hidden prompt from `wrangler secret put KNOWLEDGE_READER_CLIENT --env <env>`. Store the bearer and Access token secret with the approved caller.

The Worker grants the fixed `knowledge:read` scope only for `GET /api/automation/v2/knowledge/preview` without query or body. Verify that only the dedicated signed audience, expected service-token common name, and matching bearer digest together return the aggregate. Wrong audience, including a combined broad/dedicated audience, fails. Missing, invalid or shared audience configuration fails closed for this reader. The dedicated credential is never consulted on other routes. The separate Worker fallback still checks eligible legacy readers against the broad audience; it cannot bypass an exact edge app that takes precedence on the preview path.

Rotate by atomically replacing the single object at the hidden prompt, then verify the new pair and revoke the old Access token. There is no overlap between credential pairs. To disable the reader, remove its Worker secret and dedicated audience, then revoke its Access token. Disable/remove the exact Access application (not the general app) if the goal is to restore approved legacy preview callers to their prior Access path. Removing the Worker secret alone does not remove edge policy. Code rollback does not require changing `AUTOMATION_CLIENTS`.
