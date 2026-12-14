type CleanupChecks = {
  enabled: boolean
  merged: boolean
  sameRepo: boolean
  managedWorktree: boolean
  branchMatches: boolean
  headMatches: boolean
  clean: boolean
}

export const cleanupSessionMatches = (origin: string, current: string | undefined): boolean => origin === current
export const sessionMoveConfirmed = (actualDirectory: string | undefined, targetDirectory: string): boolean => actualDirectory === targetDirectory

export const containsPath = (parent: string, child: string): boolean => {
  const normalized = parent.replace(/[\\/]+$/, "")
  const prefix = normalized ? `${normalized}/` : "/"
  return child === normalized || child.startsWith(prefix) || (normalized !== "" && child.startsWith(`${normalized}\\`))
}

export const worktreeOccupancyDecision = (
  sessions: readonly {
    id: string
    directory: string
    parentID?: string
    outcome?: "succeeded" | "failed" | "interrupted"
    time?: { busy?: number; idle?: number; archived?: number }
  }[],
  originSessionID: string,
  directory: string,
  originMoved: boolean,
): { safe: boolean; message?: string; otherSessionIDs?: string[] } => {
  const occupants = sessions.filter((session) => {
    if (!containsPath(directory, session.directory)) return false
    // Archived sessions remain in session.list, but archiving does not
    // stop execution: an archived non-origin session counts as an
    // occupant only while it is not observed idle (busy or unconfirmed
    // timing stays protective); an archived idle one is closed history
    // and must not block cleanup forever.
    const archivedIdle =
      session.id !== originSessionID &&
      session.time?.archived !== undefined &&
      session.time.idle !== undefined &&
      (session.time.busy === undefined || session.time.busy <= session.time.idle)
    if (archivedIdle) return false
    // Completed agent children remain in session.list after their work is done.
    const finishedChild =
      session.id !== originSessionID &&
      session.parentID !== undefined &&
      session.outcome !== undefined &&
      session.time?.busy !== undefined &&
      session.time.idle !== undefined &&
      session.time.busy <= session.time.idle
    return !finishedChild
  })
  // Sorted IDs of the non-origin occupants behind a refusal, so the cited
  // session can be found and archived/closed. Absent on the missing-origin
  // refusal below, which is a different failure than blockers.
  const otherSessionIDs = occupants.filter((session) => session.id !== originSessionID).map((session) => session.id).sort()
  if (originMoved) {
    // The caller confirms the move through session.get; session.list can lag behind it.
    if (occupants.every((session) => session.id === originSessionID)) return { safe: true }
    return { safe: false, message: "another session still uses the old worktree; left it intact", otherSessionIDs }
  }
  if (occupants.length === 1 && occupants[0]!.id === originSessionID && occupants[0]!.time?.archived === undefined) return { safe: true }
  if (otherSessionIDs.length)
    return { safe: false, message: "another session uses the worktree; left it intact", otherSessionIDs }
  // No blockers, but the origin is absent or only present as an archived
  // listing — stale evidence, not a live sole occupant.
  return { safe: false, message: "origin session is not confirmed as the sole worktree user; left it intact" }
}



/** Backoff before the automatic cleanup loop retries a cleanup whose last
 * outcome was a retryable pre-mutation block (busy origin, dirty canonical
 * checkout, transient lookup failure). Poll cadence alone would otherwise
 * re-run the flow — and its toasts/records — on every fast poll. */
export const AUTO_CLEANUP_RETRY_MS = 5 * 60_000

export const autoCleanupRetryDue = (retryAt: number | undefined, now: number): boolean =>
  retryAt === undefined || retryAt <= now

interface CleanupLedgerEntry {
  at: number
  repo: { host: string; owner: string; repo: string }
  number: number
  kind: string
  detail?: string
}

/** The latest cleanup outcome for a PR across the cleanup kinds, by `at`;
 * on a tie the first entry in ledger order wins (entries are prepended,
 * newest first). Repo comparison is exact, matching `repoKey` — shared by
 * the recording dedupe and the tooltip so they can never disagree about
 * which outcome is current. */
export const latestCleanupOutcome = (
  entries: readonly CleanupLedgerEntry[],
  repo: { host: string; owner: string; repo: string },
  number: number,
): CleanupLedgerEntry | undefined => {
  let latest: CleanupLedgerEntry | undefined
  for (const entry of entries) {
    if (entry.number !== number) continue
    if (entry.kind !== "branch-deleted" && entry.kind !== "branch-delete-failed" && entry.kind !== "cleanup-failed") continue
    if (entry.repo.host !== repo.host || entry.repo.owner !== repo.owner || entry.repo.repo !== repo.repo) continue
    if (!latest || entry.at > latest.at) latest = entry
  }
  return latest
}

/** Recency bound for resuming a pending cleanup from cache evidence
 * alone (see shouldResumePendingCleanup): a merged row hydrated within
 * this window before an upgrade/reload is recent landing evidence; older
 * rows are historical. */
export const PENDING_RESUME_WINDOW_MS = 24 * 60 * 60_000

/** Whether a merged PR that currently has NO pending-cleanup record
 * should gain one (prompt-only; no record ever pre-authorizes deletion) because its
 * landing is already evidenced: the merge is recent and owned by this
 * checkout, no live arm remains for it, and either a landed tombstone
 * exists (an arm merged it — possibly confirmed under a previous plugin
 * version that wrote no record) or the pre-sync GUI arm projection held
 * it with a cache stamp inside the resume window (arm confirmed, merge
 * landed, and the app reloaded before any poll could observe the
 * transition). Unrelated historical merges — old cache stamps, no
 * tombstone, no prior arm — never resume. */
export const shouldResumePendingCleanup = (args: {
  priorArmed: boolean
  /** False only when an authoritative arms read PROVED no live arm exists;
   * undefined (read failed) never resumes on this evidence alone. */
  serverArmPresent: boolean | undefined
  landedPresent: boolean
  pullMerged: boolean
  liveMatch: boolean
  cacheStamp: number | undefined
  now: number
}): boolean =>
  args.pullMerged && args.liveMatch && args.serverArmPresent === false &&
  (args.landedPresent ||
    (args.priorArmed && args.cacheStamp !== undefined && args.cacheStamp >= args.now - PENDING_RESUME_WINDOW_MS))

/** Identity map for staged deletion: the collected plan nodes PLUS the
 * staging-created parent directories (e.g. `src/` for a confirmed
 * `src/scratch.txt`), keyed by staged absolute path. Without the parents,
 * the per-node ancestor walk finds no identity for a staging-created
 * parent and wrongly stops deletion of nested paths. */
export const buildStagedIdentityMap = (
  plan: readonly { target: string; dev: number; ino: number }[],
  stagingParents: readonly { target: string; dev: number; ino: number }[],
): Map<string, { dev: number; ino: number }> =>
  new Map([...stagingParents, ...plan].map((node) => [node.target, { dev: node.dev, ino: node.ino }]))

/** Pure containment decision for one staged node about to be removed:
 * the node must match its collected identity (dev+inode+type), and every
 * ancestor snapshot (walked from the staging root) must match its
 * expected identity and be a real directory. Any mismatch stops deletion
 * with the remainder held recoverably in staging. */
export const stagedNodeContained = (args: {
  nodeActual: { dev: number; ino: number; directory: boolean }
  nodeExpected: { dev: number; ino: number; directory: boolean } | undefined
  ancestorsActual: readonly { dev: number; ino: number; directory: boolean; symlink: boolean }[]
  ancestorsExpected: readonly ({ dev: number; ino: number } | undefined)[]
}): boolean =>
  args.nodeExpected !== undefined &&
  args.nodeActual.dev === args.nodeExpected.dev &&
  args.nodeActual.ino === args.nodeExpected.ino &&
  args.nodeActual.directory === args.nodeExpected.directory &&
  args.ancestorsActual.length === args.ancestorsExpected.length &&
  args.ancestorsActual.every((ancestor, index) => {
    const expected = args.ancestorsExpected[index]
    return expected !== undefined && !ancestor.symlink && ancestor.directory &&
      ancestor.dev === expected.dev && ancestor.ino === expected.ino
  })

/** The arm field a pending-cleanup write produces for an existing
 * record. Arm-time writes replace it wholesale (a replacement arm must
 * not inherit its predecessor's binding); transition writes (no armID)
 * preserve it; and an UNVERIFIED arm acknowledgement — a delayed reply
 * whose authoritative read did not confirm it as the current arm — is
 * insert-only: it may create a fallback record but must never overwrite
 * a newer binding already stored for the same checkout (out-of-order
 * replies). Leftover deletion is never pre-authorized by a record. */
export const pendingCleanupFields = (
  existing: { armID?: string } | undefined,
  write: { armID?: string; insertOnly?: boolean },
): { armID?: string } => {
  if (!existing) return { armID: write.armID }
  if (write.insertOnly) return { armID: existing.armID }
  if (write.armID !== undefined) return { armID: write.armID }
  return { armID: existing.armID }
}

/** Whether a branch ref resolved as a symbolic ref to another branch:
 * deleting through it would delete the TARGET ref and leave the alias
 * dangling (verified for both update-ref -d and lease-push deletes), so
 * symbolic branch refs are refused before any deletion dispatch. */
export const isSymbolicBranchRef = (symbolicTarget: string | undefined): boolean =>
  symbolicTarget !== undefined && symbolicTarget.trim() !== ""

/** Classification of a `git symbolic-ref -q` probe: exit 0 with a target
 * printed = symbolic; exit 1 (documented -q "not a symbolic ref") =
 * direct; anything else (fatal errors, timeouts, spawn failures, empty
 * output on success) = unknown and must abort fail-closed — treating an
 * inconclusive probe as "not symbolic" would let a symbolic ref reach
 * the deletion dispatch. */
type SymbolicProbeOutcome =
  | { kind: "symbolic"; target: string }
  | { kind: "direct" }
  | { kind: "unknown" }

export const symbolicProbeOutcome = (probe: { stdout?: string; exitCode?: number }): SymbolicProbeOutcome => {
  if (probe.exitCode === 1) return { kind: "direct" }
  if (probe.exitCode === 0 && isSymbolicBranchRef(probe.stdout)) return { kind: "symbolic", target: (probe.stdout ?? "").trim() }
  return { kind: "unknown" }
}

/** Exit code trusted from a failed execFile probe, or undefined when the
 * failure shape can't prove the child exited on its own: timeout kills
 * set `killed` (and Windows TerminateProcess / a SIGTERM-trapping child
 * exiting 1 produce `code: 1` with `signal: null`), which would otherwise
 * masquerade as git's documented exit 1 ("not a symbolic ref") and let a
 * symbolic ref through. Only a clean, un-signalled numeric exit counts. */
export const symbolicProbeExitCode = (error: unknown): number | undefined => {
  if (!error || typeof error !== "object") return undefined
  const err = error as { code?: unknown; killed?: unknown; signal?: unknown }
  return !err.killed && !err.signal && typeof err.code === "number" ? err.code : undefined
}

/** Argv (after `git`) for the internal lease-push branch deletion: an
 * expected-SHA force-with-lease delete of the branch ref, pushed to the
 * repo itself. `skipHooks` defaults on (including when omitted by an
 * older caller): `--no-verify` keeps pre-push hooks — hook suites, or
 * tooling unresolvable in the desktop server's PATH — from blocking a
 * deletion that publishes no code. Only an explicit `false` (the user's
 * "Skip git hooks on branch deletion" setting off) runs the hooks. */
export const branchDeletePushArgs = (args: { directory: string; branch: string; expectedHeadSha: string; skipHooks?: boolean }): string[] => [
  "-C", args.directory, "push",
  ...(args.skipHooks === false ? [] : ["--no-verify"]),
  `--force-with-lease=refs/heads/${args.branch}:${args.expectedHeadSha}`,
  args.directory,
  `:refs/heads/${args.branch}`,
]

/** Whether the latest cleanup outcome for this PR already is this exact
 * outcome, so a retryable block re-polled every cycle records (and toasts)
 * once instead of flooding the bounded activity history — while a blocker
 * that changed and later recurs is recorded again instead of leaving the
 * tooltip stuck on the intervening outcome. */
export const cleanupOutcomeRecorded = (
  entries: readonly CleanupLedgerEntry[],
  repo: { host: string; owner: string; repo: string },
  number: number,
  kind: string,
  detail: string,
): boolean => {
  const latest = latestCleanupOutcome(entries, repo, number)
  return latest?.kind === kind && latest?.detail === detail
}

