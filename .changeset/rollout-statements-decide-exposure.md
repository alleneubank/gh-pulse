---
'@alleneubank/gh-pulse-core': minor
'@alleneubank/gh-pulse': minor
---

Rollout exposure is read from the PR's rollout statements. A Rollout section that says the change is off or held in production, reaches staging only, or waits for a native store build now reads `dark`. Flags named only in descriptive prose are no longer gates. Limited surfaces take an optional `repos` list so a contract or API version in another repo is not read as the surface.
