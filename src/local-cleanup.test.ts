import { describe, expect, test } from "bun:test"
import { advanceCleanupAttempt, armSubmissionOutcome, attemptFromPendingRecord, AUTO_CLEANUP_RETRY_MS, autoCleanupRetryDue, baseCheckoutDecision, branchDeletePushArgs, buildStagedIdentityMap, classifiedCheckoutKind, cleanFromCheck, cleanupActionAvailable, cleanupActionFresh, cleanupDecision, cleanupOutcomeRecorded, cleanupWakeDecision, cleanupResultMessage, cleanupSessionMatches, collapseLeftoverEntries, containsPath, deferredPendingStep, deriveArmedState, disarmOutcomeDecision, disarmStatusFor, fastForwardDecision, fastForwardOutcomeOf, formatLeftoverEntries, refusedFastForwardOutcome, gitOutputLine, isResumedCleanupRecord, isCleanStatus, isSafeLeftoverPath, isSameRepo, isSymbolicBranchRef, jsonReady, leftoverCleanupOccupancyDecision, leftoverEntriesEqual, leftoverManifestEncoding, leftoverManifestKey, locateCheckout, locateCleanupProject, MAX_AUTO_RESUME_WAITS, nextCleanupAction, nextRetrySchedule, occupancyFacts, occupancyReadNeeded, originSessionInTree, PENDING_CLEANUP_CHECKPOINT_KEYS, pendingCleanupCheckpoint, parseLeftoverStatus, parseWorktreeList, PENDING_RESUME_WINDOW_MS, pendingCleanupFields, pollSubmissionOutcome, pullStateKey, rebasedLeftoverPath, reconcileCleanupAttempt, deleteLeftoversReply, heldPlanMatches, safeFastForward, selectCanonicalRemote, selectDirectRemote, sessionMoveConfirmed, shouldAutoResumeMerge, shouldFastForwardBase, shouldShowCleanupToast, shouldResumePendingCleanup, stagedNodeContained, submissionSettlement, summarizeCleanupOutcome, symbolicProbeExitCode, symbolicProbeOutcome, treeRemovedBranchUnconfirmedMessage, untrackedFilesArg, worktreeKindOf, worktreeOccupancyDecision, wrapRpcMethods, type CleanupAttempt, type CleanupEffect, type CleanupEffectResult, type CleanupFacts, type CleanupFinalFacts, type CleanupOutcomeKind, type CleanupStep, type DisarmOutcomeDecision, type FastForwardOutcome } from "./local-cleanup"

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

