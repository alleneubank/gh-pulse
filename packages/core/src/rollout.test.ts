import { describe, expect, it } from 'bun:test'
import {
  DEFAULT_BRANCH_ROLES,
  type Exposure,
  type LimitedSurface,
  type RolloutEntry,
  buildRolloutSection,
  isPromotion,
  judgeCitation,
  parseRolloutSection,
  rolloutRef,
  parseExposure,
  productionReach,
  promotedPullRequestNumbers,
} from './rollout'
import type { PullRequest } from './types'

const DAY_MS = 86_400_000
const WEEK_START = Date.parse('2026-11-16T06:00:00Z')
const WEEK_END = Date.parse('2026-11-23T05:59:59.999Z')

function pr(overrides: Partial<PullRequest> & Pick<PullRequest, 'number'>): PullRequest {
  return {
    repo: 'acme-co/webapp',
    title: `PR ${overrides.number}`,
    body: null,
    state: 'merged',
    draft: false,
    author: 'bob',
    created_at: WEEK_START,
    updated_at: WEEK_START + DAY_MS,
    merged_at: WEEK_START + DAY_MS,
    closed_at: WEEK_START + DAY_MS,
    additions: 1,
    deletions: 0,
    commits: 1,
    requested_reviewers: [],
    labels: [],
    linked_issues: [],
    base_ref: 'dev',
    head_ref: 'feature',
    ...overrides,
  }
}

describe('parseExposure', () => {
  // Ships lines in the forms real pull request bodies use.
  it.each([
    ['- **Ships:** live on merge.', 'live'],
    ['- **Ships:** web on deploy; native with the next OTA.', 'live'],
    [
      "- **Ships:** dark, with no flag by owner decision. The switch is the settings row's rate.",
      'dark',
    ],
    [
      '- **Ships:** live on merge, with no effect until a settings row has a rate above zero (none exists in production).',
      'dark',
    ],
    [
      '- **Ships:** live on merge. Both alerts key on a bonus wallet existing, so staging stays silent and production stays silent until the wallet is configured.',
      'dark',
    ],
    [
      '- **Ships:** live on merge, with no flag, for whoever already has the v2 app (closed beta). Nobody else sees a change.',
      'beta',
    ],
    [
      '- **Ships:** live on merge, with no flag, for whoever already has the v2 app (closed beta). The rest of the round-up bonus stack ships dark; this layer and 1/11 are the visible part.',
      'beta',
    ],
    ['- **Ships:** tests only, no runtime effect.', 'internal'],
    ['- **Ships:** live on merge; log output only.', 'internal'],
    ['- **Ships:** observability and wiring; nothing a user sees.', 'internal'],
    ['- **Ships:** something unusual happens.', 'unknown'],
  ] as const)('classifies %s as %s', (line, kind) => {
    expect(parseExposure(`## Rollout\n\n${line}\n`, []).kind).toBe(kind)
  })

  it('names the flag that confines a live change', () => {
    const exposure = parseExposure(
      '- **Ships:** live on merge, inside round-ups, which stay behind `rewards_roundups_enabled`.',
      [],
    )
    expect(exposure).toMatchObject({ kind: 'flag', flag: 'rewards_roundups_enabled' })
  })

  it('reads a flag-only line as flag-gated', () => {
    const exposure = parseExposure('- **Ships:** behind `new_app_ui_enabled`; v2 only.', [])
    expect(exposure).toMatchObject({ kind: 'flag', flag: 'new_app_ui_enabled' })
  })

  it('is unknown without a Ships line', () => {
    expect(parseExposure('## Summary\n\nFixes a bug.', [])).toEqual({
      kind: 'unknown',
      evidence: null,
      gates: [],
    })
    expect(parseExposure(null, [])).toEqual({ kind: 'unknown', evidence: null, gates: [] })
  })
})

