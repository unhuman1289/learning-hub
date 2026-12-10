# Cloudflare Access for automation

This is an operator checklist for the separate automation identity. Learning Hub users keep signing in with their own email and password; do not put an Access login wall in front of `learn.unhuman.cc`.

## General runner application

Create one Cloudflare Access self-hosted application for the staging hostname and the path `/api/automation/*`, with a **Service Auth** policy restricted to the dedicated automation service token. Do not add an `Allow Everyone` policy. Do not protect `/login`, account pages, or the rest of the site with this application.

When staging is ready, record the application's audience tag in the non-secret `AUTOMATION_ACCESS_AUD` Worker variable. Keep the team issuer as `https://unhuman-lab.cloudflareaccess.com`. Save the generated service-token ID as the matching `accessClientId` in `AUTOMATION_CLIENTS`; the token secret must never go in that JSON.

Cloudflare Access must inject the signed `Cf-Access-Jwt-Assertion` header. The Worker independently verifies its signature, exact issuer, audience, `type=app`, an empty `sub`, and matching `common_name` (a present `service_token_status` must be true). The route also requires a separate scoped bearer credential.

## Verification before enabling a runner

- No Access token: `401 unauthenticated`.
- Access assertion without a valid Learning Hub bearer key: `401 unauthenticated`.
- Browser session without automation credentials: `403 insufficient_scope`.
- Missing endpoint scope: `403 insufficient_scope`.
- Service token with the wrong application audience or client ID: `401 unauthenticated`.
- Direct `workers.dev` request with no valid pair: denied too; workers.dev is not an auth bypass.
- Automation credentials on a learner endpoint: denied; only the app session can reach learner data.

Do not record service-token values or bearer secrets in this document, Git, command history, or chat.


## Separate Knowledge preview application

1. Confirm with the approved runner owner or inventory that no active caller depends on the legacy read-only preview through the general Access app, or agree on its migration first. Source fixtures show that the Worker can support legacy `knowledge:read`-only clients; they don't establish that any such caller is deployed.
2. In Zero Trust → Access → Applications, create a **separate Self-hosted** app for only `learn.unhuman.cc/api/automation/v2/knowledge/preview` (for a non-production environment use its corresponding explicit hostname). Enter precisely the path shown, without wildcards, sibling paths or extra hostnames. Configure a **Service Auth** policy with **Include → Service Token → the named, dedicated preview token**. Do not use any-token/Everyone/Bypass rules, and do not add this token to the existing `/api/automation/*` app.
3. Record only the separate application's audience in Worker `KNOWLEDGE_READER_ACCESS_AUD`; do not change `AUTOMATION_ACCESS_AUD` or `AUTOMATION_CLIENTS`. Keep the team issuer the same. Provision the reader's separate bearer digest/client ID using [the dedicated credential procedure](AUTOMATION-CREDENTIALS.md#independent-knowledge-preview-reader).
4. Confirm the exact GET succeeds with its intended token plus scoped bearer and returns only the aggregate. Verify requests with a query/body, another app's token, or the dedicated token on general read/write paths fail. Separately verify approved broad jobs/Knowledge-write clients remain usable on their own endpoints.

Cloudflare applies the most specific Access path; it does not inherit the broader policy when a specific app matches. That means the new exact preview app can stop a legacy reader at the edge even though legacy authorization remains intact in the Worker. Don't cut over an active legacy preview caller without an approved migration. Roll back the exact app if needed to restore its prior edge policy; don't widen either policy. See Cloudflare's [application path precedence](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) and [named service-token policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/).