/** Bound on automatic resume-only rechecks of a still-pending manual merge
 * whose server poll budget expired: each recheck polls server-side again
 * (~110s), so 20 waits cover ~37 minutes of forge-side merging (stacks)
 * without pinning a window session forever. Past the bound (or after the
 * user switches sessions) checking stops and the stored pending attempt
 * stays resumable by hand. */
export const MAX_AUTO_RESUME_WAITS = 20

export const shouldAutoResumeMerge = (checks: { sessionCurrent: boolean; waitsUsed: number }): boolean =>
  checks.sessionCurrent && checks.waitsUsed < MAX_AUTO_RESUME_WAITS

export const baseCheckoutDecision = (checks: { differentTree: boolean; onBaseBranch: boolean | undefined; clean: boolean; cleanMessage?: string }): { move: boolean; retryable?: boolean; message?: string } => {
  if (!checks.differentTree) return { move: false, message: "worktree is the canonical checkout; left it intact" }
  if (checks.onBaseBranch === undefined) return { move: false, retryable: true, message: "canonical checkout branch could not be verified; worktree left intact" }
  if (!checks.onBaseBranch) return { move: false, message: "canonical checkout is not on the PR base branch; worktree left intact" }
  if (!checks.clean) return { move: false, message: checks.cleanMessage ?? "canonical checkout has changes; worktree left intact" }
  return { move: true }
}

/** Git status flag for cleanliness checks. Canonical gates use tracked-only
 * so untracked plan files, `.opencode/`, and nested `.worktrees/` do not veto
 * a safe `switch`/`ff-only`; the doomed worktree keeps the strict check so no
 * untracked work is lost on removal. */
export const untrackedFilesArg = (trackedOnly?: boolean): "--untracked-files=no" | "--untracked-files=all" =>
  trackedOnly ? "--untracked-files=no" : "--untracked-files=all"

/** Porcelain is clean when it has no rows. Callers treat command failure as
 * dirty (fail-closed); this helper only classifies captured output. */
export const isCleanStatus = (output: string): boolean => !output.trim()

/** Fail-closed mapping for the canonical clean RPC: a missing/failed check
 * never counts as clean. */
export const cleanFromCheck = (check: { clean: boolean } | undefined): boolean => check?.clean === true

export const fastForwardDecision = (checks: {
  enabled: boolean
  merged: boolean
  onBaseBranch: boolean
  clean: boolean
  localOnly: number
  remoteOnly: number
}): { advance: boolean; message?: string } => {
  if (!checks.enabled) return { advance: false, message: "fast-forward is disabled" }
  if (!checks.merged) return { advance: false, message: "PR was not merged; local base left unchanged" }
  if (!checks.onBaseBranch) return { advance: false, message: "local checkout is not on the base branch" }
  if (!checks.clean) return { advance: false, message: "local base checkout has changes" }
  if (checks.localOnly > 0) return { advance: false, message: "local base has commits not present on the forge; left it unchanged" }
  if (checks.remoteOnly === 0) return { advance: false, message: "local base is already up to date" }
  return { advance: true }
}

export const shouldFastForwardBase = (enabled: boolean, merged: boolean): boolean => enabled && merged

/** Case-insensitive repo equality for remote matching (hosts, owners, and names). */
export const isSameRepo = (
  a: { host: string; owner: string; repo: string },
  b: { host: string; owner: string; repo: string },
): boolean =>
  a.host.toLowerCase() === b.host.toLowerCase() &&
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase()

/** First remote whose parsed URL directly matches the expected repo. Pure: no network. */
export const selectDirectRemote = (
  candidates: readonly { name: string; remote: { host: string; owner: string; repo: string } | undefined }[],
  expected: { host: string; owner: string; repo: string },
): string | undefined =>
  candidates.find((candidate) => candidate.remote !== undefined && isSameRepo(candidate.remote, expected))?.name

/** First same-host remote whose canonical repo matches the expected repo (renames).
 * Pure: canonical answers are supplied by the caller; failures (undefined) never match
 * and never block later candidates. */
export const selectCanonicalRemote = (
  candidates: readonly { name: string; remote: { host: string; owner: string; repo: string } | undefined }[],
  expected: { host: string; owner: string; repo: string },
  canonicalByName: ReadonlyMap<string, { host: string; owner: string; repo: string } | undefined>,
): string | undefined => {
  for (const candidate of candidates) {
    if (candidate.remote === undefined) continue
    if (candidate.remote.host.toLowerCase() !== expected.host.toLowerCase()) continue
    if (isSameRepo(candidate.remote, expected)) continue
    const canonical = canonicalByName.get(candidate.name)
    if (canonical !== undefined && isSameRepo(canonical, expected)) return candidate.name
  }
  return undefined
}

/** Typed outcome of a base fast-forward, returned by the server instead of
 * forcing callers to parse toast text: the base moved, was already current,
 * was refused on evidence, hit a transient failure worth retrying at the
 * verified base directory, or could not be determined. */
export type FastForwardOutcome = "fast-forwarded" | "already-current" | "retryable" | "refused" | "unknown"

export interface FastForwardResult {
  fastForwarded: boolean
  outcome: FastForwardOutcome
  message?: string
  /** The RPC reply was lost in transport: the mutation may already have
   * run server-side. Callers must treat this as unconfirmed (marker
   * retained), never as a retryable refusal. */
  transport?: boolean
}

/** Outcome of a fast-forward reply that predates the typed server outcome. */
/** Typed outcome of a refused (non-advancing) base comparison: only a
 * fully synced base (no local-only AND no remote-only commits) is
 * already-current; local-only commits ahead of the forge are refused. */
export const refusedFastForwardOutcome = (localOnly: number, remoteOnly: number): "already-current" | "refused" =>
  localOnly === 0 && remoteOnly === 0 ? "already-current" : "refused"

export const fastForwardOutcomeOf = (reply: { fastForwarded: boolean; outcome?: FastForwardOutcome; message?: string }): FastForwardOutcome => {
  if (reply.outcome !== undefined) return reply.outcome
  if (reply.fastForwarded) return "fast-forwarded"
  return reply.message === "local base is already up to date" ? "already-current" : "unknown"
}

export const safeFastForward = (operation: Promise<{ fastForwarded: boolean; outcome?: FastForwardOutcome; message?: string }>): Promise<FastForwardResult> =>
  operation
    .then((result) => ({ fastForwarded: result.fastForwarded, outcome: fastForwardOutcomeOf(result), ...(result.message !== undefined ? { message: result.message } : {}) }))
    .catch((error: unknown) => ({
      fastForwarded: false,
      // Transport loss is NOT a retryable refusal: the merge may already
      // have landed server-side. Surface it as unknown + transport so the
      // runner keeps the dispatched marker instead of redispatching.
      outcome: "unknown" as const,
      transport: true,
      message: `local fast-forward failed: ${error instanceof Error ? error.message : String(error)}`,
    }))

/** Where a session directory lives: a linked OpenCode worktree, a project
 * canonical checkout, or outside managed checkouts. Pure routing input for
 * post-merge cleanup: worktrees are removed, canonicals switch branches. */
export type CheckoutKind = "worktree" | "canonical" | "unmanaged"

/** Strip exactly one trailing line terminator from git command output.
 * Paths are compared byte-exact afterwards: a worktree directory may itself
 * end in whitespace — including a literal carriage return — which a blanket
 * trim (or CRLF stripping: git emits LF only) would silently retarget checks
 * and removal to a sibling tree. */
export const gitOutputLine = (output: string): string =>
  output.endsWith("\n") ? output.slice(0, -1) : output

/** Worktree roots from `git worktree list --porcelain -z`: NUL-terminated
 * records, no quoting or escaping, so paths keep their exact bytes. */
export const parseWorktreeList = (output: string): string[] =>
  output.split("\0").filter((part) => part.startsWith("worktree ")).map((part) => part.slice("worktree ".length))

/** Git-identity worktree kind for a checkout directory: "main" when its
 * git-dir IS the shared common dir (the main working tree), "linked" when
 * it has a per-worktree git dir under the shared store, "unavailable" when
 * either read failed. Authoritative over host project/tree listings, which
 * can carry stale sibling registrations claiming the main worktree as a
 * tree (every worktree listing includes it). */
export type GitWorktreeKind = "main" | "linked" | "unavailable"

export const worktreeKindOf = (gitDir: string, commonDir: string): GitWorktreeKind =>
  !gitDir || !commonDir ? "unavailable" : gitDir === commonDir ? "main" : "linked"

/** Route decision for unattended cleanup, where a misread can strand a
 * valid cleanup as structurally terminal. A worktree match counts only
 * when the origin and a registered tree resolve to the same physical path
 * (raw-spelling fallback on unresolved paths can fabricate a match or hide
 * a higher-priority registration); that verified match is conclusive even
 * when another project's list failed, since registered-tree claims outrank
 * canonical ones. Any other degraded read, or any unresolved path that
 * could change the route, is "unavailable" so the caller retries. */
export const classifiedCheckoutKind = (args: {
  projects: readonly { canonical: string; trees: readonly string[] }[]
  degraded: boolean
  directory: string
  resolved: ReadonlyMap<string, string | null>
  /** Git-identity kind of the directory (see worktreeKindOf). When given
   * it is authoritative over host listings: a verified main worktree is
   * canonical even when a sibling project's tree list claims it, a
   * verified linked worktree is never canonical just because its host
   * project calls it canonical, and a failed Git read stays unavailable
   * instead of falling back to listing order. */
  gitKind?: GitWorktreeKind
}): CheckoutKind | "unavailable" => {
  if (args.gitKind === "main") return "canonical"
  if (args.gitKind === "linked") return "worktree"
  if (args.gitKind === "unavailable") return "unavailable"
  const resolvedPath = (path: string): string | null => args.resolved.get(path) ?? null
  const directoryPhysical = resolvedPath(args.directory)
  // A tree claim counts only when the tree is NOT that project's own
  // canonical checkout (worktree listings include the main worktree):
  // a canonical dir listed among its own project's trees must not
  // misroute canonical cleanup into the linked-worktree flow.
  // The claiming project must have a RESOLVED canonical distinct from the
  // directory: an unresolved canonical (null) must not satisfy
  // `!== directoryPhysical` and fabricate a verified tree claim — that
  // case falls through to the unresolved-path "unavailable" guard below.
  const verifiedTree =
    directoryPhysical !== null &&
    args.projects.some((project) => {
      const canonicalPhysical = resolvedPath(project.canonical)
      return canonicalPhysical !== null && canonicalPhysical !== directoryPhysical &&
        project.trees.some((tree) => resolvedPath(tree) === directoryPhysical)
    })
  if (verifiedTree) return "worktree"
  if (args.degraded) return "unavailable"
  if (
    directoryPhysical === null ||
    args.projects.some((project) => resolvedPath(project.canonical) === null || project.trees.some((tree) => resolvedPath(tree) === null))
  )
    return "unavailable"
  const physical = (path: string): string => resolvedPath(path) ?? path
  return locateCheckout(
    args.projects.map((project) => ({ canonical: physical(project.canonical), trees: project.trees.map(physical) })),
    physical(args.directory),
  )
}

export const locateCheckout = (
  projects: readonly { canonical: string; trees: readonly string[] }[],
  directory: string,
  gitKind?: GitWorktreeKind,
): CheckoutKind => {
  // Git identity outranks listings (see classifiedCheckoutKind); an
  // unavailable read keeps the listing route here because manual callers
  // have no retry-unavailable state — their flows fail closed on their
  // own gates. The automatic path uses classifiedCheckoutKind instead.
  if (gitKind === "main") return "canonical"
  if (gitKind === "linked") return "worktree"
  // Registered-tree claims beat canonical claims across projects (the
  // same precedence as locateCleanupProject): a directory claimed as one
  // project's tree and another's canonical decides as worktree. But a
  // project listing its OWN canonical checkout among its trees (worktree
  // listings include the main worktree) is not a tree claim — the
  // same-project canonical claim wins there.
  if (projects.some((project) => project.canonical !== directory && project.trees.includes(directory))) return "worktree"
  if (projects.some((project) => project.canonical === directory)) return "canonical"
  return "unmanaged"
}