describe("pendingCleanupFields", () => {
  test("same-checkout out-of-order reply: an unverified acknowledgement never overwrites a newer binding", () => {
    // C armed (verified) and recorded its binding for this checkout; B's
    // reply arrives late and unverified. B's write must leave C intact.
    const existing = { armID: "arm-c" }
    expect(pendingCleanupFields(existing, { armID: "arm-b", insertOnly: true }))
      .toEqual({ armID: "arm-c" })
    expect(pendingCleanupFields(existing, { insertOnly: true }))
      .toEqual({ armID: "arm-c" })
  })
  test("insert-only still creates the fallback record when none exists", () => {
    expect(pendingCleanupFields(undefined, { armID: "arm-b", insertOnly: true }))
      .toEqual({ armID: "arm-b" })
  })
  test("a verified arm-time write replaces the binding wholesale", () => {
    const existing = { armID: "arm-c" }
    expect(pendingCleanupFields(existing, { armID: "arm-b" }))
      .toEqual({ armID: "arm-b" })
  })
  test("a transition write (no armID) preserves the existing binding", () => {
    const existing = { armID: "arm-c" }
    expect(pendingCleanupFields(existing, {}))
      .toEqual({ armID: "arm-c" })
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
    expect(baseCheckoutDecision({ ...ready, onBaseBranch: undefined })).toEqual({
      move: false,
      retryable: true,
      message: "canonical checkout branch could not be verified; worktree left intact",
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
    const archivedIdle = { id: "arch", directory: "/tree/old", time: { busy: 10, idle: 20, archived: 30 } }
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
      outcome: "unknown",
      transport: true,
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

describe("rebasedLeftoverPath", () => {
  test("normalizes the trailing slash git status puts on directory entries", () => {
    expect(rebasedLeftoverPath("node_modules/", "")).toBe("node_modules")
    expect(rebasedLeftoverPath("node_modules/", "vite/index.js")).toBe("node_modules/vite/index.js")
    expect(rebasedLeftoverPath("node_modules///", "x")).toBe("node_modules/x")
    expect(rebasedLeftoverPath("dist/app.js", "")).toBe("dist/app.js")
    expect(rebasedLeftoverPath("build/", "out")).toBe("build/out")
  })
  test("staged manifest of a rebased tree equals the confirmed normalized manifest", () => {
    const confirmed = [
      { path: "build", directory: true },
      { path: "build/out", directory: false },
    ]
    const staged = confirmed.map((node) => ({
      path: rebasedLeftoverPath("build/", node.path === "build" ? "" : "out"),
      directory: node.directory,
    }))
    expect(leftoverManifestEncoding(staged)).toBe(leftoverManifestEncoding(confirmed))
  })
})

describe("deleteLeftoversReply", () => {
  test("success with no optional fields omits every absent key (RPC encode regression)", () => {
    const reply = deleteLeftoversReply({ disposed: true })
    expect(reply).toEqual({ deleted: true })
    expect(Object.keys(reply)).toEqual(["deleted"])
  })
  test("present optionals are carried; absent ones stay absent", () => {
    expect(deleteLeftoversReply({ disposed: false, message: "kept", deletedPaths: ["a.txt"] }))
      .toEqual({ deleted: false, deletedPaths: ["a.txt"], message: "kept" })
    expect(deleteLeftoversReply({ disposed: false, remaining: "/tmp/staging" }))
      .toEqual({ deleted: false, remaining: "/tmp/staging" })
  })
})

describe("heldPlanMatches", () => {
  const node = (target: string, directory = false, ino = 1) => ({ target, directory, dev: 10, ino })
  const plan = [node("/held/tree/a.txt", false, 2), node("/held/tree/sub/b.txt", false, 3), node("/held/tree/sub", true, 4), node("/held/tree", true, 5)]
  test("exact same identities match in any order", () => {
    expect(heldPlanMatches(plan, [...plan].reverse())).toBe(true)
  })
  test("a late addition preserves the whole held tree (no match)", () => {
    expect(heldPlanMatches(plan, [...plan, node("/held/tree/late.txt", false, 9)])).toBe(false)
  })
  test("a replaced node (same path, new inode) does not match", () => {
    const replaced = plan.map((entry) => entry.target === "/held/tree/a.txt" ? { ...entry, ino: 99 } : entry)
    expect(heldPlanMatches(plan, replaced)).toBe(false)
  })
  test("a type change or missing node does not match", () => {
    const flipped = plan.map((entry) => entry.target === "/held/tree/sub" ? { ...entry, directory: false } : entry)
    expect(heldPlanMatches(plan, flipped)).toBe(false)
    expect(heldPlanMatches(plan, plan.slice(1))).toBe(false)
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

/** Recursive own-`undefined`-key check: JSON.stringify alone would silently
 * turn undefined array elements into null and drop object keys, hiding both. */
const hasUndefinedOwnKey = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some((item) => item === undefined || hasUndefinedOwnKey(item))
  if (value !== null && typeof value === "object")
    return Object.entries(value).some(([key, item]) => item === undefined || hasUndefinedOwnKey(item))
  return false
}

describe("jsonReady", () => {
  const cases: readonly { name: string; input: unknown; expected: unknown }[] = [
    {
      name: "strips undefined object keys at every depth, preserving falsy JSON",
      input: { a: undefined, keep: null, zero: 0, no: false, empty: "", nested: { gone: undefined, list: [{ x: undefined, y: 1 }] } },
      expected: { keep: null, zero: 0, no: false, empty: "", nested: { list: [{ y: 1 }] } },
    },
    {
      name: "strips undefined array elements instead of nulling them",
      input: { paths: ["a", undefined, "b", undefined] },
      expected: { paths: ["a", "b"] },
    },
    {
      name: "strips sparse holes, including nested arrays",
      input: { matrix: [[1, , 3], [, 2]] },
      expected: { matrix: [[1, 3], [2]] },
    },
    { name: "passes primitives through untouched", input: "x", expected: "x" },
    { name: "passes zero through untouched", input: 0, expected: 0 },
    { name: "passes null through untouched", input: null, expected: null },
  ]
  for (const { name, input, expected } of cases) {
    test(name, () => {
      const ready = jsonReady(input)
      expect(ready).toEqual(expected)
      expect(hasUndefinedOwnKey(ready)).toBe(false)
    })
  }

  test("keeps a legitimate own __proto__ key as data, without pollution", () => {
    const input = JSON.parse('{"__proto__":{"x":1},"keep":2}') as Record<string, unknown>
    const ready = jsonReady(input)
    expect(Object.prototype.hasOwnProperty.call(ready, "__proto__")).toBe(true)
    expect(Object.keys(ready)).toEqual(["__proto__", "keep"])
    expect((ready as Record<string, unknown>)["__proto__"]).toEqual({ x: 1 })
    expect(({} as { x?: unknown }).x).toBeUndefined()
    expect(hasUndefinedOwnKey(ready)).toBe(false)
  })
})

describe("wrapRpcMethods", () => {
  test("every wrapped fixture handler emits zero own undefined keys and preserves falsy JSON", async () => {
    const sparse: string[] = ["keep", , "also-keep"] as string[]
    const handlers = wrapRpcMethods({
      plain: async (_input: { directory: string }): Promise<{ gone?: undefined; zero: number; no: boolean; empty: string; nul: null; list: string[] }> => ({ gone: undefined, zero: 0, no: false, empty: "", nul: null, list: sparse }),
      nested: async (_input: { directory: string }): Promise<{ verdicts: { key: string; keep: boolean; reason?: string; confidence?: number }[] }> => ({ verdicts: [{ key: "k", keep: true, reason: undefined, confidence: undefined }, { key: "k2", keep: false, reason: "no", confidence: 0 }] }),
      deleteLike: async (_input: { directory: string }): Promise<{ deleted: boolean; remaining?: string; deletedPaths?: string[]; message?: string }> => ({ deleted: true, remaining: undefined, deletedPaths: undefined, message: undefined }),
    })
    const plain = await handlers.plain({ directory: "/repo" })
    expect(plain).toEqual({ zero: 0, no: false, empty: "", nul: null, list: ["keep", "also-keep"] })
    expect(Object.keys(plain)).toEqual(["zero", "no", "empty", "nul", "list"])
    const nested = await handlers.nested({ directory: "/repo" })
    expect(nested).toEqual({ verdicts: [{ key: "k", keep: true }, { key: "k2", keep: false, reason: "no", confidence: 0 }] })
    const deleted = await handlers.deleteLike({ directory: "/repo" })
    expect(deleted).toEqual({ deleted: true })
    expect(Object.keys(deleted)).toEqual(["deleted"])
    for (const reply of [plain, nested, deleted]) expect(hasUndefinedOwnKey(reply)).toBe(false)
  })

  test("handler signatures and unrelated values survive wrapping exactly", async () => {
    const handlers = wrapRpcMethods({
      echo: async (input: { n: number }) => ({ n: input.n, items: [input.n, undefined, 0, false, "", null] as unknown[] }),
    })
    await expect(handlers.echo({ n: 7 })).resolves.toEqual({ n: 7, items: [7, 0, false, "", null] })
  })
})

describe("disarmStatusFor", () => {
  const cases = [
    { name: "active unsubmitted arm is removed", facts: { activeArmID: "a1", requestedArmID: "a1" }, expected: "removed" },
    { name: "active arm with another arm's stale marker is still removed", facts: { activeArmID: "a1", submittedArmID: "a0", requestedArmID: "a1" }, expected: "removed" },
    { name: "in-flight submitted arm stays submitted", facts: { activeArmID: "a1", submittedArmID: "a1", requestedArmID: "a1" }, expected: "submitted" },
    { name: "submitted marker alone (arm record already settled elsewhere) stays submitted", facts: { submittedArmID: "a1", requestedArmID: "a1" }, expected: "submitted" },
    { name: "landed tombstone for the matching armID is already-landed", facts: { landedArmID: "a1", requestedArmID: "a1" }, expected: "already-landed" },
    { name: "submitted wins over a stale landed tombstone for the same armID", facts: { submittedArmID: "a1", landedArmID: "a1", requestedArmID: "a1" }, expected: "submitted" },
    { name: "replacement armID is not-found for the old arm (never wiped)", facts: { activeArmID: "a2", requestedArmID: "a1" }, expected: "not-found" },
    { name: "disarming the replacement itself removes it despite the predecessor tombstone", facts: { activeArmID: "a2", landedArmID: "a1", requestedArmID: "a2" }, expected: "removed" },
    { name: "no evidence at all is not-found", facts: { requestedArmID: "a1" }, expected: "not-found" },
  ] as const
  for (const { name, facts, expected } of cases) test(name, () => expect(disarmStatusFor(facts)).toBe(expected))
})

describe("submissionSettlement", () => {
  test("landed writes the tombstone, removes the arm, and clears the marker", () => {
    expect(submissionSettlement("landed")).toEqual({ clearSubmission: true, removeArm: true, writeTombstone: true })
  })
  test("submission failure clears the marker and keeps the arm for retry", () => {
    expect(submissionSettlement("failed")).toEqual({ clearSubmission: true, removeArm: false, writeTombstone: false })
  })
  test("forge queue admission clears the marker without a landed tombstone", () => {
    expect(submissionSettlement("queued")).toEqual({ clearSubmission: true, removeArm: true, writeTombstone: false })
  })
  test("unattributed completion clears the marker and removes the arm without a tombstone", () => {
    expect(submissionSettlement("unattributed")).toEqual({ clearSubmission: true, removeArm: true, writeTombstone: false })
  })
})

describe("armSubmissionOutcome", () => {
  const attemptId = "arm-1:abc"
  const cases: readonly { name: string; result: Parameters<typeof armSubmissionOutcome>[0]; resumeOnly?: boolean; expected: ReturnType<typeof armSubmissionOutcome> }[] = [
    { name: "owned pending request is submitted", result: { pending: true, uuid: "u1", attemptId }, expected: "submitted" },
    { name: "completed merge carrying the attempt identity landed", result: { merged: true, attemptId }, expected: "landed" },
    { name: "queue admission is queued", result: { enqueued: true, attemptId }, expected: "queued" },
    { name: "merged by another attempt is unattributed", result: { merged: true, attemptId: "other" }, expected: "unattributed" },
    { name: "already handled is unattributed", result: { alreadyHandled: true }, expected: "unattributed" },
    { name: "external pending is not this arm's submission", result: { pending: true, uuid: "u1", attemptId, external: true }, expected: "failed" },
    { name: "plain failure is failed", result: { merged: false, attemptId }, expected: "failed" },
    { name: "empty result is failed", result: {}, expected: "failed" },
    { name: "resume-only attemptGone preserves submitted marker so next tick cannot resubmit", result: { merged: false, attemptGone: true }, resumeOnly: true, expected: "submitted" },
    { name: "non-resume attemptGone is failed", result: { merged: false, attemptGone: true }, resumeOnly: false, expected: "failed" },
  ]
  for (const { name, result, resumeOnly, expected } of cases) test(name, () => expect(armSubmissionOutcome(result, attemptId, resumeOnly)).toBe(expected))
})

describe("pollSubmissionOutcome", () => {
  const cases = [
    { name: "known completed merge landed", result: { merged: true }, known: true, expected: "landed" },
    { name: "unknown completed merge is unattributed", result: { merged: true }, known: false, expected: "unattributed" },
    { name: "queue admission is queued even when known", result: { enqueued: true }, known: true, expected: "queued" },
    { name: "already handled is unattributed", result: { alreadyHandled: true }, known: false, expected: "unattributed" },
    { name: "pending poll stays submitted", result: { pending: true, uuid: "u1" }, known: true, expected: "submitted" },
    { name: "in-flight poll stays submitted", result: { inFlight: true }, known: true, expected: "submitted" },
    { name: "bare uuid poll stays submitted", result: { uuid: "u1" }, known: false, expected: "submitted" },
    { name: "terminal failure poll settles failed (marker cleared)", result: { merged: false }, known: true, expected: "failed" },
    { name: "disappeared attempt settles failed", result: { attemptGone: true }, known: true, expected: "failed" },
    { name: "empty poll result is terminal failure, never stuck submitted", result: {}, known: false, expected: "failed" },
  ] as const
  for (const { name, result, known, expected } of cases) test(name, () => expect(pollSubmissionOutcome(result, known)).toBe(expected))
})

describe("disarmOutcomeDecision", () => {
  const cases: readonly { name: string; args: { status?: "removed" | "already-landed" | "submitted" | "not-found"; transportError?: boolean; armID: string; number: number }; expected: DisarmOutcomeDecision }[] = [
    {
      name: "removed clears the matching armID with a disarmed toast",
      args: { status: "removed" as const, armID: "a1", number: 80 },
      expected: { clearArmID: "a1", keepLandedGrant: false, dropSessionGrant: true, toast: { title: "PR #80 disarmed", description: "Muninn will no longer merge this pull request automatically.", variant: "default" } },
    },
    {
      name: "already-landed clears the armID, keeps the grant, and never claims still armed",
      args: { status: "already-landed" as const, armID: "a1", number: 80 },
      expected: { clearArmID: "a1", keepLandedGrant: true, dropSessionGrant: false, toast: { title: "PR #80 already merged", description: "The merge already landed, so there was nothing to cancel. The local cleanup grant is kept.", variant: "default" } },
    },
    {
      name: "submitted keeps the in-flight projection and explains it cannot be cancelled",
      args: { status: "submitted" as const, armID: "a1", number: 80 },
      expected: { keepLandedGrant: false, dropSessionGrant: false, toast: { title: "PR #80 merge already submitted", description: "This pull request's merge was already submitted and cannot be cancelled.", variant: "default" } },
    },
    {
      name: "not-found clears the stale projection with a neutral toast",
      args: { status: "not-found" as const, armID: "a1", number: 80 },
      expected: { clearArmID: "a1", keepLandedGrant: false, dropSessionGrant: false, toast: { title: "PR #80 not armed", description: "No active arm was found on the server; the stale local projection was cleared.", variant: "default" } },
    },
    {
      name: "transport failure keeps the projection without claiming the arm is active",
      args: { transportError: true, armID: "a1", number: 80 },
      expected: { keepLandedGrant: false, dropSessionGrant: false, toast: { title: "PR #80 could not be disarmed", description: "Could not confirm cancellation — arm status unverified. The arm projection was kept.", variant: "error" } },
    },
    {
      name: "transport failure wins even over a stale status value",
      args: { status: "removed" as const, transportError: true, armID: "a1", number: 80 },
      expected: { keepLandedGrant: false, dropSessionGrant: false, toast: { title: "PR #80 could not be disarmed", description: "Could not confirm cancellation — arm status unverified. The arm projection was kept.", variant: "error" } },
    },
  ]
  for (const { name, args, expected } of cases) {
    test(name, () => {
      const decision = disarmOutcomeDecision(args)
      expect(decision).toEqual(expected)
      expect(decision.toast.title).not.toContain("still armed")
    })
  }
})

describe("deriveArmedState", () => {
  const repo = { host: "github.com", owner: "acme", repo: "app" }
  const entry = (armID: string, number = 80) => ({ repo, number, method: "squash" as const, armID })
  test("an unavailable read never treats the server list as empty", () => {
    const current = [entry("a1")]
    expect(deriveArmedState({ current, serverArms: [], landedArms: [], pullStates: new Map(), unavailable: true })).toEqual(current)
  })
  test("available reads replace the projection with the server arms exactly", () => {
    expect(deriveArmedState({
      current: [entry("stale")],
      serverArms: [entry("a1"), entry("b2", 81)],
      landedArms: [],
      pullStates: new Map(),
      unavailable: false,
    })).toEqual([entry("a1"), entry("b2", 81)])
  })
  test("a merged pull whose matching armID landed drops only that entry", () => {
    expect(deriveArmedState({
      current: [entry("a1")],
      serverArms: [entry("a1"), entry("c3", 81)],
      landedArms: [{ repo, number: 80, armID: "a1", at: 5 }],
      pullStates: new Map([[pullStateKey(repo, 80), "merged"], [pullStateKey(repo, 81), "open"]]),
      unavailable: false,
    })).toEqual([entry("c3", 81)])
  })
  test("a replacement armID for a merged PR is preserved (clearing is armID-exact)", () => {
    expect(deriveArmedState({
      current: [entry("a1")],
      serverArms: [entry("a2")],
      landedArms: [{ repo, number: 80, armID: "a1", at: 5 }],
      pullStates: new Map([[pullStateKey(repo, 80), "merged"]]),
      unavailable: false,
    })).toEqual([entry("a2")])
  })
  test("a landed tombstone alone (pull not known merged) does not drop a live server arm", () => {
    expect(deriveArmedState({
      current: [],
      serverArms: [entry("a1")],
      landedArms: [{ repo, number: 80, armID: "a1", at: 5 }],
      pullStates: new Map([[pullStateKey(repo, 80), "open"]]),
      unavailable: false,
    })).toEqual([entry("a1")])
  })
})

const cleanupRepo = { host: "github.com", owner: "acme", repo: "app" }
const attempt = (over: Partial<CleanupAttempt> = {}): CleanupAttempt => ({
  repo: cleanupRepo, number: 80, headSha: "abc", headBranch: "feature", baseBranch: "main",
  sessionID: "s1", directory: "/work/app", checkout: "linked", trigger: "observed-merge",
  step: "list-leftovers", deleteBranch: true, fastForward: true, ...over,
})
const facts = (over: Partial<CleanupFacts> = {}): CleanupFacts => ({
  now: 1_000, identityVerified: true, linkageVerified: true, branchMatches: true, headMatches: true,
  cleanTracked: true, cleanStrict: true, sameRepo: true, merged: true, sessionCurrent: true,
  originIdle: true, occupancyVerified: true, otherSessionIDs: [], otherBusy: false, baseReady: true, consentLive: true, ...over,
})
const leftover = { path: "build/", kind: "ignored" as const, files: 3, manifest: "m1" }
const leftoverKey = leftoverManifestKey([leftover])

describe("leftoverManifestKey", () => {
  test("binds the exact listed paths and manifests", () => {
    expect(leftoverManifestKey([leftover, { path: "scratch.txt", kind: "untracked" as const, files: 1, manifest: "m2" }]))
      .toBe("build/@m1,scratch.txt@m2")
    expect(leftoverManifestKey([])).toBe("")
  })
})

describe("nextCleanupAction", () => {
  const cases: readonly { name: string; state: CleanupAttempt; facts: CleanupFacts; expected: CleanupEffect }[] = [
    { name: "linked, leftovers not yet listed -> list", state: attempt(), facts: facts(), expected: { kind: "list-leftovers" } },
    { name: "linked, clean listed tree -> move", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [] }), expected: { kind: "move-session" } },
    { name: "post-move re-list with empty leftovers -> fast-forward (never move again)", state: attempt({ moved: true }), facts: facts({ leftoversListed: true, leftovers: [], sessionAtBase: true, sessionInOldTree: false }), expected: { kind: "fast-forward-base" } },
    { name: "post-move re-list after recorded FF -> guarded removal", state: attempt({ moved: true, ffOutcome: "unknown" }), facts: facts({ leftoversListed: true, leftovers: [], sessionAtBase: true, sessionInOldTree: false }), expected: { kind: "remove-worktree" } },
    { name: "linked, dirty listed tree with busy origin -> immediate prompt (no idle pre-check)", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [leftover], originIdle: false, originKnownBusy: true }), expected: { kind: "prompt-user" } },
    { name: "linked, dirty tree with exact consent -> delete", state: attempt({ consentedManifestKey: leftoverKey }), facts: facts({ leftoversListed: true, leftovers: [leftover] }), expected: { kind: "delete-leftovers" } },
    { name: "same warning busy-suppressed while origin busy -> settle", state: attempt({ promptBusySuppressedFor: leftoverKey }), facts: facts({ leftoversListed: true, leftovers: [leftover], originKnownBusy: true, originIdle: false }), expected: { kind: "settle" } },
    { name: "same warning re-prompts once idle is observed", state: attempt({ promptBusySuppressedFor: leftoverKey }), facts: facts({ leftoversListed: true, leftovers: [leftover] }), expected: { kind: "prompt-user" } },
    { name: "embedded-repository leftover -> settle", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [{ ...leftover, embeddedRepo: true }] }), expected: { kind: "settle" } },
    { name: "too many leftovers -> settle", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [leftover], leftoversTooMany: true }), expected: { kind: "settle" } },
    { name: "uncovered idle occupants -> occupancy prompt", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [], otherSessionIDs: ["s2"] }), expected: { kind: "prompt-user" } },
    { name: "busy non-origin occupant -> settle", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [], otherSessionIDs: ["s2"], otherBusy: true }), expected: { kind: "settle" } },
    { name: "observed clean tree with busy origin -> settle (defer)", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [], originIdle: false, originKnownBusy: true }), expected: { kind: "settle" } },
    { name: "manual merge accepts tracked-only cleanliness", state: attempt({ trigger: "manual-merge" }), facts: facts({ leftoversListed: true, leftovers: [], cleanStrict: false }), expected: { kind: "move-session" } },
    { name: "observed merge requires strict cleanliness pre-move", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [], cleanStrict: false }), expected: { kind: "settle" } },
    { name: "canonical list step goes straight to switch (never lists/deletes leftovers)", state: attempt({ checkout: "canonical" }), facts: facts(), expected: { kind: "switch-base" } },
    { name: "canonical resume confirmation is required -> prompt before switch", state: attempt({ checkout: "canonical", confirmationRequired: true }), facts: facts(), expected: { kind: "prompt-user" } },
    { name: "canonical with accepted confirmation -> switch", state: attempt({ checkout: "canonical", confirmationRequired: true, confirmationAccepted: true, step: "prompt-user", promptKind: "confirmation" }), facts: facts({ promptOutcome: "accepted" }), expected: { kind: "switch-base" } },
    { name: "canonical at delete-leftovers step refuses by construction", state: attempt({ checkout: "canonical", step: "delete-leftovers" }), facts: facts(), expected: { kind: "settle" } },
    { name: "canonical occupants block the switch", state: attempt({ checkout: "canonical" }), facts: facts({ otherSessionIDs: ["s2"] }), expected: { kind: "settle" } },
    { name: "delete step with a changed manifest re-lists", state: attempt({ step: "delete-leftovers", consentedManifestKey: "old-key" }), facts: facts({ leftoversListed: true, leftovers: [leftover] }), expected: { kind: "list-leftovers" } },
    { name: "prompt accepted (leftovers) -> delete", state: attempt({ step: "prompt-user", promptKind: "leftovers" }), facts: facts({ promptOutcome: "accepted", leftovers: [leftover] }), expected: { kind: "delete-leftovers" } },
    { name: "prompt busy-timeout -> settle", state: attempt({ step: "prompt-user", promptKind: "leftovers" }), facts: facts({ promptOutcome: "busy-timeout" }), expected: { kind: "settle" } },
    { name: "post-move late files at FF step -> prompt", state: attempt({ step: "fast-forward-base", moved: true }), facts: facts({ sessionAtBase: true, sessionInOldTree: false, leftoversListed: true, leftovers: [leftover] }), expected: { kind: "prompt-user" } },
    { name: "origin moved back into the old tree -> settle", state: attempt({ step: "fast-forward-base", moved: true }), facts: facts({ sessionAtBase: false, sessionInOldTree: true }), expected: { kind: "settle" } },
    { name: "post-move session not verifiably at base -> settle", state: attempt({ step: "remove-worktree", moved: true }), facts: facts({ sessionAtBase: null, sessionInOldTree: false }), expected: { kind: "settle" } },
    { name: "FF disabled after move -> remove", state: attempt({ step: "fast-forward-base", moved: true, fastForward: false }), facts: facts({ sessionAtBase: true, sessionInOldTree: false }), expected: { kind: "remove-worktree" } },
    { name: "FF disabled with occupancy unverified and a busy occupant settles instead of removing", state: attempt({ step: "fast-forward-base", moved: true, fastForward: false }), facts: facts({ sessionAtBase: true, sessionInOldTree: false, occupancyVerified: false, otherSessionIDs: ["s2"], otherBusy: true }), expected: { kind: "settle" } },
    { name: "FF disabled with session not at base settles instead of removing", state: attempt({ step: "fast-forward-base", moved: true, fastForward: false }), facts: facts({ sessionAtBase: false, sessionInOldTree: false }), expected: { kind: "settle" } },
    { name: "FF-only attempt (branch cleanup off) -> fast-forward", state: attempt({ step: "fast-forward-base", deleteBranch: false, ffOnly: true, moved: false }), facts: facts(), expected: { kind: "fast-forward-base" } },
    { name: "remove step with clean post-move facts -> remove", state: attempt({ step: "remove-worktree", moved: true }), facts: facts({ sessionAtBase: true, sessionInOldTree: false, leftoversListed: true, leftovers: [] }), expected: { kind: "remove-worktree" } },
    { name: "delete-branch before removal -> settle", state: attempt({ step: "delete-branch", moved: true }), facts: facts(), expected: { kind: "settle" } },
    { name: "delete step after removal -> delete-branch", state: attempt({ step: "delete-branch", moved: true, removed: true }), facts: facts(), expected: { kind: "delete-branch" } },
    { name: "terminal unconfirmed outcome -> settle", state: attempt({ outcome: "unconfirmed" }), facts: facts(), expected: { kind: "settle" } },
    { name: "dispatched step without reconciliation -> settle (never replay)", state: attempt({ step: "remove-worktree", dispatchedStep: "remove-worktree", moved: true }), facts: facts({ sessionAtBase: true }), expected: { kind: "settle" } },
    { name: "gathered blocker -> settle", state: attempt(), facts: facts({ blocker: "local worktree has changes; left it intact" }), expected: { kind: "settle" } },
    { name: "observed consent no longer live -> settle", state: attempt(), facts: facts({ consentLive: false }), expected: { kind: "settle" } },
    { name: "occupancy listing failed -> move fails closed", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [], occupancyVerified: false }), expected: { kind: "settle" } },
    { name: "occupancy evidence absent -> delete-leftovers fails closed", state: attempt({ step: "delete-leftovers", consentedManifestKey: leftoverKey }), facts: facts({ leftoversListed: true, leftovers: [leftover], occupancyVerified: undefined }), expected: { kind: "settle" } },
    { name: "occupancy evidence absent -> switch fails closed", state: attempt({ checkout: "canonical", step: "switch-base" }), facts: facts({ occupancyVerified: undefined }), expected: { kind: "settle" } },
    { name: "occupancy evidence absent -> remove fails closed", state: attempt({ step: "remove-worktree", moved: true }), facts: facts({ sessionAtBase: true, sessionInOldTree: false, occupancyVerified: false }), expected: { kind: "settle" } },
    { name: "occupancy evidence absent -> FF fails closed", state: attempt({ step: "fast-forward-base", moved: true }), facts: facts({ sessionAtBase: true, sessionInOldTree: false, occupancyVerified: undefined }), expected: { kind: "settle" } },
    { name: "occupancy evidence absent -> canonical delete-branch fails closed", state: attempt({ checkout: "canonical", step: "delete-branch", moved: true }), facts: facts({ occupancyVerified: undefined }), expected: { kind: "settle" } },
    { name: "first warning fires with unavailable occupancy (no idle/occupancy pre-check)", state: attempt(), facts: facts({ leftoversListed: true, leftovers: [leftover], occupancyVerified: false, originIdle: undefined, originKnownBusy: undefined, otherSessionIDs: undefined, otherBusy: undefined }), expected: { kind: "prompt-user" } },
    { name: "origin gone after removal -> delete-branch at pinned base without origin evidence", state: attempt({ step: "delete-branch", moved: true, removed: true }), facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: false, occupancyVerified: false }), expected: { kind: "delete-branch" } },
    { name: "origin gone but no pinned base -> settle", state: attempt({ step: "delete-branch", moved: true, removed: true }), facts: facts({ originGone: true, baseDirectory: null }), expected: { kind: "settle" } },
  ]
  for (const { name, state, facts: f, expected } of cases) test(name, () => expect(nextCleanupAction(state, f)).toEqual(expected))
})

