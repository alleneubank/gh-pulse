import picomatch from 'picomatch'
import type { PullRequest, PullRequestId, Timestamp } from './types'

/**
 * Rollout: when a merged pull request reached production, and how its change is exposed there.
 *
 * Production reach is structural. A pull request merged straight into a production branch is in
 * production at merge. One merged into an integration branch gets there through a promotion pull
 * request (integration -> production), whose commits name the pull requests they carry.
 *
 * Exposure is read from the author's rollout statements: the `Ships:` line and the rest of the
 * body's Rollout section. Descriptive prose (what, how, evidence) never decides exposure, because
 * it outlives the decisions a stack makes before merge. The keyword rules below are deliberately
 * conservative: wording they cannot place is `unknown`, and only `live`, `beta`, and `flag` may be
 * presented as reaching customers.
 */

export interface BranchRoles {
  /** Branches whose merges are production (`main`). */
  production: readonly string[]
  /** Long-lived branches promoted into production (`dev`). */
  integration: readonly string[]
}

export const DEFAULT_BRANCH_ROLES: BranchRoles = {
  production: ['main', 'master'],
  integration: ['dev'],
}

export type ExposureKind = 'live' | 'beta' | 'flag' | 'dark' | 'internal' | 'unknown'

/**
 * A product surface only part of the audience can reach (for example a v2 app in closed beta).
 * A pull request body in one of the surface's repositories that names the surface as a whole word
 * is gated by it.
 */
export interface LimitedSurface {
  name: string
  /** Visible label for work on this surface, such as `Closed beta`. */
  label: string
  /**
   * Repository globs (`owner/repo`) that build the surface; absent means every repository. The
   * same word elsewhere is usually a contract or API version, not this surface.
   */
  repos?: readonly string[] | undefined
}

/** One restriction on who sees a change. A change behind several gates reaches their overlap. */
export type Gate =
  | { kind: 'beta' }
  | { kind: 'surface'; name: string; label: string }
  | { kind: 'flag'; flag: string }

/** What one rollout statement says on its own. */
type ShipsReading =
  | { kind: 'live' | 'beta' | 'dark' | 'internal'; evidence: string }
  | { kind: 'flag'; flag: string; evidence: string }
  | { kind: 'unknown'; evidence: string | null }

export type Exposure = ShipsReading & { gates: Gate[] }

export function gateLabel(gate: Gate): string {
  switch (gate.kind) {
    case 'beta':
      return 'Closed beta'
    case 'surface':
      return gate.label
    case 'flag':
      return `Behind ${gate.flag}`
    default: {
      const unhandled: never = gate
      throw new Error(`unhandled gate ${JSON.stringify(unhandled)}`)
    }
  }
}

/** A promotion carries at most this many commits through the REST commit listing. */
export const PROMOTION_COMMITS_MAX = 250