/** The project a post-merge cleanup directory belongs to: the listed project
 * whose registered trees contain it, else the listed project whose canonical
 * it is, else the session's own project (matched against the listed
 * canonicals) for a manually created git worktree the host never registered.
 * `trees: undefined` means that project's registration list could not be
 * read: unknown is never treated as empty, so the session-project fallback
 * (raw git removal) is refused with `unknownRegistration` until a successful
 * list proves the tree unregistered. Callers re-verify git linkage
 * (branch/head/clean locally, shared git-common-dir server-side) before
 * anything is removed. */
export const locateCleanupProject = (
  projects: readonly { id: string; canonical: string; trees: readonly string[] | undefined }[],
  directory: string,
  sessionCanonical: string | undefined,
  gitKind?: GitWorktreeKind,
): { id: string; canonical: string; registered: boolean } | { unknownRegistration: true } | undefined => {
  // Git identity first (see classifiedCheckoutKind): a verified main
  // worktree is its own project's canonical checkout — a sibling project's
  // tree claim on it (every worktree listing includes the main worktree)
  // must not select that sibling as the base. A verified linked worktree
  // keeps the registered-owner selection below; a failed Git read is
  // unknown registration, never a guessed base.
  if (gitKind === "main") {
    const canonicalOwner = projects.find((project) => project.canonical === directory)
    return canonicalOwner ? { id: canonicalOwner.id, canonical: canonicalOwner.canonical, registered: false } : undefined
  }
  if (gitKind === "unavailable") return { unknownRegistration: true }
  // Same-project canonical-in-trees exclusion as locateCheckout: a project
  // listing its own canonical checkout among its trees must not claim it
  // as a registered tree of itself.
  const registered = projects.find((project) => project.canonical !== directory && project.trees?.includes(directory))
  if (registered) return { id: registered.id, canonical: registered.canonical, registered: true }
  const canonicalOwner = projects.find((project) => project.canonical === directory)
  if (canonicalOwner) return { id: canonicalOwner.id, canonical: canonicalOwner.canonical, registered: false }
  if (projects.some((project) => project.trees === undefined)) return { unknownRegistration: true }
  const own = sessionCanonical ? projects.find((project) => project.canonical === sessionCanonical) : undefined
  return own ? { id: own.id, canonical: own.canonical, registered: false } : undefined
}

/** Pure safety gate shared with tests; no failed merge can reach destructive cleanup. */
export const cleanupDecision = (checks: CleanupChecks): { remove: boolean; message?: string } => {
  if (!checks.enabled) return { remove: false, message: "local cleanup is disabled" }
  if (!checks.merged) return { remove: false, message: "PR was not merged; local worktree left intact" }
  if (!checks.sameRepo) return { remove: false, message: "PR belongs to another repository; local worktree left intact" }
  if (!checks.managedWorktree) return { remove: false, message: "session is not in a registered OpenCode worktree; left it intact" }
  if (!checks.branchMatches) return { remove: false, message: "local worktree is not on the PR branch; left it intact" }
  if (!checks.headMatches) return { remove: false, message: "local branch differs from the merged PR head; left it intact" }
  if (!checks.clean) return { remove: false, message: "local worktree has changes; left it intact" }
  return { remove: true }
}

/** A merged PR considered for the post-merge cleanup action. */
interface CleanupActionPull {
  state: string
  headBranch: string
  headSha: string
  repo: { host: string; owner: string; repo: string }
}

/** The session/candidate state a cleanup offer is evaluated against. */
interface CleanupActionSession {
  repo?: { host: string; owner: string; repo: string } | null
  branch?: string
  headSha?: string | null
}

/**
 * Whether the post-merge cleanup action may be offered for a pull request:
 * merged, owned by this session (same repo and live branch or head), and no
 * cleanup already in flight for it. Cheap preconditions only — the cleanup
 * flows themselves re-verify the checkout, occupancy, and head identity
 * after confirmation and fail closed.
 */
export const cleanupActionAvailable = (args: {
  pull: CleanupActionPull
  session?: CleanupActionSession
  inFlight: boolean
}): { available: boolean; reason?: string } => {
  if (args.pull.state !== "merged") return { available: false, reason: "only merged pull requests can be cleaned up" }
  if (args.inFlight) return { available: false, reason: "cleanup already in progress" }
  const sessionRepo = args.session?.repo
  if (!sessionRepo || !isSameRepo(sessionRepo, args.pull.repo))
    return { available: false, reason: "pull request belongs to another repository" }
  const branchMatches =
    args.session?.branch !== undefined && args.session.branch !== "" && args.session.branch === args.pull.headBranch
  const headMatches =
    args.session?.headSha !== undefined && args.session.headSha !== null && args.session.headSha === args.pull.headSha
  // Both must hold: a SHA match on another branch (or an unknown head) is not
  // enough to offer a destructive action — the flows would reject it anyway.
  if (!branchMatches || !headMatches)
    return { available: false, reason: "checkout is not on the pull request branch at the merged head" }
  return { available: true }
}

/** Identity captured when the user confirms cleanup, rechecked before acting. */
interface CleanupActionConfirmation {
  sessionID: string
  directory: string
  /** Physical checkout the consent was bound to — an alias can resolve elsewhere. */
  physical: string
  repo: { host: string; owner: string; repo: string }
}

/**
 * Freshness of a confirmed cleanup: the session, directory, physical
 * checkout, and repository must still match. Branch and head are
 * deliberately excluded: only the final git gate can verify them, and the
 * refresh-owned values it would compare against can be transiently cleared.
 * Any drift in identity — or an unverifiable current state — fails closed.
 */
export const cleanupActionFresh = (args: {
  confirmed: CleanupActionConfirmation
  current: {
    sessionID?: string
    directory?: string
    physical?: string | null
    repo?: { host: string; owner: string; repo: string } | null
  }
}): { fresh: boolean; message?: string } => {
  if (args.current.sessionID !== args.confirmed.sessionID)
    return { fresh: false, message: "active session changed; local checkout left intact" }
  if (args.current.directory !== args.confirmed.directory)
    return { fresh: false, message: "session moved directories; local checkout left intact" }
  if (args.current.physical !== args.confirmed.physical)
    return { fresh: false, message: "local checkout identity changed; left it intact" }
  if (!args.current.repo || !isSameRepo(args.current.repo, args.confirmed.repo))
    return { fresh: false, message: "session repository changed; local checkout left intact" }
  return { fresh: true }
}

/** One topmost untracked/ignored path still present in a worktree. `files`
 * counts the expanded files under a directory entry (already 1 for files).
 * `embeddedRepo` marks a directory carrying its own `.git`: recursive
 * deletion would erase that repository's history, which the outer index
 * cannot see or protect, so such paths are refused rather than offered. */
export interface LeftoverEntry {
  path: string
  kind: "untracked" | "ignored"
  files: number
  embeddedRepo?: boolean
  /** Server hash over the entry's sorted descendant paths. Replacing one
   * child with another under a confirmed directory changes the manifest even
   * when the file count does not, binding consent to the exact deletion
   * scope. */
  manifest?: string
}

/** Most topmost paths a confirmation may consume. Beyond this the dialog
 * cannot honestly describe the deletion scope, so cleanup refuses and names
 * the count instead of asking. */
export const MAX_CONFIRMABLE_LEFTOVER_PATHS = 50

/** Parse `git status --porcelain=v1 -z` rows into leftover paths. Only the
 * untracked (`??`) and ignored (`!!`) rows are leftovers; tracked changes are
 * a different safety gate and are never offered for deletion here. Rename /
 * copy rows carry a second NUL-separated path field, which is consumed and
 * never mistaken for a status row of its own. */
export const parseLeftoverStatus = (output: string): { path: string; kind: LeftoverEntry["kind"] }[] => {
  const entries: { path: string; kind: LeftoverEntry["kind"] }[] = []
  let skipNext = false
  for (const record of output.split("\0").filter(Boolean)) {
    if (skipNext) {
      skipNext = false
      continue
    }
    const code = record.slice(0, 2)
    if (code.includes("R") || code.includes("C")) skipNext = true
    const path = record.slice(3)
    if (!path) continue
    if (code === "??") entries.push({ path, kind: "untracked" })
    else if (code === "!!") entries.push({ path, kind: "ignored" })
  }
  return entries
}

/** Drop entries nested under an earlier entry: deleting the parent path
 * already deletes everything below it, and the confirmation should name each
 * topmost path once. A kept entry nests a later one iff it equals one of the
 * later entry's segment prefixes, so a set of kept paths decides each entry
 * in time proportional to its depth. */
export const collapseLeftoverEntries = (entries: readonly LeftoverEntry[]): LeftoverEntry[] => {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path))
  const kept: LeftoverEntry[] = []
  const keptPaths = new Set<string>()
  for (const entry of sorted) {
    const normalized = entry.path.replace(/\/+$/, "")
    const segments = normalized.split("/")
    const nested = segments.some((_, index) => keptPaths.has(segments.slice(0, index + 1).join("/")))
    if (nested) continue
    kept.push(entry)
    keptPaths.add(normalized)
  }
  return kept
}

/** Whether a leftover path is safe to hand to the deletion RPC: relative, no
 * traversal, and never the `.git` store itself. */
export const isSafeLeftoverPath = (path: string): boolean => {
  if (!path || path.includes("\0") || path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path)) return false
  const segments = path.split("/").filter(Boolean)
  return segments.length > 0 && segments[0] !== ".git" && segments.every((segment) => segment !== ".." && segment !== ".")
}


/** Canonical encoding of an exact filesystem plan (each node's root-relative
 * path and directory flag), hashed by the server into the entry manifest.
 * Paths are length-prefixed by UTF-8 byte count, so filenames containing
 * newlines or separator-like text cannot make two different plans encode
 * identically. The manifest is derived from the plan that will actually be
 * executed — never from a separate Git listing — so anything added after
 * validation is outside the confirmed scope by construction. */
export const leftoverManifestEncoding = (nodes: readonly { path: string; directory: boolean }[]): string => {
  const sorted = [...nodes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return sorted.map((node) => `${node.directory ? "d" : "f"}:${new TextEncoder().encode(node.path).length}:${node.path}`).join("\n")
}

/** Display path of a staged leftover node: entry paths for directories
 * carry a trailing slash in git status, while confirmed manifests use
 * normalized (no trailing slash) root-relative paths. Rebase a staged
 * node's relative path onto the normalized entry path so the staged
 * manifest hashes identically to the confirmed one (a trailing slash
 * would double it for descendants and never match). */
export const rebasedLeftoverPath = (path: string, relativePath: string): string => {
  const base = path.replace(/\/+$/, "")
  return relativePath ? `${base}/${relativePath}` : base
}

/** The reply shape for deleteLocalLeftovers: optional fields are OMITTED
 * when absent, never present-but-undefined. The RPC transport rejects
 * non-JSON values, and an undefined field on a successful reply
 * previously turned the whole response into a 500 after the files were
 * already deleted (#79 regression, introduced with the unconditional
 * wrapper returns). */
export const deleteLeftoversReply = (result: { disposed: boolean; remaining?: string; deletedPaths?: readonly string[]; message?: string }): { deleted: boolean; remaining?: string; deletedPaths?: string[]; message?: string } => ({
  deleted: result.disposed,
  ...(result.remaining !== undefined ? { remaining: result.remaining } : {}),
  ...(result.deletedPaths !== undefined ? { deletedPaths: [...result.deletedPaths] } : {}),
  ...(result.message !== undefined ? { message: result.message } : {}),
})

/** The RPC transport encodes responses as strict JSON: a property whose value
 * is `undefined` (zod's optional leaves the key present) fails the whole
 * response with "Expected JSON value" — after side effects may already have
 * run. Deep-remove those properties at the one server boundary: plain objects
 * omit any own key whose value is `undefined` (null, false, 0, and "" are JSON
 * and stay), and arrays strip `undefined` elements and sparse holes so typed
 * arrays such as `string[]` never receive `null` values in their place. */
export const jsonReady = <T>(value: T): T => {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined).map((item) => jsonReady(item)) as unknown as T
  if (value !== null && typeof value === "object") {
    // Object.fromEntries defines own properties (CreateDataPropertyOnObject),
    // so a legitimate `__proto__` key survives as data instead of being
    // swallowed by the prototype setter the way plain assignment drops it.
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, jsonReady(item)])) as T
  }
  return value
}

/** Wraps every RPC handler at the single registration boundary so no handler
 * can ever return own `undefined` object keys or `undefined` array elements,
 * at any depth (including nested shapes such as `judge.verdicts`). Handler
 * signatures are preserved exactly; only the resolved reply is sanitized. */