describe("advanceCleanupAttempt", () => {
  test("accepted leftover prompt records exact consent and steps to delete", () => {
    const next = advanceCleanupAttempt(attempt({ promptBusySuppressedFor: leftoverKey }), { kind: "prompt-user" }, {
      ok: true, promptOutcome: "accepted", promptKind: "leftovers", manifestKey: leftoverKey, otherSessionIDs: [],
    })
    expect(next).toEqual(attempt({
      step: "delete-leftovers", promptKind: "leftovers", consentedManifestKey: leftoverKey, consentedOccupants: [],
    }))
  })
  test("manual decline is a durable opt-out; automatic dismissal is not", () => {
    const manual = advanceCleanupAttempt(attempt({ trigger: "manual-merge" }), { kind: "prompt-user" }, { promptOutcome: "declined", promptKind: "leftovers", sessionStillCurrent: true, message: "declined" })
    expect(manual).toEqual(attempt({ trigger: "manual-merge", promptKind: "leftovers", declined: true, durableDecline: true, step: "settle", failureMessage: "declined" }))
    const automatic = advanceCleanupAttempt(attempt(), { kind: "prompt-user" }, { promptOutcome: "declined", promptKind: "leftovers", sessionStillCurrent: true, message: "not confirmed" })
    expect(automatic.durableDecline).toBe(false)
    expect(automatic.declined).toBe(true)
    const confirmation = advanceCleanupAttempt(attempt({ confirmationRequired: true }), { kind: "prompt-user" }, { promptOutcome: "declined", promptKind: "confirmation", sessionStillCurrent: true, message: "not confirmed" })
    expect(confirmation.durableDecline).toBe(true)
  })
  test("busy-timeout suppresses only the same warning and returns to listing", () => {
    const next = advanceCleanupAttempt(attempt(), { kind: "prompt-user" }, { promptOutcome: "busy-timeout", promptKind: "leftovers", manifestKey: leftoverKey })
    expect(next.step).toBe("list-leftovers")
    expect(next.promptBusySuppressedFor).toBe(leftoverKey)
  })
  test("confirmed deletion records paths and leftover mutation evidence", () => {
    const next = advanceCleanupAttempt(attempt({ step: "delete-leftovers", leftoversDeletedPaths: ["a.txt"] }), { kind: "delete-leftovers" }, { ok: true, deletedPaths: ["build/"] })
    expect(next).toEqual(attempt({
      step: "move-session", leftoversDeletedPaths: ["a.txt", "build/"], leftoversChanged: true,
    }))
  })
  test("changed listing after consent clears consent and re-lists", () => {
    const next = advanceCleanupAttempt(attempt({ step: "delete-leftovers", consentedManifestKey: leftoverKey }), { kind: "delete-leftovers" }, { ok: false, relist: true })
    expect(next.step).toBe("list-leftovers")
    expect(next.consentedManifestKey).toBeUndefined()
  })
  test("move and switch successes record relocation and step to fast-forward", () => {
    expect(advanceCleanupAttempt(attempt({ step: "move-session" }), { kind: "move-session" }, { ok: true }).step).toBe("fast-forward-base")
    const switched = advanceCleanupAttempt(attempt({ checkout: "canonical", step: "switch-base" }), { kind: "switch-base" }, { ok: true })
    expect(switched.moved).toBe(true)
    expect(switched.step).toBe("fast-forward-base")
  })
  test("typed FF outcomes never block the following steps", () => {
    const refused = advanceCleanupAttempt(attempt({ step: "fast-forward-base", moved: true }), { kind: "fast-forward-base" }, { ok: false, ffOutcome: "refused", message: "dirty" })
    expect(refused).toEqual(attempt({ step: "remove-worktree", moved: true, ffAttempted: true, ffOutcome: "refused" }))
    const retryable = advanceCleanupAttempt(attempt({ step: "fast-forward-base", moved: true }), { kind: "fast-forward-base" }, { ok: false, ffOutcome: "retryable", message: "fetch failed" })
    expect(retryable.step).toBe("remove-worktree")
    expect(retryable.ffOutcome).toBe("retryable")
  })
  test("branch deletion after a retryable FF becomes an FF-only retry at base", () => {
    const next = advanceCleanupAttempt(
      attempt({ step: "delete-branch", moved: true, removed: true, ffOutcome: "retryable" }),
      { kind: "delete-branch" }, { ok: true },
    )
    expect(next).toEqual(attempt({ step: "settle", moved: true, removed: true, ffOutcome: "retryable", branchDeleteAttempted: true, branchDeleted: true, dispatchedStep: undefined, failureMessage: undefined }))
    expect(next.ffOnly).toBeUndefined()
  })
  test("removal holding is recorded and deletion still follows", () => {
    const next = advanceCleanupAttempt(attempt({ step: "remove-worktree", moved: true }), { kind: "remove-worktree" }, { ok: true, holding: "/tmp/holding" })
    expect(next.removed).toBe(true)
    expect(next.removalHolding).toBe("/tmp/holding")
    expect(next.step).toBe("delete-branch")
  })
  test("transport loss on a destructive dispatch settles unconfirmed, never clears as answered", () => {
    const next = advanceCleanupAttempt(attempt({ step: "move-session", dispatchedStep: "move-session" }), { kind: "move-session" }, { transport: true, message: "lost" })
    expect(next.outcome).toBe("unconfirmed")
    expect(next.step).toBe("settle")
    expect(next.dispatchedStep).toBe("move-session")
    const listing = advanceCleanupAttempt(attempt(), { kind: "list-leftovers" }, { transport: true, message: "lost" })
    expect(listing.outcome).toBeUndefined()
    const ff = advanceCleanupAttempt(
      attempt({ step: "fast-forward-base", moved: true, dispatchedStep: "fast-forward-base" }),
      { kind: "fast-forward-base" }, { transport: true, message: "reply lost" },
    )
    expect(ff.outcome).toBe("unconfirmed")
    expect(ff.dispatchedStep).toBe("fast-forward-base")
  })
  test("dispatched move with unverified landing keeps the marker and settles unconfirmed", () => {
    const next = advanceCleanupAttempt(
      attempt({ step: "move-session", dispatchedStep: "move-session" }),
      { kind: "move-session" }, { ok: false, dispatched: true, message: "session move is pending or unconfirmed; cleanup stopped" },
    )
    expect(next.step).toBe("settle")
    expect(next.outcome).toBe("unconfirmed")
    expect(next.dispatchedStep).toBe("move-session")
  })
  test("unconfirmed switch reply keeps the marker and settles unconfirmed", () => {
    const next = advanceCleanupAttempt(
      attempt({ checkout: "canonical", step: "switch-base", dispatchedStep: "switch-base" }),
      { kind: "switch-base" }, { ok: false, unconfirmed: true, message: "switch could not be confirmed" },
    )
    expect(next.outcome).toBe("unconfirmed")
    expect(next.dispatchedStep).toBe("switch-base")
  })
  test("unknown fast-forward records the outcome, clears the marker, and continues to removal", () => {
    const next = advanceCleanupAttempt(
      attempt({ step: "fast-forward-base", moved: true, dispatchedStep: "fast-forward-base" }),
      { kind: "fast-forward-base" }, { ok: false, ffOutcome: "unknown", message: "merge result unknown" },
    )
    expect(next.outcome).toBeUndefined()
    expect(next.ffOutcome).toBe("unknown")
    expect(next.ffAttempted).toBe(true)
    expect(next.dispatchedStep).toBeUndefined()
    expect(next.step).toBe("remove-worktree")
  })
  test("pre-dispatch guard refusals clear the marker (nothing was sent)", () => {
    const next = advanceCleanupAttempt(
      attempt({ step: "move-session", dispatchedStep: "move-session" }),
      { kind: "move-session" }, { ok: false, terminal: true, message: "base spelling mismatch" },
    )
    expect(next.outcome).toBeUndefined()
    expect(next.dispatchedStep).toBeUndefined()
    expect(next.terminal).toBe(true)
  })
})

