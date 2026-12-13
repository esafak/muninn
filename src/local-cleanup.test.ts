import { describe, expect, test } from "bun:test"
import { armGrantRevoked, AUTO_CLEANUP_RETRY_MS, autoCleanupCandidate, autoCleanupRetryDue, autoCleanupSpendsAttempt, baseCheckoutDecision, branchDeletePushArgs, buildStagedIdentityMap, classifiedCheckoutKind, cleanFromCheck, cleanupActionAvailable, cleanupActionFresh, cleanupDecision, cleanupOutcomeRecorded, cleanupResultMessage, cleanupSessionMatches, collapseLeftoverEntries, containsPath, fastForwardDecision, formatLeftoverEntries, gitOutputLine, isCleanStatus, isSafeLeftoverPath, isSameRepo, isSymbolicBranchRef, leftoverCleanupOccupancyDecision, leftoverEntriesEqual, leftoverManifestEncoding, locateCheckout, locateCleanupProject, MAX_AUTO_RESUME_WAITS, newLeftoverEntries, originSessionInTree, parseLeftoverStatus, parseWorktreeList, PENDING_RESUME_WINDOW_MS, pendingCleanupFields, quarantineSkipAllowed, safeFastForward, selectCanonicalRemote, selectDirectRemote, sessionMoveConfirmed, shouldAutoResumeMerge, shouldFastForwardBase, shouldRecordCleanupFailure, shouldResumePendingCleanup, stagedNodeContained, symbolicProbeExitCode, symbolicProbeOutcome, treeRemovedBranchUnconfirmedMessage, untrackedFilesArg, worktreeKindOf, worktreeOccupancyDecision, decorateLeftoversChanged, type CleanupFlowOutcome } from "./local-cleanup"

describe("shouldResumePendingCleanup", () => {
  const now = 1_000_000_000_000
  const base = { priorArmed: false, serverArmPresent: false, landedPresent: false, pullMerged: true, liveMatch: true, cacheStamp: now, now }
  test("a landed tombstone resumes even without a prior GUI arm", () => {
    expect(shouldResumePendingCleanup({ ...base, landedPresent: true, cacheStamp: undefined })).toBe(true)
  })
  test("a prior arm plus a recent cache stamp resumes (arm confirmed under a previous plugin version)", () => {
    expect(shouldResumePendingCleanup({ ...base, priorArmed: true })).toBe(true)
    expect(shouldResumePendingCleanup({ ...base, priorArmed: true, cacheStamp: now - PENDING_RESUME_WINDOW_MS })).toBe(true)
  })
  test("historical merges never resume: stale stamp, no tombstone, no prior arm", () => {
    expect(shouldResumePendingCleanup({ ...base, priorArmed: true, cacheStamp: now - PENDING_RESUME_WINDOW_MS - 1 })).toBe(false)
    expect(shouldResumePendingCleanup({ ...base, cacheStamp: now })).toBe(false)
    expect(shouldResumePendingCleanup({ ...base, priorArmed: true, cacheStamp: undefined })).toBe(false)
  })
  test("a live server arm or a non-owned/unmerged pull never resumes", () => {
    expect(shouldResumePendingCleanup({ ...base, landedPresent: true, serverArmPresent: true })).toBe(false)
    expect(shouldResumePendingCleanup({ ...base, landedPresent: true, liveMatch: false })).toBe(false)
    expect(shouldResumePendingCleanup({ ...base, landedPresent: true, pullMerged: false })).toBe(false)
  })
  test("an unavailable arms read (undefined) is not evidence of no arm", () => {
    expect(shouldResumePendingCleanup({ ...base, landedPresent: true, serverArmPresent: undefined })).toBe(false)
    expect(shouldResumePendingCleanup({ ...base, priorArmed: true, serverArmPresent: undefined })).toBe(false)
  })
})

describe("buildStagedIdentityMap + stagedNodeContained", () => {
  const root = "/stage"
  const rootId = { dev: 1, ino: 10 }
  // Regression: a confirmed nested leftover (src/scratch.txt) stages into
  // a staging-created `src/` parent that is NOT in the collected plan —
  // without parent identities the ancestor walk finds nothing and the
  // deletion of an unchanged nested path always stops.
  test("nested leftover inside a tracked directory verifies when staging parents are mapped", () => {
    const plan = [{ target: `${root}/src/scratch.txt`, dev: 1, ino: 99 }]
    const parents = [{ target: `${root}/src`, dev: 1, ino: 50 }]
    const map = buildStagedIdentityMap(plan, parents)
    expect(map.get(`${root}/src`)).toEqual({ dev: 1, ino: 50 })
    expect(map.get(`${root}/src/scratch.txt`)).toEqual({ dev: 1, ino: 99 })
    expect(stagedNodeContained({
      nodeActual: { dev: 1, ino: 99, directory: false },
      nodeExpected: { dev: 1, ino: 99, directory: false },
      ancestorsActual: [
        { dev: 1, ino: 50, directory: true, symlink: false },
        { dev: 1, ino: 10, directory: true, symlink: false },
      ],
      ancestorsExpected: [map.get(`${root}/src`), rootId],
    })).toBe(true)
  })
  test("a missing parent identity or a swapped ancestor fails containment", () => {
    const plan = [{ target: `${root}/src/scratch.txt`, dev: 1, ino: 99 }]
    const map = buildStagedIdentityMap(plan, [])
    expect(stagedNodeContained({
      nodeActual: { dev: 1, ino: 99, directory: false },
      nodeExpected: { dev: 1, ino: 99, directory: false },
      ancestorsActual: [{ dev: 1, ino: 50, directory: true, symlink: false }],
      ancestorsExpected: [map.get(`${root}/src`)],
    })).toBe(false)
    expect(stagedNodeContained({
      nodeActual: { dev: 1, ino: 100, directory: false },
      nodeExpected: { dev: 1, ino: 99, directory: false },
      ancestorsActual: [],
      ancestorsExpected: [],
    })).toBe(false)
  })
})

describe("quarantineSkipAllowed", () => {
  test("allows only consent + same non-empty arm + matching landed evidence", () => {
    expect(quarantineSkipAllowed({ quarantineConsent: true, armID: "arm-a" }, "arm-a", "arm-a")).toBe(true)
    expect(quarantineSkipAllowed({ quarantineConsent: true, armID: "arm-a" }, "arm-a", "arm-b")).toBe(false)
    expect(quarantineSkipAllowed({ quarantineConsent: true, armID: "arm-a" }, "arm-b", "arm-a")).toBe(false)
    expect(quarantineSkipAllowed({ quarantineConsent: false, armID: "arm-a" }, "arm-a", "arm-a")).toBe(false)
    expect(quarantineSkipAllowed(undefined, "arm-a", "arm-a")).toBe(false)
  })
  test("regression: consent with a missing armID and no tombstone never skips (undefined === undefined hole)", () => {
    expect(quarantineSkipAllowed({ quarantineConsent: true }, undefined, undefined)).toBe(false)
    expect(quarantineSkipAllowed({ quarantineConsent: true, armID: "" }, "", "")).toBe(false)
    expect(quarantineSkipAllowed({ quarantineConsent: true }, undefined, "arm-a")).toBe(false)
  })
})

describe("isSymbolicBranchRef", () => {
  test("a symbolic-ref target means deletion would hit the target branch, not the alias", () => {
    expect(isSymbolicBranchRef("refs/heads/main")).toBe(true)
  })
  test("a plain branch ref (no symbolic target) is not symbolic", () => {
    expect(isSymbolicBranchRef(undefined)).toBe(false)
    expect(isSymbolicBranchRef("")).toBe(false)
    expect(isSymbolicBranchRef("  ")).toBe(false)
  })
})