type RpcHandlerMap = Record<string, (input: never) => Promise<unknown>>
export const wrapRpcMethods = <M extends RpcHandlerMap>(methods: M): M =>
  Object.fromEntries(
    Object.entries(methods).map(([name, handler]) => [
      name,
      async (input: never): Promise<unknown> => jsonReady(await handler(input)),
    ]),
  ) as unknown as M

/** One node of a held-tree purge plan, with its captured identity. */
export interface HeldPlanNode { target: string; directory: boolean; dev: number; ino: number }

/** Whether a freshly collected held tree is exactly the captured purge
 * plan: same paths, device/inode identities, and node types. Any late
 * addition, removal, or replacement makes it false, and the caller must
 * preserve the whole held tree (reporting it held) instead of deleting
 * paths that never passed verification. Order-insensitive. */
export const heldPlanMatches = (plan: readonly HeldPlanNode[], current: readonly HeldPlanNode[]): boolean => {
  if (plan.length !== current.length) return false
  const byTarget = new Map(current.map((node) => [node.target, node]))
  return plan.every((node) => {
    const other = byTarget.get(node.target)
    return other?.dev === node.dev && other?.ino === node.ino && other?.directory === node.directory
  })
}

/** Exact equality of two leftover listings (path, kind, expanded file count,
 * embedded-repo flag). Consent binds to the confirmed contents: a directory
 * that gained or lost files, or gained an embedded repository, while the
 * dialog was open is a different deletion scope and must not proceed. */
export const leftoverEntriesEqual = (a: readonly LeftoverEntry[], b: readonly LeftoverEntry[]): boolean => {
  if (a.length !== b.length) return false
  const byPath = new Map(a.map((entry) => [entry.path, entry]))
  return b.every((entry) => {
    const other = byPath.get(entry.path)
    return other?.kind === entry.kind && other.files === entry.files && (other.embeddedRepo ?? false) === (entry.embeddedRepo ?? false) && (other.manifest ?? "") === (entry.manifest ?? "")
  })
}

/** Compact, deterministic rendering of leftover paths for dialogs and toasts.
 * Directories keep their trailing slash and carry their expanded file count;
 * long lists are truncated with a remainder count so a huge build tree does
 * not flood the confirmation. */
export const formatLeftoverEntries = (entries: readonly LeftoverEntry[], limit = 12): string => {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path))
  const shown = sorted.slice(0, Math.max(0, limit)).map((entry) =>
    `${entry.path} (${entry.kind}${entry.files > 1 ? `, ${entry.files} files` : ""}${entry.embeddedRepo ? ", embedded repository" : ""})`)
  const remaining = sorted.length - shown.length
  return remaining > 0
    ? [...shown, `and ${remaining} more path${remaining === 1 ? "" : "s"}`].join("; ")
    : shown.join("; ")
}

/** Whether asking to delete leftover files is safe with respect to sessions
 * in the tree: every occupant (the origin included, until it has moved out)
 * must be idle or finished. A busy occupant vetoes the prompt entirely —
 * deleting files under an active session is never offered. `otherSessions`
 * flags idle non-origin sessions the confirmation must warn about. */
export const leftoverCleanupOccupancyDecision = (
  sessions: readonly {
    id: string
    directory: string
    parentID?: string
    outcome?: "succeeded" | "failed" | "interrupted"
    time?: { busy?: number; idle?: number; archived?: number }
  }[],
  originSessionID: string,
  directory: string,
  originMoved: boolean,
): { safe: boolean; message?: string; otherSessions: boolean; otherSessionIDs: string[] } => {
  const finishedChild = (session: (typeof sessions)[number]): boolean =>
    session.id !== originSessionID &&
    session.parentID !== undefined &&
    session.outcome !== undefined &&
    session.time?.busy !== undefined &&
    session.time.idle !== undefined &&
    session.time.busy <= session.time.idle
  const idle = (session: (typeof sessions)[number]): boolean =>
    session.time?.idle !== undefined && (session.time.busy === undefined || session.time.busy <= session.time.idle)
  // Archived non-origin sessions stay in the listing but are closed
  // history when observed idle; archived busy/unconfirmed sessions stay
  // protective (archiving does not stop execution). See
  // worktreeOccupancyDecision.
  const archivedIdle = (session: (typeof sessions)[number]): boolean =>
    session.id !== originSessionID && session.time?.archived !== undefined && idle(session)
  const occupants = sessions.filter((session) =>
    containsPath(directory, session.directory) &&
    !archivedIdle(session) &&
    !finishedChild(session) &&
    !(originMoved && session.id === originSessionID))
  const otherSessionIDs = occupants.filter((session) => session.id !== originSessionID).map((session) => session.id).sort()
  const otherSessions = otherSessionIDs.length > 0
  if (occupants.some((session) => !idle(session)))
    return { safe: false, message: "another session is active in the worktree; left it intact", otherSessions, otherSessionIDs }
  if (!originMoved && !occupants.some((session) => session.id === originSessionID && session.time?.archived === undefined))
    return { safe: false, message: "origin session is not confirmed in the worktree; left it intact", otherSessions, otherSessionIDs }
  return { safe: true, otherSessions, otherSessionIDs }
}

/** Whether the latest session list places the origin session itself inside
 * the tree being removed. Session lists span all projects and locations, so
 * an ID match alone proves nothing — the resolved directory must also be
 * inside the gated root. Used post-move, where the passive occupancy
 * decision exempts the origin by ID. */
export const originSessionInTree = (
  sessions: readonly { id: string; directory: string }[],
  originSessionID: string,
  directory: string,
): boolean =>
  sessions.some((session) => session.id === originSessionID && containsPath(directory, session.directory))

export const cleanupResultMessage = (treeRemoved: boolean, branchDeleted: boolean, detail?: string, sessionMoved = false): string => {
  const moved = sessionMoved ? "session switched to the base checkout; " : ""
  if (treeRemoved && branchDeleted) return `${moved}local tree and branch deleted`
  if (treeRemoved) return `${moved}worktree removed; local branch kept${detail ? `: ${detail}` : ""}`
  if (sessionMoved) return `${moved}old worktree left intact${detail ? `: ${detail}` : ""}`
  return detail ?? "local cleanup was skipped; tree and branch left intact"
}

/** Message for the tree-removed catch path where the branch-delete RPC's
 * result was lost: the session move and worktree removal are verified
 * facts, but whether the branch still exists is NOT — so no kept/deleted
 * branch claim is made (cleanupResultMessage's "local branch kept" is
 * only for confirmed branch-delete refusals). */
export const treeRemovedBranchUnconfirmedMessage = (detail: string, sessionMoved = false): string =>
  `${sessionMoved ? "session switched to the base checkout; " : ""}worktree removed: ${detail}`

/** Outcome of a `disarm` RPC: exactly one arm lifecycle state, decided under
 * the per-PR lock (see armed-store). Mutually exclusive by construction so a
 * landed arm can never be misreported as still armed. */
export type DisarmStatus = "removed" | "already-landed" | "submitted" | "not-found"

/** The ordered `disarm` decision over the exact-arm facts read under the
 * per-PR lock: an active unsubmitted arm is removed; an in-flight submitted
 * arm stays; a landed tombstone for the matching `armID` proves the merge
 * already landed; anything else (no arm, or a replacement arm with a
 * different ID and no evidence for the requested one) is not-found. */
export const disarmStatusFor = (facts: {
  activeArmID?: string
  submittedArmID?: string
  landedArmID?: string
  requestedArmID: string
}): DisarmStatus => {
  if (facts.activeArmID === facts.requestedArmID && facts.submittedArmID !== facts.requestedArmID) return "removed"
  if (facts.submittedArmID === facts.requestedArmID) return "submitted"
  if (facts.landedArmID === facts.requestedArmID) return "already-landed"
  return "not-found"
}

/** How a submitted armed merge request settled. `submitted` is still
 * in-flight (marker kept); the rest are completion outcomes that settle the
 * marker under the per-PR lock. */
export type ArmSubmissionOutcome = "landed" | "queued" | "unattributed" | "failed" | "submitted"

/** Settlement of one completion outcome: every outcome clears the exact
 * arm's submission marker; only landed writes the tombstone; failed keeps
 * the arm for retry while the others remove the matching active arm. */
export const submissionSettlement = (
  outcome: Exclude<ArmSubmissionOutcome, "submitted">,
): { clearSubmission: true; removeArm: boolean; writeTombstone: boolean } => {
  if (outcome === "landed") return { clearSubmission: true, removeArm: true, writeTombstone: true }
  if (outcome === "failed") return { clearSubmission: true, removeArm: false, writeTombstone: false }
  return { clearSubmission: true, removeArm: true, writeTombstone: false }
}

interface ArmMergeResultFacts {
  merged?: boolean
  alreadyHandled?: boolean
  enqueued?: boolean
  pending?: boolean
  inFlight?: boolean
  uuid?: string
  attemptId?: string
  external?: boolean
  attemptGone?: boolean
}

/** Classification of a direct armed `submitMerge` result carrying this
 * dispatch's attempt identity: a pending result owned by this attempt is
 * the in-flight submission; a completed merge carrying the attempt identity
 * is this arm's landing; forge queue admission and unattributed completions
 * (already handled / merged by others) settle without a tombstone; every
 * other result is a failed or disappeared submission. */
export const armSubmissionOutcome = (result: ArmMergeResultFacts, attemptId: string, resumeOnly = false): ArmSubmissionOutcome => {
  if (result.pending && result.uuid && result.attemptId === attemptId && result.external !== true) return "submitted"
  if (result.merged && result.attemptId === attemptId) return "landed"
  if (result.enqueued) return "queued"
  if (result.merged || result.alreadyHandled) return "unattributed"
  if (resumeOnly && result.attemptGone) return "submitted"
  return "failed"
}

/** Classification of a background poll of an accepted armed merge request:
 * a known (our retained UUID) completed merge is this arm's landing; queue
 * admission settles without a tombstone; any other terminal observation is
 * unattributed. A still-pending/in-flight result stays submitted (marker
 * kept); every other result is a terminal failure or disappearance (failed
 * or attempt-gone merge request) and settles `failed` — clearing the exact
 * arm's marker under lock so it can never stay `submitted` forever. */
export const pollSubmissionOutcome = (result: ArmMergeResultFacts, known: boolean): ArmSubmissionOutcome => {
  if (known && result.merged) return "landed"
  if (result.enqueued) return "queued"
  if (result.merged || result.alreadyHandled) return "unattributed"
  if (result.pending === true || result.inFlight === true || result.uuid !== undefined) return "submitted"
  return "failed"
}

export interface DisarmOutcomeDecision {
  clearArmID?: string
  keepLandedGrant: boolean
  /** Only a genuine `removed` may also drop this session's pending record:
   * a stale `not-found` reply must never erase a replacement arm's grant
   * recorded for the same session/checkout. */
  dropSessionGrant: boolean
  toast: { title: string; description: string; variant: "default" | "error" }
}

/** Pure GUI projection decision for one `disarm` attempt. `removed` and
 * `not-found` clear only the matching `armID` (a replacement arm is never
 * wiped); `already-landed` also clears it but keeps the landed cleanup
 * grant; `submitted` keeps the in-flight projection; a transport failure
 * keeps the projection without claiming the arm is definitely still active. */
export const disarmOutcomeDecision = (args: {
  status?: DisarmStatus
  transportError?: boolean
  armID: string
  number: number
}): DisarmOutcomeDecision => {
  const { armID, number } = args
  if (args.transportError || args.status === undefined)
    return {
      keepLandedGrant: false,
      dropSessionGrant: false,
      toast: {
        title: `PR #${number} could not be disarmed`,
        description: "Could not confirm cancellation — arm status unverified. The arm projection was kept.",
        variant: "error",
      },
    }
  if (args.status === "removed")
    return {
      clearArmID: armID,
      keepLandedGrant: false,
      dropSessionGrant: true,
      toast: { title: `PR #${number} disarmed`, description: "Muninn will no longer merge this pull request automatically.", variant: "default" },
    }
  if (args.status === "already-landed")
    return {
      clearArmID: armID,
      keepLandedGrant: true,
      dropSessionGrant: false,
      toast: { title: `PR #${number} already merged`, description: "The merge already landed, so there was nothing to cancel. The local cleanup grant is kept.", variant: "default" },
    }
  if (args.status === "submitted")
    return {
      keepLandedGrant: false,
      dropSessionGrant: false,
      toast: { title: `PR #${number} merge already submitted`, description: "This pull request's merge was already submitted and cannot be cancelled.", variant: "default" },
    }
  return {
    clearArmID: armID,
    keepLandedGrant: false,
    dropSessionGrant: false,
    toast: { title: `PR #${number} not armed`, description: "No active arm was found on the server; the stale local projection was cleared.", variant: "default" },
  }
}

