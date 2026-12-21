# @alleneubank/gh-pulse

## 1.11.1

### Patch Changes

- d89ed58: Treat pull requests titled "Promotion N: ..." as deploys, like "promote ..." titles, so promotions no longer count as authored engineering. "Promotional" and "Promotions" titles still count as real work.
- f6e1482: Count each pull request, commit and review once when the cache has been used in more than one timezone. Daily rollups from a second timezone no longer sit beside the first and double velocity and per-member totals; switching timezones now rebuilds the rollups from cached events.
- Updated dependencies [d89ed58]
- Updated dependencies [f6e1482]
  - @alleneubank/gh-pulse-core@1.7.1

## 1.11.0

### Minor Changes

- 3c4594e: Rollout now recognizes a promotion opened from a branch pinned to an integration revision, such as `promotion/production-<sha>`, not only one opened from the integration branch itself. In a repository that uses an integration branch, sync lists the commits of every in-window merge into a production branch once. A merge whose commits name other pull requests is a promotion, and the pull requests it carried count as reaching production at its merge.

### Patch Changes

- Updated dependencies [3c4594e]
  - @alleneubank/gh-pulse-core@1.7.0

## 1.10.0

### Minor Changes

- 4e6a302: A promotion whose commit headline names an issue, or any number GitHub answers 404 for, no longer aborts the pull. The number is skipped with a progress message, and the team report lists it under `rollout.promotions[].unresolved`. A promotion is recorded only after its carried pull requests are fetched, so other failures are retried on the next sync.
- 2868dc4: Rollout exposure is read from the PR's rollout statements. A Rollout section that says the change is off or held in production, reaches staging only, or waits for a native store build now reads `dark`. Flags named only in descriptive prose are no longer gates. Limited surfaces take an optional `repos` list so a contract or API version in another repo is not read as the surface.

### Patch Changes

- 3d9cbb6: A pull that spends the GitHub API quota now waits for the reset instead of failing. Concurrent requests share one wait of at most 65 minutes, and the CLI reports it on stderr every 5 minutes unless `--quiet` is set. A reset further away than that fails at once with its time. Previously Octokit slept inside the request until the request timeout cut it short.
- Updated dependencies [4e6a302]
- Updated dependencies [3d9cbb6]
- Updated dependencies [2868dc4]
  - @alleneubank/gh-pulse-core@1.6.0

## 1.9.1

### Patch Changes

- 4aea833: Publish from GitHub Actions with npm trusted publishing and provenance, and record the source repository in package metadata.
- Updated dependencies [4aea833]
  - @alleneubank/gh-pulse-core@1.5.1
