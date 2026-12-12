/**
 * The provider-agnostic model Muninn's UI renders. Providers (GitHub today,
 * GitLab or a tracker tomorrow) hydrate these; the GUI never sees provider
 * specifics beyond a `provider` mark and a repo slug.
 */

/** Repositories Muninn knows about, parsed from a git remote URL. */
export interface RepoRef {
  host: string
  owner: string
  repo: string
}

export type ProviderID = string

export type Kind = "issue" | "pr" | "run"

type IssueState = "open" | "closed"

export type PullState = "open" | "draft" | "merged" | "closed"

/** Mergeability per the provider (GitHub: `mergeable` + `mergeable_state`). null = unknown (older cache entries). */
export type MergeState = "ready" | "pending" | "blocked" | "conflict"

/** Review outcome, latest review per reviewer. null = no reviews or not fetched. */
export type ReviewState = "approved" | "changes_requested" | "pending"

type AutoMergeMethod = "merge" | "squash" | "rebase"

/** CI run states, the only thing a run row shows. */
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

export interface StatusCheckSnapshot {
  headSha: string
  state: "available" | "unavailable" | "unsupported"
  contexts: { name: string; status: RunStatus }[]
  /** Queued/pending duplicates superseded by a completed result for the same
   * check on this exact head. Named so the bypass is visible, never silent. */
  resolvedQueued?: string[]
}

/**
 * A reference extracted from session text: `#1043`, `PR 4821`, `run 18402`, a pasted
 * URL, or `owner/repo#7`. `kind` is omitted when the text does not say (`#1043` could
 * be either); hydration resolves it and unknown numbers are dropped.
 */
export interface Ref {
  number: number
  kind?: Extract<Kind, "issue" | "pr" | "run">
  /** Omitted when the reference belongs to the session's own repository. */
  repo?: RepoRef
}

interface Base {
  /** The provider that hydrated this entity. */
  readonly provider: ProviderID
  /** When the entity last changed upstream; chains order by this. Epoch milliseconds. */
  readonly updatedAt: number
  readonly url: string
  readonly repo: RepoRef
}

export interface IssueEntity extends Base {
  kind: "issue"
  number: number
  title: string
  state: IssueState
}

interface Check {
  name: string
  status: RunStatus
}

export interface RunEntity extends Base {
  kind: "run"
  /** The provider's run id, shown as `run #18404`. */
  id: number
  name: string
  headBranch: string
  headSha: string
  /** Provider-defined identity and increasing invocation order for one workflow series. */
  series?: { key: string; sequence: number }
  status: RunStatus
  /** Individual checks of the run, for the expanded row. */
  checks: Check[]
  /** Pull requests this run belongs to, per the provider. */
  pullRequests: number[]
  url: string
  updatedAt: number
}

export interface PullEntity extends Base {
  kind: "pr"
  number: number
  title: string
  state: PullState
  /** Merge timestamp from the provider, in epoch milliseconds. */
  mergedAt?: number
  headBranch: string
  baseBranch: string
  /** Issue numbers the pull request closes, parsed from its body. */
  closes: number[]
  headSha: string
  /** Provider's node id, for graph mutations (arm auto-merge). Older cached entries predate it. */
  nodeId?: string
  mergeState?: MergeState | null
  reviewState?: ReviewState | null
  /** Review history was truncated or failed to load. A partial history can
   * neither supply an approval nor erase a known block, so merging waits. */
  reviewsIncomplete?: boolean
  /** Unresolved, non-outdated review threads. Absent when unknown — a gate
   * that needs it must fail closed rather than assume zero. */
  unresolvedThreads?: number
  /** The provider's auto-merge: armed with this method, or null when off. */
  autoMerge?: AutoMergeMethod | null
  /** Commit statuses and check-runs discovered for headSha; older cache entries omit it. */
  statusChecks?: StatusCheckSnapshot
  /** Provider-specific page for this PR's review/diff. Optional so other forges
   * and older cache entries fall back to `url` in the GUI. */
  reviewUrl?: string
  /** Branch-listing row: association only, no detail evidence. It may not
   * overwrite a hydrated PR, confirm a target, or satisfy recovery. */
  associationOnly?: boolean
}

export type Entity = IssueEntity | PullEntity | RunEntity

/**
 * One history card: the pull request(s) an issue's work produced, their CI runs —
 * or any subset. `key` is stable across refreshes; `updatedAt` orders the cards.
 */
export interface Chain {
  key: string
  /** Lead pull request (branch match, else most recent), first of `prs`. */
  prs: PullEntity[]
  /** Issues connected to the chain's PRs via closing keywords. */
  issues: IssueEntity[]
  /** Newest first; every run whose head SHA belongs to one of the chain's PRs. */
  runs: RunEntity[]
  updatedAt: number
}

export const repoKey = (repo: RepoRef): string => `${repo.host}/${repo.owner}/${repo.repo}`