export interface ArmedProjectionEntry {
  repo: { host: string; owner: string; repo: string }
  number: number
  method: "merge" | "squash" | "rebase"
  armID?: string
}

export interface LandedArmEvidence {
  repo: { host: string; owner: string; repo: string }
  number: number
  armID: string
  at?: number
}

/** Key of the `pullStates` map `deriveArmedState` reads: `host/owner/repo#N`. */
export const pullStateKey = (repo: { host: string; owner: string; repo: string }, number: number): string =>
  `${repo.host}/${repo.owner}/${repo.repo}#${number}`

/** Derives the GUI arm projection from server-authoritative evidence. An
 * unavailable read is never an empty list: the current projection is kept
 * untouched. Otherwise the projection is exactly the server arms, minus an
 * entry whose own `armID` landed and whose pull is merged — matched by
 * `armID`, so a replacement arm for the same PR is preserved. Forge-side
 * `pull.autoMerge` handling is deliberately untouched: it is a separate
 * server-side state this derivation never reads or writes. */
export const deriveArmedState = (args: {
  current: readonly ArmedProjectionEntry[]
  serverArms: readonly ArmedProjectionEntry[]
  landedArms: readonly LandedArmEvidence[]
  pullStates: ReadonlyMap<string, string>
  unavailable: boolean
}): ArmedProjectionEntry[] => {
  if (args.unavailable) return [...args.current]
  const landedKeys = new Set(args.landedArms.map((entry) => `${pullStateKey(entry.repo, entry.number)}@${entry.armID}`))
  return args.serverArms
    .filter((entry) => !(args.pullStates.get(pullStateKey(entry.repo, entry.number)) === "merged" && entry.armID !== undefined && landedKeys.has(`${pullStateKey(entry.repo, entry.number)}@${entry.armID}`)))
    .map((entry) => ({ ...entry }))
}

/** Checkout shape for the unified cleanup machine: a disposable linked
 * worktree, or the canonical checkout that switches branches in place.
 * (The routing helpers above name these "worktree" | "canonical" via
 * `CheckoutKind`; the machine normalizes to linked/canonical.) */
export type CleanupCheckoutKind = "linked" | "canonical"

/** How a cleanup attempt was admitted. The trigger selects the consent and
 * identity rules: a manual merge carries the merge dialog's cleanup choice;
 * an explicit Clean up click carries its own confirmation; an observed
 * merge (refresh/message hydration, armed landing) runs under the standing
 * setting and durable-decline rules. Stored state is never deletion
 * consent for any trigger. */
export type CleanupTrigger = "manual-merge" | "explicit-action" | "observed-merge"

/** The bounded steps of one cleanup attempt, named by the effect each step
 * dispatches. `settle` is terminal for this run (the outcome may still be
 * persisted for wake-up: defer/backoff, busy suppression, FF-only retry). */
export type CleanupStep =
  | "list-leftovers"
  | "prompt-user"
  | "delete-leftovers"
  | "move-session"
  | "switch-base"
  | "fast-forward-base"
  | "remove-worktree"
  | "delete-branch"
  | "settle"

export type CleanupEffect =
  | { kind: "list-leftovers" }
  | { kind: "prompt-user"; promptKind?: CleanupPromptKind }
  | { kind: "delete-leftovers" }
  | { kind: "move-session" }
  | { kind: "switch-base" }
  | { kind: "fast-forward-base" }
  | { kind: "remove-worktree" }
  | { kind: "delete-branch" }
  | { kind: "settle" }

export type CleanupPromptKind = "leftovers" | "occupancy" | "confirmation"

export type CleanupOutcomeKind = "deleted" | "failed" | "deferred" | "declined" | "busy-suppressed" | "ff-retry" | "unconfirmed"

/** One bounded cleanup attempt: identity, admission trigger, current step,
 * and only settled facts (never in-flight guesses). Persisted across reload
 * as `{ pendingCleanup, step, dispatchedStep?, baseDirectory, retryAt }`
 * (plus the settled facts below) — never as deletion consent: an accepted
 * prompt's exact manifest key is recorded, but wake-up re-lists and
 * re-prompts before any destructive dispatch. */
export interface CleanupAttempt {
  repo: { host: string; owner: string; repo: string }
  number: number
  headSha: string
  headBranch: string
  baseBranch: string
  sessionID: string
  directory: string
  rootDirectory?: string
  physicalRoot?: string
  baseDirectory?: string
  checkout: CleanupCheckoutKind
  trigger: CleanupTrigger
  step: CleanupStep
  /** Set before a destructive dispatch, cleared on its confirmed reply.
   * Present at admission means the reply was lost mid-flight: the runner
   * reconciles live state before continuing and never replays it. */
  dispatchedStep?: CleanupStep
  promptKind?: CleanupPromptKind
  confirmationRequired?: boolean
  confirmationAccepted?: boolean
  deleteBranch: boolean
  fastForward: boolean
  retryAt?: number
  outcome?: CleanupOutcomeKind
  declined?: boolean
  durableDecline?: boolean
  consentedManifestKey?: string
  consentedOccupants?: readonly string[]
  promptBusySuppressedFor?: string
  moved?: boolean
  removed?: boolean
  branchDeleted?: boolean
  branchDeleteAttempted?: boolean
  ffOnly?: boolean
  ffOutcome?: FastForwardOutcome
  ffAttempted?: boolean
  leftoversDeletedPaths?: readonly string[]
  leftoverRemaining?: string
  removalHolding?: string
  leftoversChanged?: boolean
  terminal?: boolean
  failureMessage?: string
}

/** A fresh-world snapshot for one machine decision, gathered by the runner
 * immediately before dispatch. `undefined` means "not applicable (or not
 * verified) in this pass" and fails closed wherever the machine requires
 * the fact. Polling only ever *discovers* landings; once a landing is
 * admitted, no fact here is an idle/occupancy prerequisite for reaching
 * the first warning — prompt eligibility is decided from `leftovers`. */
export interface CleanupFacts {
  now: number
  checkout?: CleanupCheckoutKind
  identityVerified?: boolean
  linkageVerified?: boolean
  branchMatches?: boolean
  headMatches?: boolean
  cleanTracked?: boolean
  cleanStrict?: boolean
  sameRepo?: boolean
  merged?: boolean
  sessionCurrent?: boolean
  sessionAtBase?: boolean | null
  sessionInOldTree?: boolean | null
  /** Positive evidence a fresh session listing was read this pass. Every
   * destructive dispatch requires it (fail closed when the listing failed
   * or was never taken); the first-warning path never does. */
  occupancyVerified?: boolean
  /** The origin tree no longer exists (linked worktree removed): identity
   * was settled pre-removal and the pinned base directory is authoritative. */
  originGone?: boolean
  originIdle?: boolean
  originKnownBusy?: boolean
  otherSessionIDs?: readonly string[]
  otherBusy?: boolean
  occupantsSafe?: boolean
  baseReady?: boolean
  baseDirectory?: string | null
  leftovers?: readonly LeftoverEntry[]
  leftoversListed?: boolean
  leftoversError?: string
  leftoversTooMany?: boolean
  manifestKey?: string
  promptOutcome?: "accepted" | "declined" | "busy-timeout" | "aborted"
  promptKind?: CleanupPromptKind
  consentLive?: boolean
  enabled?: boolean
  declined?: boolean
  blocker?: string
  blockerTerminal?: boolean
  blockerRetryable?: boolean
  /** Live-state reconciliation outcome when `state.dispatchedStep` was set
   * at admission (reply lost mid-flight). */
  reconciled?: "applied" | "not-applied" | "unknown"
}

/** The confirmed result of one executed effect, fed to
 * `advanceCleanupAttempt`. `transport` means no reply arrived: for a
 * destructive dispatch the attempt settles unconfirmed instead of
 * clearing `dispatchedStep` as if the call had been answered. */
export interface CleanupEffectResult {
  ok?: boolean
  message?: string
  transport?: boolean
  promptOutcome?: "accepted" | "declined" | "busy-timeout" | "aborted"
  promptKind?: CleanupPromptKind
  manifestKey?: string
  otherSessionIDs?: readonly string[]
  sessionStillCurrent?: boolean
  deletedPaths?: readonly string[]
  leftoverRemaining?: string
  mutationUnknown?: boolean
  relist?: boolean
  ffOutcome?: FastForwardOutcome
  holding?: string
  terminal?: boolean
  /** The destructive RPC was actually initiated before this result (vs a
   * pre-dispatch guard refusal where nothing was sent). */
  dispatched?: boolean
  /** The reply itself reports the mutation unconfirmed (e.g. switch). */
  unconfirmed?: boolean
}

/** Exact identity of one leftover warning: the listed paths with their
 * server manifests. Consent and busy-suppression bind to this key only. */
export const leftoverManifestKey = (entries: readonly LeftoverEntry[]): string =>
  entries.map((entry) => `${entry.path}@${entry.manifest ?? ""}`).join(",")

const DESTRUCTIVE_STEPS: ReadonlySet<CleanupStep> = new Set(["delete-leftovers", "move-session", "switch-base", "fast-forward-base", "remove-worktree", "delete-branch"])

/** The single pure cleanup decision core: `(state, facts) -> next effect`.
 * One table serves linked and canonical checkouts and every trigger;
 * there are no parallel per-kind flows. Invariants encoded here:
 * - a persisted `dispatchedStep` without reconciliation settles (never
 *   replay an unconfirmed destructive call);
 * - the first leftover warning fires from the listing alone — no idle or
 *   occupancy pre-check gates `prompt-user`;
 * - stored state is never deletion consent: deletion requires the exact
 *   manifest key accepted at the prompt, fresh identity/linkage, tracked
 *   cleanliness, and every occupant idle;
 * - canonical cleanup never routes to `delete-leftovers`;
 * - relocation is verified in facts after `move-session`/`switch-base`
 *   (session at base, not back in the old tree, late files re-offered);
 * - fast-forward runs only as `fast-forward-base` after relocation (or
 *   standalone FF-only), and its outcome never blocks the steps after it. */