describe('exposure gates', () => {
  const V2: LimitedSurface = { name: 'v2', label: 'Closed beta' }

  // Live Ships lines on a closed-beta surface, with the audience restriction stated outside the Ships line.
  it('gates live work on a configured limited surface named anywhere in the body', () => {
    const body =
      'On the v2 Save sheet, moving goal money to cash now says why.\n\n- **Ships:** live on merge (no flag).'
    expect(parseExposure(body, [V2])).toMatchObject({
      kind: 'live',
      gates: [{ kind: 'surface', name: 'v2', label: 'Closed beta' }],
    })
    expect(parseExposure(body, []).gates).toEqual([])
  })

  it('matches a surface as a whole word, case-insensitively', () => {
    expect(parseExposure('The V2 Card page re-reads.', [V2]).gates).toHaveLength(1)
    expect(parseExposure('Bumps v20 of the SDK.', [V2]).gates).toEqual([])
  })

  it('records a closed-beta Ships line as a gate', () => {
    expect(parseExposure('- **Ships:** live for the closed beta.', []).gates).toEqual([
      { kind: 'beta' },
    ])
  })

  it('reads a surface only in the repositories configured to build it', () => {
    const appOnly: LimitedSurface = { ...V2, repos: ['acme-co/webapp'] }
    const body =
      '- `bulkTransferVersion: "v2"` with a shared registry lane. Every client defaults to V3.\n\n## Rollout\n\n- **Ships:** live on merge.'
    expect(parseExposure(body, [appOnly], 'acme-co/ledger').gates).toEqual([])
    expect(parseExposure(body, [appOnly]).gates).toEqual([])
    expect(parseExposure(body, [appOnly], 'acme-co/webapp').gates).toEqual([
      { kind: 'surface', name: 'v2', label: 'Closed beta' },
    ])
  })

  it('ignores a flag named only in prose the stack left behind', () => {
    const body = [
      '## What',
      '',
      'Settings gain a "QR payments" switch. All of it appears only when `qr_pay_roundups_enabled` is on.',
      '',
      '## Rollout',
      '',
      '- **Ships:** live on merge for everyone with round-ups on.',
      '',
      '## Risk',
      '',
      'Live on merge for everyone with round-ups on; there is no flag.',
    ].join('\n')
    expect(parseExposure(body, [])).toMatchObject({ kind: 'live', gates: [] })
  })

  it('ignores a flag the Rollout section names as an ordering dependency', () => {
    const body = [
      '## Rollout',
      '',
      '- **Ships:** live on merge, but inert: the QR pass finds no orders with an offer until #101.',
      '- **Order and dependencies:** Must be on the production worker before `qr_pay_roundups_enabled` is turned on for anyone.',
    ].join('\n')
    expect(parseExposure(body, []).gates).toEqual([])
  })

  it('takes the flag from the body when the Ships line claims one without naming it', () => {
    const body = [
      '## Rollout',
      '',
      '- **Ships:** live on merge, inside the flagged popup.',
      '',
      '## Evidence',
      '',
      'The localnet answers `send_connect_evm_enabled` from `FEATURE_FLAGS`.',
    ].join('\n')
    expect(parseExposure(body, [])).toMatchObject({
      kind: 'live',
      gates: [{ kind: 'flag', flag: 'send_connect_evm_enabled' }],
    })
    const noFlag = body.replace('inside the flagged popup', 'no flag of its own')
    expect(parseExposure(noFlag, []).gates).toEqual([])
  })
})

describe('exposure outside production', () => {
  // Rollout statements from merged pull request bodies that say the change is not with customers.
  it.each([
    [
      'off in production behind a rollout flag',
      '## Rollout\n\n- **Ships:** live on merge, behind the social recovery rollout flag, which is off in production.',
      'live on merge, behind the social recovery rollout flag, which is off in production.',
    ],
    [
      'staging only',
      '## Rollout\n\n- **Ships:** live on merge for staging, where social recovery is on. Production pins no recovery module, so the new schedule does not register there.',
      'live on merge for staging, where social recovery is on. Production pins no recovery module, so the new schedule does not register there.',
    ],
    [
      'pending a native store build',
      '## Rollout\n\n- **Ships:** live on merge (to `dev` / staging web; mobile requires a native store build on `main`)',
      'live on merge (to `dev` / staging web; mobile requires a native store build on `main`)',
    ],
    [
      'held in production',
      '## Rollout\n\nApply the policy after merge. Production stays on hold.',
      'Apply the policy after merge. Production stays on hold.',
    ],
  ])('reads %s as dark', (_, body, evidence) => {
    expect(parseExposure(body, [])).toEqual({ kind: 'dark', evidence, gates: [] })
  })

  it('lets a Rollout statement that production is off overrule the Ships line', () => {
    const body = [
      '## Rollout',
      '',
      'Staging and production are off. The pilot flag still applies.',
      '',
      '- **Ships** behind `member_onramp_enabled`. Apple Pay fee coverage defaults to 0%.',
    ].join('\n')
    expect(parseExposure(body, [])).toEqual({
      kind: 'dark',
      evidence: 'Staging and production are off. The pilot flag still applies.',
      gates: [{ kind: 'flag', flag: 'member_onramp_enabled' }],
    })
  })

  it('keeps the Ships evidence when the Ships line is already dark or internal', () => {
    const body =
      '## Rollout\n\n- **Ships:** tests only, no runtime effect.\n- Social recovery stays off in production.'
    expect(parseExposure(body, [])).toMatchObject({
      kind: 'internal',
      evidence: 'tests only, no runtime effect.',
    })
  })

  it.each([
    'hold mainnet promotion until deployed eRPC attribution is verified on testnet.',
    'Hold mainnet until the testnet drills (T1 to T7) pass and the human gives each mainnet go.',
    'Keep production on hold pending staging verification.',
  ])('treats a hold with a release condition as lifted by the promotion: %s', (hold) => {
    const body = `## Rollout\n\n- **Ships:** live on merge.\n- **Environments:** ${hold}`
    expect(parseExposure(body, []).kind).toBe('live')
  })

  it('leaves an over-the-air change live', () => {
    const body =
      '## Rollout\n\n- **Ships:** live on merge.\n- **Native:** unchanged, no store build required.'
    expect(parseExposure(body, []).kind).toBe('live')
  })

  it('reads only the Rollout section, not other sections that mention production', () => {
    const body =
      '## Rollout\n\n- **Ships:** live on merge.\n\n## Rollback\n\nKeep production disabled while reverting.'
    expect(parseExposure(body, []).kind).toBe('live')
  })
})