/** Resolve all PRs a run belongs to, using explicit metadata, SHA, then unique branch. */
export const pullsForRun = (run: RunEntity, pulls: readonly PullEntity[]): PullEntity[] => {
  const sameRepoPulls = pulls.filter((pull) => repoKey(pull.repo) === repoKey(run.repo))
  if (run.pullRequests.length > 0) return sameRepoPulls.filter((pull) => run.pullRequests.includes(pull.number))
  const bySha = sameRepoPulls.filter((pull) => pull.headSha === run.headSha)
  if (bySha.length > 0) return bySha
  const byBranch = sameRepoPulls.filter((pull) => pull.headBranch === run.headBranch)
  return byBranch.length === 1 ? byBranch : []
}

/** Resolve the most relevant single PR for labels that can display only one. */
export const pullForRun = (run: RunEntity, pulls: readonly PullEntity[]): PullEntity | undefined =>
  pullsForRun(run, pulls)[0]

export const refKey = (ref: Ref): string =>
  `${ref.repo ? `${ref.repo.host}/${ref.repo.owner}/${ref.repo.repo}` : "@"}#${ref.kind ?? ""}${ref.number}`

/** The store/dedupe key for a hydrated entity: repo-scoped, runs by id. */
export const entityKey = (entity: Entity): string =>
  `${repoKey(entity.repo)}#${entity.kind}${entity.kind === "run" ? entity.id : entity.number}`

/** Whether an open PR should show the conflict-specific glyph. */
export const prConflicted = (pull: PullEntity): boolean => pull.state === "open" && pull.mergeState === "conflict"