export const nextCleanupAction = (state: CleanupAttempt, facts: CleanupFacts): CleanupEffect => {
  const settle: CleanupEffect = { kind: "settle" }
  if (state.outcome === "unconfirmed" || state.outcome === "failed" || state.outcome === "declined") return settle
  if (state.declined === true) return settle
  if (state.dispatchedStep !== undefined && facts.reconciled === undefined) return settle
  if (facts.blocker !== undefined) return settle
  if (state.trigger === "observed-merge" && facts.consentLive === false) return settle
  if (state.trigger === "observed-merge" && facts.declined === true) return settle
  if (!state.deleteBranch && !state.fastForward) return settle

  const manifestKey = facts.manifestKey ?? (facts.leftovers !== undefined ? leftoverManifestKey(facts.leftovers) : undefined)
  const otherIDs = facts.otherSessionIDs ?? []
  const covered = otherIDs.every((id) => (state.consentedOccupants ?? []).includes(id))
  const branchOk = facts.branchMatches === true && facts.headMatches === true
  const cleanOk = state.trigger === "manual-merge" ? facts.cleanTracked === true : facts.cleanStrict === true
  const identityOk = facts.identityVerified === true && facts.sessionCurrent === true
  const preMoveGatesOk = identityOk && branchOk && facts.cleanTracked === true && facts.baseReady === true
  const promptKindOf = (): CleanupPromptKind =>
    facts.promptKind ?? state.promptKind ??
    ((facts.leftovers?.length ?? 0) > 0 ? "leftovers" : state.confirmationRequired && !state.confirmationAccepted ? "confirmation" : "occupancy")

  const removalDecision = (): CleanupEffect => {
    if (state.checkout !== "linked" || !state.moved || state.removed === true) return settle
    if (facts.sessionInOldTree === true || facts.sessionAtBase !== true) return settle
    if (facts.leftoversListed === true && (facts.leftovers?.length ?? 0) > 0) return { kind: "prompt-user" }
    if (facts.occupancyVerified !== true || facts.otherBusy === true || !covered) return settle
    if (!branchOk || facts.cleanStrict !== true) return settle
    return { kind: "remove-worktree" }
  }
  const deleteBranchDecision = (): CleanupEffect => {
    if (!state.deleteBranch) return settle
    if (!state.moved) return settle
    if (state.checkout === "linked" && state.removed !== true) return settle
    // After linked removal the origin tree is gone: the pinned, verified
    // base directory is authoritative and no occupancy read is possible
    // (or needed). Every other path requires positive occupancy evidence.
    if (facts.originGone === true) return facts.baseDirectory ? { kind: "delete-branch" } : settle
    if (facts.occupancyVerified !== true) return settle
    return { kind: "delete-branch" }
  }

  // Post-relocation verification, ahead of every later step: the session
  // must verifiably sit at the base (never back in the old tree), and any
  // late files are re-offered through the same list/prompt/delete steps.
  if (state.moved && state.checkout === "linked" && !state.removed) {
    if (facts.sessionInOldTree === true || facts.sessionAtBase !== true) return settle
    if (facts.leftoversListed === true && state.step !== "list-leftovers" && state.step !== "prompt-user" && state.step !== "delete-leftovers") {
      if (facts.leftoversError !== undefined || facts.leftoversTooMany === true || (facts.leftovers ?? []).some((entry) => entry.embeddedRepo)) return settle
      const late = facts.leftovers ?? []
      if (late.length > 0) {
        if (state.promptBusySuppressedFor !== undefined && state.promptBusySuppressedFor === manifestKey && facts.originKnownBusy === true) return settle
        return { kind: "prompt-user" }
      }
    }
  }

  switch (state.step) {
    case "list-leftovers": {
      if (!state.deleteBranch) return { kind: "fast-forward-base" }
      if (state.checkout === "canonical") {
        if (state.confirmationRequired && !state.confirmationAccepted) return { kind: "prompt-user" }
        if (!identityOk || !branchOk || !cleanOk) return settle
        if (facts.occupancyVerified !== true) return settle
        if ((facts.otherSessionIDs?.length ?? 0) > 0 || facts.otherBusy === true) return settle
        if (state.trigger === "observed-merge" && facts.originIdle !== true) return settle
        return { kind: "switch-base" }
      }
      if (facts.leftoversListed !== true) return { kind: "list-leftovers" }
      if (facts.leftoversError !== undefined || facts.leftoversTooMany === true || (facts.leftovers ?? []).some((entry) => entry.embeddedRepo)) return settle
      if (!preMoveGatesOk || facts.linkageVerified !== true) return settle
      const leftovers = facts.leftovers ?? []
      if (leftovers.length > 0) {
        if (state.promptBusySuppressedFor !== undefined && state.promptBusySuppressedFor === manifestKey && facts.originKnownBusy === true) return settle
        return { kind: state.consentedManifestKey !== undefined && state.consentedManifestKey === manifestKey ? "delete-leftovers" : "prompt-user" }
      }
      if (state.confirmationRequired && !state.confirmationAccepted) return { kind: "prompt-user" }
      if (facts.otherBusy === true) return settle
      if (otherIDs.length > 0 && !covered) return { kind: "prompt-user" }
      // Strict cleanliness at the move, except a manual merge whose listed
      // tree is already proven leftover-free (its tracked-only gate plus an
      // empty listing is the same evidence).
      const manualListedClean = state.trigger === "manual-merge" && facts.cleanTracked === true && (facts.leftovers?.length ?? 0) === 0
      if (facts.cleanStrict !== true && !manualListedClean) return settle
      if (facts.occupancyVerified !== true) return settle
      if (state.trigger === "observed-merge" && facts.originIdle !== true) return settle
      // Already relocated (e.g. wake re-listing after a crash post-move):
      // never move again — resume at the post-move step.
      if (state.moved === true)
        return state.ffOutcome === undefined && state.fastForward ? { kind: "fast-forward-base" } : removalDecision()
      return { kind: "move-session" }
    }
    case "prompt-user": {
      if (facts.promptOutcome === "declined" || facts.promptOutcome === "busy-timeout" || facts.promptOutcome === "aborted") return settle
      if (facts.promptOutcome !== "accepted") return { kind: "prompt-user" }
      const kind = promptKindOf()
      if (kind === "leftovers") {
        if (state.checkout === "canonical") return settle
        if (facts.originIdle === false) return settle
        return { kind: "delete-leftovers" }
      }
      if (kind === "occupancy") {
        if (facts.otherBusy === true) return settle
        return { kind: state.checkout === "linked" ? "move-session" : "switch-base" }
      }
      // confirmation: a clean-tree confirmation on a resume-created record
      if ((facts.leftovers?.length ?? 0) > 0 && state.checkout === "linked") return { kind: "prompt-user" }
      if (!identityOk || !branchOk) return settle
      return { kind: state.checkout === "linked" ? "move-session" : "switch-base" }
    }
    case "delete-leftovers": {
      // Canonical cleanup never deletes untracked/ignored files through
      // the linked-tree disposal: refuse by construction.
      if (state.checkout === "canonical") return settle
      if (facts.leftoversListed === true && manifestKey !== undefined && state.consentedManifestKey !== manifestKey) return { kind: "list-leftovers" }
      if (facts.occupancyVerified !== true || facts.originIdle !== true || facts.otherBusy === true) return settle
      // Uncovered IDLE occupants were never named to the user (the first
      // warning does not wait on occupancy reads): ask occupancy consent
      // explicitly instead of failing the confirmed deletion silently.
      if (!covered) return { kind: "prompt-user", promptKind: "occupancy" }
      if (!preMoveGatesOk || facts.linkageVerified !== true) return settle
      return { kind: "delete-leftovers" }
    }
    case "move-session": {
      if (state.checkout !== "linked") return settle
      const manualListedClean = state.trigger === "manual-merge" && facts.cleanTracked === true && facts.leftoversListed === true && (facts.leftovers?.length ?? 0) === 0
      if (!preMoveGatesOk || facts.linkageVerified !== true || (facts.cleanStrict !== true && !manualListedClean)) return settle
      if (facts.occupancyVerified !== true || facts.otherBusy === true || !covered) return settle
      if (state.trigger === "observed-merge" && facts.originIdle !== true) return settle
      return { kind: "move-session" }
    }
    case "switch-base": {
      if (state.checkout !== "canonical") return settle
      if (!identityOk || !branchOk || !cleanOk) return settle
      if (facts.occupancyVerified !== true) return settle
      if ((facts.otherSessionIDs?.length ?? 0) > 0 || facts.otherBusy === true) return settle
      if (state.trigger === "observed-merge" && facts.originIdle !== true) return settle
      return { kind: "switch-base" }
    }
    case "fast-forward-base": {
      // With fast-forward off, fall through to the SAME guarded removal /
      // branch-deletion decisions below — never a direct dispatch that
      // bypasses occupancy, session-at-base, or cleanliness evidence.
      if (!state.fastForward)
        return state.checkout === "linked" ? removalDecision() : deleteBranchDecision()
      if (state.moved && state.checkout === "linked" && facts.sessionInOldTree === true) return settle
      if (facts.occupancyVerified !== true && facts.originGone !== true) return settle
      return { kind: "fast-forward-base" }
    }
    case "remove-worktree":
      return removalDecision()
    case "delete-branch":
      return deleteBranchDecision()
    case "settle":
      return settle
  }
}

/** Applies one confirmed effect result to the attempt (the runner persists
 * the returned state before dispatching the next effect). A transport loss
 * on a destructive dispatch settles unconfirmed — `dispatchedStep` is
 * cleared only because the outcome is now terminally recorded, never
 * replayed. Fast-forward outcomes are recorded without blocking the
 * following steps; a retryable outcome after branch deletion becomes an
 * FF-only attempt at the verified base directory. */
export const advanceCleanupAttempt = (state: CleanupAttempt, action: CleanupEffect, result: CleanupEffectResult): CleanupAttempt => {
  const cleared: CleanupAttempt = { ...state, dispatchedStep: undefined }
  // An ambiguous (transport-lost) destructive reply keeps its
  // `dispatchedStep` marker: wake-up reconciliation must be able to prove
  // applied/not-applied from live state instead of trusting a guess.
  if (result.transport === true && DESTRUCTIVE_STEPS.has(action.kind))
    return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message ?? state.failureMessage }
  switch (action.kind) {
    case "list-leftovers":
      return { ...cleared, step: "list-leftovers" }
    case "prompt-user": {
      const kind = result.promptKind ?? state.promptKind
      if (result.promptOutcome === "accepted") {
        if (kind === "leftovers")
          return {
            ...cleared, promptKind: "leftovers", step: "delete-leftovers",
            consentedManifestKey: result.manifestKey,
            consentedOccupants: result.otherSessionIDs ?? state.consentedOccupants,
            promptBusySuppressedFor: undefined, failureMessage: undefined,
          }
        if (kind === "occupancy")
          return {
            ...cleared, promptKind: "occupancy", consentedOccupants: result.otherSessionIDs ?? state.consentedOccupants,
            // Leftover consent already given (occupancy asked afterwards):
            // return to the deletion instead of re-deciding relocation.
            step: state.consentedManifestKey !== undefined && state.checkout === "linked" ? "delete-leftovers" :
              state.moved === true ? (state.checkout === "linked" ? "remove-worktree" : "delete-branch") : state.checkout === "linked" ? "move-session" : "switch-base",
            failureMessage: undefined,
          }
        return { ...cleared, promptKind: "confirmation", confirmationRequired: false, confirmationAccepted: true, step: state.checkout === "linked" ? "move-session" : "switch-base", failureMessage: undefined }
      }
      if (result.promptOutcome === "declined") {
        // A manual/explicit decline, and a declined resume confirmation,
        // are durable opt-outs; an automatic dismissal (Esc/click-outside/
        // teardown settle identically) is not — it retries with backoff.
        const durable = result.sessionStillCurrent !== false &&
          (state.trigger !== "observed-merge" || kind === "confirmation")
        return { ...cleared, promptKind: kind, declined: true, durableDecline: durable, step: "settle", failureMessage: result.message }
      }
      if (result.promptOutcome === "busy-timeout")
        return { ...cleared, promptKind: kind, promptBusySuppressedFor: result.manifestKey ?? state.promptBusySuppressedFor, step: "list-leftovers", failureMessage: undefined }
      return { ...cleared, promptKind: kind, step: "settle", failureMessage: result.message }
    }
    case "delete-leftovers": {
      if (result.relist === true)
        return { ...cleared, step: "list-leftovers", consentedManifestKey: undefined, failureMessage: undefined }
      const mutated = (result.deletedPaths?.length ?? 0) > 0 || result.mutationUnknown === true || result.leftoverRemaining !== undefined
      const base: CleanupAttempt = {
        ...cleared,
        leftoversDeletedPaths: [...(state.leftoversDeletedPaths ?? []), ...(result.deletedPaths ?? [])],
        ...(result.leftoverRemaining !== undefined ? { leftoverRemaining: result.leftoverRemaining } : {}),
        ...((state.leftoversChanged === true || mutated) ? { leftoversChanged: true } : {}),
      }
      if (result.ok === true) {
        const nextStep: CleanupStep = !state.moved
          ? "move-session"
          : state.ffOutcome === undefined
            ? "fast-forward-base"
            : "remove-worktree"
        return { ...base, step: nextStep, failureMessage: undefined }
      }
      return { ...base, step: "settle", failureMessage: result.message, ...(mutated ? { terminal: true } : {}) }
    }
    case "move-session":
      if (result.ok === true) return { ...cleared, moved: true, step: "fast-forward-base", failureMessage: undefined }
      // A dispatched move whose landing could not be verified is ambiguous:
      // keep the marker for wake-up reconciliation, never clear it as answered.
      if (result.dispatched === true)
        return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message }
      return { ...cleared, step: "settle", terminal: true, failureMessage: result.message }
    case "switch-base":
      if (result.ok === true) return { ...cleared, moved: true, step: "fast-forward-base", failureMessage: undefined }
      if (result.unconfirmed === true)
        return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message }
      return { ...cleared, step: "settle", ...(result.terminal === true ? { terminal: true } : {}), failureMessage: result.message }
    case "fast-forward-base": {
      // An unknown FF outcome is a CONFIRMED reply whose landing is
      // ambiguous: record `ffOutcome: "unknown"` separately (FF is neither
      // replayed nor reported as succeeded), clear the dispatched marker,
      // and let independently verified removal/branch-deletion continue —
      // an unknown FF must never permanently block the vacated tree.
      if (result.ffOutcome === "unknown") {
        const unknownBase: CleanupAttempt = { ...cleared, ffAttempted: true, ffOutcome: "unknown", failureMessage: result.message }
        if (state.ffOnly === true || !state.deleteBranch) return { ...unknownBase, step: "settle" }
        return { ...unknownBase, step: state.checkout === "linked" ? "remove-worktree" : "delete-branch" }
      }
      const base: CleanupAttempt = {
        ...cleared,
        ffAttempted: true,
        ...(result.ffOutcome !== undefined ? { ffOutcome: result.ffOutcome } : {}),
        failureMessage: undefined,
      }
      if (state.ffOnly === true)
        return result.ffOutcome === "retryable" ? { ...base, step: "settle" } : { ...base, step: "settle" }
      if (!state.fastForward) return base
      return {
        ...base,
        step: !state.deleteBranch ? "settle" : state.checkout === "linked" ? "remove-worktree" : "delete-branch",
      }
    }
    case "remove-worktree": {
      const base: CleanupAttempt = { ...cleared, ...(result.holding !== undefined ? { removalHolding: result.holding } : {}) }
      return result.ok === true
        ? { ...base, removed: true, step: "delete-branch", failureMessage: undefined }
        : { ...base, step: "settle", failureMessage: result.message }
    }
    case "delete-branch": {
      const base: CleanupAttempt = { ...cleared, branchDeleteAttempted: true }
      if (result.ok !== true) return { ...base, step: "settle", failureMessage: result.message }
      // Settle (do not loop into the FF step): the runner persists the
      // ff-retry outcome with a backoff `retryAt`; only a due wake-up runs
      // the FF-only retry at the verified base directory.
      // NOTE: ffOnly stays unset here — the runner persists it onto the
      // pending record only when the settled outcome is ff-retry.
      return { ...base, branchDeleted: true, step: "settle", failureMessage: undefined }
    }
    case "settle":
      return cleared
  }
}