describe("symbolicProbeOutcome", () => {
  test("exit 0 with a target is symbolic; documented exit 1 is direct", () => {
    expect(symbolicProbeOutcome({ stdout: "refs/heads/main\n", exitCode: 0 })).toEqual({ kind: "symbolic", target: "refs/heads/main" })
    expect(symbolicProbeOutcome({ exitCode: 1 })).toEqual({ kind: "direct" })
  })
  test("every other outcome is unknown (fail closed): fatal exits, timeouts, empty success output", () => {
    expect(symbolicProbeOutcome({ exitCode: 128 })).toEqual({ kind: "unknown" })
    expect(symbolicProbeOutcome({ exitCode: undefined })).toEqual({ kind: "unknown" })
    expect(symbolicProbeOutcome({ stdout: "", exitCode: 0 })).toEqual({ kind: "unknown" })
    expect(symbolicProbeOutcome({})).toEqual({ kind: "unknown" })
  })
})

describe("symbolicProbeExitCode", () => {
  test("a clean exit keeps its numeric code", () => {
    expect(symbolicProbeExitCode({ code: 1, killed: false, signal: null })).toBe(1)
    expect(symbolicProbeExitCode({ code: 128, killed: false, signal: null })).toBe(128)
  })
  test("regression: a timeout-killed child reporting code 1 is NOT trusted as exit 1", () => {
    // Bun/macOS verified shape: { code: 1, signal: null, killed: true } from a
    // SIGTERM-trapping child; Windows TerminateProcess produces the same shape.
    expect(symbolicProbeExitCode({ code: 1, signal: null, killed: true })).toBeUndefined()
    expect(symbolicProbeOutcome({ exitCode: symbolicProbeExitCode({ code: 1, signal: null, killed: true }) })).toEqual({ kind: "unknown" })
  })
  test("signalled and non-object failures yield undefined", () => {
    expect(symbolicProbeExitCode({ code: 1, signal: "SIGTERM" })).toBeUndefined()
    expect(symbolicProbeExitCode({ code: "1" })).toBeUndefined()
    expect(symbolicProbeExitCode(undefined)).toBeUndefined()
    expect(symbolicProbeExitCode("boom")).toBeUndefined()
  })
})

describe("branchDeletePushArgs", () => {
  const base = { directory: "/repo", branch: "feat/x", expectedHeadSha: "abc123" }
  const lease = ["-C", "/repo", "push", "--force-with-lease=refs/heads/feat/x:abc123", "/repo", ":refs/heads/feat/x"]
  test("hooks are skipped by default (omitted or explicit true)", () => {
    expect(branchDeletePushArgs(base)).toEqual(["-C", "/repo", "push", "--no-verify", ...lease.slice(3)])
    expect(branchDeletePushArgs({ ...base, skipHooks: true })).toEqual(["-C", "/repo", "push", "--no-verify", ...lease.slice(3)])
  })
  test("an explicit false runs the hooks (no --no-verify)", () => {
    expect(branchDeletePushArgs({ ...base, skipHooks: false })).toEqual(lease)
  })
})

describe("armGrantRevoked", () => {
  const repo = { host: "github.com", owner: "acme", repo: "app" }
  const record = { repo, number: 42, armID: "arm-a" }
  const arm = (armID: string) => ({ repo, number: 42, armID })
  const landed = (armID: string) => ({ repo, number: 42, armID })
  test("stands when this arm is the live arm or landed the merge", () => {
    expect(armGrantRevoked(record, [arm("arm-a")], [])).toBe(false)
    expect(armGrantRevoked(record, [], [landed("arm-a")])).toBe(false)
  })
  test("revoked when a different arm is live or landed the merge", () => {
    expect(armGrantRevoked(record, [arm("arm-b")], [])).toBe(true)
    expect(armGrantRevoked(record, [], [landed("arm-b")])).toBe(true)
    expect(armGrantRevoked(record, [arm("arm-a")], [landed("arm-b")])).toBe(true)
  })
  test("not revoked on missing evidence alone: dispatch still requires a positive landed match before skipping the prompt", () => {
    expect(armGrantRevoked(record, [], [])).toBe(false)
  })
  test("transition records without an arm are never revoked (they never hold consent)", () => {
    expect(armGrantRevoked({ repo, number: 42 }, [], [])).toBe(false)
  })
  test("evidence for another PR or repo does not count (no evidence for THIS PR: not revoked, dispatch still prompts)", () => {
    expect(armGrantRevoked(record, [{ repo, number: 43, armID: "arm-b" }], [])).toBe(false)
    expect(armGrantRevoked(record, [], [{ repo: { ...repo, repo: "other" }, number: 42, armID: "arm-a" }])).toBe(false)
  })
})

describe("pendingCleanupFields", () => {
  test("same-checkout out-of-order reply: an unverified acknowledgement never overwrites a newer grant", () => {
    // C armed (verified) and recorded its grant for this checkout; B's
    // reply arrives late and unverified. B's write must leave C intact.
    const existing = { armID: "arm-c", quarantineConsent: true }
    expect(pendingCleanupFields(existing, { armID: "arm-b", quarantineConsent: true, insertOnly: true }))
      .toEqual({ armID: "arm-c", quarantineConsent: true })
    expect(pendingCleanupFields(existing, { armID: "arm-b", quarantineConsent: false, insertOnly: true }))
      .toEqual({ armID: "arm-c", quarantineConsent: true })
  })
  test("insert-only still creates the fallback record when none exists", () => {
    expect(pendingCleanupFields(undefined, { armID: "arm-b", quarantineConsent: true, insertOnly: true }))
      .toEqual({ armID: "arm-b", quarantineConsent: true })
  })
  test("a verified arm-time write replaces the grant wholesale", () => {
    const existing = { armID: "arm-c", quarantineConsent: true }
    expect(pendingCleanupFields(existing, { armID: "arm-b", quarantineConsent: false }))
      .toEqual({ armID: "arm-b", quarantineConsent: false })
  })
  test("a transition write (no armID) preserves the existing grant", () => {
    const existing = { armID: "arm-c", quarantineConsent: true }
    expect(pendingCleanupFields(existing, { quarantineConsent: false }))
      .toEqual({ armID: "arm-c", quarantineConsent: true })
  })
})

describe("cleanupSessionMatches", () => {
  test("does not redirect an in-flight merge cleanup after switching sessions", () => {
    expect(cleanupSessionMatches("session-a", "session-b")).toBe(false)
    expect(cleanupSessionMatches("session-a", "session-a")).toBe(true)
  })
})

describe("baseCheckoutDecision", () => {
  test("moves only to a distinct, clean checkout on the PR base branch", () => {
    const ready = { differentTree: true, onBaseBranch: true, clean: true }
    expect(baseCheckoutDecision(ready)).toEqual({ move: true })
    expect(baseCheckoutDecision({ ...ready, differentTree: false }).move).toBe(false)
    expect(baseCheckoutDecision({ ...ready, onBaseBranch: false }).move).toBe(false)
    expect(baseCheckoutDecision({ ...ready, clean: false }).move).toBe(false)
  })

  test("surfaces the clean-check message on fail-closed vetoes without overriding earlier gates", () => {
    const ready = { differentTree: true, onBaseBranch: true, clean: false }
    expect(baseCheckoutDecision(ready)).toEqual({
      move: false,
      message: "canonical checkout has changes; worktree left intact",
    })
    expect(baseCheckoutDecision({ ...ready, cleanMessage: "git failed: timeout" })).toEqual({
      move: false,
      message: "git failed: timeout",
    })
    expect(baseCheckoutDecision({ ...ready, onBaseBranch: false, cleanMessage: "git failed: timeout" })).toEqual({
      move: false,
      message: "canonical checkout is not on the PR base branch; worktree left intact",
    })
    expect(baseCheckoutDecision({ ...ready, differentTree: false, cleanMessage: "git failed: timeout" })).toEqual({
      move: false,
      message: "worktree is the canonical checkout; left it intact",
    })
  })
})