export const latestRuns = (runs: readonly RunEntity[]): RunEntity[] => {
  const independent: RunEntity[] = []
  const grouped = new Map<string, { sequence: number; runs: RunEntity[] }>()
  for (const run of runs) {
    if (!run.series?.key || !Number.isFinite(run.series.sequence)) {
      independent.push(run)
      continue
    }
    const key = `${repoKey(run.repo)}\n${run.headSha}\n${run.series.key}`
    const previous = grouped.get(key)
    if (!previous || run.series.sequence > previous.sequence) {
      grouped.set(key, { sequence: run.series.sequence, runs: [run] })
      continue
    }
    if (run.series.sequence === previous.sequence) previous.runs.push(run)
  }
  const byIdentity = (a: RunEntity, b: RunEntity): number =>
    repoKey(a.repo).localeCompare(repoKey(b.repo)) || a.headSha.localeCompare(b.headSha) || a.id - b.id
  return [
    ...independent.toSorted(byIdentity),
    ...[...grouped.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .flatMap(([, group]) => group.runs.toSorted(byIdentity)),
  ]
}

/** The displayed/diagnostic representative run follows workflow sequence, not completion time. */
export const latestRun = (runs: readonly RunEntity[]): RunEntity | undefined => latestRuns(runs)[0]

const currentRunsForPull = (chain: Chain, pull: PullEntity): RunEntity[] => latestRuns(
  chain.runs.filter((run) => run.headSha === pull.headSha && repoKey(run.repo) === repoKey(pull.repo)),
)

/** Whether a PR can merge right now: open, checks green, no conflicts, no
 * outstanding change requests. Defaults to the chain's lead; callers pass an
 * explicit pull to check another member of the chain. Unknown states (entries
 * hydrated by older code) don't block — they fall back to the checks. No
 * evidence, no merge: a green current-head status snapshot or the provider's
 * explicit clean state authorizes a merge (a mere absence of data never does).
 * Superseded runs in a known series do not block; a terminal failed/cancelled
 * run always does, and an in-flight run blocks unless the status snapshot is
 * green for the same head. Unrelated runs and runs without series metadata
 * remain independent.
 * `requireApproval` makes a missing approval a blocker; by default only
 * requested changes block — comments and 👍 reactions are passes.
 * `requireResolvedThreads` blocks on unresolved, non-outdated review threads
 * and fails closed when their state is unknown. */
/** Same gate as `mergeReady`, over evidence observed by the server for one
 * attempt. Used by the armed executor, which must never reuse a display result
 * or a cached snapshot as merge evidence. */
export const mergeReadyEvidence = (
  pull: PullEntity | undefined,
  runs: readonly RunEntity[],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): boolean => {
  if (!pull || pull.state !== "open") return false
  if (pull.reviewsIncomplete) return false
  if (requireApproval && pull.reviewState !== "approved") return false
  // Fail closed on unknown thread state: an empty result must never be inferred
  // from a failed hydration when the user asked to gate on it.
  if (requireResolvedThreads && pull.unresolvedThreads !== 0) return false
  const currentRuns = latestRuns(runs.filter((run) => run.headSha === pull.headSha && repoKey(run.repo) === repoKey(pull.repo)))
  const snapshot = pull.statusChecks
  // A fully green status snapshot for this exact head is authoritative: GitHub
  // has finished every check run it knows about. A stale run row that still
  // reads queued/running, or a transient `unknown` mergeability reported as
  // `pending`, must not outrank it and wedge an armed merge.
  const checksGreen =
    snapshot !== undefined &&
    snapshot.state === "available" &&
    snapshot.headSha === pull.headSha &&
    snapshot.contexts.length > 0 &&
    snapshot.contexts.every((context) => context.status === "succeeded")
  // Terminal failures are real blockers: a same-SHA snapshot is not proof that
  // a failed or cancelled run was superseded. Only a stale in-flight run may be
  // overridden by green checks for that exact head.
  if (currentRuns.some((run) => run.status === "failed" || run.status === "cancelled")) return false
  if (currentRuns.some((run) => run.status === "queued" || run.status === "running") && !checksGreen) return false
  if (waitForAllStatusChecks) {
    if (!snapshot || snapshot.headSha !== pull.headSha || snapshot.state === "unavailable") return false
    if (snapshot.state === "available" && !snapshot.contexts.every((context) => context.status === "succeeded")) return false
  }
  if (pull.reviewState === "changes_requested" || pull.mergeState === "conflict" || pull.mergeState === "blocked") return false
  if (pull.mergeState === "pending" && !checksGreen) return false
  // No evidence, no merge: a green run on this PR's current head, a green
  // status snapshot, or the provider's explicit clean state. Stale runs from
  // earlier commits neither block nor count as evidence, and a minimal forge
  // with no run discovery and no merge state is never auto-mergeable.
  if (currentRuns.length === 0 && pull.mergeState !== "ready" && !checksGreen) return false
  return true
}

/** An armed write requires every carried run to be observed. A missing run is
 * not a satisfied requirement and cannot be waived by green checks. */
export const mergeEvidenceSufficient = (missingRunIds: readonly number[], ready: boolean): boolean =>
  missingRunIds.length === 0 && ready

/** Display/unarmed path: same gate, evaluated over the GUI's hydrated chain. */
export const mergeReady = (
  chain: Chain,
  pull = chain.prs[0],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): boolean => mergeReadyEvidence(pull, chain.runs, waitForAllStatusChecks, requireApproval, requireResolvedThreads)

/** Why a PR can't merge yet — the disabled button's tooltip. Defaults to the
 * chain's lead; callers pass an explicit pull to explain another member. */
export const mergeWhy = (chain: Chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false): string => {
  const currentRuns = pull ? currentRunsForPull(chain, pull) : []
  const failed = currentRuns.find((run) => run.status === "failed")
  if (failed) return `checks failed (run #${failed.id})`
  const cancelled = currentRuns.find((run) => run.status === "cancelled")
  if (cancelled) return `checks cancelled (run #${cancelled.id})`
  const resolved = pull?.statusChecks?.resolvedQueued ?? []
  const snapshot = pull?.statusChecks
  const greenSnapshot = snapshot !== undefined && snapshot.state === "available" &&
    snapshot.headSha === pull?.headSha && snapshot.contexts.length > 0 &&
    snapshot.contexts.every((context) => context.status === "succeeded")
  // A named green bypass only suppresses the "still running" explanation.
  // Hard blockers below still win before we show a positive message.
  const bypass = resolved.length > 0 && greenSnapshot
  if (!bypass && currentRuns.some((run) => run.status === "queued" || run.status === "running")) return "checks still running"
  if (waitForAllStatusChecks && pull) {
    if (!snapshot || snapshot.headSha !== pull.headSha || snapshot.state === "unavailable") return "status checks unavailable"
    if (snapshot.state === "available") {
      if (snapshot.contexts.some((context) => context.status === "failed")) return "status checks failed"
      if (snapshot.contexts.some((context) => context.status === "queued" || context.status === "running")) return "status checks still running"
      if (snapshot.contexts.some((context) => context.status === "cancelled")) return "status checks did not succeed"
    }
  }
  if (pull?.reviewState === "changes_requested") return "changes requested"
  if (pull?.mergeState === "conflict") return "merge conflicts with the base branch"
  if (pull?.mergeState === "blocked") return "blocked by branch rules or a missing review"
  if (!pull || pull.state !== "open") return "pull request is not open"
  if (pull.reviewsIncomplete) return "review history unavailable"
  if (requireApproval && pull.reviewState !== "approved") return "an explicit approval is required (none on record)"
  if (requireResolvedThreads && pull.unresolvedThreads !== 0) {
    if (pull.unresolvedThreads === undefined) return "review thread state unavailable"
    return `${pull.unresolvedThreads} unresolved review thread${pull.unresolvedThreads === 1 ? "" : "s"}`
  }
  // Mirror the evidence gate: this is the chain that just lost merge readiness.
  if (currentRuns.length === 0 && pull?.mergeState !== "ready")
    return "no checks on record for the current head"
  if (bypass) return `stale queued check resolved: ${resolved.join(", ")}`
  return "not ready"
}

/** The confirmed hard blocker for a not-ready PR, or undefined when it is only
 * waiting. Failed/cancelled checks, requested changes, conflicts and branch-rule
 * blocks are hard; running checks, unavailable snapshots and missing evidence are
 * deliberately absent so a red label never says "fix this" about something that
 * can turn green on its own. */
export const mergeHardBlockWhy = (
  chain: Chain,
  pull = chain.prs[0],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): string | undefined => {
  if (!pull || pull.state !== "open") return undefined
  if (mergeReady(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads)) return undefined
  const currentRuns = currentRunsForPull(chain, pull)
  const failed = currentRuns.find((run) => run.status === "failed")
  if (failed) return `checks failed (run #${failed.id})`
  const cancelled = currentRuns.find((run) => run.status === "cancelled")
  if (cancelled) return `checks cancelled (run #${cancelled.id})`
  if (waitForAllStatusChecks && pull.statusChecks?.state === "available" && pull.statusChecks.headSha === pull.headSha) {
    if (pull.statusChecks.contexts.some((context) => context.status === "failed")) return "status checks failed"
    if (pull.statusChecks.contexts.some((context) => context.status === "cancelled")) return "status checks did not succeed"
  }
  if (pull.reviewState === "changes_requested") return "changes requested"
  if (pull.mergeState === "conflict") return "merge conflicts with the base branch"
  if (pull.mergeState === "blocked") return "blocked by branch rules or a missing review"
  return undefined
}

/** Red-vs-amber: true only when a confirmed hard blocker exists. Returns false
 * for ready and non-open PRs, so callers use it as the red branch. */
export const mergeFailed = (chain: Chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false): boolean =>
  mergeHardBlockWhy(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads) !== undefined

export type MergeDisplayState = "ready" | "pending" | "blocked" | "conflict" | "unknown" | "merged"

/**
 * Per-PR display state for the merge glyph. `chainTone` summarizes the lead PR
 * and is not usable per row; this classifies the specific PR with the same
 * predicates the action button uses, so a row's glyph and button cannot
 * disagree. Current-head evidence can make a PR ready even when the raw forge
 * merge state is still pending or absent.
 */
export const mergeDisplayState = (
  chain: Chain,
  pull = chain.prs[0],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): MergeDisplayState => {
  if (!pull) return "unknown"
  if (pull.state === "merged") return "merged"
  if (pull.state !== "open") return pull.mergeState ?? "unknown"
  if (mergeHardBlockWhy(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads) !== undefined) return "blocked"
  if (mergeReady(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads)) return "ready"
  return "pending"
}

/** Confirmation fragment for merge/arm dialogs when an explicit approval is
 * required but none is on record. Off by default: comments and 👍 reactions
 * are passes, so the dialog stays quiet. Requested changes are a separate
 * hard block with their own explanation, never an approval gap. */
export const pendingReviewNotice = (pull: PullEntity, requireApproval = false): string | undefined =>
  requireApproval && pull.reviewState !== "approved" && pull.reviewState !== "changes_requested"
    ? "an explicit approval is required (none on record)"
    : undefined

/** Why a chain counts as pill-eligible: live branch/SHA ownership, sticky
 * session-created memory, or a deliberate same-repo mention. `"none"` means
 * sidebar-only. Kept separate from `PillReason` (which ranks picks) so the
 * footer can explain every dot without recomputing eligibility per consumer. */
type EligibilityProvenance = "branch" | "sha" | "created" | "mention" | "none"

/** Context for `pillEligible` / `eligibilityProvenance`. `mentioned` carries
 * repo-scoped PR entity keys derived from deliberate `user`/`command`/`prose`
 * refs (see `mentionEvidence`); `output`-tier refs never enter it. */
interface EligibilityContext {
  sessionBranch?: string
  sessionRepo?: RepoRef
  sessionHeadSha?: string
  created?: ReadonlySet<string>
  mentioned?: ReadonlySet<string>
}
/** All eligibility rules a chain passes, in priority order. Diagnostics read
 * every applicable rule (`branch+mention`, `pinned+created`); the pill filter
 * stays boolean via `pillEligible`. */
type EligibilityProvenances = Exclude<EligibilityProvenance, "none">[]

export const pillEligible = (chain: Chain, ctx: EligibilityContext = {}): boolean =>
  eligibilityProvenances(chain, ctx).length > 0

/**
 * Every eligibility rule a chain passes, in priority order: live branch, live
 * SHA, sticky created memory, deliberate same-repo mention. The mention path
 * needs the same repository as the session, a mention-evidenced chain member,
 * and an unclosed PR state (`open`/`draft`, plus `merged` terminal dots).
 * Closed PRs, foreign repos, and issue-only/run-only chains never recruit via
 * mention — mention is still not intent across repositories (see the PR #5
 * recruiting incident), only within the session's own repo. Diagnostics read
 * every applicable rule (`branch+mention`); the pill filter stays boolean.
 * `pillPick` ranks the eligible chains; everything ineligible stays sidebar
 * material.
 */
export const eligibilityProvenances = (chain: Chain, ctx: EligibilityContext = {}): EligibilityProvenances => {
  // The session's own work: repository-scoped, since a foreign PR can share a
  // branch name (the PR #5 incident itself was cross-repo). A HEAD-SHA match
  // covers pushing the PR's branch from a differently-named local branch.
  const out: EligibilityProvenances = []
  if (
    ctx.sessionRepo !== undefined &&
    ctx.sessionBranch !== undefined &&
    chain.prs.some(
      (pull) =>
        pull.state !== "closed" &&
        repoKey(pull.repo) === repoKey(ctx.sessionRepo!) &&
        pull.headBranch === ctx.sessionBranch,
    )
  )
    out.push("branch")
  if (
    ctx.sessionRepo !== undefined &&
    ctx.sessionHeadSha !== undefined &&
    chain.prs.some(
      (pull) =>
        pull.state !== "closed" &&
        repoKey(pull.repo) === repoKey(ctx.sessionRepo!) &&
        pull.headSha === ctx.sessionHeadSha,
    )
  )
    out.push("sha")
  // Sticky session-created memory: a PR this session previously owned stays
  // eligible after the checkout moves on to the next PR's branch. Closed
  // work still drops out; keys are repo-scoped entity keys, so a foreign
  // PR can never ride along.
  if (
    ctx.created !== undefined &&
    chain.prs.some((pull) => pull.state !== "closed" && ctx.created!.has(entityKey(pull)))
  )
    out.push("created")
  if (
    ctx.mentioned !== undefined &&
    ctx.sessionRepo !== undefined &&
    chain.prs.some(
      (pull) =>
        (pull.state === "open" || pull.state === "draft" || pull.state === "merged") &&
        repoKey(pull.repo) === repoKey(ctx.sessionRepo!) &&
        ctx.mentioned!.has(entityKey(pull)),
    )
  )
    out.push("mention")
  return out
}

/** First winning rule (priority order), for callers that need a single label. */
export const eligibilityProvenance = (chain: Chain, ctx: EligibilityContext = {}): EligibilityProvenance =>
  eligibilityProvenances(chain, ctx)[0] ?? "none"

/** Fresh worktree gate: a new session still on its base branch with zero
 * deliberate transcript refs shows an empty sidebar and no pill. v1 base names
 * are hardcoded `main`/`master` (case-sensitive); detached HEAD (`""`) stays
 * non-fresh — it is already empty via the existing no-branch path. */
export const isFreshBaseSession = (
  sessionBranch: string,
  deliberateRefCount: number,
  baseNames: readonly string[] = ["main", "master"],
): boolean => deliberateRefCount === 0 && baseNames.includes(sessionBranch)

/** Sidebar pin: member identity survives lead changes. PR pins carry
 * `{repo, number}` (kind `pr` implied); issue/run-only groups pin their lead
 * member (`kind` explicit, since `#42` alone is ambiguous); anything else
 * falls back to the chain key for older pins. Empty pin = unpinned. `owner`
 * is the pinning session: only it may expire the pin, so another session in
 * the same repository can never erase it. */
export interface Pin {
  repo?: RepoRef
  number?: number
  kind?: "pr" | "issue" | "run"
  key?: string
  owner?: string
}

export const pinForChain = (chain: Chain): Pin => {
  const open = chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ?? chain.prs[0]
  if (open) return { repo: open.repo, number: open.number }
  const issue = chain.issues[0]
  if (issue) return { repo: issue.repo, number: issue.number, kind: "issue" }
  const run = chain.runs[0]
  if (run) return { repo: run.repo, number: run.id, kind: "run" }
  return { key: chain.key }
}

export const samePin = (a: Pin, b: Pin): boolean => {
  if (a.number !== undefined && b.number !== undefined && a.repo && b.repo)
    return (
      a.number === b.number &&
      (a.kind ?? "pr") === (b.kind ?? "pr") &&
      repoKey(a.repo) === repoKey(b.repo)
    )
  return a.key !== undefined && a.key === b.key
}

/** Resolve the pinned chain: member identity wins (any state, any kind —
 * an explicit pin bypasses eligibility); chain-key fallback covers pins
 * written before member identity existed. */
export const pinnedChain = (chains: readonly Chain[], pin: Pin): Chain | undefined => {
  if (pin.number !== undefined && pin.repo) {
    const kind = pin.kind ?? "pr"
    return chains.find((chain) => {
      if (kind === "pr") return chain.prs.some((pull) => pull.number === pin.number && repoKey(pull.repo) === repoKey(pin.repo!))
      if (kind === "issue")
        return chain.issues.some((issue) => issue.number === pin.number && repoKey(issue.repo) === repoKey(pin.repo!))
      return chain.runs.some((run) => run.id === pin.number && repoKey(run.repo) === repoKey(pin.repo!))
    })
  }
  if (pin.key !== undefined) return chains.find((chain) => chain.key === pin.key)
  return undefined
}

/** Why a chain earned its display slot: the `pillPick`/`pillPicks` verdict,
 * plus `pinned` for the explicit pin override that leads them. */
export type PillReason = "pinned" | "danger" | "newest" | "runs-only" | "merged"

/** The pill's lead chain, among the eligible pool: the worst-toned PR chain
 * outranks recency (failing checks, conflicts, blocked merges, or a requested
 * review beat a calm newer one); otherwise the most recently updated open/draft PR chain; then
 * attention-bearing run-only chains (a discovered failure); then the newest
 * merged chain as the terminal pill; settled run-bearing chains are the last
 * resort. An issue-only chain never wins — there is nothing to show. */
export const pillPick = (
  chains: readonly Chain[],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): { chain: Chain; reason: PillReason; considered: number } | undefined => {
  const byNewest = (a: { updatedAt: number }, b: { updatedAt: number }): number => b.updatedAt - a.updatedAt
  const prChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "open" || pull.state === "draft")).toSorted(byNewest)
  const danger = prChains.find((chain) => chainTone(chain, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger")
  if (danger) return { chain: danger, reason: "danger", considered: prChains.length }
  if (prChains[0]) return { chain: prChains[0], reason: "newest", considered: prChains.length }
  const attention = chains
    .filter((chain) =>
      chain.prs.length === 0 &&
      latestRuns(chain.runs).some((run) => run.status === "queued" || run.status === "running" || run.status === "failed"),
    )
    .toSorted(byNewest)
  if (attention[0]) return { chain: attention[0], reason: "runs-only", considered: attention.length }
  const mergedChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "merged")).toSorted(byNewest)
  if (mergedChains[0]) return { chain: mergedChains[0], reason: "merged", considered: mergedChains.length }
  const runChains = chains.filter((chain) => chain.runs.length > 0).toSorted(byNewest)
  if (runChains[0]) return { chain: runChains[0], reason: "runs-only", considered: runChains.length }
  return undefined
}

