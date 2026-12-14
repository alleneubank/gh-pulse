---
'@alleneubank/gh-pulse-core': minor
'@alleneubank/gh-pulse': minor
---

Rollout now recognizes a promotion opened from a branch pinned to an integration revision, such as `promotion/production-<sha>`, not only one opened from the integration branch itself. In a repository that uses an integration branch, sync lists the commits of every in-window merge into a production branch once. A merge whose commits name other pull requests is a promotion, and the pull requests it carried count as reaching production at its merge.
