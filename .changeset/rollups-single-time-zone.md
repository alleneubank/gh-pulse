---
'@alleneubank/gh-pulse-core': patch
'@alleneubank/gh-pulse': patch
---

Count each pull request, commit and review once when the cache has been used in more than one timezone. Daily rollups from a second timezone no longer sit beside the first and double velocity and per-member totals; switching timezones now rebuilds the rollups from cached events.