/**
 * Every pill above the composer, in display order: the same priority as
 * `pillPick` (danger open/draft PRs first, then calm open/draft PRs newest-first,
 * then attention-bearing run-only chains, then merged chains, then settled
 * run-bearing chains), but returning the whole list instead of just the lead.
 * `pillPick` is the first element of this list. An issue-only chain never
 * appears — there is nothing to show. Deduplicated by chain key; callers cap
 * the length for display.
 */
export const pillPicks = (
  chains: readonly Chain[],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): { chain: Chain; reason: PillReason }[] => {
  const byNewest = (a: { updatedAt: number }, b: { updatedAt: number }): number => b.updatedAt - a.updatedAt
  const seen = new Set<string>()
  const out: { chain: Chain; reason: PillReason }[] = []
  const push = (chain: Chain, reason: PillReason): void => {
    if (seen.has(chain.key)) return
    seen.add(chain.key)
    out.push({ chain, reason })
  }
  const prChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "open" || pull.state === "draft")).toSorted(byNewest)
  for (const chain of prChains.toSorted((a, b) => {
    const dangerA = chainTone(a, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? 0 : 1
    const dangerB = chainTone(b, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? 0 : 1
    return dangerA - dangerB || b.updatedAt - a.updatedAt
  }))
    push(chain, chainTone(chain, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? "danger" : "newest")
  const attention = chains
    .filter((chain) =>
      chain.prs.length === 0 &&
      latestRuns(chain.runs).some((run) => run.status === "queued" || run.status === "running" || run.status === "failed"),
    )
    .toSorted(byNewest)
  for (const chain of attention) push(chain, "runs-only")
  const mergedChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "merged")).toSorted(byNewest)
  for (const chain of mergedChains) push(chain, "merged")
  const runChains = chains.filter((chain) => chain.runs.length > 0).toSorted(byNewest)
  for (const chain of runChains) push(chain, "runs-only")
  return out
}