describe("reconcileCleanupAttempt", () => {
  const cases: readonly { name: string; state: CleanupAttempt; reconciled: "applied" | "not-applied" | "unknown"; step: CleanupStep; extra?: Partial<CleanupAttempt> }[] = [
    { name: "delete-leftovers applied -> move, mutation recorded", state: attempt({ step: "delete-leftovers", dispatchedStep: "delete-leftovers" }), reconciled: "applied", step: "move-session", extra: { leftoversChanged: true } },
    { name: "delete-leftovers not-applied -> same step for a proven-fresh dispatch", state: attempt({ step: "delete-leftovers", dispatchedStep: "delete-leftovers" }), reconciled: "not-applied", step: "delete-leftovers" },
    { name: "move applied -> moved, FF step", state: attempt({ step: "move-session", dispatchedStep: "move-session" }), reconciled: "applied", step: "fast-forward-base", extra: { moved: true } },
    { name: "switch applied -> moved, FF step", state: attempt({ checkout: "canonical", step: "switch-base", dispatchedStep: "switch-base" }), reconciled: "applied", step: "fast-forward-base", extra: { moved: true } },
    { name: "remove applied -> removed, delete step (no replay)", state: attempt({ step: "remove-worktree", dispatchedStep: "remove-worktree", moved: true }), reconciled: "applied", step: "delete-branch", extra: { moved: true, removed: true } },
    { name: "delete-branch applied -> deleted, settle (no replay, no second toast)", state: attempt({ step: "delete-branch", dispatchedStep: "delete-branch", moved: true, removed: true }), reconciled: "applied", step: "settle", extra: { moved: true, removed: true, branchDeleted: true } },
    { name: "delete-branch applied with retryable FF -> settle as ff-retry (backoff persisted, no in-run FF)", state: attempt({ step: "delete-branch", dispatchedStep: "delete-branch", moved: true, removed: true, ffOutcome: "retryable" }), reconciled: "applied", step: "settle", extra: { moved: true, removed: true, ffOutcome: "retryable", branchDeleted: true, outcome: "ff-retry" as const } },
    { name: "unknown -> settle unconfirmed for every step", state: attempt({ step: "remove-worktree", dispatchedStep: "remove-worktree", moved: true }), reconciled: "unknown", step: "settle", extra: { moved: true, outcome: "unconfirmed" } },
  ]
  for (const { name, state, reconciled, step, extra } of cases) {
    test(name, () => {
      const next = reconcileCleanupAttempt(state, reconciled)
      expect(next.step).toBe(step)
      expect(next.dispatchedStep).toBe(reconciled === "unknown" ? state.dispatchedStep : undefined)
      expect(next).toEqual(attempt({ ...state, ...extra, step, dispatchedStep: reconciled === "unknown" ? state.dispatchedStep : undefined, ...(reconciled === "unknown" ? { outcome: "unconfirmed" as const } : {}) }))
    })
  }
  test("no dispatched step is returned untouched", () => {
    const state = attempt()
    expect(reconcileCleanupAttempt(state, "applied")).toBe(state)
  })
})

describe("nextRetrySchedule", () => {
  const now = 10_000
  const cases: readonly { name: string; outcome: CleanupOutcomeKind; expected: { schedule: "none" | "immediate-on-idle" | "backoff"; retryAt?: number } }[] = [
    { name: "deleted never retries", outcome: "deleted" as const, expected: { schedule: "none" } },
    { name: "failed never retries unattended", outcome: "failed" as const, expected: { schedule: "none" } },
    { name: "declined never retries", outcome: "declined" as const, expected: { schedule: "none" } },
    { name: "busy-suppressed retries immediately on idle", outcome: "busy-suppressed" as const, expected: { schedule: "immediate-on-idle", retryAt: now } },
    { name: "deferred backs off", outcome: "deferred" as const, expected: { schedule: "backoff", retryAt: now + AUTO_CLEANUP_RETRY_MS } },
    { name: "ff-retry backs off", outcome: "ff-retry" as const, expected: { schedule: "backoff", retryAt: now + AUTO_CLEANUP_RETRY_MS } },
    { name: "unconfirmed backs off without replaying", outcome: "unconfirmed" as const, expected: { schedule: "backoff", retryAt: now + AUTO_CLEANUP_RETRY_MS } },
  ]
  for (const { name, outcome, expected } of cases) test(name, () => expect(nextRetrySchedule(outcome, now)).toEqual(expected))
})

describe("fastForwardOutcomeOf", () => {
  const cases: readonly { name: string; reply: { fastForwarded: boolean; outcome?: FastForwardOutcome; message?: string }; expected: FastForwardOutcome }[] = [
    { name: "typed outcome passes through", reply: { fastForwarded: false, outcome: "retryable" as const, message: "fetch" }, expected: "retryable" },
    { name: "legacy success maps to fast-forwarded", reply: { fastForwarded: true }, expected: "fast-forwarded" },
    { name: "legacy already-current message maps by exact text (server-internal replies only)", reply: { fastForwarded: false, message: "local base is already up to date" }, expected: "already-current" },
    { name: "legacy refusal without a typed outcome is unknown, never guessed", reply: { fastForwarded: false, message: "local base checkout has changes" }, expected: "unknown" },
  ]
  for (const { name, reply, expected } of cases) test(name, () => expect(fastForwardOutcomeOf(reply)).toBe(expected))
})

describe("summarizeCleanupOutcome", () => {
  const now = 5_000
  const baseFacts = (over: Partial<CleanupFinalFacts> = {}): CleanupFinalFacts => ({
    number: 80, headBranch: "feature", baseBranch: "main", checkout: "linked", trigger: "observed-merge",
    deleted: false, attempted: false, moved: false, removed: false, leftoversDeletedPaths: [], ...over,
  })
  test("linked success: one coherent toast and branch-deleted ledger entry", () => {
    const description = "session switched to the base checkout; local tree and branch deleted · deleted leftover files: build/ · local base fast-forwarded"
    expect(summarizeCleanupOutcome(baseFacts({
      deleted: true, attempted: true, moved: true, removed: true, ffOutcome: "fast-forwarded", leftoversDeletedPaths: ["build/"],
    }), now)).toEqual({
      outcome: "deleted", schedule: "none", clearPending: true,
      toast: { title: "PR #80 cleaned up", description, variant: "success" },
      ledger: { kind: "branch-deleted", detail: description },
    })
  })
  test("canonical success names the switch and the already-current base", () => {
    const description = "switched to main; local branch feature deleted · local base already up to date"
    expect(summarizeCleanupOutcome(baseFacts({
      checkout: "canonical", deleted: true, attempted: true, moved: true, ffOutcome: "already-current",
    }), now)).toEqual({
      outcome: "deleted", schedule: "none", clearPending: true,
      toast: { title: "PR #80 cleaned up", description, variant: "success" },
      ledger: { kind: "branch-deleted", detail: description },
    })
  })
  test("retryable FF after deletion schedules an FF-only retry and keeps the record", () => {
    const summary = summarizeCleanupOutcome(baseFacts({
      deleted: true, attempted: true, moved: true, removed: true, ffOutcome: "retryable",
    }), now)
    expect(summary.outcome).toBe("ff-retry")
    expect(summary.retryAt).toBe(now + AUTO_CLEANUP_RETRY_MS)
    expect(summary.clearPending).toBe(false)
    expect(summary.toast.description).toContain("local base fast-forward will retry")
    expect(summary.ledger?.kind).toBe("branch-deleted")
  })
  test("failed deletion preserves remaining/holding diagnostics in toast and ledger", () => {
    const summary = summarizeCleanupOutcome(baseFacts({
      trigger: "explicit-action", moved: true, leftoversChanged: true, leftoverRemaining: "/tmp/staging-x",
      failureMessage: "leftover files could not be fully deleted",
    }), now)
    expect(summary.ledger).toEqual({ kind: "branch-delete-failed", detail: "leftover files could not be fully deleted · recovery: files held at /tmp/staging-x" })
    expect(summary.toast.description).toContain("/tmp/staging-x")
    const holding = summarizeCleanupOutcome(baseFacts({
      trigger: "manual-merge", moved: true, removalHolding: "/tmp/holding-1", failureMessage: "worktree could not be removed",
    }), now)
    expect(holding.ledger).toEqual({ kind: "branch-delete-failed", detail: "worktree could not be removed · recovery: files held at /tmp/holding-1" })
  })
  test("manual decline is durable with no ledger entry; automatic dismissal retries with a cleanup-failed entry", () => {
    const manual = summarizeCleanupOutcome(baseFacts({
      trigger: "manual-merge", declined: true, durableDecline: true, failureMessage: "leftover files were kept because deletion was declined",
    }), now)
    expect(manual).toEqual({
      outcome: "declined", schedule: "none", clearPending: true,
      toast: { title: "PR #80 local cleanup did not complete", description: "leftover files were kept because deletion was declined", variant: "default" },
    })
    const automatic = summarizeCleanupOutcome(baseFacts({
      declined: true, durableDecline: false, failureMessage: "leftover files were kept because deletion was not confirmed",
    }), now)
    expect(automatic.outcome).toBe("deferred")
    expect(automatic.schedule).toBe("backoff")
    expect(automatic.clearPending).toBe(false)
    expect(automatic.ledger).toEqual({ kind: "cleanup-failed", detail: "leftover files were kept because deletion was not confirmed" })
  })
  test("busy suppression schedules immediate-on-idle with no ledger entry", () => {
    const summary = summarizeCleanupOutcome(baseFacts({ busySuppressed: true }), now)
    expect(summary.outcome).toBe("busy-suppressed")
    expect(summary.schedule).toBe("immediate-on-idle")
    expect(summary.retryAt).toBe(now)
    expect(summary.ledger).toBeUndefined()
  })
  test("FF-only completion toasts the base outcome only and clears the record", () => {
    expect(summarizeCleanupOutcome(baseFacts({
      deleted: true, ffOnlyCompletion: true, ffOutcome: "fast-forwarded",
    }), now)).toEqual({
      outcome: "deleted", schedule: "none", clearPending: true,
      toast: { title: "PR #80 local base", description: "local base fast-forwarded", variant: "success" },
    })
  })
  test("observed gate failures record cleanup-failed; manual gate failures record nothing", () => {
    const observed = summarizeCleanupOutcome(baseFacts({ failureMessage: "local worktree has changes; left it intact" }), now)
    expect(observed.ledger).toEqual({ kind: "cleanup-failed", detail: "local worktree has changes; left it intact" })
    const manual = summarizeCleanupOutcome(baseFacts({ trigger: "manual-merge", failureMessage: "local worktree has changes; left it intact" }), now)
    expect(manual.ledger).toBeUndefined()
    expect(manual.outcome).toBe("failed")
  })
})

