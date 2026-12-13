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

export const shouldRecordCleanupFailure = (branchDeleteAttempted: boolean, deleted: boolean): boolean => branchDeleteAttempted && !deleted

/** Backoff before the automatic cleanup loop retries a cleanup whose last
 * outcome was a retryable pre-mutation block (busy origin, dirty canonical
 * checkout, transient lookup failure). Poll cadence alone would otherwise
 * re-run the flow — and its toasts/records — on every fast poll. */
export const AUTO_CLEANUP_RETRY_MS = 5 * 60_000

export const autoCleanupRetryDue = (retryAt: number | undefined, now: number): boolean =>
  retryAt === undefined || retryAt <= now

/** Shape of a cleanup flow's outcome, as the automatic path needs it to
 * decide whether the one automatic attempt is spent. `terminal` marks
 * structural blocks unattended retries cannot clear (embedded repository,
 * verified identity/linkage mismatch, too many leftovers). A dismissed
 * confirmation dialog (`needsConfirmation`) also never mutated, and the
 * host settles Esc, click-outside, replacement, and window teardown
 * identically to Cancel — spending the window's only attempt on a dialog
 * nobody saw strands the cleanup, so it retries after the backoff above
 * like any other pre-mutation block (the caller refunds the attempt).
 * Anything else that never mutated — not deleted, branch delete never
 * attempted, session never moved — is likewise retryable. */
export interface CleanupFlowOutcome {
  deleted: boolean
  attempted: boolean
  moved?: boolean
  terminal?: boolean
  needsConfirmation?: boolean
  /** An automatic confirmation was suppressed because the origin session
   * is KNOWN busy (positive busy evidence, not merely unverifiable): the
   * user already answered once, so the retry must defer silently and
   * re-prompt when idle is observed — never record a "not confirmed"
   * outcome or park on the confirmation backoff. Like `needsConfirmation`
   * it never spends the attempt. */
  busySuppressed?: boolean
  /** Leftover paths were permanently deleted or archived (tree mutated)
   * even though branch deletion was not reached: manual/merge callers
   * persist a branch-delete-failed ledger entry on this alone, since no
   * recovery folder may exist to trigger recording via recoveryPaths. */
  leftoversChanged?: boolean
}

export const autoCleanupSpendsAttempt = (outcome: CleanupFlowOutcome): boolean =>
  outcome.deleted ||
  outcome.attempted ||
  outcome.moved === true ||
  outcome.terminal === true ||
  outcome.leftoversChanged === true

/** Decorates a settled cleanup-flow failure with leftover-mutation
 * evidence recorded where the disposal RPC returned: once any confirmed
 * deletion/archival happened (or an unknown-result deletion must be
 * treated conservatively as mutated), the failure carries
 * `leftoversChanged` so callers persist it and automatic cleanup spends
 * its attempt — and its message names the already-deleted files instead
 * of claiming the tree was left intact. A zero-mutation outcome is
 * returned untouched (never spends on its own), and evidence already on
 * the result is never cleared by a later no-op refusal. */
export const decorateLeftoversChanged = <T extends CleanupFlowOutcome & { message?: string }>(
  result: T,
  evidence: { mutated: boolean; deletedPaths: readonly string[] },
): T => {
  if (result.deleted) return result
  if (!evidence.mutated && !result.leftoversChanged) return result
  // Report only what the evidence verifies: confirmed deletions are named,
  // the actual blocker text is preserved with any "left it intact" claim
  // stripped (false once files were deleted/moved), and nothing is claimed
  // about the branch/worktree outcome — branch deletion may already have
  // been dispatched with an unconfirmed result.
  const note = evidence.deletedPaths.length ? `Leftover files already deleted (${evidence.deletedPaths.join(", ")}).` : ""
  const blocker = (result.message ?? "")
    .replace(/;?\s*(?:(?:tree and branch|old worktree|worktree|checkout and branch|tree|branch)\s+)?left (?:it )?intact:?/gi, (match) => match.includes(":") ? ": " : "")
    .replace(/\s{2,}/g, " ")
    .replace(/;\s*$/, "")
    .trim()
  const message = [note, blocker].filter(Boolean).join(" ")
  return { ...result, leftoversChanged: true, ...(message ? { message } : {}) }
}