/**
 * The pill's display list: the pinned chain first (explicit override, even
 * when ineligible), then `pillPicks` order with the pinned chain deduped,
 * capped for display. Pure so the pinned-slot and dedup rules are testable;
 * the GUI passes `MAX_PILLS` as the cap.
 */
export const pillDisplay = (
  eligible: readonly Chain[],
  pinned: Chain | undefined,
  waitForAllStatusChecks = true,
  max = 5,
  requireApproval = false,
  requireResolvedThreads = false,
): { chain: Chain; reason: PillReason }[] => {
  if (!pinned) return pillPicks(eligible, waitForAllStatusChecks, requireApproval, requireResolvedThreads).slice(0, max)
  const ordered = pillPicks(eligible, waitForAllStatusChecks, requireApproval, requireResolvedThreads).filter((entry) => entry.chain.key !== pinned.key)
  return [{ chain: pinned, reason: "pinned" as const }, ...ordered].slice(0, max)
}

/**
 * The lead PR a capsule or tooltip names for a pick: the worst-toned open PR
 * (failing/conflicted/review-blocked beats calm), else the merged PR for
 * terminal/override picks. Shared by the capsule and the debug footer so the
 * two can never disagree about which PR a chain shows.
 */
export const pillLeadOf = (chain: Chain, reason: PillReason): PullEntity | undefined =>
  chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ??
  (reason === "merged" || reason === "pinned" ? chain.prs.find((pull) => pull.state === "merged") ?? chain.prs[0] : undefined)

