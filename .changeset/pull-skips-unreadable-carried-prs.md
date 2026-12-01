---
'@alleneubank/gh-pulse-core': minor
'@alleneubank/gh-pulse': minor
---

A promotion whose commit headline names an issue, or any number GitHub answers 404 for, no longer aborts the pull. The number is skipped with a progress message, and the team report lists it under `rollout.promotions[].unresolved`. A promotion is recorded only after its carried pull requests are fetched, so other failures are retried on the next sync.