export interface CleanupLedgerEntry {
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
 * should gain one (prompt-only, never quarantine consent) because its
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

/** Whether unattended quarantining may skip its confirmation at dispatch:
 * the live record consents, is bound to a non-empty arm ID, is still the
 * SAME arm captured at cleanup entry, and positive landed evidence names
 * that arm. The non-empty check matters: persisted records could in
 * principle carry consent with no armID, and `undefined === undefined`
 * against a missing tombstone must never authorize the skip. */
export const quarantineSkipAllowed = (
  live: { quarantineConsent: boolean; armID?: string } | undefined,
  entryArmID: string | undefined,
  landedArmID: string | undefined,
): boolean =>
  live?.quarantineConsent === true &&
  typeof live.armID === "string" && live.armID !== "" &&
  live.armID === entryArmID &&
  landedArmID === live.armID

/** The grant fields a pending-cleanup write produces for an existing
 * record. Arm-time writes replace the grant wholesale (a replacement arm
 * confirmed without quarantining must not inherit its predecessor's
 * consent); transition writes (no armID) preserve it; and an
 * UNVERIFIED arm acknowledgement — a delayed reply whose authoritative
 * read did not confirm it as the current arm — is insert-only: it may
 * create a fallback record but must never overwrite a newer grant
 * already stored for the same checkout (out-of-order replies). */
export const pendingCleanupFields = (
  existing: { armID?: string; quarantineConsent: boolean } | undefined,
  write: { armID?: string; quarantineConsent: boolean; insertOnly?: boolean },
): { armID?: string; quarantineConsent: boolean } => {
  if (!existing) return { armID: write.armID, quarantineConsent: write.quarantineConsent }
  if (write.insertOnly) return { armID: existing.armID, quarantineConsent: existing.quarantineConsent }
  if (write.armID !== undefined) return { armID: write.armID, quarantineConsent: write.quarantineConsent }
  return { armID: existing.armID, quarantineConsent: existing.quarantineConsent }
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
export type SymbolicProbeOutcome =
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

/** Whether a pending record's quarantine grant (recorded under `armID` at
 * arm time) must be REVOKED on positive evidence from the authoritative
 * arm list:
 * - landed evidence for the PR exists: revoked unless THIS arm landed it;
 * - else a live server arm exists: revoked unless it is still this arm.
 * Missing evidence (arm gone, nothing landed on record) does NOT revoke
 * here — evidence may still arrive (the landing arm records it) — but it
 * also does not authorize skipping the prompt: the dispatch check
 * requires a positive landed match, so the cleanup prompts until
 * evidence lands. Transition records carry no armID and never hold
 * consent: never revoked here (there is nothing to revoke). Repo
 * comparison is exact, matching `latestCleanupOutcome`. */
export const armGrantRevoked = (
  record: { repo: { host: string; owner: string; repo: string }; number: number; armID?: string },
  arms: readonly { repo: { host: string; owner: string; repo: string }; number: number; armID?: string }[],
  landed: readonly { repo: { host: string; owner: string; repo: string }; number: number; armID: string }[],
): boolean => {
  if (record.armID === undefined) return false
  const samePR = (candidate: { repo: { host: string; owner: string; repo: string }; number: number }): boolean =>
    candidate.number === record.number &&
    candidate.repo.host === record.repo.host && candidate.repo.owner === record.repo.owner && candidate.repo.repo === record.repo.repo
  const landedArm = landed.find(samePR)
  if (landedArm) return landedArm.armID !== record.armID
  const liveArm = arms.find(samePR)
  if (liveArm?.armID !== undefined) return liveArm.armID !== record.armID
  return false
}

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

export const baseCheckoutDecision = (checks: { differentTree: boolean; onBaseBranch: boolean; clean: boolean; cleanMessage?: string }): { move: boolean; message?: string } => {
  if (!checks.differentTree) return { move: false, message: "worktree is the canonical checkout; left it intact" }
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

type FastForwardResult = { fastForwarded: boolean; message?: string }
export const safeFastForward = (operation: Promise<FastForwardResult>): Promise<FastForwardResult> =>
  operation.catch((error: unknown) => ({
    fastForwarded: false,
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

/**
 * Whether the refresh loop should clean up a merged pull request without a
 * fresh per-merge confirmation. The standing "delete branch after merge"
 * setting is the consent: manual Muninn merges already confirm it in their
 * dialog, but a merge that landed on the forge (or through the armed
 * executor, which is repo-scoped and cannot touch the checkout) has no
 * dialog — without this, its local tree and branch survived until the user
 * noticed and cleaned up by hand. Still gated by `cleanupActionAvailable`
 * (merged, this session's repo, live branch and head) plus the caller's
 * once-per-PR-and-head attempt ledger and in-flight merge claim, and the
 * cleanup flows re-verify checkout, occupancy, linkage, and cleanliness
 * before anything is removed.
 */
export const autoCleanupCandidate = (args: {
  enabled: boolean
  pull: CleanupActionPull
  session?: CleanupActionSession
  attempted: boolean
  inFlight: boolean
}): boolean =>
  args.enabled &&
  !args.attempted &&
  cleanupActionAvailable({ pull: args.pull, session: args.session, inFlight: args.inFlight }).available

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

/** Entries present now that were not in the confirmed list, by path. */
export const newLeftoverEntries = (current: readonly LeftoverEntry[], confirmed: readonly LeftoverEntry[]): LeftoverEntry[] => {
  const seen = new Set(confirmed.map((entry) => entry.path))
  return current.filter((entry) => !seen.has(entry.path))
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