/**
 * Sticky session-created memory, keyed by session: merge this session's newly
 * owned PR keys into its set, creating it on first use. Evicts the
 * least-recently-created session's set past `cap` so routine multitasking
 * (A→B→A) keeps every session's PRs without growing without bound. Pure —
 * returns the previous map reference when nothing changed, so memoised
 * consumers never recompute.
 */
export const rememberCreated = (
  previous: ReadonlyMap<string, ReadonlySet<string>>,
  key: string,
  owned: readonly string[],
  cap = 20,
): ReadonlyMap<string, ReadonlySet<string>> => {
  if (owned.length === 0) return previous
  const current = previous.get(key)
  let changed = current === undefined
  const updated = new Set(current ?? [])
  for (const item of owned)
    if (!updated.has(item)) {
      updated.add(item)
      changed = true
    }
  if (!changed) return previous
  const next = new Map(previous)
  next.set(key, updated)
  while (next.size > cap) {
    const victim = [...next.keys()].find((candidate) => candidate !== key)
    if (victim === undefined) break
    next.delete(victim)
  }
  return next
}

/** A pull request Muninn is driving to merge: armed locally by the user, merged
 * by Muninn's refresh cycle — never delegated to the forge's own auto-merge. */
export interface ArmedEntry {
  repo: RepoRef
  number: number
  method: "merge" | "squash" | "rebase"
  /** Distinguishes a newly re-armed user consent from an in-flight old request. */
  armID?: string
}