describe("canonical tracked-only cleanliness", () => {
  test("selects the tracked-only flag for canonical gates and strict for removal", () => {
    expect(untrackedFilesArg(true)).toBe("--untracked-files=no")
    expect(untrackedFilesArg()).toBe("--untracked-files=all")
    expect(untrackedFilesArg(false)).toBe("--untracked-files=all")
  })

  test("classifies empty output as clean and any rows as dirty", () => {
    expect(isCleanStatus("")).toBe(true)
    expect(isCleanStatus(" M src/index.ts\n")).toBe(false)
    expect(isCleanStatus("?? .worktrees/feature/dependency-check-mode/\n")).toBe(false)
  })

  test("canonical gate moves on tracked-only clean and vetoes tracked dirt", () => {
    // Tracked-only `git status --untracked-files=no` suppresses `??` rows, so
    // the canonical gate sees "" while the strict removal gate would see the
    // untracked rows.
    const trackedOnlyClean = isCleanStatus("")
    expect(baseCheckoutDecision({ differentTree: true, onBaseBranch: true, clean: trackedOnlyClean })).toEqual({ move: true })
    const trackedDirty = isCleanStatus(" M src/index.ts\n")
    expect(baseCheckoutDecision({ differentTree: true, onBaseBranch: true, clean: trackedDirty })).toEqual({
      move: false,
      message: "canonical checkout has changes; worktree left intact",
    })
  })

  test("removal gate stays strict: untracked rows still veto", () => {
    const strictSeesUntracked = isCleanStatus("?? plan.md\n")
    expect(strictSeesUntracked).toBe(false)
    expect(
      cleanupDecision({ enabled: true, merged: true, sameRepo: true, managedWorktree: true, branchMatches: true, headMatches: true, clean: strictSeesUntracked }),
    ).toEqual({ remove: false, message: "local worktree has changes; left it intact" })
  })

  test("missing checkClean result is fail-closed", () => {
    expect(cleanFromCheck(undefined)).toBe(false)
    expect(cleanFromCheck({ clean: true })).toBe(true)
    expect(cleanFromCheck({ clean: false })).toBe(false)
    expect(baseCheckoutDecision({ differentTree: true, onBaseBranch: true, clean: cleanFromCheck(undefined) }).move).toBe(false)
  })
})

describe("sessionMoveConfirmed", () => {
  test("does not permit removal on an acknowledged but still-pending session move", () => {
    expect(sessionMoveConfirmed("/worktrees/feature", "/repo")).toBe(false)
    expect(sessionMoveConfirmed(undefined, "/repo")).toBe(false)
    expect(sessionMoveConfirmed("/repo", "/repo")).toBe(true)
  })
})