describe('judgeCitation', () => {
  const entry = (number: number, exposure: Exposure): RolloutEntry => ({
    repo: 'acme-co/webapp',
    number,
    title: `PR ${number}`,
    author: 'bob',
    merged_at: WEEK_START,
    production_at: WEEK_START,
    via: null,
    exposure,
  })
  const reached = new Map(
    [
      entry(1, { kind: 'live', evidence: 'live on merge.', gates: [] }),
      entry(2, {
        kind: 'beta',
        evidence: 'closed beta',
        gates: [{ kind: 'beta' }, { kind: 'surface', name: 'v2', label: 'Closed beta' }],
      }),
      entry(3, {
        kind: 'live',
        evidence: 'live on merge.',
        gates: [{ kind: 'flag', flag: 'rewards_roundups_enabled' }],
      }),
      entry(4, { kind: 'dark', evidence: 'dark, with no flag.', gates: [] }),
    ].map((value) => [rolloutRef(value), value]),
  )

  it('requires one label per distinct gate across the cited PRs', () => {
    expect(judgeCitation(['acme-co/webapp#1'], reached)).toEqual({ ok: true, labels: [] })
    expect(judgeCitation(['acme-co/webapp#2', 'acme-co/webapp#3'], reached)).toEqual({
      ok: true,
      labels: ['Behind rewards_roundups_enabled', 'Closed beta'],
    })
  })

  it('refuses dark, unreached, and empty citations', () => {
    expect(judgeCitation(['acme-co/webapp#4'], reached)).toMatchObject({ ok: false })
    expect(judgeCitation(['acme-co/webapp#9'], reached)).toMatchObject({ ok: false })
    expect(judgeCitation([], reached)).toMatchObject({ ok: false })
  })
})

describe('promotedPullRequestNumbers', () => {
  it('reads squash and merge-commit headlines and ignores the rest', () => {
    expect(
      promotedPullRequestNumbers([
        'feat(app): v2 page menu with profile row and labelled pages (#10853)\n\nbody (#1)',
        'fix(localnet): turn off the flashblocks loop (#10838)',
        'Merge pull request #10790 from acme-co/feature',
        'chore: manual commit without a reference',
        'fix(localnet): duplicate headline (#10838)',
      ]),
    ).toEqual([10790, 10838, 10853])
  })
})

describe('isPromotion', () => {
  const pinnedHead = `promotion/production-${'c'.repeat(40)}`

  it('counts a merge from a pinned branch once its commits show it carried pull requests', () => {
    const pinned = pr({ number: 12336, base_ref: 'main', head_ref: pinnedHead })
    expect(isPromotion(pinned, DEFAULT_BRANCH_ROLES)).toBe(false)
    expect(
      isPromotion(
        { ...pinned, promotion: { included: [12263, 12305], complete: true } },
        DEFAULT_BRANCH_ROLES,
      ),
    ).toBe(true)
  })

  it('does not count a production hotfix that carried nothing', () => {
    const hotfix = pr({
      number: 12435,
      base_ref: 'main',
      head_ref: 'bb/hotfix-main',
      promotion: { included: [], complete: true },
    })
    expect(isPromotion(hotfix, DEFAULT_BRANCH_ROLES)).toBe(false)
  })
})