export const staleHeadRetryEligible = (input: {
  via: "manual" | "when-ready"
  headChanged: boolean
  armed: boolean
  refreshSucceeded: boolean
  inFlight: boolean
  rejectedHeadSha: string
  currentHeadSha?: string
  ready: boolean
}): boolean =>
  input.via === "when-ready" &&
  input.headChanged &&
  input.armed &&
  input.refreshSucceeded &&
  !input.inFlight &&
  input.currentHeadSha !== undefined &&
  input.currentHeadSha !== input.rejectedHeadSha &&
  input.ready

export const sessionAttemptCurrent = (
  attempt: { id: string; directory: string } | undefined,
  current: { id: string; directory: string } | undefined,
): boolean => !!attempt && !!current && attempt.id === current.id && attempt.directory === current.directory

export const targetRefreshConfirmed = (input: {
  refreshSucceeded: boolean
  targetReturned: boolean
  targetUnresolved: boolean
}): boolean => input.refreshSucceeded && input.targetReturned && !input.targetUnresolved

export const staleHeadEvidenceUsable = (input: {
  rejectedHeadSha: string
  candidateHeadSha: string
  confirmedHeadSha?: string
}): boolean =>
  input.confirmedHeadSha !== undefined &&
  input.confirmedHeadSha !== input.rejectedHeadSha &&
  input.candidateHeadSha === input.confirmedHeadSha

/** Armed entries whose chain is mergeable right now. Providers without merge or
 * review state fall back to checks — which must be on record (no evidence, no
 * merge), so a state-less forge without known runs never drives an armed merge. */
export const armedTargets = (
  entries: readonly ArmedEntry[],
  chains: readonly Chain[],
  waitForAllStatusChecks = true,
  requireApproval = false,
  requireResolvedThreads = false,
): { pull: PullEntity; chain: Chain; method: ArmedEntry["method"] }[] => {
  const out: { pull: PullEntity; chain: Chain; method: ArmedEntry["method"] }[] = []
  for (const entry of entries) {
    const chain = chains.find((candidate) =>
      candidate.prs.some(
        (pull) => pull.state === "open" && pull.number === entry.number && repoKey(pull.repo) === repoKey(entry.repo),
      ),
    )
    if (!chain) continue
    const pull = chain.prs.find(
      (candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo),
    )
    if (pull && mergeReady(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads)) out.push({ pull, chain, method: entry.method })
  }
  return out
}

/**
 * Worst-state helper for pill and history tones: failing runs, conflicts,
 * requested changes, and blocked merges are danger; pending and in-flight work
 * are warning; a fully green chain reads as success. With `requireApproval`
 * on, a missing approval keeps an otherwise green chain warning. Open/draft PRs never
 * return undefined (they fall back to warning so pills never render the
 * host default black, which matches no status color); only settled
 * (closed/issue-only/run-settled) chains stay undefined.
 */