describe("worktreeOccupancyDecision", () => {
  test("moves only the origin session when it is the sole exact or nested occupant", () => {
    expect(worktreeOccupancyDecision([{ id: "origin", directory: "/tree" }], "origin", "/tree", false)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([{ id: "origin", directory: "/tree/sub" }], "origin", "/tree", false)).toEqual({ safe: true })
  })

  test("keeps an idle child origin visible to the sole-occupant check", () => {
    const origin = {
      id: "origin",
      parentID: "parent",
      outcome: "succeeded" as const,
      time: { busy: 10, idle: 10 },
      directory: "/tree",
    }
    expect(worktreeOccupancyDecision([origin], "origin", "/tree", false)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([
      origin,
      { id: "other", directory: "/tree/child" },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session uses the worktree; left it intact",
      otherSessionIDs: ["other"],
    })
  })

  test("ignores a child only when its last execution is terminal and idle", () => {
    const terminal = ["succeeded", "failed", "interrupted"] as const
    for (const outcome of terminal)
      expect(worktreeOccupancyDecision([
        { id: "origin", directory: "/tree" },
        {
          id: "finished-child",
          parentID: "origin",
          outcome,
          time: { busy: 10, idle: 10 },
          directory: "/tree/child",
        },
      ], "origin", "/tree", false)).toEqual({ safe: true })
  })

  test("archived idle sessions are closed history; archived busy or timing-unknown sessions stay protective", () => {
    const origin = { id: "origin", directory: "/tree" }
    const archivedIdle = { id: "arch", directory: "/tree/old", outcome: "succeeded" as const, time: { busy: 10, idle: 20, archived: 30 } }
    expect(worktreeOccupancyDecision([origin, archivedIdle], "origin", "/tree", false)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([origin, { ...archivedIdle, time: { idle: 20, archived: 30 } }], "origin", "/tree", false)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([origin, { ...archivedIdle, time: { busy: 30, idle: 20, archived: 25 } }], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session uses the worktree; left it intact",
      otherSessionIDs: ["arch"],
    })
    expect(worktreeOccupancyDecision([origin, { id: "arch", directory: "/tree/old", time: { archived: 30 } }], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session uses the worktree; left it intact",
      otherSessionIDs: ["arch"],
    })
    // An archived origin is stale evidence: the pre-move decision refuses
    // with the missing-origin message instead of passing as sole occupant.
    expect(worktreeOccupancyDecision([{ id: "origin", directory: "/tree", time: { busy: 10, idle: 20, archived: 30 } }], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "origin session is not confirmed as the sole worktree user; left it intact",
    })
  })

  test("keeps missing lifecycle data and active or independent sessions protective", () => {
    const child = { id: "child", parentID: "origin", directory: "/tree/child" }
    const cases = [
      { ...child, outcome: "succeeded" as const },
      { ...child, outcome: "succeeded" as const, time: { busy: 10 } },
      { ...child, outcome: "succeeded" as const, time: { idle: 10 } },
      { ...child, outcome: "succeeded" as const, time: { busy: 11, idle: 10 } },
      // Archived without outcome but idle-observed is closed history, not
      // protective — covered by the archived test above.
      { id: "independent", directory: "/tree/child", outcome: "succeeded" as const, time: { busy: 10, idle: 10 } },
    ]
    for (const session of cases)
      expect(worktreeOccupancyDecision([session], "origin", "/tree", false)).toEqual({
        safe: false,
        message: "another session uses the worktree; left it intact",
        otherSessionIDs: [session.id],
      })
  })

  test("ignoring a finished child does not hide a different active child", () => {
    expect(worktreeOccupancyDecision([
      { id: "origin", directory: "/tree" },
      { id: "finished", parentID: "origin", outcome: "succeeded", time: { busy: 10, idle: 10 }, directory: "/tree/finished" },
      { id: "running", parentID: "origin", outcome: "succeeded", time: { busy: 12, idle: 10 }, directory: "/tree/running" },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session uses the worktree; left it intact",
      otherSessionIDs: ["running"],
    })
  })

  test("after a confirmed move, ignores a stale origin entry but not another live occupant", () => {
    expect(worktreeOccupancyDecision([{ id: "origin", directory: "/tree" }], "origin", "/tree", true)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([
      { id: "origin", directory: "/tree" },
      { id: "other", directory: "/tree/child" },
    ], "origin", "/tree", true)).toEqual({
      safe: false,
      message: "another session still uses the old worktree; left it intact",
      otherSessionIDs: ["other"],
    })
    expect(worktreeOccupancyDecision([], "origin", "/tree", true)).toEqual({ safe: true })
  })

  test("a session found on a later page and a similarly prefixed sibling remain distinct", () => {
    const pages = [
      [{ id: "origin", directory: "/tree" }],
      [{ id: "sibling", directory: "/treehouse" }],
      [{ id: "nested", directory: "/tree/nested" }],
    ]
    expect(worktreeOccupancyDecision(pages.flat(), "origin", "/tree", false).safe).toBe(false)
    expect(worktreeOccupancyDecision([{ id: "origin", directory: "/tree" }, { id: "sibling", directory: "/treehouse" }], "origin", "/tree", false)).toEqual({ safe: true })
    expect(worktreeOccupancyDecision([], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "origin session is not confirmed as the sole worktree user; left it intact",
    })
  })
})

describe("locateCheckout", () => {
  const projects = [
    { canonical: "/repo", trees: ["/trees/a", "/trees/b"] },
    { canonical: "/other", trees: [] as string[] },
  ]

  test("routes linked worktrees, canonical checkouts, and unmanaged directories", () => {
    expect(locateCheckout(projects, "/trees/a")).toBe("worktree")
    expect(locateCheckout(projects, "/trees/b")).toBe("worktree")
    expect(locateCheckout(projects, "/repo")).toBe("canonical")
    expect(locateCheckout(projects, "/other")).toBe("canonical")
    expect(locateCheckout(projects, "/elsewhere")).toBe("unmanaged")
    expect(locateCheckout([], "/repo")).toBe("unmanaged")
  })

  test("matches exact directories, never prefixes", () => {
    expect(locateCheckout(projects, "/repo2")).toBe("unmanaged")
    expect(locateCheckout(projects, "/trees/a-child")).toBe("unmanaged")
    expect(locateCheckout(projects, "/trees")).toBe("unmanaged")
  })

  test("a registered-tree claim beats a canonical claim on the same directory", () => {
    const conflicting = [
      { canonical: "/shared", trees: [] as string[] },
      { canonical: "/other", trees: ["/shared"] },
    ]
    expect(locateCheckout(conflicting, "/shared")).toBe("worktree")
  })

  test("verified Git identity outranks conflicting listings", () => {
    const conflicting = [
      { canonical: "/shared", trees: [] as string[] },
      { canonical: "/other", trees: ["/shared"] },
    ]
    expect(locateCheckout(conflicting, "/shared", "main")).toBe("canonical")
    expect(locateCheckout(conflicting, "/other", "linked")).toBe("worktree")
    // Unavailable Git reads keep the listing route for manual callers.
    expect(locateCheckout(conflicting, "/shared", "unavailable")).toBe("worktree")
  })

  test("a project listing its own canonical checkout among its trees does not misroute it as a worktree", () => {
    // Live failure shape (PR #76 cleanup): the host's tree list includes the
    // main worktree, so the canonical dir appeared as its own project's tree
    // and routed canonical cleanup into the linked-worktree flow.
    const selfListed = [{ canonical: "/repo", trees: ["/repo", "/trees/a"] }]
    expect(locateCheckout(selfListed, "/repo")).toBe("canonical")
    expect(locateCheckout(selfListed, "/trees/a")).toBe("worktree")
  })
})

describe("worktreeKindOf", () => {
  test("git-dir equal to common dir is the main worktree", () => {
    expect(worktreeKindOf("/repo/.git", "/repo/.git")).toBe("main")
  })
  test("a per-worktree git dir under the common store is linked", () => {
    expect(worktreeKindOf("/repo/.git/worktrees/a", "/repo/.git")).toBe("linked")
  })
  test("either read missing is unavailable, never a guess", () => {
    expect(worktreeKindOf("", "/repo/.git")).toBe("unavailable")
    expect(worktreeKindOf("/repo/.git", "")).toBe("unavailable")
    expect(worktreeKindOf("", "")).toBe("unavailable")
  })
})

describe("classifiedCheckoutKind", () => {
  const resolved = (entries: Record<string, string | null>) => new Map(Object.entries(entries))
  test("a verified physical worktree match is conclusive even with a failed project list", () => {
    const projects = [
      { canonical: "/repo-a", trees: ["/trees/a"] },
      { canonical: "/repo-b", trees: [] as string[] },
    ]
    expect(
      classifiedCheckoutKind({
        projects,
        degraded: true,
        directory: "/trees/a",
        resolved: resolved({ "/trees/a": "/real/trees/a", "/repo-a": "/real/repo-a", "/repo-b": "/real/repo-b" }),
      }),
    ).toBe("worktree")
  })
  test("a canonical match with an unresolved tree path is unavailable", () => {
    const projects = [{ canonical: "/repo-a", trees: ["/trees/mystery"] }]
    expect(
      classifiedCheckoutKind({
        projects,
        degraded: false,
        directory: "/repo-a",
        resolved: resolved({ "/repo-a": "/real/repo-a", "/trees/mystery": null }),
      }),
    ).toBe("unavailable")
  })
  test("a canonical checkout listed in its own project's trees classifies canonical, not worktree", () => {
    const projects = [{ canonical: "/repo-a", trees: ["/repo-a", "/trees/a"] }]
    const all = resolved({ "/repo-a": "/real/repo-a", "/trees/a": "/real/trees/a" })
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/repo-a", resolved: all })).toBe("canonical")
    expect(classifiedCheckoutKind({ projects, degraded: true, directory: "/repo-a", resolved: all })).toBe("unavailable")
    expect(classifiedCheckoutKind({ projects, degraded: true, directory: "/trees/a", resolved: all })).toBe("worktree")
  })
  test("fully resolved reads classify normally, degraded canonical reads retry", () => {
    const projects = [{ canonical: "/repo-a", trees: ["/trees/a"] }]
    const all = resolved({ "/repo-a": "/real/repo-a", "/trees/a": "/real/trees/a" })
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/repo-a", resolved: all })).toBe("canonical")
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/elsewhere", resolved: new Map([...all, ["/elsewhere", "/elsewhere"]]) })).toBe("unmanaged")
    expect(classifiedCheckoutKind({ projects, degraded: true, directory: "/repo-a", resolved: all })).toBe("unavailable")
  })
  test("verified Git identity beats conflicting listings and degraded reads", () => {
    // Live failure shape: a sibling linked-worktree project lists the main
    // worktree among its trees, claiming the canonical checkout as a tree.
    const projects = [
      { canonical: "/repo-a", trees: ["/repo-a", "/trees/a"] },
      { canonical: "/trees/a", trees: ["/repo-a", "/trees/a"] },
    ]
    const all = resolved({ "/repo-a": "/real/repo-a", "/trees/a": "/real/trees/a" })
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/repo-a", resolved: all })).toBe("worktree")
    expect(classifiedCheckoutKind({ projects, degraded: true, directory: "/repo-a", resolved: all, gitKind: "main" })).toBe("canonical")
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/trees/a", resolved: all, gitKind: "linked" })).toBe("worktree")
    expect(classifiedCheckoutKind({ projects, degraded: false, directory: "/repo-a", resolved: all, gitKind: "unavailable" })).toBe("unavailable")
  })
})

describe("containsPath", () => {
  test("contains the root and nested paths, never siblings or parents", () => {
    expect(containsPath("/tree", "/tree")).toBe(true)
    expect(containsPath("/tree", "/tree/sub")).toBe(true)
    expect(containsPath("/tree", "/tree2")).toBe(false)
    expect(containsPath("/tree", "/tree2/sub")).toBe(false)
    expect(containsPath("/tree/sub", "/tree")).toBe(false)
    // The nested-base-checkout shape: a destination inside the removal root.
    expect(containsPath("/outer", "/outer/base")).toBe(true)
    expect(containsPath("/outer/base", "/outer")).toBe(false)
  })
})

describe("gitOutputLine", () => {
  test("strips exactly one terminator and preserves path bytes", () => {
    expect(gitOutputLine("/repo\n")).toBe("/repo")
    expect(gitOutputLine("/repo")).toBe("/repo")
    expect(gitOutputLine("/tree \n")).toBe("/tree ")
    // Git emits LF only: a literal CR before it is part of the path.
    expect(gitOutputLine("/tree\r\n")).toBe("/tree\r")
    expect(gitOutputLine("/tree\n\n")).toBe("/tree\n")
    expect(gitOutputLine("")).toBe("")
  })
})

describe("parseWorktreeList", () => {
  test("reads -z porcelain roots byte-exact, including trailing-space paths", () => {
    const output = "worktree /repo\0HEAD abc\0branch refs/heads/main\0\0worktree /tree \0HEAD abc\0detached\0\0"
    expect(parseWorktreeList(output)).toEqual(["/repo", "/tree "])
    expect(parseWorktreeList("")).toEqual([])
    expect(parseWorktreeList("HEAD abc\0")).toEqual([])
  })
})

describe("locateCleanupProject", () => {
  const projects = [
    { id: "project-a", canonical: "/repo-a", trees: ["/trees/a"] },
    { id: "project-b", canonical: "/repo-b", trees: ["/trees/b"] },
  ]

  test("selects the registered owner of a listed tree for host removal", () => {
    expect(locateCleanupProject(projects, "/trees/a", "/repo-b")).toEqual({ id: "project-a", canonical: "/repo-a", registered: true })
    expect(locateCleanupProject(projects, "/trees/b", undefined)).toEqual({ id: "project-b", canonical: "/repo-b", registered: true })
  })

  test("falls back to the session's own listed project for a manual worktree", () => {
    expect(locateCleanupProject(projects, "/manual/tree", "/repo-a")).toEqual({ id: "project-a", canonical: "/repo-a", registered: false })
  })

  test("resolves a canonical checkout to its own project before the session fallback", () => {
    expect(locateCleanupProject(projects, "/repo-b", "/repo-a")).toEqual({ id: "project-b", canonical: "/repo-b", registered: false })
    expect(locateCleanupProject(projects, "/repo-a", undefined)).toEqual({ id: "project-a", canonical: "/repo-a", registered: false })
  })

  test("a project listing its own canonical checkout among its trees does not claim it as registered", () => {
    const selfListed = [{ id: "project-a", canonical: "/repo-a", trees: ["/repo-a", "/trees/a"] }]
    expect(locateCleanupProject(selfListed, "/repo-a", undefined)).toEqual({ id: "project-a", canonical: "/repo-a", registered: false })
    expect(locateCleanupProject(selfListed, "/trees/a", undefined)).toEqual({ id: "project-a", canonical: "/repo-a", registered: true })
  })

  test("verified main identity ignores a sibling project's tree claim on the canonical checkout", () => {
    const siblingClaim = [
      { id: "project-a", canonical: "/repo-a", trees: ["/repo-a", "/trees/a"] },
      { id: "project-linked", canonical: "/trees/a", trees: ["/repo-a", "/trees/a"] },
    ]
    expect(locateCleanupProject(siblingClaim, "/repo-a", "/repo-a")).toEqual({ id: "project-linked", canonical: "/trees/a", registered: true })
    expect(locateCleanupProject(siblingClaim, "/repo-a", "/repo-a", "main")).toEqual({ id: "project-a", canonical: "/repo-a", registered: false })
    // Verified main with no owning project listed: undefined (callers
    // refuse), never gated on unrelated projects' tree listings.
    expect(locateCleanupProject([{ id: "project-x", canonical: "/elsewhere", trees: undefined }], "/repo-a", "/repo-a", "main")).toBeUndefined()
    expect(locateCleanupProject(siblingClaim, "/trees/a", "/repo-a", "linked")).toEqual({ id: "project-a", canonical: "/repo-a", registered: true })
    expect(locateCleanupProject(siblingClaim, "/repo-a", "/repo-a", "unavailable")).toEqual({ unknownRegistration: true })
  })

  test("fails closed without a listed session project or any match", () => {
    expect(locateCleanupProject(projects, "/manual/tree", undefined)).toBeUndefined()
    expect(locateCleanupProject(projects, "/manual/tree", "/unlisted")).toBeUndefined()
    expect(locateCleanupProject([], "/manual/tree", "/repo-a")).toBeUndefined()
  })

  test("a failed registration list is unknown, never proof of non-registration", () => {
    const withUnknown = [
      { id: "project-a", canonical: "/repo-a", trees: ["/trees/a"] },
      { id: "project-b", canonical: "/repo-b", trees: undefined },
    ]
    // The session fallback would match, but project-b's list is unread: raw
    // git removal must not proceed on an unproven non-registration.
    expect(locateCleanupProject(withUnknown, "/manual/tree", "/repo-a")).toEqual({ unknownRegistration: true })
    // A registered match and a canonical-owner match need no tree list.
    expect(locateCleanupProject(withUnknown, "/trees/a", "/repo-a")).toEqual({ id: "project-a", canonical: "/repo-a", registered: true })
    expect(locateCleanupProject(withUnknown, "/repo-b", "/repo-a")).toEqual({ id: "project-b", canonical: "/repo-b", registered: false })
  })

  test("matches exact directories, never prefixes", () => {
    expect(locateCleanupProject(projects, "/trees/a-child", undefined)).toBeUndefined()
    expect(locateCleanupProject(projects, "/trees", undefined)).toBeUndefined()
  })
})

describe("shouldRecordCleanupFailure", () => {
  test("records only a failed branch-deletion stage", () => {
    // Cleanup skipped or worktree removal rejected before the branch stage.
    expect(shouldRecordCleanupFailure(false, false)).toBe(false)
    // The branch deletion stage was invoked and returned failure.
    expect(shouldRecordCleanupFailure(true, false)).toBe(true)
    expect(shouldRecordCleanupFailure(true, true)).toBe(false)
  })
})

describe("fastForwardDecision", () => {
  const ready = { enabled: true, merged: true, onBaseBranch: true, clean: true, localOnly: 0, remoteOnly: 3 }

  test("fast-forwards only a clean base branch that is strictly behind the forge", () => {
    expect(fastForwardDecision(ready)).toEqual({ advance: true })
  })

  test("does nothing when disabled, unmerged, equal, dirty, on the wrong branch, or diverged/ahead", () => {
    const cases = [
      [{ enabled: false }, "fast-forward is disabled"],
      [{ merged: false }, "PR was not merged; local base left unchanged"],
      [{ remoteOnly: 0 }, "local base is already up to date"],
      [{ clean: false }, "local base checkout has changes"],
      [{ onBaseBranch: false }, "local checkout is not on the base branch"],
      [{ localOnly: 1 }, "local base has commits not present on the forge; left it unchanged"],
    ] as const
    for (const [override, message] of cases)
      expect(fastForwardDecision({ ...ready, ...override })).toEqual({ advance: false, message })
  })
})

describe("shouldFastForwardBase", () => {
  test("only runs after a successful merge when the setting is enabled", () => {
    expect(shouldFastForwardBase(false, true)).toBe(false)
    expect(shouldFastForwardBase(true, false)).toBe(false)
    expect(shouldFastForwardBase(true, true)).toBe(true)
  })
})

describe("safeFastForward", () => {
  test("turns a rejected local operation into a failure result without throwing", async () => {
    await expect(safeFastForward(Promise.reject(new Error("fetch failed")))).resolves.toEqual({
      fastForwarded: false,
      message: "local fast-forward failed: fetch failed",
    })
  })
})

describe("cleanupDecision", () => {
  const ready = {
    enabled: true,
    merged: true,
    sameRepo: true,
    managedWorktree: true,
    branchMatches: true,
    headMatches: true,
    clean: true,
  }

  test("allows only a successful merge of the matching clean managed worktree", () => {
    expect(cleanupDecision(ready)).toEqual({ remove: true })
  })

  test("skips disabled cleanup, failed merges, and unsafe targets", () => {
    const cases = [
      [{ enabled: false }, "local cleanup is disabled"],
      [{ merged: false }, "PR was not merged; local worktree left intact"],
      [{ sameRepo: false }, "PR belongs to another repository; local worktree left intact"],
      [{ managedWorktree: false }, "session is not in a registered OpenCode worktree; left it intact"],
      [{ branchMatches: false }, "local worktree is not on the PR branch; left it intact"],
      [{ headMatches: false }, "local branch differs from the merged PR head; left it intact"],
      [{ clean: false }, "local worktree has changes; left it intact"],
    ] as const
    for (const [override, message] of cases)
      expect(cleanupDecision({ ...ready, ...override })).toEqual({ remove: false, message })
  })
})

describe("cleanupResultMessage", () => {
  test("distinguishes complete, partial, and skipped cleanup", () => {
    expect(cleanupResultMessage(true, true)).toBe("local tree and branch deleted")
    expect(cleanupResultMessage(true, false, "branch not safely deletable")).toBe("worktree removed; local branch kept: branch not safely deletable")
    expect(cleanupResultMessage(false, false, "worktree was dirty")).toBe("worktree was dirty")
    expect(cleanupResultMessage(true, true, undefined, true)).toBe("session switched to the base checkout; local tree and branch deleted")
    expect(cleanupResultMessage(false, false, "removal failed", true)).toBe("session switched to the base checkout; old worktree left intact: removal failed")
  })
})

describe("parseLeftoverStatus", () => {
  test("parses only untracked and ignored status rows", () => {
    expect(parseLeftoverStatus("?? docs/\0!! build/\0 M src/index.ts\0!! .env\0")).toEqual([
      { path: "docs/", kind: "untracked" },
      { path: "build/", kind: "ignored" },
      { path: ".env", kind: "ignored" },
    ])
    expect(parseLeftoverStatus("")).toEqual([])
  })

  test("consumes the second path field of tracked rename rows", () => {
    // A rename target literally starting with "??" must not become a bogus
    // untracked entry from the rename's second NUL record.
    expect(parseLeftoverStatus("R  old/name.txt\0??evil.txt\0?? real.txt\0")).toEqual([
      { path: "real.txt", kind: "untracked" },
    ])
  })
})

describe("collapseLeftoverEntries", () => {
  test("collapses entries nested under a topmost path", () => {
    expect(collapseLeftoverEntries([
      { path: "docs/plans/plan.md", kind: "ignored", files: 1 },
      { path: "docs/", kind: "untracked", files: 3 },
      { path: "docs/", kind: "ignored", files: 3 },
      { path: "src/new.txt", kind: "untracked", files: 1 },
    ])).toEqual([
      { path: "docs/", kind: "untracked", files: 3 },
      { path: "src/new.txt", kind: "untracked", files: 1 },
    ])
  })
})

describe("isSafeLeftoverPath", () => {
  test("accepts only safe relative leftover paths", () => {
    for (const path of ["docs/plans/plan.md", "build/", ".env", "src/new file.txt"])
      expect(isSafeLeftoverPath(path)).toBe(true)
    for (const path of ["", ".", "/absolute", "C:\\repo\\file", "../outside", "a/../../b", ".git/config", "a/./b"])
      expect(isSafeLeftoverPath(path)).toBe(false)
  })
})

describe("newLeftoverEntries", () => {
  test("finds paths that appeared after confirmation", () => {
    const confirmed = [{ path: "build/", kind: "ignored" as const, files: 2 }]
    expect(newLeftoverEntries([{ path: "new.txt", kind: "untracked" as const, files: 1 }, ...confirmed], confirmed))
      .toEqual([{ path: "new.txt", kind: "untracked", files: 1 }])
    expect(newLeftoverEntries(confirmed, confirmed)).toEqual([])
  })
})

describe("leftoverManifestEncoding", () => {
  test("distinguishes different plans that naive joining would conflate", () => {
    const one = [{ path: "a\nf:3:foo", directory: false }]
    const two = [
      { path: "a", directory: false },
      { path: "foo", directory: false },
    ]
    expect(leftoverManifestEncoding(one)).not.toBe(leftoverManifestEncoding(two))
    expect(leftoverManifestEncoding([{ path: "ab", directory: false }, { path: "c", directory: false }]))
      .not.toBe(leftoverManifestEncoding([{ path: "a", directory: false }, { path: "bc", directory: false }]))
    // Directory vs file at the same path is a different plan.
    expect(leftoverManifestEncoding([{ path: "build", directory: true }]))
      .not.toBe(leftoverManifestEncoding([{ path: "build", directory: false }]))
    // Order-independent: the same plan encoded from any traversal order matches.
    expect(leftoverManifestEncoding([...two].reverse())).toBe(leftoverManifestEncoding(two))
  })
})

describe("leftoverEntriesEqual", () => {
  test("binds consent to paths, kinds, counts, and embedded-repo flags", () => {
    const confirmed = [
      { path: "build/", kind: "ignored" as const, files: 2 },
      { path: "docs/", kind: "untracked" as const, files: 1 },
    ]
    expect(leftoverEntriesEqual([...confirmed].reverse(), confirmed)).toBe(true)
    // A directory that gained a file while the dialog was open changed scope.
    expect(leftoverEntriesEqual([
      { path: "build/", kind: "ignored", files: 3 },
      { path: "docs/", kind: "untracked", files: 1 },
    ], confirmed)).toBe(false)
    expect(leftoverEntriesEqual([
      { path: "build/", kind: "ignored", files: 2, embeddedRepo: true },
      { path: "docs/", kind: "untracked", files: 1 },
    ], confirmed)).toBe(false)
    // Same count, different child under the directory: the manifest differs.
    expect(leftoverEntriesEqual([
      { path: "build/", kind: "ignored", files: 2, manifest: "other-children" },
      { path: "docs/", kind: "untracked", files: 1 },
    ], [{ path: "build/", kind: "ignored", files: 2, manifest: "original-children" }, confirmed[1]!])).toBe(false)
    expect(leftoverEntriesEqual([{ path: "build/", kind: "ignored", files: 2 }], confirmed)).toBe(false)
  })
})

describe("formatLeftoverEntries", () => {
  test("formats sorted paths with counts and truncation", () => {
    const entries = [
      { path: "server/build/", kind: "ignored" as const, files: 9146 },
      { path: "docs/plans/plan.md", kind: "untracked" as const, files: 1 },
      { path: ".env", kind: "ignored" as const, files: 1 },
    ]
    expect(formatLeftoverEntries(entries)).toBe(".env (ignored); docs/plans/plan.md (untracked); server/build/ (ignored, 9146 files)")
    expect(formatLeftoverEntries(entries, 2)).toBe(".env (ignored); docs/plans/plan.md (untracked); and 1 more path")
    expect(formatLeftoverEntries([{ path: "vendor/repo/", kind: "untracked" as const, files: 1, embeddedRepo: true }]))
      .toBe("vendor/repo/ (untracked, embedded repository)")
  })
})

describe("leftoverCleanupOccupancyDecision", () => {
  const idle = { busy: 10, idle: 20 }
  const busy = { busy: 30, idle: 20 }

  test("allows the prompt when every occupant is idle, flagging other sessions", () => {
    expect(leftoverCleanupOccupancyDecision([{ id: "origin", directory: "/tree", time: idle }], "origin", "/tree", false))
      .toEqual({ safe: true, otherSessions: false, otherSessionIDs: [] })
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: idle },
      { id: "other", directory: "/tree/sub", time: idle },
    ], "origin", "/tree", false)).toEqual({ safe: true, otherSessions: true, otherSessionIDs: ["other"] })
  })

  test("vetoes the prompt when any occupant is busy or unconfirmed", () => {
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: idle },
      { id: "other", directory: "/tree", time: busy },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session is active in the worktree; left it intact",
      otherSessions: true,
      otherSessionIDs: ["other"],
    })
    expect(leftoverCleanupOccupancyDecision([{ id: "other", directory: "/tree", time: idle }], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "origin session is not confirmed in the worktree; left it intact",
      otherSessions: true,
      otherSessionIDs: ["other"],
    })
  })

  test("ignores the origin after it has moved out", () => {
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: busy },
      { id: "other", directory: "/tree", time: idle },
    ], "origin", "/tree", true)).toEqual({ safe: true, otherSessions: true, otherSessionIDs: ["other"] })
  })

  test("archived idle sessions are closed history; archived busy or timing-unknown sessions stay protective", () => {
    const archivedIdle = { id: "arch", directory: "/tree/old", time: { busy: 10, idle: 20, archived: 30 } }
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: idle },
      archivedIdle,
    ], "origin", "/tree", false)).toEqual({ safe: true, otherSessions: false, otherSessionIDs: [] })
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: idle },
      { ...archivedIdle, time: { busy: 30, idle: 20, archived: 25 } },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session is active in the worktree; left it intact",
      otherSessions: true,
      otherSessionIDs: ["arch"],
    })
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: idle },
      { id: "arch", directory: "/tree/old", time: { archived: 30 } },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "another session is active in the worktree; left it intact",
      otherSessions: true,
      otherSessionIDs: ["arch"],
    })
    // An archived origin is not confirmed presence, even when idle.
    expect(leftoverCleanupOccupancyDecision([
      { id: "origin", directory: "/tree", time: { busy: 10, idle: 20, archived: 30 } },
    ], "origin", "/tree", false)).toEqual({
      safe: false,
      message: "origin session is not confirmed in the worktree; left it intact",
      otherSessions: false,
      otherSessionIDs: [],
    })
  })
})