describe('productionReach', () => {
  const promotion = pr({
    number: 10928,
    base_ref: 'main',
    head_ref: 'dev',
    merged_at: WEEK_START + 3 * DAY_MS,
    promotion: { included: [10865, 10866], complete: true },
  })

  it('reaches production through the promotion that carried it', () => {
    expect(productionReach(pr({ number: 10865 }), [promotion], DEFAULT_BRANCH_ROLES)).toEqual({
      status: 'reached',
      at: WEEK_START + 3 * DAY_MS,
      via: 10928,
    })
  })

  it('stays pending on the integration branch until promoted', () => {
    expect(productionReach(pr({ number: 10900 }), [promotion], DEFAULT_BRANCH_ROLES)).toEqual({
      status: 'pending',
    })
  })

  it('is unknown, not pending, when a later promotion listing was truncated', () => {
    const truncated = { ...promotion, promotion: { included: [], complete: false } }
    expect(productionReach(pr({ number: 10900 }), [truncated], DEFAULT_BRANCH_ROLES)).toEqual({
      status: 'unknown',
      reason: 'promotion-incomplete',
    })
  })

  it('reaches production at merge on a production branch', () => {
    const direct = pr({ number: 2084, repo: 'acme-co/api', base_ref: 'main' })
    expect(productionReach(direct, [], DEFAULT_BRANCH_ROLES)).toEqual({
      status: 'reached',
      at: direct.merged_at!,
      via: null,
    })
  })

  it('does not guess for stacked or unrecorded branches', () => {
    expect(
      productionReach(pr({ number: 1, base_ref: 'feature/base' }), [], DEFAULT_BRANCH_ROLES),
    ).toEqual({ status: 'unknown', reason: 'feature-branch' })
    const { base_ref: _base, ...unrecorded } = pr({ number: 2 })
    expect(productionReach(unrecorded, [], DEFAULT_BRANCH_ROLES)).toEqual({
      status: 'unknown',
      reason: 'branch-not-recorded',
    })
  })
})

describe('buildRolloutSection', () => {
  it('lists only work whose production arrival falls in the window, with its exposure', () => {
    const promotion = pr({
      number: 10928,
      base_ref: 'main',
      head_ref: 'dev',
      merged_at: WEEK_START + 5 * DAY_MS,
      // 10871 is an issue a commit headline names; it has no pull request to cache.
      promotion: { included: [10700, 10865, 10870, 10871], complete: true },
    })
    const cached = new Set([10700, 10865, 10870, 10950])
    const section = buildRolloutSection({
      roles: DEFAULT_BRANCH_ROLES,
      surfaces: [],
      window: { start: WEEK_START, end: WEEK_END },
      candidates: [
        // Merged the week before, carried to production this week.
        pr({
          number: 10700,
          merged_at: WEEK_START - 2 * DAY_MS,
          body: '**Ships:** live on merge.',
        }),
        pr({ number: 10865, body: '**Ships:** live on merge for the v2 app (closed beta).' }),
        pr({ number: 10870, body: '**Ships:** dark, with no flag by owner decision.' }),
        // Merged to dev this week, not yet promoted.
        pr({ number: 10950, merged_at: WEEK_END - DAY_MS, body: '**Ships:** live on merge.' }),
      ],
      promotions: [promotion],
      isCached: (_, number) => cached.has(number),
    })

    expect(section.promotions).toEqual([
      {
        repo: 'acme-co/webapp',
        number: 10928,
        merged_at: WEEK_START + 5 * DAY_MS,
        included: [10700, 10865, 10870, 10871],
        complete: true,
        unresolved: [10871],
      },
    ])
    expect(
      section.reached_production.map((entry) => [entry.number, entry.via, entry.exposure.kind]),
    ).toEqual([
      [10700, 10928, 'live'],
      [10865, 10928, 'beta'],
      [10870, 10928, 'dark'],
    ])
  })
})

describe('parseRolloutSection', () => {
  const section = (promotion: Record<string, unknown>) => ({
    branches: { production: ['main'], integration: ['dev'] },
    promotions: [
      {
        repo: 'acme-co/webapp',
        number: 7,
        merged_at: 1,
        included: [3, 4],
        complete: true,
        ...promotion,
      },
    ],
    reached_production: [],
  })

  it('reads the carried numbers a promotion left unresolved', () => {
    expect(parseRolloutSection(section({ unresolved: [4] })).promotions[0]?.unresolved).toEqual([4])
  })

  it('reads an archive written before unresolved numbers were recorded as not recorded', () => {
    expect(parseRolloutSection(section({})).promotions[0]?.unresolved).toBeNull()
  })

  it('rejects unresolved entries that are not pull request numbers', () => {
    expect(() => parseRolloutSection(section({ unresolved: ['4'] }))).toThrow(
      'rollout.promotions[0].unresolved must be a list of pull request numbers',
    )
  })
})