/** Multi-step replay driver mirroring the GUI runner loop exactly:
 * `nextCleanupAction` -> record step -> `advanceCleanupAttempt` with the
 * scripted confirmed result -> repeat until settle. */
interface ReplayStep {
  facts: CleanupFacts
  result?: CleanupEffectResult
}
const replay = (initial: CleanupAttempt, steps: readonly ReplayStep[]): { state: CleanupAttempt; effects: string[] } => {
  let state = initial
  const effects: string[] = []
  for (const step of steps) {
    const action = nextCleanupAction(state, step.facts)
    effects.push(action.kind)
    if (action.kind === "settle") break
    state = advanceCleanupAttempt({ ...state, step: action.kind }, action, step.result ?? { ok: true })
  }
  return { state, effects }
}
const summaryOf = (state: CleanupAttempt, now: number, over: Partial<CleanupFinalFacts> = {}): ReturnType<typeof summarizeCleanupOutcome> =>
  summarizeCleanupOutcome({
    number: state.number, headBranch: state.headBranch, baseBranch: state.baseBranch,
    checkout: state.checkout, trigger: state.trigger,
    deleted: state.branchDeleted === true, attempted: state.branchDeleteAttempted === true,
    moved: state.moved === true, removed: state.removed === true,
    ffOutcome: state.ffOutcome, ffOnlyCompletion: state.ffOnly === true,
    leftoversDeletedPaths: state.leftoversDeletedPaths ?? [], leftoversChanged: state.leftoversChanged,
    leftoverRemaining: state.leftoverRemaining, removalHolding: state.removalHolding,
    failureMessage: state.failureMessage, declined: state.declined, durableDecline: state.durableDecline,
    ...over,
  }, now)
const postMoveFacts = (over: Partial<CleanupFacts> = {}): CleanupFacts =>
  facts({ sessionAtBase: true, sessionInOldTree: false, leftoversListed: true, leftovers: [], ...over })

describe("PR #80 replay — dirty-tree armed merge with busy origin chat", () => {
  test("immediate prompt (no idle pre-check) -> Delete -> moved, FF, removed, branch deleted, one success toast", () => {
    const busyList = facts({ leftoversListed: true, leftovers: [leftover], originIdle: false, originKnownBusy: true })
    const idleList = facts({ leftoversListed: true, leftovers: [leftover] })
    const { state, effects } = replay(attempt(), [
      { facts: facts() },
      { facts: busyList, result: { ok: true, promptOutcome: "accepted", promptKind: "leftovers", manifestKey: leftoverKey, otherSessionIDs: [] } },
      { facts: idleList, result: { ok: true, deletedPaths: ["build/"] } },
      { facts: facts({ leftoversListed: true, leftovers: [] }), result: { ok: true } },
      { facts: postMoveFacts(), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: postMoveFacts() },
    ])
    // The prompt is the second effect even though the origin is busy: the
    // first warning never waits for idle/occupancy pre-checks.
    expect(effects).toEqual(["list-leftovers", "prompt-user", "delete-leftovers", "move-session", "fast-forward-base", "remove-worktree", "delete-branch", "settle"])
    expect(state.branchDeleted).toBe(true)
    expect(state.leftoversDeletedPaths).toEqual(["build/"])
    const summary = summaryOf(state, 9_000)
    expect(summary).toEqual({
      outcome: "deleted", schedule: "none", clearPending: true,
      toast: {
        title: "PR #80 cleaned up",
        description: "session switched to the base checkout; local tree and branch deleted · deleted leftover files: build/ · local base fast-forwarded",
        variant: "success",
      },
      ledger: { kind: "branch-deleted", detail: "session switched to the base checkout; local tree and branch deleted · deleted leftover files: build/ · local base fast-forwarded" },
    })
    expect(summary.toast.description).not.toContain("quarantine")
    expect(summary.toast.description).not.toContain("recovery")
  })
})

describe("clean armed merge replay (linked and canonical)", () => {
  test("linked: no prompt on a clean tree; move, FF, remove, delete", () => {
    const { state, effects } = replay(attempt(), [
      { facts: facts() },
      { facts: facts({ leftoversListed: true, leftovers: [] }), result: { ok: true } },
      { facts: postMoveFacts(), result: { ok: true, ffOutcome: "already-current" } },
      { facts: postMoveFacts(), result: { ok: true } },
      // Removal done: the origin directory no longer exists. The runner
      // verifies the pinned base directory instead of probing the origin.
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main" }) },
    ])
    expect(effects).toEqual(["list-leftovers", "move-session", "fast-forward-base", "remove-worktree", "delete-branch", "settle"])
    expect(effects).not.toContain("prompt-user")
    expect(summaryOf(state, 9_000).toast.description).toContain("local base already up to date")
  })

  test("canonical: switch, post-switch FF, delete-branch; never lists or deletes leftovers", () => {
    const { state, effects } = replay(attempt({ checkout: "canonical" }), [
      { facts: facts(), result: { ok: true } },
      { facts: facts({ sessionAtBase: true, baseReady: true }), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: facts({ sessionAtBase: true, baseReady: true }), result: { ok: true } },
      { facts: facts() },
    ])
    expect(effects).toEqual(["switch-base", "fast-forward-base", "delete-branch", "settle"])
    expect(state.branchDeleted).toBe(true)
    expect(summaryOf(state, 9_000).toast.description).toBe("switched to main; local branch feature deleted · local base fast-forwarded")
  })

  test("standalone FF-only mode (branch cleanup off) fast-forwards and settles", () => {
    const { state, effects } = replay(attempt({ deleteBranch: false, ffOnly: true, step: "fast-forward-base" }), [
      { facts: facts(), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: facts() },
    ])
    expect(effects).toEqual(["fast-forward-base", "settle"])
    const summary = summaryOf(state, 9_000)
    expect(summary.toast).toEqual({ title: "PR #80 local base", description: "local base fast-forwarded", variant: "success" })
    expect(summary.ledger).toBeUndefined()
    expect(summary.clearPending).toBe(true)
  })
})

describe("automatic cancel vs manual decline replay", () => {
  const declinedRun = (trigger: "observed-merge" | "manual-merge", message: string) =>
    replay(attempt({ trigger }), [
      { facts: facts() },
      {
        facts: facts({ leftoversListed: true, leftovers: [leftover] }),
        result: { ok: false, promptOutcome: "declined", promptKind: "leftovers", sessionStillCurrent: true, message },
      },
      { facts: facts() },
    ])

  test("automatic dismissal: zero mutations, retryable backoff, cleanup-failed ledger", () => {
    const message = "leftover files were kept because deletion was not confirmed, so the local branch was not deleted: build/ (ignored, 3 files)"
    const { state, effects } = declinedRun("observed-merge", message)
    expect(effects).toEqual(["list-leftovers", "prompt-user", "settle"])
    expect(state.durableDecline).toBe(false)
    expect(state.moved).toBeUndefined()
    expect(summaryOf(state, 9_000)).toEqual({
      outcome: "deferred", schedule: "backoff", retryAt: 9_000 + AUTO_CLEANUP_RETRY_MS, clearPending: false,
      toast: { title: "PR #80 local cleanup did not complete", description: message, variant: "default" },
      ledger: { kind: "cleanup-failed", detail: message },
    })
  })

  test("manual decline: zero mutations, durable opt-out, no retry", () => {
    const message = "leftover files were kept because deletion was declined, so the local branch was not deleted: build/ (ignored, 3 files)"
    const { state, effects } = declinedRun("manual-merge", message)
    expect(effects).toEqual(["list-leftovers", "prompt-user", "settle"])
    expect(state.durableDecline).toBe(true)
    const summary = summaryOf(state, 9_000)
    expect(summary.outcome).toBe("declined")
    expect(summary.schedule).toBe("none")
    expect(summary.clearPending).toBe(true)
    expect(summary.ledger).toBeUndefined()
  })
})

describe("accept-then-busy-timeout replay", () => {
  test("accepted prompt times out busy: zero mutations, same warning suppressed while busy, re-prompts on idle", () => {
    const busy = facts({ leftoversListed: true, leftovers: [leftover], originIdle: false, originKnownBusy: true })
    const first = replay(attempt(), [
      { facts: facts() },
      { facts: busy, result: { ok: false, promptOutcome: "busy-timeout", promptKind: "leftovers", manifestKey: leftoverKey } },
      { facts: busy },
    ])
    expect(first.effects).toEqual(["list-leftovers", "prompt-user", "settle"])
    expect(first.state.leftoversDeletedPaths).toBeUndefined()
    expect(first.state.moved).toBeUndefined()
    expect(first.state.branchDeleted).toBeUndefined()
    const suppressed = summaryOf(first.state, 9_000, { busySuppressed: true })
    expect(suppressed.outcome).toBe("busy-suppressed")
    expect(suppressed.schedule).toBe("immediate-on-idle")
    expect(suppressed.retryAt).toBe(9_000)
    // Wake-up on idle: re-listed, the same warning prompts again.
    const woken = replay(first.state, [
      { facts: facts({ leftoversListed: true, leftovers: [leftover] }), result: { ok: false, promptOutcome: "declined", promptKind: "leftovers", sessionStillCurrent: true, message: "leftover files were kept because deletion was not confirmed" } },
      { facts: facts() },
    ])
    expect(woken.effects).toEqual(["prompt-user", "settle"])
  })
})