/** Reconciles an attempt whose destructive reply was lost mid-flight
 * (`dispatchedStep` persisted, then a reload). `applied` marks exactly the
 * completion the lost call would have recorded — without repeating the
 * call or any success toast; `not-applied` (authoritative proof the call
 * never landed) returns to the same step for a fresh dispatch; `unknown`
 * settles unconfirmed so nothing is ever replayed blind. */
export const reconcileCleanupAttempt = (state: CleanupAttempt, reconciled: "applied" | "not-applied" | "unknown"): CleanupAttempt => {
  const dispatched = state.dispatchedStep
  if (dispatched === undefined) return state
  const base: CleanupAttempt = { ...state, dispatchedStep: undefined, outcome: undefined }
  // Unknown keeps the marker so a later wake can reconcile again as live
  // evidence resolves; it is never cleared by an ambiguous reply.
  if (reconciled === "unknown") return { ...state, step: "settle", outcome: "unconfirmed" }
  if (reconciled === "not-applied") return { ...base, step: dispatched }
  switch (dispatched) {
    case "delete-leftovers":
      return { ...base, leftoversChanged: true, step: "move-session" }
    case "move-session":
    case "switch-base":
      return { ...base, moved: true, step: "fast-forward-base" }
    case "fast-forward-base":
      return { ...base, ffAttempted: true, ffOutcome: "fast-forwarded", step: !state.deleteBranch ? "settle" : state.checkout === "linked" ? "remove-worktree" : "delete-branch" }
    case "remove-worktree":
      return { ...base, removed: true, step: "delete-branch" }
    case "delete-branch":
      // ffOnly stays unset in-run (the runner persists it with the
      // ff-retry outcome), so this run still summarizes as a completed
      // branch deletion rather than an FF-only completion.
      return state.ffOutcome === "retryable"
        ? { ...base, branchDeleted: true, step: "settle", outcome: "ff-retry" }
        : { ...base, branchDeleted: true, step: "settle" }
    default:
      return { ...base, step: dispatched }
  }
}

/** Wake-up scheduling for a settled cleanup run: one path (session-idle /
 * refresh / visibility) reads the persisted attempt and retries at
 * `retryAt`. Busy suppressions retry immediately on idle (the next wake
 * re-lists and re-prompts); retryable blocks and FF retries back off;
 * terminal outcomes never schedule. */
export const nextRetrySchedule = (outcome: CleanupOutcomeKind, now: number): { schedule: "none" | "immediate-on-idle" | "backoff"; retryAt?: number } => {
  if (outcome === "busy-suppressed") return { schedule: "immediate-on-idle", retryAt: now }
  if (outcome === "deferred" || outcome === "ff-retry" || outcome === "unconfirmed") return { schedule: "backoff", retryAt: now + AUTO_CLEANUP_RETRY_MS }
  return { schedule: "none" }
}

export interface CleanupFinalFacts {
  number: number
  headBranch: string
  baseBranch: string
  checkout: CleanupCheckoutKind
  trigger: CleanupTrigger
  deleted: boolean
  attempted: boolean
  moved: boolean
  removed: boolean
  ffOutcome?: FastForwardOutcome
  ffMessage?: string
  ffOnlyCompletion?: boolean
  leftoversDeletedPaths: readonly string[]
  leftoversChanged?: boolean
  leftoverRemaining?: string
  removalHolding?: string
  failureMessage?: string
  declined?: boolean
  durableDecline?: boolean
  busySuppressed?: boolean
  unconfirmed?: boolean
  retryable?: boolean
}

/** Whether a settled cleanup run should show its toast. Explicit-action
 * clicks ALWAYS surface feedback (their clicks must never be swallowed by
 * ledger dedupe); background observed-merge wakes deduplicate
 * cleanup-failed outcomes via `recorded`, stay silent while
 * busy-suppressed, and never repeat unconfirmed toasts without a newly
 * recorded ledger entry. */
export const shouldShowCleanupToast = (args: {
  trigger: CleanupTrigger
  outcome: CleanupOutcomeKind
  ledgerKind?: string
  recorded: boolean
}): boolean => {
  if (args.outcome === "busy-suppressed" && args.trigger === "observed-merge") return false
  if (args.trigger === "explicit-action") return true
  // Background unconfirmed wakes never repeat a toast without a newly
  // recorded ledger entry — with no ledger kind (or a deduped one) the
  // same unconfirmed outcome would re-toast on every wake.
  if (args.trigger === "observed-merge" && args.outcome === "unconfirmed" && (args.ledgerKind === undefined || !args.recorded)) return false
  return args.ledgerKind !== "cleanup-failed" || args.recorded
}

export interface CleanupSummary {
  outcome: CleanupOutcomeKind
  schedule: "none" | "immediate-on-idle" | "backoff"
  retryAt?: number
  clearPending: boolean
  toast: { title: string; description: string; variant: "default" | "error" | "success" }
  ledger?: { kind: "branch-deleted" | "branch-delete-failed" | "cleanup-failed"; detail: string }
}

/** Single-source toast + ledger assembly for a settled cleanup run,
 * strictly from settled facts. Recovery diagnostics (`remaining` staging
 * paths, removal `holding` folders) are preserved verbatim in the failure
 * description and the ledger detail. */
export const summarizeCleanupOutcome = (facts: CleanupFinalFacts, now: number): CleanupSummary => {
  const outcome: CleanupOutcomeKind =
    facts.unconfirmed === true ? "unconfirmed" :
    facts.busySuppressed === true ? "busy-suppressed" :
    facts.declined === true && facts.durableDecline === true ? "declined" :
    facts.ffOnlyCompletion === true && (facts.ffOutcome === "fast-forwarded" || facts.ffOutcome === "already-current") ? "deleted" :
    (facts.deleted || facts.ffOnlyCompletion === true) && facts.ffOutcome === "retryable" ? "ff-retry" :
    facts.deleted ? "deleted" :
    facts.declined === true ? "deferred" :
    facts.retryable === true ? "deferred" : "failed"
  const { schedule, retryAt } = nextRetrySchedule(outcome, now)
  const recoveryPaths = [...new Set([facts.leftoverRemaining, facts.removalHolding].filter((path): path is string => path !== undefined))]
  const ffNote =
    facts.ffOutcome === "fast-forwarded" ? "local base fast-forwarded" :
    facts.ffOutcome === "already-current" ? "local base already up to date" :
    facts.ffOutcome === "retryable" ? "local base fast-forward will retry" :
    facts.ffOutcome === "unknown" ? "local base fast-forward outcome unconfirmed" :
    facts.ffOutcome === "refused" ? (facts.ffMessage ?? "local base unchanged") : undefined
  let description: string
  if (facts.ffOnlyCompletion === true) {
    description = facts.failureMessage ?? ffNote ?? "local base unchanged"
  } else if (facts.deleted) {
    const head = facts.checkout === "linked"
      ? cleanupResultMessage(facts.removed, true, undefined, facts.moved)
      : `${facts.moved ? `switched to ${facts.baseBranch}` : `already on ${facts.baseBranch}`}; local branch ${facts.headBranch} deleted`
    const notes = [head]
    if (facts.leftoversDeletedPaths.length > 0) notes.push(`deleted leftover files: ${facts.leftoversDeletedPaths.join(", ")}`)
    if (ffNote !== undefined) notes.push(ffNote)
    if (recoveryPaths.length > 0) notes.push(`recovery: files held at ${recoveryPaths.join(", ")}`)
    description = notes.join(" · ")
  } else {
    description = facts.failureMessage ??
      (facts.unconfirmed === true ? "local cleanup outcome could not be confirmed; cleanup was not retried" : cleanupResultMessage(facts.removed, false, undefined, facts.moved))
    if (recoveryPaths.length > 0 && !recoveryPaths.every((path) => description.includes(path)))
      description = `${description} · recovery: files held at ${recoveryPaths.join(", ")}`
  }
  const toast: CleanupSummary["toast"] =
    facts.ffOnlyCompletion === true && (facts.ffOutcome === "fast-forwarded" || facts.ffOutcome === "already-current")
      ? { title: `PR #${facts.number} local base`, description, variant: "success" }
      : facts.deleted && facts.ffOnlyCompletion !== true
        ? { title: `PR #${facts.number} cleaned up`, description, variant: "success" }
        : { title: `PR #${facts.number} local cleanup did not complete`, description, variant: "default" }
  const ledger: CleanupSummary["ledger"] =
    facts.ffOnlyCompletion === true ? undefined :
    facts.deleted ? { kind: "branch-deleted", detail: description } :
    facts.attempted || facts.leftoversChanged === true || recoveryPaths.length > 0 ? { kind: "branch-delete-failed", detail: description } :
    facts.trigger === "observed-merge" && facts.failureMessage !== undefined ? { kind: "cleanup-failed", detail: description } :
    undefined
  return {
    outcome,
    schedule,
    ...(retryAt !== undefined ? { retryAt } : {}),
    clearPending: outcome === "deleted" || outcome === "declined",
    toast,
    ...(ledger !== undefined ? { ledger } : {}),
  }
}

/** Occupancy evidence mapped from one fresh session listing (pure): whether
 * the origin is idle, who else occupies the tree, and whether the origin is
 * still inside it. `occupancyVerified` is positive only because the listing
 * itself succeeded; callers fail closed when no listing was read. */
export interface OccupancyFacts {
  occupancyVerified: true
  originIdle?: boolean
  originKnownBusy: boolean
  otherSessionIDs: string[]
  otherBusy: boolean
  occupantsSafe: boolean
  sessionInOldTree: boolean
}

interface OccupancySessionFact {
  id: string
  directory: string
  parentID?: string
  outcome?: "succeeded" | "failed" | "interrupted"
  time?: { busy?: number; idle?: number; archived?: number }
}

export const occupancyFacts = (args: {
  sessions: readonly OccupancySessionFact[]
  originSessionID: string
  rootPhysical: string
  originMoved: boolean
}): OccupancyFacts => {
  const idleOf = (session: OccupancySessionFact): boolean =>
    session.time?.idle !== undefined && (session.time.busy === undefined || session.time.busy <= session.time.idle)
  const originEntry = args.sessions.find((session) => session.id === args.originSessionID)
  const originIdle = originEntry !== undefined && originEntry.time?.idle !== undefined ? idleOf(originEntry) : undefined
  const decision = leftoverCleanupOccupancyDecision(args.sessions, args.originSessionID, args.rootPhysical, args.originMoved)
  const occupantsSafe = worktreeOccupancyDecision(args.sessions, args.originSessionID, args.rootPhysical, args.originMoved).safe
  return {
    occupancyVerified: true,
    originIdle,
    originKnownBusy: originEntry?.time?.busy !== undefined && originIdle === false,
    otherSessionIDs: decision.otherSessionIDs,
    otherBusy: decision.otherSessionIDs.some((id) => {
      const occupant = args.sessions.find((session) => session.id === id)
      return occupant !== undefined && !idleOf(occupant)
    }),
    occupantsSafe,
    sessionInOldTree: originSessionInTree(args.sessions, args.originSessionID, args.rootPhysical),
  }
}