describe("originSessionInTree", () => {
  test("requires both the origin ID and an in-tree location", () => {
    const sessions = [
      { id: "origin", directory: "/repo" },
      { id: "other", directory: "/tree/sub" },
    ]
    // Origin correctly at the base checkout after its move: not in the tree.
    expect(originSessionInTree(sessions, "origin", "/tree")).toBe(false)
    expect(originSessionInTree([{ id: "origin", directory: "/tree/sub" }], "origin", "/tree")).toBe(true)
    expect(originSessionInTree(sessions, "other", "/tree")).toBe(true)
    expect(originSessionInTree([], "origin", "/tree")).toBe(false)
  })
})

describe("shouldAutoResumeMerge", () => {
  test("resumes only while the originating session is current and the wait bound lasts", () => {
    expect(MAX_AUTO_RESUME_WAITS).toBe(20)
    expect(shouldAutoResumeMerge({ sessionCurrent: true, waitsUsed: 0 })).toBe(true)
    expect(shouldAutoResumeMerge({ sessionCurrent: true, waitsUsed: MAX_AUTO_RESUME_WAITS - 1 })).toBe(true)
    expect(shouldAutoResumeMerge({ sessionCurrent: true, waitsUsed: MAX_AUTO_RESUME_WAITS })).toBe(false)
    expect(shouldAutoResumeMerge({ sessionCurrent: false, waitsUsed: 0 })).toBe(false)
  })
})

