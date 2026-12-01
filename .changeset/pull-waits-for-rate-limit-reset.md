---
'@alleneubank/gh-pulse-core': patch
'@alleneubank/gh-pulse': patch
---

A pull that spends the GitHub API quota now waits for the reset instead of failing. Concurrent requests share one wait of at most 65 minutes, and the CLI reports it on stderr every 5 minutes unless `--quiet` is set. A reset further away than that fails at once with its time. Previously Octokit slept inside the request until the request timeout cut it short.