const SHIPS_LINE_RE = /^\s*(?:[-*]\s*)?\**\s*ships\s*:?\s*\**\s*:?\s*(?<text>.+)$/im
const FLAG_RE = /`(?<flag>[a-z0-9_]+_enabled)`/i
const FLAG_RE_GLOBAL = /`(?<flag>[a-z0-9_]+_enabled)`/gi
const HEADING_RE = /^(?<marks>#{1,6})\s+(?<title>.*)$/
const ROLLOUT_HEADING_RE = /^rollout\b/i
/** A Ships line that says a flag confines the change, whether or not it names the flag. */
const FLAG_CLAIM_RE = /\bflag(?:ged|s)?\b/i
const NO_FLAG_RE = /\bno (?:\w+ )?flags?\b|\bwithout a flag\b|\bnot flagged\b/i

/**
 * Statements that the change does not reach production customers yet. They outrank every other
 * reading, because authors write "live on merge" for the merge and then qualify where it lands.
 */
const PRODUCTION = String.raw`(?:production|mainnet)`
/** One word between "production" and its state ("production route"), never "promotion". */
const QUALIFIER = String.raw`(?: (?!promotion\b)\w+)?`
/**
 * A hold that names its release condition ("until", "pending") governs the promotion, and a
 * recorded production reach shows that promotion happened.
 */
const UNCONDITIONAL = String.raw`(?![^.;]*\b(?:until|pending)\b)`

/**
 * Statements that the change does not reach production customers yet. They outrank every other
 * reading, because authors write "live on merge" for the merge and then qualify where it lands.
 */
const NOT_IN_PRODUCTION_RE = new RegExp(
  [
    // Switched off in production: "off in production", "Staging and production are off",
    // "The production route remains gated off".
    String.raw`\b(?:off|disabled|dark) (?:in|on|for) ${PRODUCTION}\b`,
    String.raw`\b${PRODUCTION}${QUALIFIER} (?:is|are|stays|remains) (?:off|disabled|gated off|dark)\b`,
    String.raw`\bkeep ${PRODUCTION}${QUALIFIER} (?:off|disabled)\b`,
    String.raw`\bno production user\b`,
    // Held without a release condition: "Production stays on hold", "Hold production."
    String.raw`(?:\b${PRODUCTION}${QUALIFIER} (?:is|are|stays|remains) (?:on hold|held)\b|\bhold ${PRODUCTION}\b(?! promotion)|\bkeep ${PRODUCTION}${QUALIFIER} on hold\b)${UNCONDITIONAL}`,
    // Reaches staging only: "live on merge for staging", "staging only".
    String.raw`\blive on merge (?:for|on|in|to) staging\b`,
    String.raw`\bstaging only\b|\bonly (?:on|in|to) staging\b`,
    // Waits for a native store release, so an over-the-air update cannot carry it.
    String.raw`\b(?:requires|needs) a (?:native )?store (?:build|release)\b`,
    String.raw`\bcannot ship (?:OTA|over the air)\b`,
  ].join('|'),
  'i',
)

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The lines under the body's Rollout heading, up to the next heading of the same or higher level. */
function rolloutSectionLines(body: string): string[] {
  const lines = body.split('\n')
  const start = lines.findIndex((line) => {
    const title = line.match(HEADING_RE)?.groups?.title
    return title !== undefined && ROLLOUT_HEADING_RE.test(title)
  })
  if (start === -1) return []
  const level = lines[start]!.match(HEADING_RE)!.groups!.marks!.length
  const end = lines.findIndex((line, index) => {
    const marks = line.match(HEADING_RE)?.groups?.marks
    return index > start && marks !== undefined && marks.length <= level
  })
  return lines.slice(start + 1, end === -1 ? undefined : end)
}

function surfaceApplies(surface: LimitedSurface, repo: string | undefined): boolean {
  if (surface.repos === undefined) return true
  return repo !== undefined && picomatch([...surface.repos])(repo)
}

/**
 * Every gate the rollout statements state: a closed-beta Ships line, the flags the Ships line
 * names, and every limited surface of this repository the body names. A Ships line that claims a
 * flag without naming it takes the flags the body names. Flags named only in descriptive prose are
 * not gates: a stack routinely removes a flag before merge and leaves the prose behind.
 */
function gatesOf(
  body: string,
  repo: string | undefined,
  ships: string | undefined,
  kind: ExposureKind,
  surfaces: readonly LimitedSurface[],
): Gate[] {
  const gates: Gate[] = kind === 'beta' ? [{ kind: 'beta' }] : []
  for (const surface of surfaces) {
    if (
      surfaceApplies(surface, repo) &&
      new RegExp(`\\b${escapeRegExp(surface.name)}\\b`, 'i').test(body)
    ) {
      gates.push({ kind: 'surface', name: surface.name, label: surface.label })
    }
  }
  const named = [...(ships ?? '').matchAll(FLAG_RE_GLOBAL)]
  const unnamedClaim =
    named.length === 0 &&
    ships !== undefined &&
    FLAG_CLAIM_RE.test(ships) &&
    !NO_FLAG_RE.test(ships)
  const flagMatches = unnamedClaim ? [...body.matchAll(FLAG_RE_GLOBAL)] : named
  const flags = new Set(flagMatches.map((match) => match.groups!.flag!.toLowerCase()))
  for (const flag of [...flags].toSorted()) gates.push({ kind: 'flag', flag })
  return gates
}

/**
 * Ordered rules; the first match wins. Statements that the change has no user-visible effect, or
 * is switched off, outrank the generic "live on merge", because authors routinely write
 * "live on merge, with no effect until ...". A beta audience outranks "dark" because beta layers
 * describe the rest of their stack ("the rest of the stack ships dark").
 */
const EXPOSURE_RULES: ReadonlyArray<{ kind: 'internal' | 'dark' | 'beta' | 'live'; re: RegExp }> = [
  {
    kind: 'internal',
    re: /\b(?:tests only|no runtime effect|nothing a user sees|logging only|log output only|observability)\b/i,
  },
  { kind: 'beta', re: /\bbeta\b/i },
  {
    kind: 'dark',
    re: /\bdark\b|\bno effect until\b|\bstays? (?:silent|off)\b|\bnothing is drawn\b|\bnowhere yet\b|\bnothing calls it\b|\bswitched off\b|\bdefault off\b/i,
  },
  { kind: 'live', re: /\blive on merge\b|\bon deploy\b|\bwith the worker deploy\b|\bOTA\b/i },
]

/** What the `Ships:` line says on its own. */
function readShipsLine(text: string | undefined): ShipsReading {
  if (text === undefined || text.length === 0) {
    return { kind: 'unknown', evidence: null }
  }
  const rule = EXPOSURE_RULES.find(({ re }) => re.test(text))
  if (rule !== undefined && rule.kind !== 'live') {
    return { kind: rule.kind, evidence: text }
  }
  // A live change confined to a flag is flag-gated, not live for everyone.
  const flag = text.match(FLAG_RE)?.groups?.flag
  if (flag !== undefined) {
    return { kind: 'flag', flag, evidence: text }
  }
  if (rule !== undefined) {
    return { kind: 'live', evidence: text }
  }
  return { kind: 'unknown', evidence: text }
}

const LIST_MARKER_RE = /^\s*(?:[-*]|\d+\.)\s+/

/**
 * Classify a pull request's exposure from its rollout statements and collect the gates they state.
 * A Ships line that already reads `internal` or `dark` keeps its own evidence; any other reading
 * yields to a rollout statement that the change is not in front of production customers.
 * `repo` (`owner/repo`) selects the limited surfaces scoped to repositories; without it, only
 * unscoped surfaces apply.
 */
export function parseExposure(
  pullRequestBody: string | null,
  surfaces: readonly LimitedSurface[],
  repo?: string,
): Exposure {
  const body = pullRequestBody ?? ''
  const ships = body.match(SHIPS_LINE_RE)?.groups?.text?.trim()
  const shipsReading = readShipsLine(ships)
  const statements = [...(ships === undefined ? [] : [ships]), ...rolloutSectionLines(body)]
  const notInProduction = statements.find((statement) => NOT_IN_PRODUCTION_RE.test(statement))
  const reading: ShipsReading =
    notInProduction !== undefined &&
    shipsReading.kind !== 'internal' &&
    shipsReading.kind !== 'dark'
      ? { kind: 'dark', evidence: notInProduction.replace(LIST_MARKER_RE, '').trim() }
      : shipsReading
  return { ...reading, gates: gatesOf(body, repo, ships, shipsReading.kind, surfaces) }
}

const SQUASH_REF_RE = /\(#(?<number>\d+)\)\s*$/
const MERGE_REF_RE = /^Merge pull request #(?<number>\d+)\b/

/** Pull request numbers named by commit headlines (squash `(#N)` or `Merge pull request #N`). */
export function promotedPullRequestNumbers(commitMessages: readonly string[]): PullRequestId[] {
  const numbers = new Set<PullRequestId>()
  for (const message of commitMessages) {
    const headline = message.split('\n', 1)[0] ?? ''
    const match = headline.match(SQUASH_REF_RE) ?? headline.match(MERGE_REF_RE)
    if (match?.groups?.number !== undefined) {
      numbers.add(Number(match.groups.number))
    }
  }
  return [...numbers].toSorted((a, b) => a - b)
}

function isProductionMerge(pr: PullRequest, roles: BranchRoles): boolean {
  return (
    pr.state === 'merged' && pr.base_ref !== undefined && roles.production.includes(pr.base_ref)
  )
}

function isFromIntegration(pr: PullRequest, roles: BranchRoles): boolean {
  return pr.head_ref !== undefined && roles.integration.includes(pr.head_ref)
}

/** Whether any cached pull request of the repository merged into an integration branch. */
export function usesIntegrationBranch(
  pullRequests: readonly PullRequest[],
  roles: BranchRoles,
): boolean {
  return pullRequests.some(
    (pr) => pr.base_ref !== undefined && roles.integration.includes(pr.base_ref),
  )
}

/**
 * Whether sync should list this pull request's commits to learn what it carried. A merge into a
 * production branch from an integration branch is a promotion. In a repository that uses an
 * integration branch, any other production merge may be one too, opened from a branch pinned to an
 * integration revision (`promotion/production-<sha>`); only its commits tell it from a hotfix.
 */
export function needsPromotionListing(
  pr: PullRequest,
  roles: BranchRoles,
  repoUsesIntegration: boolean,
): boolean {
  return (
    pr.promotion === undefined &&
    isProductionMerge(pr, roles) &&
    (isFromIntegration(pr, roles) || repoUsesIntegration)
  )
}

/**
 * A merged pull request into a production branch that promotes integration work: opened from an
 * integration branch, or listed by sync and found to carry other pull requests.
 */
export function isPromotion(pr: PullRequest, roles: BranchRoles): boolean {
  return (
    isProductionMerge(pr, roles) &&
    (isFromIntegration(pr, roles) || (pr.promotion?.included.length ?? 0) > 0)
  )
}

export type ProductionReach =
  | { status: 'reached'; at: Timestamp; via: PullRequestId | null }
  | { status: 'pending' }
  | { status: 'unknown'; reason: 'branch-not-recorded' | 'feature-branch' | 'promotion-incomplete' }

/**
 * Where a merged pull request stands relative to production, given the repository's merged
 * promotions. The earliest promotion that names the pull request wins.
 */
export function productionReach(
  pr: PullRequest,
  promotions: readonly PullRequest[],
  roles: BranchRoles,
): ProductionReach {
  const mergedAt = pr.merged_at
  if (pr.state !== 'merged' || mergedAt === null) {
    return { status: 'pending' }
  }
  // A promotion naming the pull request is direct evidence, whatever branch it targeted.
  const carrying = promotions
    .filter((promotion) => promotion.promotion?.included.includes(pr.number) === true)
    .toSorted((a, b) => (a.merged_at ?? 0) - (b.merged_at ?? 0))[0]
  if (carrying !== undefined && carrying.merged_at !== null) {
    return { status: 'reached', at: carrying.merged_at, via: carrying.number }
  }
  if (pr.base_ref === undefined) {
    return { status: 'unknown', reason: 'branch-not-recorded' }
  }
  if (roles.production.includes(pr.base_ref)) {
    return { status: 'reached', at: mergedAt, via: null }
  }
  if (!roles.integration.includes(pr.base_ref)) {
    return { status: 'unknown', reason: 'feature-branch' }
  }
  const later = promotions.some(
    (promotion) =>
      promotion.promotion?.complete === false && (promotion.merged_at ?? 0) >= mergedAt,
  )
  return later ? { status: 'unknown', reason: 'promotion-incomplete' } : { status: 'pending' }
}

export interface RolloutPromotion {
  repo: string
  number: PullRequestId
  merged_at: Timestamp
  included: PullRequestId[]
  complete: boolean
  /**
   * Included numbers with no cached pull request, such as an issue a commit headline names or a
   * pull request GitHub would not return. Their rollout is not in `reached_production`. Null in
   * archives written before this was recorded.
   */
  unresolved: PullRequestId[] | null
}

export interface RolloutEntry {
  repo: string
  number: PullRequestId
  title: string
  author: string
  merged_at: Timestamp
  production_at: Timestamp
  /** Promotion that carried it; null when merged straight into a production branch. */
  via: PullRequestId | null
  exposure: Exposure
}

export interface RolloutSection {
  branches: { production: string[]; integration: string[] }
  promotions: RolloutPromotion[]
  /** Pull requests whose production arrival falls inside the report window. */
  reached_production: RolloutEntry[]
}

export interface RolloutInputs {
  roles: BranchRoles
  surfaces: readonly LimitedSurface[]
  window: { start: Timestamp; end: Timestamp }
  /** Merged pull requests that count as engineering (team-authored, not deploy or bot). */
  candidates: readonly PullRequest[]
  /** Merged promotions in the covered repositories. */
  promotions: readonly PullRequest[]
  /**
   * Whether the cache holds this pull request. Without it, promotions record `unresolved` as null.
   */
  isCached?: (repo: string, number: PullRequestId) => boolean
}

export function buildRolloutSection(inputs: RolloutInputs): RolloutSection {
  const { roles, window, isCached } = inputs
  const promotionsByRepo = new Map<string, PullRequest[]>()
  for (const promotion of inputs.promotions) {
    const list = promotionsByRepo.get(promotion.repo) ?? []
    list.push(promotion)
    promotionsByRepo.set(promotion.repo, list)
  }

  const reached: RolloutEntry[] = []
  for (const pr of inputs.candidates) {
    const reach = productionReach(pr, promotionsByRepo.get(pr.repo) ?? [], roles)
    if (reach.status !== 'reached' || reach.at < window.start || reach.at > window.end) {
      continue
    }
    reached.push({
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      merged_at: pr.merged_at ?? reach.at,
      production_at: reach.at,
      via: reach.via,
      exposure: parseExposure(pr.body, inputs.surfaces, pr.repo),
    })
  }

  return {
    branches: { production: [...roles.production], integration: [...roles.integration] },
    promotions: inputs.promotions
      .filter(
        (pr) => pr.merged_at !== null && pr.merged_at >= window.start && pr.merged_at <= window.end,
      )
      .map((pr) => {
        const included = pr.promotion?.included ?? []
        return {
          repo: pr.repo,
          number: pr.number,
          merged_at: pr.merged_at ?? 0,
          included,
          complete: pr.promotion?.complete ?? false,
          unresolved:
            isCached === undefined ? null : included.filter((number) => !isCached(pr.repo, number)),
        }
      })
      .toSorted((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number),
    reached_production: reached.toSorted(
      (a, b) => a.repo.localeCompare(b.repo) || a.number - b.number,
    ),
  }
}

export type CitationVerdict = { ok: true; labels: string[] } | { ok: false; reason: string }

/**
 * Whether a set of pull requests may be presented as reaching customers in this window, and the
 * labels the claim must show: one per distinct gate across the cited pull requests, sorted.
 * Unknown exposure is allowed: it reached production and nothing says it is switched off.
 */
// WAIVER(claim audience matches the code's audience): gates hold only restrictions a PR body names
// (flags, configured surfaces, a closed-beta Ships line). An audience narrowed in code, such as a
// section drawn only for accounts offered round-ups, is invisible here; holding it would need
// per-PR audience data from the product's own flag and eligibility code. Permanent — the
// independent recap verifier reads PR bodies and code for these claims.
export function judgeCitation(
  refs: readonly string[],
  reached: ReadonlyMap<string, RolloutEntry>,
): CitationVerdict {
  if (refs.length === 0) {
    return { ok: false, reason: 'cites no pull requests' }
  }
  const labels = new Set<string>()
  for (const ref of refs) {
    const entry = reached.get(ref)
    if (entry === undefined) {
      return { ok: false, reason: `${ref} did not reach production in this window` }
    }
    const kind = entry.exposure.kind
    if (kind === 'dark' || kind === 'internal') {
      return { ok: false, reason: `${ref} ships ${kind}: ${entry.exposure.evidence}` }
    }
    for (const gate of entry.exposure.gates) labels.add(gateLabel(gate))
  }
  return { ok: true, labels: [...labels].toSorted() }
}

export function rolloutRef(entry: Pick<RolloutEntry, 'repo' | 'number'>): string {
  return `${entry.repo}#${entry.number}`
}

const EXPOSURE_KINDS: ReadonlySet<string> = new Set([
  'live',
  'beta',
  'flag',
  'dark',
  'internal',
  'unknown',
])

function parseGate(value: unknown, label: string): Gate {
  const record = recordAt(value, label)
  switch (record.kind) {
    case 'beta':
      return { kind: 'beta' }
    case 'surface':
      return {
        kind: 'surface',
        name: stringField(record, 'name', label),
        label: stringField(record, 'label', label),
      }
    case 'flag':
      return { kind: 'flag', flag: stringField(record, 'flag', label) }
    default:
      throw new Error(`${label}.kind is not a known gate`)
  }
}

function parseExposureValue(value: unknown, label: string): Exposure {
  const record = recordAt(value, label)
  const kind = record.kind
  const evidence = record.evidence
  if (typeof kind !== 'string' || !EXPOSURE_KINDS.has(kind)) {
    throw new Error(`${label}.kind is not a known exposure`)
  }
  if (!Array.isArray(record.gates)) throw new Error(`${label}.gates must be a list`)
  const gates = record.gates.map((gate, index) => parseGate(gate, `${label}.gates[${index}]`))
  if (kind === 'unknown') {
    if (evidence !== null && typeof evidence !== 'string') {
      throw new Error(`${label}.evidence must be a string or null`)
    }
    return { kind, evidence, gates }
  }
  if (typeof evidence !== 'string') throw new Error(`${label}.evidence must be a string`)
  if (kind === 'flag') {
    if (typeof record.flag !== 'string' || record.flag.length === 0) {
      throw new Error(`${label}.flag must name the flag`)
    }
    return { kind, flag: record.flag, evidence, gates }
  }
  return { kind: kind as 'live' | 'beta' | 'dark' | 'internal', evidence, gates }
}

function integerField(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (!Number.isInteger(value)) throw new Error(`${label}.${key} must be an integer`)
  return value as number
}

function nullableIntegerField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number | null {
  return record[key] === null ? null : integerField(record, key, label)
}

function stringField(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new Error(`${label}.${key} must be a string`)
  return value
}

function recordAt(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${label} must be a list of strings`)
  }
  return value as string[]
}

/** Parse the `rollout` section of a serialized team report. Throws on any shape violation. */
export function parseRolloutSection(value: unknown): RolloutSection {
  const section = recordAt(value, 'rollout')
  const branches = recordAt(section.branches, 'rollout.branches')
  if (!Array.isArray(section.promotions) || !Array.isArray(section.reached_production)) {
    throw new Error('rollout.promotions and rollout.reached_production must be lists')
  }
  return {
    branches: {
      production: stringList(branches.production, 'rollout.branches.production'),
      integration: stringList(branches.integration, 'rollout.branches.integration'),
    },
    promotions: section.promotions.map((item, index) => {
      const label = `rollout.promotions[${index}]`
      const record = recordAt(item, label)
      const included = record.included
      if (!Array.isArray(included) || !included.every((number) => Number.isInteger(number))) {
        throw new Error(`${label}.included must be a list of pull request numbers`)
      }
      if (typeof record.complete !== 'boolean') throw new Error(`${label}.complete must be boolean`)
      const unresolved = record.unresolved
      if (
        unresolved !== undefined &&
        (!Array.isArray(unresolved) || !unresolved.every((number) => Number.isInteger(number)))
      ) {
        throw new Error(`${label}.unresolved must be a list of pull request numbers`)
      }
      return {
        repo: stringField(record, 'repo', label),
        number: integerField(record, 'number', label),
        merged_at: integerField(record, 'merged_at', label),
        included: included as number[],
        complete: record.complete,
        unresolved: unresolved === undefined ? null : (unresolved as number[]),
      }
    }),
    reached_production: section.reached_production.map((item, index) => {
      const label = `rollout.reached_production[${index}]`
      const record = recordAt(item, label)
      return {
        repo: stringField(record, 'repo', label),
        number: integerField(record, 'number', label),
        title: stringField(record, 'title', label),
        author: stringField(record, 'author', label),
        merged_at: integerField(record, 'merged_at', label),
        production_at: integerField(record, 'production_at', label),
        via: nullableIntegerField(record, 'via', label),
        exposure: parseExposureValue(record.exposure, `${label}.exposure`),
      }
    }),
  }
}