describe("remote selection (renames)", () => {
  const expected = { host: "github.com", owner: "esafak", repo: "kotlin-tsgen" }
  const stale = { host: "github.com", owner: "esafak", repo: "kotlinx-serialization-typescript-generator" }

  test("direct match is case-insensitive and first wins", () => {
    expect(selectDirectRemote([{ name: "origin", remote: expected }], expected)).toBe("origin")
    expect(selectDirectRemote([{ name: "origin", remote: { ...expected, owner: "ESafak", repo: "Kotlin-Tsgen" } }], expected)).toBe("origin")
    expect(selectDirectRemote([{ name: "unrelated", remote: { host: "github.com", owner: "other", repo: "repo" } }], expected)).toBeUndefined()
    expect(selectDirectRemote([{ name: "broken", remote: undefined }], expected)).toBeUndefined()
  })

  test("canonical match tolerates a stale alias without blocking later candidates", () => {
    const candidates = [
      { name: "upstream", remote: { host: "github.com", owner: "other", repo: "repo" } },
      { name: "origin", remote: stale },
      { name: "backup", remote: stale },
    ]
    expect(selectCanonicalRemote(candidates, expected, new Map())).toBeUndefined()
    expect(selectCanonicalRemote(candidates, expected, new Map([["origin", undefined], ["backup", expected]]))).toBe("backup")
    expect(selectCanonicalRemote(candidates, expected, new Map([["origin", expected]]))).toBe("origin")
  })

  test("canonical match stays same-host and case-insensitive", () => {
    const otherHost = [{ name: "origin", remote: stale }]
    expect(selectCanonicalRemote(otherHost, { ...expected, host: "ghe.example" }, new Map([["origin", expected]]))).toBeUndefined()
    expect(isSameRepo({ ...expected, repo: "KOTLIN-TSGEN" }, expected)).toBe(true)
    expect(isSameRepo(stale, expected)).toBe(false)
  })
})