describe("reload mid-flight after a destructive call replay", () => {
  test("delete-leftovers reply lost: stays unknown (marker retained, never advances)", () => {
    const dispatched = attempt({
      step: "delete-leftovers", dispatchedStep: "delete-leftovers",
      consentedManifestKey: leftoverKey,
      baseDirectory: "/work/main", rootDirectory: "/work/app",
    })
    expect(nextCleanupAction(dispatched, facts({ leftoversListed: true, leftovers: [leftover] }))).toEqual({ kind: "settle" })
    // Reload round-trip: checkpoint -> persisted record -> reconstructed
    // attempt. Consent is not restored; the marker is.
    const restored = attemptFromPendingRecord(
      { sessionID: dispatched.sessionID, directory: dispatched.directory, ...pendingCleanupCheckpoint(dispatched) },
      { repo: cleanupRepo, number: 80, headSha: "abc", headBranch: "feature", baseBranch: "main" },
      { deleteBranch: true, fastForward: true, checkout: "linked" },
    )
    expect(restored.consentedManifestKey).toBeUndefined()
    expect(restored.dispatchedStep).toBe("delete-leftovers")
    // Staging+restore straddling makes any listing snapshot inconclusive:
    // reconciliation can only ever answer unknown here.
    const reconciled = reconcileCleanupAttempt(restored, "unknown")
    expect(reconciled.step).toBe("settle")
    expect(reconciled.outcome).toBe("unconfirmed")
    expect(reconciled.dispatchedStep).toBe("delete-leftovers")
    expect(nextCleanupAction(reconciled, facts({ leftoversListed: true, leftovers: [] }))).toEqual({ kind: "settle" })
    const summary = summaryOf(reconciled, 9_000, { unconfirmed: true, failureMessage: "leftover deletion could not be confirmed; left intact" })
    expect(summary.outcome).toBe("unconfirmed")
    expect(summary.toast.title).toBe("PR #80 local cleanup did not complete")
    expect(summary.clearPending).toBe(false)
  })

  test("remove-worktree reply lost and proven applied: continues at delete-branch, never replays removal", () => {
    const dispatched = attempt({ step: "remove-worktree", dispatchedStep: "remove-worktree", moved: true })
    const reconciled = reconcileCleanupAttempt(dispatched, "applied")
    const action = nextCleanupAction(reconciled, postMoveFacts())
    expect(action).toEqual({ kind: "delete-branch" })
  })

  test("unknown reconciliation settles unconfirmed and never replays", () => {
    const dispatched = attempt({ step: "delete-branch", dispatchedStep: "delete-branch", moved: true, removed: true, branchDeleteAttempted: true })
    const reconciled = reconcileCleanupAttempt(dispatched, "unknown")
    expect(nextCleanupAction(reconciled, facts())).toEqual({ kind: "settle" })
    const summary = summaryOf(reconciled, 9_000, { unconfirmed: true, failureMessage: "branch deletion could not be confirmed; left it intact" })
    expect(summary.outcome).toBe("unconfirmed")
    expect(summary.schedule).toBe("backoff")
    expect(summary.toast.title).toBe("PR #80 local cleanup did not complete")
  })
})

describe("disarm racing submission and landing replay", () => {
  test("before submission / while submitted / after landing resolve to removed, submitted, already-landed", () => {
    const before = disarmOutcomeDecision({ status: disarmStatusFor({ activeArmID: "a1", requestedArmID: "a1" }), armID: "a1", number: 80 })
    expect(before).toEqual({
      clearArmID: "a1", keepLandedGrant: false, dropSessionGrant: true,
      toast: { title: "PR #80 disarmed", description: "Muninn will no longer merge this pull request automatically.", variant: "default" },
    })
    const during = disarmOutcomeDecision({ status: disarmStatusFor({ activeArmID: "a1", submittedArmID: "a1", requestedArmID: "a1" }), armID: "a1", number: 80 })
    expect(during.clearArmID).toBeUndefined()
    expect(during.toast.description).toContain("cannot be cancelled")
    const landedStatus = disarmStatusFor({ submittedArmID: undefined, landedArmID: "a1", requestedArmID: "a1" })
    const after = disarmOutcomeDecision({ status: landedStatus, armID: "a1", number: 80 })
    expect(after).toEqual({
      clearArmID: "a1", keepLandedGrant: true, dropSessionGrant: false,
      toast: { title: "PR #80 already merged", description: "The merge already landed, so there was nothing to cancel. The local cleanup grant is kept.", variant: "default" },
    })
    expect(after.toast.title).not.toContain("still armed")
    // Projection: the landed armID clears; a replacement armID survives.
    const repo = { host: "github.com", owner: "acme", repo: "app" }
    const entry = (armID: string) => ({ repo, number: 80, method: "squash" as const, armID })
    const pullStates = new Map([[pullStateKey(repo, 80), "merged"]])
    expect(deriveArmedState({
      current: [entry("a1")], serverArms: [], landedArms: [{ repo, number: 80, armID: "a1" }], pullStates, unavailable: false,
    })).toEqual([])
    expect(deriveArmedState({
      current: [entry("a1")], serverArms: [entry("a2")], landedArms: [{ repo, number: 80, armID: "a1" }], pullStates, unavailable: false,
    })).toEqual([entry("a2")])
  })
})

describe("RPC reply hygiene replay (PR #79)", () => {
  test("deleteLocalLeftovers-shaped and nested fixture handlers emit zero own undefined keys", async () => {
    const handlers = wrapRpcMethods({
      deleteLocalLeftovers: async (_input: { directory: string }): Promise<{ deleted: boolean; remaining?: string; deletedPaths?: string[]; message?: string }> =>
        ({ deleted: true, remaining: undefined, deletedPaths: undefined, message: undefined }),
      partial: async (_input: { directory: string }): Promise<{ deleted: boolean; deletedPaths?: string[]; message?: string }> =>
        ({ deleted: false, deletedPaths: ["a.txt", undefined, "b.txt"] as string[], message: undefined }),
      judge: async (_input: { directory: string }): Promise<{ verdicts: { key: string; keep: boolean; reason?: string }[] }> =>
        ({ verdicts: [{ key: "k", keep: true, reason: undefined }] }),
    })
    const deleted = await handlers.deleteLocalLeftovers({ directory: "/repo" })
    expect(deleted).toEqual({ deleted: true })
    expect(Object.keys(deleted)).toEqual(["deleted"])
    const partial = await handlers.partial({ directory: "/repo" })
    expect(partial).toEqual({ deleted: false, deletedPaths: ["a.txt", "b.txt"] })
    const judged = await handlers.judge({ directory: "/repo" })
    expect(judged).toEqual({ verdicts: [{ key: "k", keep: true }] })
    for (const reply of [deleted, partial, judged]) expect(hasUndefinedOwnKey(reply)).toBe(false)
  })
})

describe("occupancyFacts", () => {
  const session = (id: string, directory: string, time?: { busy?: number; idle?: number }) => ({ id, directory, time })
  const root = "/work/app"
  test("sole idle origin is verified, idle, and safe", () => {
    expect(occupancyFacts({
      sessions: [session("s1", root, { busy: 1, idle: 2 })],
      originSessionID: "s1", rootPhysical: root, originMoved: false,
    })).toEqual({
      occupancyVerified: true, originIdle: true, originKnownBusy: false,
      otherSessionIDs: [], otherBusy: false, occupantsSafe: true, sessionInOldTree: true,
    })
  })
  test("busy origin is positively known busy, never idle", () => {
    const mapped = occupancyFacts({
      sessions: [session("s1", root, { busy: 5, idle: 2 })],
      originSessionID: "s1", rootPhysical: root, originMoved: false,
    })
    expect(mapped.originIdle).toBe(false)
    expect(mapped.originKnownBusy).toBe(true)
    expect(mapped.occupancyVerified).toBe(true)
  })
  test("missing origin entry keeps verification but leaves idleness unknown", () => {
    const mapped = occupancyFacts({
      sessions: [session("s2", "/elsewhere", { busy: 1, idle: 2 })],
      originSessionID: "s1", rootPhysical: root, originMoved: false,
    })
    expect(mapped.occupancyVerified).toBe(true)
    expect(mapped.originIdle).toBeUndefined()
    expect(mapped.originKnownBusy).toBe(false)
    expect(mapped.sessionInOldTree).toBe(false)
  })
  test("busy non-origin occupant is named and marks otherBusy", () => {
    const mapped = occupancyFacts({
      sessions: [session("s1", root, { busy: 1, idle: 2 }), session("s2", `${root}/sub`, { busy: 9, idle: 2 })],
      originSessionID: "s1", rootPhysical: root, originMoved: false,
    })
    expect(mapped.otherSessionIDs).toEqual(["s2"])
    expect(mapped.otherBusy).toBe(true)
    expect(mapped.occupantsSafe).toBe(false)
  })
  test("origin back inside the old tree after a move is detected", () => {
    const mapped = occupancyFacts({
      sessions: [session("s1", root, { busy: 1, idle: 2 })],
      originSessionID: "s1", rootPhysical: root, originMoved: true,
    })
    expect(mapped.sessionInOldTree).toBe(true)
  })
})

describe("pendingCleanupCheckpoint", () => {
  test("minimal attempt checkpoints only the always-present fields", () => {
    expect(pendingCleanupCheckpoint(attempt())).toEqual({
      step: "list-leftovers", checkout: "linked", trigger: "observed-merge",
    })
  })
  test("settled attempt checkpoints every defined field and copies arrays", () => {
    const state = attempt({
      step: "delete-branch", dispatchedStep: "delete-branch", outcome: "unconfirmed",
      baseDirectory: "/work/main", rootDirectory: "/work/app", physicalRoot: "/real/app",
      retryAt: 42, moved: true, removed: true, branchDeleteAttempted: true,
      consentedManifestKey: "k", consentedOccupants: ["s2"],
      promptBusySuppressedFor: "k", leftoversDeletedPaths: ["build/"], leftoversChanged: true,
      failureMessage: "lost", promptKind: "leftovers",
    })
    const checkpoint = pendingCleanupCheckpoint(state)
    expect(checkpoint).toEqual({
      step: "delete-branch", dispatchedStep: "delete-branch", outcome: "unconfirmed",
      checkout: "linked", trigger: "observed-merge",
      baseDirectory: "/work/main", rootDirectory: "/work/app", physicalRoot: "/real/app",
      retryAt: 42, moved: true, removed: true, branchDeleteAttempted: true,
      promptKind: "leftovers", consentedManifestKey: "k", consentedOccupants: ["s2"],
      promptBusySuppressedFor: "k", leftoversDeletedPaths: ["build/"], leftoversChanged: true, failureMessage: "lost",
    })
  })
  test("checkpoint keys list matches the full checkpoint shape exactly", () => {
    const full = pendingCleanupCheckpoint(attempt({
      dispatchedStep: "move-session", outcome: "failed", baseDirectory: "/b", rootDirectory: "/r", physicalRoot: "/p",
      retryAt: 1, moved: true, removed: true, branchDeleted: true, branchDeleteAttempted: true, ffOnly: true,
      ffOutcome: "refused", promptKind: "occupancy", consentedManifestKey: "k",
      consentedOccupants: [], promptBusySuppressedFor: "k", leftoversDeletedPaths: [], leftoverRemaining: "/tmp/s",
      removalHolding: "/tmp/h", leftoversChanged: true, durableDecline: true, failureMessage: "f", confirmationAccepted: true,
    }))
    expect(Object.keys(full).sort()).toEqual([...PENDING_CLEANUP_CHECKPOINT_KEYS].sort())
  })
})