/** The durable checkpoint of one attempt, exactly the optional attempt
 * fields of the `pendingCleanups` store schema. Undefined fields are
 * omitted (never stored present-but-undefined); the writer deletes any
 * checkpoint key absent from the built checkpoint. */
export interface PendingCleanupCheckpoint {
  step: CleanupStep
  dispatchedStep?: CleanupStep
  outcome?: CleanupOutcomeKind
  checkout: CleanupCheckoutKind
  trigger: CleanupTrigger
  baseDirectory?: string
  rootDirectory?: string
  physicalRoot?: string
  retryAt?: number
  moved?: boolean
  removed?: boolean
  branchDeleted?: boolean
  branchDeleteAttempted?: boolean
  ffOnly?: boolean
  ffOutcome?: FastForwardOutcome
  promptKind?: CleanupPromptKind
  consentedManifestKey?: string
  consentedOccupants?: readonly string[]
  promptBusySuppressedFor?: string
  leftoversDeletedPaths?: readonly string[]
  leftoverRemaining?: string
  removalHolding?: string
  leftoversChanged?: boolean
  durableDecline?: boolean
  failureMessage?: string
  confirmationAccepted?: boolean
}

export const PENDING_CLEANUP_CHECKPOINT_KEYS = [
  "step", "dispatchedStep", "outcome", "checkout", "trigger", "baseDirectory", "rootDirectory",
  "physicalRoot", "retryAt", "moved", "removed", "branchDeleted", "branchDeleteAttempted", "ffOnly",
  "ffOutcome", "promptKind", "consentedManifestKey", "consentedOccupants",
  "promptBusySuppressedFor", "leftoversDeletedPaths", "leftoverRemaining", "removalHolding",
  "leftoversChanged", "durableDecline", "failureMessage", "confirmationAccepted",
] as const satisfies readonly (keyof PendingCleanupCheckpoint)[]

export const pendingCleanupCheckpoint = (state: CleanupAttempt): PendingCleanupCheckpoint => ({
  step: state.step,
  ...(state.dispatchedStep !== undefined ? { dispatchedStep: state.dispatchedStep } : {}),
  ...(state.outcome !== undefined ? { outcome: state.outcome } : {}),
  checkout: state.checkout,
  trigger: state.trigger,
  ...(state.baseDirectory !== undefined ? { baseDirectory: state.baseDirectory } : {}),
  ...(state.rootDirectory !== undefined ? { rootDirectory: state.rootDirectory } : {}),
  ...(state.physicalRoot !== undefined ? { physicalRoot: state.physicalRoot } : {}),
  ...(state.retryAt !== undefined ? { retryAt: state.retryAt } : {}),
  ...(state.moved !== undefined ? { moved: state.moved } : {}),
  ...(state.removed !== undefined ? { removed: state.removed } : {}),
  ...(state.branchDeleted !== undefined ? { branchDeleted: state.branchDeleted } : {}),
  ...(state.branchDeleteAttempted !== undefined ? { branchDeleteAttempted: state.branchDeleteAttempted } : {}),
  ...(state.ffOnly !== undefined ? { ffOnly: state.ffOnly } : {}),
  ...(state.ffOutcome !== undefined ? { ffOutcome: state.ffOutcome } : {}),
  ...(state.promptKind !== undefined ? { promptKind: state.promptKind } : {}),
  ...(state.consentedManifestKey !== undefined ? { consentedManifestKey: state.consentedManifestKey } : {}),
  ...(state.consentedOccupants !== undefined ? { consentedOccupants: [...state.consentedOccupants] } : {}),
  ...(state.promptBusySuppressedFor !== undefined ? { promptBusySuppressedFor: state.promptBusySuppressedFor } : {}),
  ...(state.leftoversDeletedPaths !== undefined ? { leftoversDeletedPaths: [...state.leftoversDeletedPaths] } : {}),
  ...(state.leftoverRemaining !== undefined ? { leftoverRemaining: state.leftoverRemaining } : {}),
  ...(state.removalHolding !== undefined ? { removalHolding: state.removalHolding } : {}),
  ...(state.leftoversChanged !== undefined ? { leftoversChanged: state.leftoversChanged } : {}),
  ...(state.durableDecline !== undefined ? { durableDecline: state.durableDecline } : {}),
  ...(state.failureMessage !== undefined ? { failureMessage: state.failureMessage } : {}),
  ...(state.confirmationAccepted !== undefined ? { confirmationAccepted: state.confirmationAccepted } : {}),
})

/** Structural view of a persisted pending-cleanup record for wake-up
 * reconstruction (the store entry satisfies this shape). */
export interface PendingCleanupRecord {
  sessionID: string
  directory: string
  rootDirectory?: string
  physicalRoot?: string
  baseDirectory?: string
  step?: CleanupStep
  dispatchedStep?: CleanupStep
  outcome?: CleanupOutcomeKind
  checkout?: CleanupCheckoutKind
  confirmationRequired?: boolean
  retryAt?: number
  moved?: boolean
  removed?: boolean
  branchDeleted?: boolean
  branchDeleteAttempted?: boolean
  ffOnly?: boolean
  ffOutcome?: FastForwardOutcome
  leftoversDeletedPaths?: readonly string[]
  leftoverRemaining?: string
  removalHolding?: string
  leftoversChanged?: boolean
  promptBusySuppressedFor?: string
  failureMessage?: string
}

/** Whether a persisted record is a mid-flight attempt to resume (relocated,
 * removed, branch-deleted, FF-only, or holding an unreconciled dispatched
 * step) rather than a fresh merge admission. Resumed attempts wake at the
 * verified base directory and never re-require the old directory or the
 * PR branch/head coordinates. */
export const isResumedCleanupRecord = (record: PendingCleanupRecord): boolean =>
  record.moved === true || record.removed === true || record.branchDeleted === true || record.ffOnly === true ||
  record.dispatchedStep !== undefined ||
  record.step === "fast-forward-base" || record.step === "remove-worktree" || record.step === "delete-branch"

/** Rebuilds the attempt for a wake-up from its persisted record (pure).
 * Settled facts and a busy-suppression marker carry over; prompt consent
 * deliberately does not — wake-up re-lists and re-prompts before any
 * destructive dispatch. A persisted `dispatchedStep` is carried for
 * live-state reconciliation in the runner, never replayed. */
export const attemptFromPendingRecord = (
  record: PendingCleanupRecord,
  identity: {
    repo: { host: string; owner: string; repo: string }
    number: number
    headSha: string
    headBranch: string
    baseBranch: string
  },
  opts: { deleteBranch: boolean; fastForward: boolean; checkout: CleanupCheckoutKind },
): CleanupAttempt => {
  const ffRetry = record.outcome === "ff-retry" || record.ffOnly === true ||
    (record.step === "fast-forward-base" && record.branchDeleted === true)
  const step: CleanupStep =
    record.dispatchedStep !== undefined ? record.dispatchedStep :
    ffRetry ? "fast-forward-base" :
    record.branchDeleted === true ? "settle" :
    record.removed === true ? "delete-branch" :
    record.moved === true
      // Resume the saved post-FF step: an already-recorded FF outcome
      // (e.g. "unknown") must never replay the FF mutation on wake.
      ? (record.step === "remove-worktree" || record.step === "delete-branch" ? record.step : "fast-forward-base")
      : "list-leftovers"
  return {
    repo: identity.repo,
    number: identity.number,
    headSha: identity.headSha,
    headBranch: identity.headBranch,
    baseBranch: identity.baseBranch,
    sessionID: record.sessionID,
    directory: record.directory,
    rootDirectory: record.rootDirectory,
    physicalRoot: record.physicalRoot,
    baseDirectory: record.baseDirectory,
    checkout: record.checkout ?? opts.checkout,
    trigger: "observed-merge",
    step,
    dispatchedStep: record.dispatchedStep,
    confirmationRequired: record.confirmationRequired,
    deleteBranch: ffRetry ? false : opts.deleteBranch,
    fastForward: opts.fastForward,
    retryAt: record.retryAt,
    ...(ffRetry ? { ffOnly: true, outcome: "ff-retry" as const } : {}),
    ...(record.outcome === "unconfirmed" && record.dispatchedStep !== undefined ? { outcome: "unconfirmed" as const } : {}),
    moved: record.moved,
    removed: record.removed,
    branchDeleted: record.branchDeleted,
    branchDeleteAttempted: record.branchDeleteAttempted,
    ffOutcome: record.ffOutcome,
    leftoversDeletedPaths: record.leftoversDeletedPaths,
    leftoverRemaining: record.leftoverRemaining,
    removalHolding: record.removalHolding,
    leftoversChanged: record.leftoversChanged,
    promptBusySuppressedFor: record.promptBusySuppressedFor,
    failureMessage: record.failureMessage,
  }
}

/** Pure wake-up admission decision: due retries and mid-flight resumes are
 * admitted without fresh-merge coordinate checks; terminal outcomes are
 * not (except an unconfirmed attempt still holding a `dispatchedStep`,
 * which must be admitted so the runner can reconcile it). */
export const cleanupWakeDecision = (input: {
  pendingPresent: boolean
  isResume: boolean
  declined: boolean
  outcome?: CleanupOutcomeKind
  dispatchedStep?: CleanupStep
  retryDue: boolean
  available: boolean
  ffRetry: boolean
  ffOnly: boolean
  fastForwardEnabled: boolean
  deleteEnabled: boolean
}): { admit: boolean } => {
  // FF-only retries are gated on the fast-forward setting and the verified
  // base alone — independently of branch-deletion consent: a durable
  // cleanup decline (recorded when branch deletion was off in the merge
  // dialog) or the delete-branch setting being off must never starve them.
  if (!input.pendingPresent) return { admit: false }
  if (input.declined && !input.ffOnly) return { admit: false }
  if (input.outcome === "failed" || input.outcome === "declined") return { admit: false }
  if (input.outcome === "unconfirmed" && input.dispatchedStep === undefined) return { admit: false }
  if (!input.retryDue) return { admit: false }
  if (input.ffOnly && !input.fastForwardEnabled) return { admit: false }
  if (!input.ffRetry && !input.ffOnly && !input.deleteEnabled) return { admit: false }
  if (!input.isResume && !input.available) return { admit: false }
  return { admit: true }
}

/** Whether the runner must take a fresh occupancy/idle read for this pass
 * (pure). Occupancy is read only at dispatch-boundary decisions (every
 * destructive step), the clean-tree move decision, and repeat-suppression
 * checks — never before the first leftover listing or first warning.
 * Canonical cleanup has no listing step, so its list step IS the switch
 * dispatch decision and always needs the read (unless a confirmation
 * prompt comes first). */
export const occupancyReadNeeded = (args: {
  step: CleanupStep
  checkout: CleanupCheckoutKind
  listedPresent: boolean
  listedCount: number
  confirmationPending: boolean
  busySuppressionPending: boolean
}): boolean => {
  switch (args.step) {
    case "delete-leftovers":
    case "move-session":
    case "switch-base":
    case "remove-worktree":
    case "delete-branch":
    case "fast-forward-base":
      return true
    case "prompt-user":
    case "settle":
      return false
    case "list-leftovers": {
      if (args.checkout === "canonical") return !args.confirmationPending
      if (!args.listedPresent) return false
      if (args.listedCount > 0) return args.busySuppressionPending
      return !args.confirmationPending
    }
  }
}

/** The step persisted when a run settles deferred/busy-suppressed: fresh
 * pre-relocation deferrals restart at listing, but a deferral at (or after)
 * the fast-forward step (e.g. reservation contention at `remove-worktree`)
 * preserves that pending step so wake resumes exactly there — never
 * re-entering `fast-forward-base` and never replaying a recorded FF. */
export const deferredPendingStep = (step: CleanupStep, outcome: CleanupOutcomeKind): CleanupStep =>
  (outcome === "busy-suppressed" || outcome === "deferred") &&
  step !== "remove-worktree" && step !== "delete-branch" && step !== "fast-forward-base"
    ? "list-leftovers"
    : step