export const chainTone = (chain: Chain, waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false): "success" | "warning" | "danger" | undefined => {
  const lead = chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ?? chain.prs[0]
  const relevantRuns = lead
    ? currentRunsForPull(chain, lead)
    : chain.prs.length === 0
      ? latestRuns(chain.runs)
      : []
  if (relevantRuns.some((run) => run.status === "failed")) return "danger"
  if (lead?.mergeState === "conflict" || lead?.reviewState === "changes_requested") return "danger"
  if (lead?.state === "open" && lead.mergeState === "blocked") return "danger"
  // Readiness outranks the in-flight warnings below: `mergeReady` already
  // weighs a queued/running run and a pending forge merge state against a
  // fully green snapshot for this exact head, so when it passes the snapshot
  // has superseded the stale run/pending state. Checking those warnings
  // first kept passing PRs amber (and the pill on its exclamation glyph)
  // while the sidebar glyph and the merge button already read ready.
  if (lead?.state === "open" && mergeReady(chain, lead, waitForAllStatusChecks, requireApproval, requireResolvedThreads)) return "success"
  if (relevantRuns.some((run) => run.status === "running" || run.status === "queued")) return "warning"
  if (lead?.state === "open" && lead.mergeState === "pending") return "warning"
  if (lead?.state === "merged") return "success"
  if (chain.prs.length === 0 && relevantRuns.some((run) => run.status === "succeeded")) return "success"
  // Open/draft work with no evidence yet (unknown merge state, no current
  // runs, unavailable snapshots) is still waiting — amber, never undefined.
  if (lead?.state === "open" || lead?.state === "draft") return "warning"
  return undefined
}

/**
 * Carry same-head PR evidence forward when a fresh hydrate omits it.
 *
 * A provider only sets `unresolvedThreads` after a successful thread read,
 * only marks a review history complete after a successful load, and only
 * reports an available status snapshot after a successful check read — so
 * an omission (threads absent, incomplete reviews with no review read at
 * all, an unavailable snapshot) means "this round could not tell", not
 * "the evidence regressed". Without this, one throttled round erases a
 * known thread count / review verdict / green snapshot collected seconds
 * earlier and every fail-closed gate flips the pill back to amber until
 * the next successful read. Authorization never rides on the preserved
 * values: armed merges re-read fresh evidence server-side and manual
 * merges recheck before submitting.
 *
 * Same head only, and only forward: a fresh successful read (including a
 * new thread count, a partial review history that found a verdict, or an
 * available snapshot) always wins over the carried one.
 */
const samePrHead = (previous: PullEntity, next: PullEntity): boolean =>
  repoKey(previous.repo) === repoKey(next.repo) && previous.number === next.number &&
  previous.headSha === next.headSha && next.state === "open"

/** Which evidence fields the fresh read omitted but the previous read knew. */
const carriedEvidenceFields = (previous: PullEntity, next: PullEntity) => ({
  threads: next.unresolvedThreads === undefined && previous.unresolvedThreads !== undefined,
  reviews:
    next.reviewsIncomplete === true && previous.reviewsIncomplete !== true &&
    (next.reviewState === null || next.reviewState === undefined),
  checks: next.statusChecks?.state === "unavailable" && previous.statusChecks?.state === "available",
})

/** Whether preserving would carry any field forward — the durable cache must
 * not renew a carried entry’s age on every failed read, or evidence that was
 * known once would outlive its retention window indefinitely. */
export const evidenceWasCarried = (previous: PullEntity | undefined, next: PullEntity): boolean => {
  if (!previous || !samePrHead(previous, next)) return false
  const carried = carriedEvidenceFields(previous, next)
  return carried.threads || carried.reviews || carried.checks
}

export const preservePrEvidence = (previous: PullEntity | undefined, next: PullEntity): PullEntity => {
  if (!previous || !samePrHead(previous, next)) return next
  const carried = carriedEvidenceFields(previous, next)
  if (!carried.threads && !carried.reviews && !carried.checks) return next
  const preserved: PullEntity = {
    ...next,
    ...(carried.threads ? { unresolvedThreads: previous.unresolvedThreads } : {}),
    ...(carried.checks ? { statusChecks: previous.statusChecks } : {}),
  }
  if (!carried.reviews) return preserved
  delete preserved.reviewsIncomplete
  return { ...preserved, reviewState: previous.reviewState ?? null }
}

/** The RPC transport encodes responses as strict JSON: a property whose value
 * is `undefined` (zod's optional leaves the key present) fails the whole
 * response with "Expected JSON value". Deep-remove those properties at the
 * boundary. Null, 0, "" and false are JSON — they stay. */
export const jsonReady = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map((item) => jsonReady(item)) as unknown as T
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = jsonReady(item)
    return out as T
  }
  return value
}