describe("cleanupActionAvailable", () => {
  const repo = { host: "github.com", owner: "acme", repo: "app" }
  const pull = { state: "merged", headBranch: "feature", headSha: "abc123", repo }
  const session = { repo, branch: "feature", headSha: "abc123" }
  test("offers cleanup for a session-owned merged pull request", () => {
    expect(cleanupActionAvailable({ pull, session, inFlight: false })).toEqual({ available: true })
  })
  test("a head-SHA match on another branch is not enough for this action", () => {
    expect(cleanupActionAvailable({ pull, session: { ...session, branch: "other" }, inFlight: false })).toEqual({
      available: false,
      reason: "checkout is not on the pull request branch at the merged head",
    })
  })
  test("withholds the action when the pull request is not merged", () => {
    for (const state of ["open", "draft", "closed"])
      expect(cleanupActionAvailable({ pull: { ...pull, state }, session, inFlight: false }).available).toBe(false)
  })
  test("withholds the action while one is already in flight", () => {
    expect(cleanupActionAvailable({ pull, session, inFlight: true })).toEqual({ available: false, reason: "cleanup already in progress" })
  })
  test("withholds the action for another repository", () => {
    expect(cleanupActionAvailable({ pull, session: { ...session, repo: { ...repo, repo: "other" } }, inFlight: false }).available).toBe(false)
    expect(cleanupActionAvailable({ pull, session: { branch: "feature", headSha: "abc123" }, inFlight: false }).available).toBe(false)
  })
  test("withholds the action when the checkout left the pull request branch", () => {
    expect(cleanupActionAvailable({ pull, session: { ...session, branch: "main", headSha: "def456" }, inFlight: false })).toEqual({
      available: false,
      reason: "checkout is not on the pull request branch at the merged head",
    })
    expect(cleanupActionAvailable({ pull, session: { ...session, branch: "main", headSha: null }, inFlight: false }).available).toBe(false)
  })
})

describe("autoCleanupCandidate", () => {
  const repo = { host: "github.com", owner: "acme", repo: "app" }
  const pull = { state: "merged", headBranch: "feature", headSha: "abc123", repo }
  const session = { repo, branch: "feature", headSha: "abc123" }
  const base = { enabled: true, pull, session, attempted: false, inFlight: false }
  test("candidates a session-owned merged pull request when delete-branch is on", () => {
    expect(autoCleanupCandidate(base)).toBe(true)
  })
  test("never candidates with the setting off, an attempt spent, or a merge in flight", () => {
    expect(autoCleanupCandidate({ ...base, enabled: false })).toBe(false)
    expect(autoCleanupCandidate({ ...base, attempted: true })).toBe(false)
    expect(autoCleanupCandidate({ ...base, inFlight: true })).toBe(false)
  })
  test("inherits the session-ownership gates", () => {
    expect(autoCleanupCandidate({ ...base, pull: { ...pull, state: "open" } })).toBe(false)
    expect(autoCleanupCandidate({ ...base, session: { ...session, branch: "main" } })).toBe(false)
    expect(autoCleanupCandidate({ ...base, session: { ...session, headSha: "def456" } })).toBe(false)
    expect(autoCleanupCandidate({ ...base, session: undefined })).toBe(false)
  })
})

describe("autoCleanupSpendsAttempt", () => {
  const base = { deleted: false, attempted: false }
  test("a pre-mutation block that never mutated is retryable", () => {
    expect(autoCleanupSpendsAttempt(base)).toBe(false)
    expect(autoCleanupSpendsAttempt({ ...base, moved: false })).toBe(false)
  })
  test("deletion, a branch-delete attempt, or a session move spends it", () => {
    expect(autoCleanupSpendsAttempt({ ...base, deleted: true })).toBe(true)
    expect(autoCleanupSpendsAttempt({ ...base, attempted: true })).toBe(true)
    expect(autoCleanupSpendsAttempt({ ...base, moved: true })).toBe(true)
  })
  test("structural terminals spend it", () => {
    expect(autoCleanupSpendsAttempt({ ...base, terminal: true })).toBe(true)
  })
  test("an unconfirmed dialog does not spend it: the host settles teardown like Cancel, so the attempt refunds and retries after backoff", () => {
    expect(autoCleanupSpendsAttempt({ ...base, needsConfirmation: true })).toBe(false)
  })
  test("a busy-suppressed prompt does not spend it: the user already answered, so the attempt refunds silently and re-prompts when idle", () => {
    expect(autoCleanupSpendsAttempt({ ...base, busySuppressed: true })).toBe(false)
  })
  test("leftovers already deleted or archived spend it: the tree was mutated", () => {
    expect(autoCleanupSpendsAttempt({ ...base, leftoversChanged: true })).toBe(true)
  })
})