describe("attemptFromPendingRecord", () => {
  const identity = { repo: cleanupRepo, number: 80, headSha: "abc", headBranch: "feature", baseBranch: "main" }
  const opts = { deleteBranch: true, fastForward: true, checkout: "linked" as const }
  const record = (over: Partial<import("./local-cleanup").PendingCleanupRecord> = {}) => ({
    sessionID: "s1", directory: "/work/app", ...over,
  })
  test("fresh record restarts at listing with no consent carried", () => {
    const restored = attemptFromPendingRecord(
      { ...record(), consentedManifestKey: "k" } as import("./local-cleanup").PendingCleanupRecord,
      identity, opts,
    )
    expect(restored.step).toBe("list-leftovers")
    expect(restored.consentedManifestKey).toBeUndefined()
    expect(restored.sessionID).toBe("s1")
    expect(restored.directory).toBe("/work/app")
  })
  test("moved record resumes at fast-forward; removed at delete-branch; branchDeleted settles", () => {
    expect(attemptFromPendingRecord(record({ moved: true }), identity, opts).step).toBe("fast-forward-base")
    expect(attemptFromPendingRecord(record({ moved: true, removed: true }), identity, opts).step).toBe("delete-branch")
    expect(attemptFromPendingRecord(record({ moved: true, removed: true, branchDeleted: true }), identity, opts).step).toBe("settle")
  })
  test("saved post-FF step resumes there instead of replaying FF (unknown or recorded outcome)", () => {
    const unknownFF = attemptFromPendingRecord(
      record({ moved: true, step: "remove-worktree", ffOutcome: "unknown" }),
      identity, opts,
    )
    expect(unknownFF.step).toBe("remove-worktree")
    expect(unknownFF.ffOutcome).toBe("unknown")
    expect(unknownFF.ffOnly).toBeUndefined()
    const canonicalDelete = attemptFromPendingRecord(
      record({ moved: true, step: "delete-branch", ffOutcome: "unknown", checkout: "canonical" }),
      identity, { ...opts, checkout: "canonical" },
    )
    expect(canonicalDelete.step).toBe("delete-branch")
    const recordedFF = attemptFromPendingRecord(
      record({ moved: true, step: "remove-worktree", ffOutcome: "fast-forwarded" }),
      identity, opts,
    )
    expect(recordedFF.step).toBe("remove-worktree")
  })
  test("ff-retry record becomes an FF-only attempt carrying outcome and retryAt", () => {
    const restored = attemptFromPendingRecord(record({ outcome: "ff-retry", retryAt: 99, branchDeleted: true, baseDirectory: "/work/main" }), identity, opts)
    expect(restored.step).toBe("fast-forward-base")
    expect(restored.ffOnly).toBe(true)
    expect(restored.deleteBranch).toBe(false)
    expect(restored.outcome).toBe("ff-retry")
    expect(restored.retryAt).toBe(99)
    expect(restored.baseDirectory).toBe("/work/main")
  })
  test("dispatched step is preserved for reconciliation, with unconfirmed outcome", () => {
    const restored = attemptFromPendingRecord(
      record({ dispatchedStep: "remove-worktree", outcome: "unconfirmed", moved: true }),
      identity, opts,
    )
    expect(restored.step).toBe("remove-worktree")
    expect(restored.dispatchedStep).toBe("remove-worktree")
    expect(restored.outcome).toBe("unconfirmed")
  })
  test("busy suppression marker carries over (not consent)", () => {
    const restored = attemptFromPendingRecord(record({ promptBusySuppressedFor: "k", retryAt: 7 }), identity, opts)
    expect(restored.promptBusySuppressedFor).toBe("k")
    expect(restored.retryAt).toBe(7)
  })
})

describe("isResumedCleanupRecord", () => {
  const cases = [
    { name: "fresh record is not a resume", record: { sessionID: "s1", directory: "/w" }, expected: false },
    { name: "moved record resumes", record: { sessionID: "s1", directory: "/w", moved: true }, expected: true },
    { name: "removed record resumes", record: { sessionID: "s1", directory: "/w", removed: true }, expected: true },
    { name: "branchDeleted record resumes", record: { sessionID: "s1", directory: "/w", branchDeleted: true }, expected: true },
    { name: "ffOnly record resumes", record: { sessionID: "s1", directory: "/w", ffOnly: true }, expected: true },
    { name: "dispatched step resumes", record: { sessionID: "s1", directory: "/w", dispatchedStep: "move-session" as const }, expected: true },
    { name: "post-relocation step resumes", record: { sessionID: "s1", directory: "/w", step: "delete-branch" as const }, expected: true },
    { name: "list step alone does not resume", record: { sessionID: "s1", directory: "/w", step: "list-leftovers" as const }, expected: false },
  ]
  for (const { name, record, expected } of cases) test(name, () => expect(isResumedCleanupRecord(record)).toBe(expected))
})

describe("cleanupWakeDecision", () => {
  const base = {
    pendingPresent: true, isResume: false, declined: false, retryDue: true,
    available: true, ffRetry: false, ffOnly: false, fastForwardEnabled: true, deleteEnabled: true,
  }
  const cases = [
    { name: "fresh available record admits", input: {}, expected: true },
    { name: "fresh record without live coordinates does not admit", input: { available: false }, expected: false },
    { name: "resumed record admits without live coordinates", input: { isResume: true, available: false }, expected: true },
    { name: "not due does not admit", input: { retryDue: false }, expected: false },
    { name: "ff-retry admits even with delete-branch off", input: { ffRetry: true, deleteEnabled: false }, expected: true },
    { name: "fresh record with delete-branch off does not admit", input: { deleteEnabled: false }, expected: false },
    { name: "declined never admits", input: { declined: true }, expected: false },
    { name: "failed outcome never admits", input: { outcome: "failed" as const }, expected: false },
    { name: "unconfirmed with dispatched step admits for reconciliation", input: { outcome: "unconfirmed" as const, dispatchedStep: "remove-worktree" as const }, expected: true },
    { name: "unconfirmed without dispatched step does not admit", input: { outcome: "unconfirmed" as const }, expected: false },
    { name: "missing record does not admit", input: { pendingPresent: false }, expected: false },
    { name: "FF-only retry admits despite durable decline and delete-branch off", input: { ffOnly: true, ffRetry: true, declined: true, deleteEnabled: false, isResume: true, available: false }, expected: true },
    { name: "FF-only retry requires the fast-forward setting", input: { ffOnly: true, ffRetry: true, fastForwardEnabled: false }, expected: false },
  ]
  for (const { name, input, expected } of cases)
    test(name, () => expect(cleanupWakeDecision({ ...base, ...input }).admit).toBe(expected))
})

describe("occupancyReadNeeded", () => {
  const base = { listedPresent: false, listedCount: 0, confirmationPending: false, busySuppressionPending: false }
  const cases = [
    { name: "fresh canonical list step reads occupancy (switch is its first dispatch)", input: { step: "list-leftovers" as const, checkout: "canonical" as const, ...base }, expected: true },
    { name: "canonical list step with confirmation pending waits for the prompt", input: { step: "list-leftovers" as const, checkout: "canonical" as const, ...base, confirmationPending: true }, expected: false },
    { name: "linked pre-listing never reads occupancy", input: { step: "list-leftovers" as const, checkout: "linked" as const, ...base }, expected: false },
    { name: "linked dirty listing without suppression does not read occupancy before the warning", input: { step: "list-leftovers" as const, checkout: "linked" as const, ...base, listedPresent: true, listedCount: 2 }, expected: false },
    { name: "linked dirty listing with busy suppression pending reads occupancy", input: { step: "list-leftovers" as const, checkout: "linked" as const, ...base, listedPresent: true, listedCount: 2, busySuppressionPending: true }, expected: true },
    { name: "linked clean listing reads occupancy for the move decision", input: { step: "list-leftovers" as const, checkout: "linked" as const, ...base, listedPresent: true, listedCount: 0 }, expected: true },
    { name: "prompt step never reads occupancy", input: { step: "prompt-user" as const, checkout: "linked" as const, ...base, listedPresent: true, listedCount: 2 }, expected: false },
    { name: "destructive steps read occupancy", input: { step: "remove-worktree" as const, checkout: "linked" as const, ...base }, expected: true },
  ]
  for (const { name, input, expected } of cases) test(name, () => expect(occupancyReadNeeded(input)).toBe(expected))

  test("fresh canonical attempt maps occupancy facts through to switch-base", () => {
    const mapped = occupancyFacts({
      sessions: [{ id: "s1", directory: "/work/app", time: { busy: 1, idle: 2 } }],
      originSessionID: "s1", rootPhysical: "/work/app", originMoved: false,
    })
    expect(mapped).toEqual({
      occupancyVerified: true, originIdle: true, originKnownBusy: false,
      otherSessionIDs: [], otherBusy: false, occupantsSafe: true, sessionInOldTree: true,
    })
    expect(occupancyReadNeeded({
      step: "list-leftovers", checkout: "canonical",
      listedPresent: false, listedCount: 0, confirmationPending: false, busySuppressionPending: false,
    })).toBe(true)
    const canonicalFacts: CleanupFacts = { ...facts({ checkout: "canonical" }), ...mapped }
    expect(nextCleanupAction(attempt({ checkout: "canonical" }), canonicalFacts)).toEqual({ kind: "switch-base" })
  })
})

describe("FF-only retry replay (branch deletion off)", () => {
  test("transient FF failure settles ff-retry; due wake admits despite decline and succeeds", () => {
    const first = replay(attempt({ trigger: "manual-merge", deleteBranch: false, ffOnly: true, step: "fast-forward-base" }), [
      { facts: facts({ occupancyVerified: true }), result: { ok: false, ffOutcome: "retryable", message: "fetch failed" } },
      { facts: facts() },
    ])
    expect(first.effects).toEqual(["fast-forward-base", "settle"])
    const firstSummary = summaryOf(first.state, 9_000)
    expect(firstSummary.outcome).toBe("ff-retry")
    expect(firstSummary.retryAt).toBe(9_000 + AUTO_CLEANUP_RETRY_MS)
    expect(firstSummary.clearPending).toBe(false)

    // Wake: the durable branch-deletion decline and the delete-branch
    // setting being off must not gate an FF-only retry — only the
    // fast-forward setting and the verified base do.
    expect(cleanupWakeDecision({
      pendingPresent: true, isResume: true, declined: true, outcome: "ff-retry",
      retryDue: true, available: false, ffRetry: true, ffOnly: true,
      fastForwardEnabled: true, deleteEnabled: false,
    })).toEqual({ admit: true })

    const woken = attemptFromPendingRecord(
      {
        sessionID: "s1", directory: "/work/app", step: "fast-forward-base", outcome: "ff-retry",
        retryAt: firstSummary.retryAt, ffOnly: true, ffOutcome: "retryable",
        baseDirectory: "/work/main", checkout: "linked",
      },
      { repo: cleanupRepo, number: 80, headSha: "abc", headBranch: "feature", baseBranch: "main" },
      { deleteBranch: false, fastForward: true, checkout: "linked" },
    )
    expect(woken.step).toBe("fast-forward-base")
    expect(woken.ffOnly).toBe(true)
    expect(woken.deleteBranch).toBe(false)
    expect(woken.baseDirectory).toBe("/work/main")

    const second = replay(woken, [
      { facts: facts({ occupancyVerified: true, consentLive: true }), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: facts() },
    ])
    expect(second.effects).toEqual(["fast-forward-base", "settle"])
    const summary = summaryOf(second.state, 20_000)
    expect(summary.toast).toEqual({ title: "PR #80 local base", description: "local base fast-forwarded", variant: "success" })
    expect(summary.clearPending).toBe(true)
  })
})

describe("FF-only retry after leaving the old directory", () => {
  test("due retry fast-forwards at the pinned base without old-checkout identity", () => {
    const woken = attempt({
      trigger: "observed-merge", deleteBranch: false, ffOnly: true,
      step: "fast-forward-base", baseDirectory: "/work/main", moved: false,
    })
    const { effects } = replay(woken, [
      {
        facts: facts({
          sessionCurrent: false, sessionAtBase: true, occupancyVerified: true,
          consentLive: true, baseDirectory: "/work/main",
        }),
        result: { ok: true, ffOutcome: "fast-forwarded" },
      },
      { facts: facts() },
    ])
    expect(effects).toEqual(["fast-forward-base", "settle"])
  })
})

describe("fresh manual FF-only entry point", () => {
  test("no prefilled baseDirectory: discovery pins the base and FF runs", () => {
    const fresh = attempt({ trigger: "manual-merge", deleteBranch: false, ffOnly: true, step: "list-leftovers" })
    expect(fresh.baseDirectory).toBeUndefined()
    const { state, effects } = replay(fresh, [
      { facts: facts({ occupancyVerified: true, consentLive: true }), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: facts() },
    ])
    expect(effects).toEqual(["fast-forward-base", "settle"])
    expect(summaryOf(state, 9_000).toast).toEqual({ title: "PR #80 local base", description: "local base fast-forwarded", variant: "success" })
  })
})

