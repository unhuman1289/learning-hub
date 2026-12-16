# Offline canonical profile / teaching A/B on e0c65ef0

Run this one case through the existing real Workerd D1 and native Queue fixture (the provider transport is local and all attempted real network egress fails the run):

    node --test --test-name-pattern='offline profile A/B' tests/learn-profile-author.test.mjs

Same synthetic owner, goal, topic, source policy and prior closed Berlin week in A/B. The notebook-only control changes only source scope; the no-note control skips the canonical refresh. CANONICAL_TEACHING_SYNTHETIC lines are the durable aggregate receipt.

| Arm | Evidence | Canonical note replaced | Example requested through existing Queue | New lesson persisted by existing writer |
|---|---|---:|---|---:|
| A | 6 finalized, unaided first responses over two days: 2 correct, 2 partial, 2 incorrect | 1 | Yes | 1, mock followed the example-first instruction |
| B | 8 total: 2 genuinely finalized unaided, 4 still-current grades under open dispute, 2 assisted | 0 | **Yes, false positive: it counted 6** | 1, mock followed the incorrect example-first request |
| Notebook-only | The same valid proof as A; no notebook-owned source in the fixture | 0 | No (notebook_source_hold) | 0 |
| A without canonical refresh | Same genuine proof as A; refresh intentionally not invoked | 0 | Yes | 1, mock followed the instruction |

All four retained the old lesson, exact grade rows and the user's manual text. Source settings/table counts did not change. Example-first is a pedagogical request the fixture followed, not a proof of live model output or a numeric grade/level change. The external-shaped mock saw no raw answers, feedback, private notes, private assessment or proof. No provider, production data or source changes occurred.

Conclusion: the displayed assessment and planning do not consume one another. Each derives evidence separately, and the old teaching query admits open disputes that the private note correctly rejects. Share the strict scoped, finalized-evidence predicate without sharing the text or broadening notebook-only/owner policies. Reject or re-lease old frozen proofs rather than treating them as version-two decisions.