describe("decorateLeftoversChanged", () => {
  const refusal: CleanupFlowOutcome & { message: string } = { deleted: false, attempted: false, moved: false, message: "local worktree has leftover files; left it intact" }
  test("a successful leaf deletion followed by a pre-move refusal is reported as mutated, naming the deleted files without unverified intact/branch claims", () => {
    const decorated = decorateLeftoversChanged(refusal, { mutated: true, deletedPaths: ["dist/app.js"] })
    expect(decorated.leftoversChanged).toBe(true)
    expect(decorated.message).toContain("Leftover files already deleted (dist/app.js).")
    expect(decorated.message).toContain("local worktree has leftover files")
    expect(decorated.message).not.toContain("left it intact")
    expect(decorated.message).not.toContain("branch kept")
    expect(autoCleanupSpendsAttempt(decorated)).toBe(true)
  })
  test("a missing blocker message returns the deletion note by itself, without trailing whitespace", () => {
    const silent: CleanupFlowOutcome & { message?: string } = { deleted: false, attempted: false, moved: false }
    expect(decorateLeftoversChanged(silent, { mutated: true, deletedPaths: ["x.txt"] }).message).toBe("Leftover files already deleted (x.txt).")
  })
  test("a later no-op refusal does not clear earlier mutation evidence", () => {
    const already = { ...refusal, leftoversChanged: true }
    expect(decorateLeftoversChanged(already, { mutated: false, deletedPaths: [] }).leftoversChanged).toBe(true)
  })
  test("zero-mutation outcomes pass through untouched and do not spend", () => {
    const decorated = decorateLeftoversChanged(refusal, { mutated: false, deletedPaths: [] })
    expect(decorated).toEqual(refusal)
    expect(autoCleanupSpendsAttempt(decorated)).toBe(false)
  })
  test("conservative unknown-result evidence spends without claiming confirmed deletions or an intact tree", () => {
    const decorated = decorateLeftoversChanged(refusal, { mutated: true, deletedPaths: [] })
    expect(decorated.leftoversChanged).toBe(true)
    expect(decorated.message).not.toContain("already deleted")
    expect(decorated.message).not.toContain("left it intact")
    expect(decorated.message).toContain("local worktree has leftover files")
  })
  test("regression: the unconfirmed branch-delete catch message makes no branch-kept claim after decoration", () => {
    const unconfirmed = treeRemovedBranchUnconfirmedMessage("branch deletion failed or could not be confirmed: connection lost", true)
    expect(unconfirmed).not.toContain("branch kept")
    const decorated = decorateLeftoversChanged(
      { deleted: false, attempted: true, moved: true, message: unconfirmed },
      { mutated: true, deletedPaths: ["x.txt"] },
    )
    expect(decorated.message).toContain("Leftover files already deleted (x.txt).")
    expect(decorated.message).toContain("could not be confirmed")
    expect(decorated.message).not.toContain("branch kept")
    expect(decorated.message).not.toContain("left it intact")
  })
  test("successful cleanups are never decorated", () => {
    const done = { deleted: true, attempted: true, moved: true, message: "local tree and branch deleted" }
    expect(decorateLeftoversChanged(done, { mutated: true, deletedPaths: ["x.txt"] })).toEqual(done)
  })
})

describe("autoCleanupRetryDue", () => {
  test("is due immediately without a scheduled retry, and at the deadline", () => {
    expect(autoCleanupRetryDue(undefined, 1_000)).toBe(true)
    expect(autoCleanupRetryDue(2_000, 2_000)).toBe(true)
    expect(autoCleanupRetryDue(2_000, 3_000)).toBe(true)
  })
  test("waits out the backoff window", () => {
    expect(autoCleanupRetryDue(1_000 + AUTO_CLEANUP_RETRY_MS, 1_000)).toBe(false)
  })
})

describe("cleanupOutcomeRecorded", () => {
  const repo = { host: "github.com", owner: "acme", repo: "app" }
  const entries = [{ at: 1_000, repo, number: 42, kind: "cleanup-failed", detail: "canonical checkout has changes; worktree left intact" }]
  test("matches the latest outcome for the same PR, kind, and detail only", () => {
    expect(cleanupOutcomeRecorded(entries, repo, 42, "cleanup-failed", "canonical checkout has changes; worktree left intact")).toBe(true)
    expect(cleanupOutcomeRecorded(entries, repo, 42, "cleanup-failed", "another reason")).toBe(false)
    expect(cleanupOutcomeRecorded(entries, repo, 43, "cleanup-failed", "canonical checkout has changes; worktree left intact")).toBe(false)
    expect(cleanupOutcomeRecorded(entries, repo, 42, "branch-delete-failed", "canonical checkout has changes; worktree left intact")).toBe(false)
    expect(cleanupOutcomeRecorded(entries, { ...repo, owner: "other" }, 42, "cleanup-failed", "canonical checkout has changes; worktree left intact")).toBe(false)
  })
  test("a blocker that changed and recurs is not suppressed by its older entry", () => {
    const sequence = [
      { at: 3_000, repo, number: 42, kind: "branch-delete-failed", detail: "reason B" },
      { at: 2_000, repo, number: 42, kind: "cleanup-failed", detail: "reason B" },
      { at: 1_000, repo, number: 42, kind: "cleanup-failed", detail: "reason A" },
    ]
    expect(cleanupOutcomeRecorded(sequence, repo, 42, "cleanup-failed", "reason A")).toBe(false)
    expect(cleanupOutcomeRecorded(sequence, repo, 42, "branch-delete-failed", "reason B")).toBe(true)
  })
  test("same-timestamp ties keep the first entry in ledger order", () => {
    const tied = [
      { at: 5_000, repo, number: 42, kind: "cleanup-failed", detail: "reason A" },
      { at: 5_000, repo, number: 42, kind: "cleanup-failed", detail: "reason B" },
    ]
    expect(cleanupOutcomeRecorded(tied, repo, 42, "cleanup-failed", "reason A")).toBe(true)
    expect(cleanupOutcomeRecorded(tied, repo, 42, "cleanup-failed", "reason B")).toBe(false)
  })
})

describe("cleanupActionFresh", () => {
  const confirmed = { sessionID: "s1", directory: "/work/app", physical: "/real/app", repo: { host: "github.com", owner: "acme", repo: "app" } }
  const current = { ...confirmed }
  test("a fully matching confirmation is fresh", () => {
    expect(cleanupActionFresh({ confirmed, current })).toEqual({ fresh: true })
  })
  test("any drift in identity fails closed with a specific message", () => {
    expect(cleanupActionFresh({ confirmed, current: { ...current, sessionID: "s2" } })).toEqual({
      fresh: false,
      message: "active session changed; local checkout left intact",
    })
    expect(cleanupActionFresh({ confirmed, current: { ...current, directory: "/work/other" } })).toEqual({
      fresh: false,
      message: "session moved directories; local checkout left intact",
    })
    expect(cleanupActionFresh({ confirmed, current: { ...current, physical: "/real/elsewhere" } })).toEqual({
      fresh: false,
      message: "local checkout identity changed; left it intact",
    })
    expect(cleanupActionFresh({ confirmed, current: { ...current, physical: null } })).toEqual({
      fresh: false,
      message: "local checkout identity changed; left it intact",
    })
    expect(cleanupActionFresh({ confirmed, current: { ...current, repo: { ...current.repo, repo: "other" } } })).toEqual({
      fresh: false,
      message: "session repository changed; local checkout left intact",
    })
    expect(cleanupActionFresh({ confirmed, current: { ...current, repo: undefined } })).toEqual({
      fresh: false,
      message: "session repository changed; local checkout left intact",
    })
  })
  test("branch and head are not the confirm check's business", () => {
    // Only the final git gate can verify them; a background poll clearing
    // transient values must not veto an unchanged checkout, and drift there
    // fails closed at the gate instead of here.
    const drifted = { ...current, branch: "main", headSha: "def456" }
    expect(cleanupActionFresh({ confirmed, current: drifted })).toEqual({ fresh: true })
  })
})