describe("unknown fast-forward does not block removal", () => {
  test("FF unknown is recorded (not replayed, not succeeded) and removal/branch-delete continue", () => {
    const { state, effects } = replay(attempt({ step: "fast-forward-base", moved: true }), [
      { facts: postMoveFacts(), result: { ok: false, ffOutcome: "unknown", message: "merge result unknown" } },
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main" }) },
    ])
    expect(effects).toEqual(["fast-forward-base", "remove-worktree", "delete-branch", "settle"])
    expect(effects.filter((effect) => effect === "fast-forward-base")).toHaveLength(1)
    expect(state.ffOutcome).toBe("unknown")
    expect(state.dispatchedStep).toBeUndefined()
    expect(state.branchDeleted).toBe(true)
    const summary = summaryOf(state, 9_000)
    expect(summary.outcome).toBe("deleted")
    expect(summary.toast.description).toContain("local base fast-forward outcome unconfirmed")
    expect(summary.toast.description).not.toContain("local base fast-forwarded")
    expect(summary.ledger?.kind).toBe("branch-deleted")
  })

  test("canonical unknown FF continues straight to branch deletion", () => {
    const next = advanceCleanupAttempt(
      attempt({ checkout: "canonical", step: "fast-forward-base", moved: true, dispatchedStep: "fast-forward-base" }),
      { kind: "fast-forward-base" }, { ok: false, ffOutcome: "unknown", message: "unknown" },
    )
    expect(next.step).toBe("delete-branch")
    expect(next.ffOutcome).toBe("unknown")
    expect(next.dispatchedStep).toBeUndefined()
  })

  test("post-move late leftover after unknown FF resumes removal without replaying move or FF", () => {
    const { state, effects } = replay(attempt({ step: "fast-forward-base", moved: true }), [
      { facts: postMoveFacts(), result: { ok: false, ffOutcome: "unknown", message: "merge result unknown" } },
      // At remove-worktree, a late leftover file is discovered → prompt-user
      {
        facts: postMoveFacts({ leftovers: [leftover] }),
        result: { ok: true, promptOutcome: "accepted", promptKind: "leftovers", manifestKey: leftoverKey },
      },
      // Delete the late leftover
      {
        facts: postMoveFacts({ leftovers: [leftover] }),
        result: { ok: true, deletedPaths: [leftover.path] },
      },
      // Must resume directly at remove-worktree (no second move-session or fast-forward-base)
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main" }) },
    ])
    expect(effects).toEqual(["fast-forward-base", "prompt-user", "delete-leftovers", "remove-worktree", "delete-branch", "settle"])
    expect(effects).not.toContain("move-session")
    expect(effects.filter((effect) => effect === "fast-forward-base")).toHaveLength(1)
    expect(state.ffOutcome).toBe("unknown")
    expect(state.branchDeleted).toBe(true)
  })
})

describe("deferredPendingStep", () => {
  const cases: readonly { name: string; step: CleanupStep; outcome: CleanupOutcomeKind; expected: CleanupStep }[] = [
    { name: "remove-worktree deferral preserves the pending step", step: "remove-worktree" as const, outcome: "deferred" as const, expected: "remove-worktree" },
    { name: "delete-branch deferral preserves the pending step", step: "delete-branch" as const, outcome: "deferred" as const, expected: "delete-branch" },
    { name: "fast-forward deferral preserves the pending step", step: "fast-forward-base" as const, outcome: "deferred" as const, expected: "fast-forward-base" },
    { name: "pre-relocation deferral restarts at listing", step: "move-session" as const, outcome: "deferred" as const, expected: "list-leftovers" },
    { name: "busy suppression restarts at listing", step: "list-leftovers" as const, outcome: "busy-suppressed" as const, expected: "list-leftovers" },
    { name: "non-deferred outcomes pass the step through", step: "remove-worktree" as const, outcome: "failed" as const, expected: "remove-worktree" },
  ]
  for (const { name, step, outcome, expected } of cases)
    test(name, () => expect(deferredPendingStep(step, outcome)).toBe(expected))

  test("recorded FF -> reservation contention -> wake resumes removal with zero second FF calls", () => {
    const afterFF = advanceCleanupAttempt(
      attempt({ step: "fast-forward-base", moved: true, dispatchedStep: "fast-forward-base" }),
      { kind: "fast-forward-base" }, { ok: false, ffOutcome: "unknown", message: "merge result unknown" },
    )
    expect(afterFF.step).toBe("remove-worktree")
    expect(afterFF.ffOutcome).toBe("unknown")
    // Reservation contention at remove-worktree settles deferred; the
    // persisted step must remain remove-worktree (never list-leftovers).
    const contention = summaryOf(afterFF, 9_000, { retryable: true, failureMessage: "local checkout reservation could not be acquired; left it intact" })
    expect(contention.outcome).toBe("deferred")
    const persistedStep = deferredPendingStep(afterFF.step, contention.outcome)
    expect(persistedStep).toBe("remove-worktree")
    const woken = attemptFromPendingRecord(
      {
        sessionID: "s1", directory: "/work/app", step: persistedStep, outcome: "deferred",
        moved: true, ffOutcome: "unknown", baseDirectory: "/work/main", checkout: "linked",
      },
      { repo: cleanupRepo, number: 80, headSha: "abc", headBranch: "feature", baseBranch: "main" },
      { deleteBranch: true, fastForward: true, checkout: "linked" },
    )
    expect(woken.step).toBe("remove-worktree")
    const { state, effects } = replay(woken, [
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main" }) },
    ])
    expect(effects).toEqual(["remove-worktree", "delete-branch", "settle"])
    expect(effects).not.toContain("fast-forward-base")
    expect(state.branchDeleted).toBe(true)
    expect(summaryOf(state, 20_000).toast.description).toContain("local base fast-forward outcome unconfirmed")
  })
})

describe("refusedFastForwardOutcome", () => {
  const cases = [
    { name: "synced base (no local-only, no remote-only) is already-current", localOnly: 0, remoteOnly: 0, expected: "already-current" },
    { name: "local-only commits ahead of forge are refused, never already-current", localOnly: 2, remoteOnly: 0, expected: "refused" },
    { name: "single local-only commit ahead is refused", localOnly: 1, remoteOnly: 0, expected: "refused" },
    { name: "diverged base is refused", localOnly: 1, remoteOnly: 2, expected: "refused" },
  ] as const
  for (const { name, localOnly, remoteOnly, expected } of cases)
    test(name, () => expect(refusedFastForwardOutcome(localOnly, remoteOnly)).toBe(expected))
})

describe("full cleanup ending in ff-retry summarizes as branch-deleted success", () => {
  test("ledger keeps branch-deleted and toast stays cleaned-up success", () => {
    const { state, effects } = replay(attempt({ step: "remove-worktree", moved: true, ffOutcome: "retryable" }), [
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main" }) },
    ])
    expect(effects).toEqual(["remove-worktree", "delete-branch", "settle"])
    expect(state.ffOnly).toBeUndefined()
    const summary = summaryOf(state, 9_000)
    expect(summary.outcome).toBe("ff-retry")
    expect(summary.ledger?.kind).toBe("branch-deleted")
    expect(summary.toast.title).toBe("PR #80 cleaned up")
    expect(summary.toast.variant).toBe("success")
    expect(summary.toast.description).toContain("local base fast-forward will retry")
  })
})

describe("dirty tree with idle non-origin session replay", () => {
  test("leftover prompt -> Delete -> occupancy prompt -> accept -> delete leftovers", () => {
    const busyList = facts({ leftoversListed: true, leftovers: [leftover], originIdle: false, originKnownBusy: true })
    const deleteFacts = facts({ leftoversListed: true, leftovers: [leftover], otherSessionIDs: ["s2"], otherBusy: false })
    // Machine decision at the delete step: uncovered idle occupant prompts
    // for occupancy consent instead of settling.
    const afterAccept = attempt({ step: "delete-leftovers", consentedManifestKey: leftoverKey, consentedOccupants: [] })
    expect(nextCleanupAction(afterAccept, deleteFacts)).toEqual({ kind: "prompt-user", promptKind: "occupancy" })

    const { state, effects } = replay(attempt(), [
      { facts: facts() },
      { facts: busyList, result: { ok: true, promptOutcome: "accepted", promptKind: "leftovers", manifestKey: leftoverKey, otherSessionIDs: [] } },
      { facts: deleteFacts, result: { ok: true, promptOutcome: "accepted", promptKind: "occupancy", otherSessionIDs: ["s2"] } },
      { facts: deleteFacts, result: { ok: true, deletedPaths: ["build/"] } },
      { facts: facts({ leftoversListed: true, leftovers: [] }), result: { ok: true } },
      { facts: postMoveFacts(), result: { ok: true, ffOutcome: "fast-forwarded" } },
      { facts: postMoveFacts(), result: { ok: true } },
      { facts: facts({ originGone: true, baseDirectory: "/work/main", identityVerified: true, occupancyVerified: false }), result: { ok: true } },
      { facts: postMoveFacts() },
    ])
    expect(effects).toEqual([
      "list-leftovers", "prompt-user", "prompt-user", "delete-leftovers", "move-session",
      "fast-forward-base", "remove-worktree", "delete-branch", "settle",
    ])
    expect(state.branchDeleted).toBe(true)
    expect(state.consentedOccupants).toEqual(["s2"])
    expect(summaryOf(state, 9_000).ledger?.kind).toBe("branch-deleted")
  })
})

describe("summarizeCleanupOutcome unconfirmed fallback", () => {
  test("unconfirmed without a failure message uses the neutral fallback", () => {
    const summary = summarizeCleanupOutcome({
      number: 80, headBranch: "feature", baseBranch: "main", checkout: "linked", trigger: "observed-merge",
      deleted: false, attempted: true, moved: true, removed: false, leftoversDeletedPaths: [],
      unconfirmed: true,
    }, 9_000)
    expect(summary.outcome).toBe("unconfirmed")
    expect(summary.toast.description).toBe("local cleanup outcome could not be confirmed; cleanup was not retried")
    expect(summary.toast.description).not.toContain("tree and branch kept")
  })
})

describe("shouldShowCleanupToast", () => {
  const cases = [
    { name: "explicit action always shows feedback even when the ledger dedupes", input: { trigger: "explicit-action" as const, outcome: "unconfirmed" as const, ledgerKind: "cleanup-failed", recorded: false }, expected: true },
    { name: "explicit action shows feedback for a recorded failure too", input: { trigger: "explicit-action" as const, outcome: "failed" as const, ledgerKind: "cleanup-failed", recorded: true }, expected: true },
    { name: "explicit action shows busy-deferral feedback", input: { trigger: "explicit-action" as const, outcome: "busy-suppressed" as const, ledgerKind: undefined, recorded: true }, expected: true },
    { name: "observed wake deduplicates an already-recorded failure (no repeat toast)", input: { trigger: "observed-merge" as const, outcome: "deferred" as const, ledgerKind: "cleanup-failed", recorded: false }, expected: false },
    { name: "observed wake shows a newly recorded failure once", input: { trigger: "observed-merge" as const, outcome: "deferred" as const, ledgerKind: "cleanup-failed", recorded: true }, expected: true },
    { name: "observed wake stays silent while busy-suppressed", input: { trigger: "observed-merge" as const, outcome: "busy-suppressed" as const, ledgerKind: undefined, recorded: true }, expected: false },
    { name: "observed success always shows", input: { trigger: "observed-merge" as const, outcome: "deleted" as const, ledgerKind: "branch-deleted", recorded: true }, expected: true },
    { name: "manual merge caller path shows non-ledger outcomes", input: { trigger: "manual-merge" as const, outcome: "failed" as const, ledgerKind: undefined, recorded: false }, expected: true },
    { name: "observed unconfirmed without a ledger entry never repeats on wakes", input: { trigger: "observed-merge" as const, outcome: "unconfirmed" as const, ledgerKind: undefined, recorded: true }, expected: false },
    { name: "observed unconfirmed with a deduped ledger entry does not repeat", input: { trigger: "observed-merge" as const, outcome: "unconfirmed" as const, ledgerKind: "cleanup-failed", recorded: false }, expected: false },
    { name: "observed unconfirmed shows once when newly recorded", input: { trigger: "observed-merge" as const, outcome: "unconfirmed" as const, ledgerKind: "cleanup-failed", recorded: true }, expected: true },
    { name: "explicit unconfirmed always shows even without a ledger entry", input: { trigger: "explicit-action" as const, outcome: "unconfirmed" as const, ledgerKind: undefined, recorded: false }, expected: true },
  ]
  for (const { name, input, expected } of cases) test(name, () => expect(shouldShowCleanupToast(input)).toBe(expected))
})
