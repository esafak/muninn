import { describe, expect, test } from "bun:test"
import type { Chain, IssueEntity, PullEntity, RepoRef, RunEntity } from "./model"
import { chainTone, mergeDisplayState, mergeFailed, mergeHardBlockWhy, mergeReady, mergeWhy, pendingReviewNotice, armedTargets, staleHeadRetryEligible, staleHeadEvidenceUsable, sessionAttemptCurrent, targetRefreshConfirmed, pillPick, pillPicks, pillDisplay, type ArmedEntry, pillEligible, eligibilityProvenance, eligibilityProvenances, pillLeadOf, rememberCreated, pullForRun, pullsForRun, jsonReady, prConflicted, isFreshBaseSession, entityKey, preservePrEvidence, evidenceWasCarried } from "./model"
import { associate } from "./associate"

const repo = { host: "github.com", owner: "sst", repo: "opencode" }

const pull = (over: Partial<PullEntity> = {}): PullEntity => {
  const base = {
    kind: "pr" as const,
    provider: "github",
    repo,
    number: 4821,
    title: "feat: thing",
    state: "open" as const,
    headBranch: "feat/thing",
    baseBranch: "main",
    closes: [],
    headSha: "abc123",
    url: "https://github.com/sst/opencode/pull/4821",
    updatedAt: 0,
    ...over,
  }
  return {
    ...base,
    statusChecks: over.statusChecks ?? { headSha: base.headSha, state: "available", contexts: [] },
  }
}

const run = (status: RunEntity["status"]): RunEntity => ({
  kind: "run",
  provider: "github",
  repo,
  id: 906,
  name: "ci",
  headBranch: "feat/thing",
  headSha: "abc123",
  status,
  checks: [],
  pullRequests: [4821],
  url: "https://github.com/sst/opencode/actions/runs/906",
  updatedAt: 0,
})

const issue = (state: IssueEntity["state"]): IssueEntity => ({
  kind: "issue",
  provider: "github",
  repo,
  number: 1043,
  title: "bug: thing",
  state,
  url: "https://github.com/sst/opencode/issues/1043",
  updatedAt: 0,
})

const chain = (over: Partial<Chain> = {}): Chain => ({
  key: "k",
  prs: [pull()],
  issues: [],
  runs: [run("succeeded")],
  updatedAt: 0,
  ...over,
})

const greenSnapshot = (headSha: string): NonNullable<PullEntity["statusChecks"]> => ({
  headSha,
  state: "available",
  contexts: [{ name: "gate", status: "succeeded" }],
})

describe("mergeHardBlockWhy", () => {
  test("transient conditions have no hard reason", () => {
    const c = chain({
      prs: [pull({ mergeState: "pending", statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] } })],
      runs: [run("running")],
    })
    expect(mergeHardBlockWhy(c)).toBeUndefined()
    expect(mergeFailed(c)).toBe(false)
  })

  test("only confirmed blockers produce a reason", () => {
    expect(mergeHardBlockWhy(chain({ prs: [pull({ mergeState: "ready", reviewState: "changes_requested" })], runs: [run("running")] }))).toBe("changes requested")
    expect(mergeHardBlockWhy(chain({ prs: [pull({ mergeState: "conflict" })] }))).toBe("merge conflicts with the base branch")
    expect(mergeHardBlockWhy(chain({ prs: [pull({ mergeState: "blocked" })] }))).toBe("blocked by branch rules or a missing review")
    expect(mergeHardBlockWhy(chain({ prs: [pull({ mergeState: "ready" })], runs: [run("succeeded"), run("failed")] }))).toBe("checks failed (run #906)")
  })
})

describe("mergeDisplayState", () => {
  const blocked = pull({ number: 1, headBranch: "a", headSha: "a1", mergeState: "ready", reviewState: "changes_requested", statusChecks: greenSnapshot("a1") })
  const clean = pull({ number: 2, headBranch: "b", headSha: "b1", mergeState: "ready", statusChecks: greenSnapshot("b1") })
  const runs = [
    { ...run("succeeded"), headSha: "a1", pullRequests: [1] },
    { ...run("succeeded"), headSha: "b1", pullRequests: [2] },
  ]

  test("each PR is classified by its own evidence in both lead orders", () => {
    for (const prs of [[blocked, clean], [clean, blocked]]) {
      const c = chain({ prs, runs })
      expect(mergeDisplayState(c, blocked)).toBe("blocked")
      expect(mergeDisplayState(c, clean)).toBe("ready")
    }
  })

  test("green current-head evidence makes display ready despite raw pending or absent merge state", () => {
    for (const mergeState of ["pending", null] as const) {
      const c = chain({ prs: [pull({ mergeState, statusChecks: greenSnapshot("abc123") })], runs: [run("succeeded")] })
      expect(mergeDisplayState(c)).toBe("ready")
    }
  })

  test("non-open PRs keep their own state rather than inheriting a chain override", () => {
    expect(mergeDisplayState(chain({ prs: [pull({ state: "merged", mergeState: "ready" })] }))).toBe("merged")
    expect(mergeDisplayState(chain({ prs: [pull({ state: "closed", mergeState: "blocked", reviewState: "changes_requested" })] }))).toBe("blocked")
    expect(mergeDisplayState(chain({ prs: [pull({ state: "draft", reviewState: "changes_requested" })] }))).toBe("unknown")
  })
})

describe("mergeReady", () => {
  test("green checks + clean merge state is ready", () => {
    expect(mergeReady(chain({ prs: [pull({ mergeState: "ready", reviewState: "approved" })] }))).toBe(true)
  })

  test("a resolved queued duplicate clears both the run and wait-for-all gates", () => {
    // Incident shape: a queued current-head run plus a queued check context,
    // superseded by a completed success on this exact head (forge says clean).
    const incident = chain({
      prs: [pull({
        mergeState: "ready",
        statusChecks: {
          headSha: "abc123",
          state: "available",
          contexts: [{ name: "check-run:15368:Check commit author", status: "succeeded" }],
          resolvedQueued: ["check-run:15368:Check commit author"],
        },
      })],
      runs: [run("succeeded"), run("queued")],
    })
    expect(mergeReady(incident)).toBe(true)
    expect(mergeWhy(incident)).toBe("stale queued check resolved: check-run:15368:Check commit author")
    const entry: ArmedEntry = { repo, number: 4821, method: "squash" }
    expect(armedTargets([entry], [incident])).toHaveLength(1)
  })

  test("a named bypass never masks a hard blocker", () => {
    const snapshot = {
      headSha: "abc123",
      state: "available" as const,
      contexts: [{ name: "check-run:10:gate", status: "succeeded" as const }],
      resolvedQueued: ["check-run:10:gate"],
    }
    const cancelled = chain({
      prs: [pull({ mergeState: "ready", statusChecks: snapshot })],
      runs: [run("queued"), run("cancelled")],
    })
    expect(mergeReady(cancelled)).toBe(false)
    expect(mergeWhy(cancelled)).toBe("checks cancelled (run #906)")

    const changesRequested = chain({
      prs: [pull({ mergeState: "ready", reviewState: "changes_requested", statusChecks: snapshot })],
      runs: [run("queued")],
    })
    expect(mergeReady(changesRequested)).toBe(false)
    expect(mergeWhy(changesRequested)).toBe("changes requested")

    const incompleteReviews = chain({
      prs: [pull({ mergeState: "ready", reviewsIncomplete: true, statusChecks: snapshot })],
      runs: [run("queued")],
    })
    expect(mergeReady(incompleteReviews)).toBe(false)
    expect(mergeWhy(incompleteReviews)).toBe("review history unavailable")
  })

  test("unknown states (older cache) fall back to checks alone", () => {
    expect(mergeReady(chain())).toBe(true)
  })

  test("conflicts and change requests block, regardless of checks", () => {
    expect(mergeReady(chain({ prs: [pull({ mergeState: "conflict" })] }))).toBe(false)
    expect(mergeReady(chain({ prs: [pull({ reviewState: "changes_requested" })] }))).toBe(false)
  })

  test("blocked or pending merge states block until clean", () => {
    expect(mergeReady(chain({ prs: [pull({ mergeState: "blocked" })] }))).toBe(false)
    expect(mergeReady(chain({ prs: [pull({ mergeState: "pending" })] }))).toBe(false)
  })

  test("a green status snapshot outranks stale in-flight runs and pending mergeability", () => {
    const green = pull({
      mergeState: "pending",
      statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "ci", status: "succeeded" }] },
    })
    expect(mergeReady(chain({ prs: [green], runs: [run("running"), run("queued")] }))).toBe(true)
    // Without the green snapshot the stale runs still block.
    expect(mergeReady(chain({ prs: [pull({ mergeState: "pending" })], runs: [run("running")] }))).toBe(false)
    // A terminal result is a real blocker even when the status snapshot is green.
    expect(mergeReady(chain({ prs: [green], runs: [run("failed")] }))).toBe(false)
    expect(mergeReady(chain({ prs: [green], runs: [run("cancelled")] }))).toBe(false)
  })

  test("no evidence, no merge: zero runs with unknown or absent merge state is not ready", () => {
    expect(mergeReady(chain({ runs: [] }))).toBe(false)
    expect(mergeReady(chain({ runs: [], prs: [pull({ mergeState: null })] }))).toBe(false)
  })

  test("the provider's explicit clean state is evidence enough without runs", () => {
    expect(mergeReady(chain({ runs: [], prs: [pull({ mergeState: "ready" })] }))).toBe(true)
  })

  test("runs-present behavior unchanged", () => {
    expect(mergeReady(chain({ runs: [run("queued")] }))).toBe(false)
    expect(mergeReady(chain({ runs: [run("succeeded")] }))).toBe(true)
    expect(mergeReady(chain({ runs: [run("succeeded"), run("failed")] }))).toBe(false)
  })

  test("a later successful run supersedes an older cancelled or failed run in the same series", () => {
    const cancelled = { ...run("cancelled"), id: 10, updatedAt: 20, series: { key: "workflow-1", sequence: 10 } }
    const latest = { ...run("succeeded"), id: 11, updatedAt: 10, series: { key: "workflow-1", sequence: 11 } }
    const failed = { ...run("failed"), id: 9, series: { key: "workflow-1", sequence: 9 } }
    expect(mergeReady(chain({ runs: [cancelled, failed, latest] }))).toBe(true)
    expect(mergeReady(chain({ runs: [latest, failed, cancelled] }))).toBe(true)
    expect(mergeWhy(chain({ runs: [cancelled, failed, latest] }))).toBe("not ready")
  })

  test("latest queued, running, failed, or cancelled run in a series still blocks", () => {
    const statuses: RunEntity["status"][] = ["queued", "running", "failed", "cancelled"]
    for (const status of statuses) {
      const earlierSuccess = { ...run("succeeded"), id: 20, series: { key: "workflow-1", sequence: 20 } }
      const latest = { ...run(status), id: 21, series: { key: "workflow-1", sequence: 21 } }
      expect(mergeReady(chain({ runs: [earlierSuccess, latest] })), status).toBe(false)
    }
    const cancelled = { ...run("cancelled"), id: 31, series: { key: "workflow-1", sequence: 31 } }
    expect(mergeWhy(chain({ runs: [cancelled] }))).toBe("checks cancelled (run #31)")
  })

  test("separate workflow series block independently even when names match", () => {
    const passing = { ...run("succeeded"), id: 40, series: { key: "workflow-1", sequence: 40 } }
    const failing = { ...run("failed"), id: 41, series: { key: "workflow-2", sequence: 41 } }
    expect(mergeReady(chain({ runs: [passing, failing] }))).toBe(false)
  })

  test("different repositories and heads do not join a workflow series", () => {
    const otherRepo = { ...repo, owner: "someone-else" }
    const cancelled = { ...run("cancelled"), id: 50, repo: otherRepo, series: { key: "workflow-1", sequence: 50 } }
    const staleHead = { ...run("cancelled"), id: 51, headSha: "old-head", series: { key: "workflow-1", sequence: 51 } }
    expect(mergeReady(chain({ runs: [run("succeeded"), cancelled, staleHead] }))).toBe(true)
  })

  test("missing series metadata remains independent and duplicate order ties block conservatively", () => {
    const cancelledWithoutSeries = { ...run("cancelled"), id: 60 }
    expect(mergeReady(chain({ runs: [run("succeeded"), cancelledWithoutSeries] }))).toBe(false)
    const tiedSuccess = { ...run("succeeded"), id: 61, series: { key: "workflow-1", sequence: 61 } }
    const tiedCancelled = { ...run("cancelled"), id: 62, series: { key: "workflow-1", sequence: 61 } }
    expect(mergeReady(chain({ runs: [tiedSuccess, tiedCancelled] }))).toBe(false)
    expect(mergeReady(chain({ runs: [tiedCancelled, tiedSuccess] }))).toBe(false)
  })

  test("current-head status contexts must all succeed by default", () => {
    const context = (status: "running" | "succeeded" | "failed" | "cancelled") => ({ name: "fresnel/renovate-ci", status })
    expect(mergeReady(chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [context("running")] } })] }))).toBe(false)
    expect(mergeReady(chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [context("failed")] } })] }))).toBe(false)
    expect(mergeReady(chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [context("succeeded")] } })] }))).toBe(true)
    expect(mergeReady(chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [] } })] }))).toBe(true)
  })

  test("unknown, unavailable, and stale status snapshots block; disabling the setting ignores them", () => {
    const unknown = { ...pull(), statusChecks: undefined }
    const unavailable = pull({ statusChecks: { headSha: "abc123", state: "unavailable", contexts: [] } })
    const stale = pull({ headSha: "new-head", statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "old", status: "succeeded" }] } })
    expect(mergeReady(chain({ prs: [unknown] }))).toBe(false)
    expect(mergeReady(chain({ prs: [unavailable] }))).toBe(false)
    expect(mergeReady(chain({ prs: [stale] }))).toBe(false)
    expect(mergeReady(chain({ prs: [unavailable] }), unavailable, false)).toBe(true)
    const unsupported = pull({ statusChecks: { headSha: "abc123", state: "unsupported", contexts: [] } })
    expect(mergeReady(chain({ prs: [unsupported] }))).toBe(true)
    expect(mergeReady(chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "pending", status: "running" }] } })], runs: [run("failed")] }), undefined, false)).toBe(false)
  })

  test("a refreshed current-head status can move from pending to succeeded", () => {
    const pending = pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] } })
    const passed = pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "succeeded" }] } })
    expect(mergeReady(chain({ prs: [pending] }))).toBe(false)
    expect(mergeReady(chain({ prs: [passed] }))).toBe(true)
  })

  test("red checks, closed and merged PRs are not ready", () => {
    expect(mergeReady(chain({ runs: [run("failed")] }))).toBe(false)
    expect(mergeReady(chain({ prs: [pull({ state: "merged" })] }))).toBe(false)
    expect(mergeReady(chain({ prs: [] }))).toBe(false)
  })

  test("stale runs from earlier commits neither block nor fabricate evidence", () => {
    const previousRun = { ...run("failed"), headSha: "previous-head" }
    // No current-head evidence and no merge state: not mergeable (no evidence, no merge)…
    expect(mergeReady(chain({ runs: [previousRun] }))).toBe(false)
    // …but the provider's explicit clean state is evidence on its own…
    expect(mergeReady(chain({ runs: [previousRun], prs: [pull({ mergeState: "ready" })] }))).toBe(true)
    // …and a current green run still merges despite the stale failure.
    expect(mergeReady(chain({ runs: [previousRun, run("succeeded")] }))).toBe(true)
  })

  test("readiness can be evaluated for a selected PR in a grouped chain", () => {
    const closedLead = pull({ state: "merged", number: 1, headSha: "old-head" })
    const openTarget = pull({ state: "open", number: 2, headSha: "current-head" })
    const oldFailure = { ...run("failed"), headSha: "old-head" }
    const currentSuccess = { ...run("succeeded"), headSha: "current-head" }
    const grouped = chain({ prs: [closedLead, openTarget], runs: [oldFailure, currentSuccess] })
    expect(mergeReady(grouped, openTarget)).toBe(true)
    expect(mergeWhy(grouped, openTarget)).toBe("not ready")
  })
})

describe("prConflicted", () => {
  test("only open conflicting PRs use the conflict glyph", () => {
    expect(prConflicted(pull({ mergeState: "conflict" }))).toBe(true)
    expect(prConflicted(pull({ state: "draft", mergeState: "conflict" }))).toBe(false)
    expect(prConflicted(pull({ state: "merged", mergeState: "conflict" }))).toBe(false)
    expect(prConflicted(pull({ state: "closed", mergeState: "conflict" }))).toBe(false)
    expect(prConflicted(pull({ mergeState: "ready" }))).toBe(false)
    expect(prConflicted(pull({ mergeState: null }))).toBe(false)
    expect(prConflicted(pull())).toBe(false)
  })
})

describe("mergeWhy", () => {
  test("names the first blocking reason", () => {
    expect(mergeWhy(chain({ runs: [run("failed")] }))).toBe("checks failed (run #906)")
    expect(mergeWhy(chain({ runs: [run("running")] }))).toBe("checks still running")
    expect(mergeWhy(chain({ prs: [pull({ reviewState: "changes_requested" })] }))).toBe("changes requested")
    expect(mergeWhy(chain({ prs: [pull({ mergeState: "conflict" })] }))).toBe("merge conflicts with the base branch")
    expect(mergeWhy(chain({ prs: [pull({ mergeState: "blocked" })] }))).toBe("blocked by branch rules or a missing review")
    expect(mergeWhy(chain({ prs: [pull({ state: "merged" })] }))).toBe("pull request is not open")
  })

  test("names the missing-evidence block instead of a generic not ready", () => {
    // Zero runs, unknown state: the exact chain the evidence gate newly blocks.
    expect(mergeWhy(chain({ runs: [] }))).toBe("no checks on record for the current head")
    // Stale runs from earlier heads are not evidence either.
    const stale = chain({ runs: [{ ...run("failed"), headSha: "previous-head" }] })
    expect(mergeWhy(stale)).toBe("no checks on record for the current head")
    // But the provider's clean state is evidence — nothing to explain here, and
    // a run on the current head keeps the ordinary reasons in charge.
    expect(mergeWhy(chain({ runs: [], prs: [pull({ mergeState: "ready" })] }))).toBe("not ready")
    expect(mergeWhy(chain({ runs: [run("failed")] }))).toBe("checks failed (run #906)")
  })

  test("explains status-check blockers and preserves the previous reason when disabled", () => {
    const statusPull = (statusChecks: PullEntity["statusChecks"]): PullEntity => ({ ...pull(), statusChecks })
    const explain = (statusChecks: PullEntity["statusChecks"], wait = true) =>
      mergeWhy(chain({ prs: [statusPull(statusChecks)] }), undefined, wait)
    expect(explain(undefined)).toBe("status checks unavailable")
    expect(explain({ headSha: "old-head", state: "available", contexts: [] })).toBe("status checks unavailable")
    expect(explain({ headSha: "abc123", state: "unavailable", contexts: [] })).toBe("status checks unavailable")
    expect(explain({ headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "failed" }] })).toBe("status checks failed")
    expect(explain({ headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] })).toBe("status checks still running")
    expect(explain({ headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "cancelled" }] })).toBe("status checks did not succeed")
    const pendingAndBlocked = pull({
      mergeState: "blocked",
      statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] },
    })
    expect(mergeWhy(chain({ prs: [pendingAndBlocked] }), pendingAndBlocked, false)).toBe("blocked by branch rules or a missing review")
  })
})

describe("mergeFailed", () => {
  const context = (status: "running" | "succeeded" | "failed" | "cancelled") => ({ name: "gate", status })

  test("failed or cancelled current-head runs are hard-blocked", () => {
    expect(mergeFailed(chain({ runs: [run("failed")] }))).toBe(true)
    expect(mergeFailed(chain({ runs: [run("cancelled")] }))).toBe(true)
  })

  test("running or queued runs are merely waiting", () => {
    expect(mergeFailed(chain({ runs: [run("running")] }))).toBe(false)
    expect(mergeFailed(chain({ runs: [run("queued")] }))).toBe(false)
  })

  test("status contexts only fail when fresh, available, and opted in", () => {
    const failed = pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [context("failed")] } })
    const cancelled = pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [context("cancelled")] } })
    const stale = pull({ headSha: "new-head", statusChecks: { headSha: "abc123", state: "available", contexts: [context("failed")] } })
    const unavailable = pull({ statusChecks: { headSha: "abc123", state: "unavailable", contexts: [context("failed")] } })
    expect(mergeFailed(chain({ prs: [failed] }), failed)).toBe(true)
    expect(mergeFailed(chain({ prs: [cancelled] }), cancelled)).toBe(true)
    expect(mergeFailed(chain({ prs: [stale] }), stale)).toBe(false)
    expect(mergeFailed(chain({ prs: [unavailable] }), unavailable)).toBe(false)
    expect(mergeFailed(chain({ prs: [failed] }), failed, false)).toBe(false)
  })

  test("reviews, conflicts, and blocks are hard-blocked; pending is not", () => {
    expect(mergeFailed(chain({ prs: [pull({ reviewState: "changes_requested" })] }))).toBe(true)
    expect(mergeFailed(chain({ prs: [pull({ mergeState: "conflict" })] }))).toBe(true)
    expect(mergeFailed(chain({ prs: [pull({ mergeState: "blocked" })] }))).toBe(true)
    expect(mergeFailed(chain({ prs: [pull({ mergeState: "pending" })] }))).toBe(false)
  })

  test("ready, missing, and non-open PRs never fail", () => {
    expect(mergeFailed(chain({ runs: [], prs: [pull({ mergeState: "ready" })] }))).toBe(false)
    expect(mergeFailed(chain({ prs: [] }))).toBe(false)
    expect(mergeFailed(chain({ prs: [pull({ state: "merged" })] }))).toBe(false)
    expect(mergeFailed(chain({ prs: [pull({ state: "closed", mergeState: "blocked" })] }))).toBe(false)
  })

  test("other heads, repos, and superseded runs do not fail this PR", () => {
    const otherHead = run("failed")
    otherHead.headSha = "other-head"
    expect(mergeFailed(chain({ runs: [otherHead] }))).toBe(false)
    const otherRepo = { ...run("failed"), repo: { host: "github.com", owner: "other", repo: "repo" } }
    expect(mergeFailed(chain({ runs: [otherRepo] }))).toBe(false)
    const superseded = { ...run("cancelled"), series: { key: "ci", sequence: 1 } }
    const latest = { ...run("succeeded"), series: { key: "ci", sequence: 2 } }
    expect(mergeFailed(chain({ runs: [superseded, latest] }))).toBe(false)
  })

  test("a blocked member fails without failing its lead", () => {
    const lead = pull({ number: 1 })
    const blocked = pull({ number: 2, mergeState: "blocked" })
    const grouped = chain({ prs: [lead, blocked] })
    expect(mergeFailed(grouped, blocked)).toBe(true)
    expect(mergeFailed(grouped, lead)).toBe(false)
  })
})

describe("pendingReviewNotice", () => {
  test("stays silent by default — comments and reactions are not a blocker", () => {
    for (const reviewState of ["pending", "approved", "changes_requested", null, undefined] as const)
      expect(pendingReviewNotice(pull({ reviewState }))).toBeUndefined()
  })
  test("names the approval gap only when explicit approval is required", () => {
    const notice = "an explicit approval is required (none on record)"
    expect(pendingReviewNotice(pull({ reviewState: "pending" }), true)).toBe(notice)
    expect(pendingReviewNotice(pull({ reviewState: null }), true)).toBe(notice)
    expect(pendingReviewNotice(pull({ reviewState: undefined }), true)).toBe(notice)
    expect(pendingReviewNotice(pull({ reviewState: "approved" }), true)).toBeUndefined()
    expect(pendingReviewNotice(pull({ reviewState: "changes_requested" }), true)).toBeUndefined()
  })
})

describe("requireApproval", () => {
  test("only an explicit approval satisfies the review gate when enabled", () => {
    const pending = chain({ prs: [pull({ reviewState: "pending" })] })
    const approved = chain({ prs: [pull({ reviewState: "approved" })] })
    const requested = chain({ prs: [pull({ reviewState: "changes_requested" })] })
    // Default: a comment or 👍 (mapped to "pending") is a pass.
    expect(mergeReady(pending)).toBe(true)
    expect(mergeReady(pending, undefined, true, false)).toBe(true)
    expect(mergeReady(pending, undefined, true, true)).toBe(false)
    expect(mergeReady(approved, undefined, true, true)).toBe(true)
    expect(mergeReady(requested, undefined, true, true)).toBe(false)
  })
  test("mergeWhy explains a missing approval", () => {
    const pending = chain({ prs: [pull({ reviewState: "pending" })] })
    expect(mergeWhy(pending, undefined, true, false)).toBe("not ready")
    expect(mergeWhy(pending, undefined, true, true)).toBe("an explicit approval is required (none on record)")
  })
  test("chainTone keeps an unapproved chain amber instead of green", () => {
    const pending = chain({ prs: [pull({ reviewState: "pending" })] })
    expect(chainTone(pending)).toBe("success")
    expect(chainTone(pending, true, true)).toBe("warning")
    expect(chainTone(chain({ prs: [pull({ reviewState: "approved" })] }), true, true)).toBe("success")
  })
  test("armed merges wait for approval when enabled", () => {
    const pending = chain({ prs: [pull({ reviewState: "pending" })] })
    const entry: ArmedEntry = { repo, number: 4821, method: "squash" }
    expect(armedTargets([entry], [pending])).toHaveLength(1)
    expect(armedTargets([entry], [pending], true, true)).toHaveLength(0)
  })
  test("running jobs never drive an armed merge, in either mode", () => {
    const running = chain({ runs: [run("running")] })
    const entry: ArmedEntry = { repo, number: 4821, method: "squash" }
    expect(armedTargets([entry], [running])).toHaveLength(0)
    expect(armedTargets([entry], [running], true, true)).toHaveLength(0)
  })
  test("a missing approval stays amber; requested changes stay red", () => {
    const pending = chain({ prs: [pull({ reviewState: "pending" })] })
    const requested = chain({ prs: [pull({ reviewState: "changes_requested" })] })
    expect(mergeFailed(pending, undefined, true, true)).toBe(false)
    expect(mergeFailed(requested, undefined, true, true)).toBe(true)
  })
})

describe("reviewsIncomplete", () => {
  // A truncated/failed review fetch must not let an older approval satisfy the
  // gate, nor erase a known block. It waits (amber), never merges.
  const incomplete = chain({ prs: [pull({ reviewState: "approved", reviewsIncomplete: true })] })
  test("an incomplete review history blocks even with an approval on record", () => {
    expect(mergeReady(incomplete)).toBe(false)
    expect(mergeReady(incomplete, undefined, true, true)).toBe(false)
    expect(mergeWhy(incomplete)).toBe("review history unavailable")
    expect(mergeFailed(incomplete)).toBe(false)
    expect(chainTone(incomplete)).toBe("warning")
  })
})

describe("requireResolvedThreads", () => {
  const blocked = chain({ prs: [pull({ unresolvedThreads: 2 })] })
  const clear = chain({ prs: [pull({ unresolvedThreads: 0 })] })
  const unknown = chain({ prs: [pull()] })
  const flags = [true, false, true] as const

  test("off by default — thread state never blocks", () => {
    expect(mergeReady(blocked)).toBe(true)
    expect(mergeReady(unknown)).toBe(true)
    expect(mergeWhy(blocked)).toBe("not ready")
  })
  test("on — unresolved threads block, zero passes, unknown fails closed", () => {
    expect(mergeReady(blocked, undefined, ...flags)).toBe(false)
    expect(mergeReady(clear, undefined, ...flags)).toBe(true)
    expect(mergeReady(unknown, undefined, ...flags)).toBe(false)
  })
  test("on — the reason names the count or the missing state", () => {
    expect(mergeWhy(blocked, undefined, ...flags)).toBe("2 unresolved review threads")
    expect(mergeWhy(chain({ prs: [pull({ unresolvedThreads: 1 })] }), undefined, ...flags)).toBe("1 unresolved review thread")
    expect(mergeWhy(unknown, undefined, ...flags)).toBe("review thread state unavailable")
  })
  test("on — waiting stays amber and armed merges stay blocked", () => {
    expect(mergeFailed(blocked, undefined, ...flags)).toBe(false)
    expect(chainTone(blocked, ...flags)).toBe("warning")
    const entry: ArmedEntry = { repo, number: 4821, method: "squash" }
    expect(armedTargets([entry], [blocked], ...flags)).toHaveLength(0)
    expect(armedTargets([entry], [clear], ...flags)).toHaveLength(1)
  })
})

describe("chainTone", () => {
  test("failures, conflicts, blocked merges, and change requests are danger", () => {
    expect(chainTone(chain({ runs: [run("failed")] }))).toBe("danger")
    expect(chainTone(chain({ prs: [pull({ mergeState: "conflict" })] }))).toBe("danger")
    expect(chainTone(chain({ prs: [pull({ mergeState: "blocked" })] }))).toBe("danger")
    expect(chainTone(chain({ prs: [pull({ reviewState: "changes_requested" })] }))).toBe("danger")
  })

  test("historical runs neither block the tone nor fabricate success", () => {
    const staleFailedRun = { ...run("failed"), headSha: "previous-head" }
    const staleQueuedRun = { ...run("queued"), headSha: "previous-head" }
    // No current-head evidence on an open PR is still waiting — amber, never
    // the host default (black). Historical runs stay ignored.
    expect(chainTone(chain({ runs: [staleFailedRun] }))).toBe("warning")
    expect(chainTone(chain({ runs: [staleQueuedRun] }))).toBe("warning")
    expect(chainTone(chain({ runs: [run("failed")] }))).toBe("danger")
    expect(chainTone(chain({ runs: [run("running")] }))).toBe("warning")
  })

  test("in-flight work and pending merges are warning", () => {
    expect(chainTone(chain({ runs: [run("running")] }))).toBe("warning")
    expect(chainTone(chain({ prs: [pull({ mergeState: "pending" })] }))).toBe("warning")
  })

  test("a green snapshot supersedes a queued duplicate run and a pending forge state", () => {
    // The #60 incident shape: mergeReady already reads ready through the
    // green-snapshot bypass, so the tone (pill glyph) must agree instead of
    // warning on the stale queued run.
    const incident = chain({
      prs: [pull({
        mergeState: "ready",
        statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "succeeded" }], resolvedQueued: ["gate"] },
      })],
      runs: [run("succeeded"), run("queued")],
    })
    expect(mergeReady(incident)).toBe(true)
    expect(chainTone(incident)).toBe("success")

    const pendingGreen = chain({
      prs: [pull({ mergeState: "pending", statusChecks: greenSnapshot("abc123") })],
      runs: [run("succeeded")],
    })
    expect(mergeReady(pendingGreen)).toBe(true)
    expect(chainTone(pendingGreen)).toBe("success")

    // Without the green snapshot the in-flight run still waits.
    expect(chainTone(chain({ runs: [run("queued")] }))).toBe("warning")
  })

  test("blocked is danger even while checks run, but only for open PRs", () => {
    expect(chainTone(chain({ prs: [pull({ mergeState: "blocked" })], runs: [] }))).toBe("danger")
    expect(chainTone(chain({ prs: [pull({ mergeState: "blocked" })], runs: [run("running")] }))).toBe("danger")
    expect(chainTone(chain({ prs: [pull({ state: "draft", mergeState: "blocked" })] }))).toBe("warning")
    expect(chainTone(chain({ prs: [pull({ state: "closed", mergeState: "blocked" })] }))).toBeUndefined()
    expect(chainTone(chain({ prs: [pull({ state: "merged", mergeState: "blocked" })] }))).toBe("success")
  })

  test("a fully green open chain and a merged PR are success", () => {
    expect(chainTone(chain({ prs: [pull({ mergeState: "ready", reviewState: "approved" })] }))).toBe("success")
    expect(chainTone(chain({ prs: [pull({ state: "merged" })] }))).toBe("success")
  })

  test("superseded failures do not keep the latest workflow series red", () => {
    const supersededFailure = { ...run("failed"), id: 70, series: { key: "workflow-1", sequence: 70 } }
    const latestSuccess = { ...run("succeeded"), id: 71, series: { key: "workflow-1", sequence: 71 } }
    const current = chain({ runs: [supersededFailure, latestSuccess] })
    expect(chainTone(current)).toBe("success")
    expect(pillPick([current])?.reason).toBe("newest")
  })

  test("status-check policy controls green tone without hiding actual danger", () => {
    const waiting = chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] } })] })
    expect(chainTone(waiting)).toBe("warning")
    expect(chainTone(waiting, false)).toBe("success")
    expect(pillPick([waiting])?.reason).toBe("newest")
    expect(pillPick([waiting], false)?.reason).toBe("newest")

    const danger = chain({ prs: [pull({ reviewState: "changes_requested", statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "gate", status: "running" }] } })] })
    expect(chainTone(danger, false)).toBe("danger")
    expect(pillPick([waiting, danger], false)?.chain).toBe(danger)
  })

  test("chain tone evaluates the open PR even when a merged PR leads the group", () => {
    const merged = pull({ state: "merged", number: 1, headSha: "merged-head" })
    const open = pull({ state: "open", number: 2, headSha: "open-head" })
    const failureOnMergedHead = { ...run("failed"), headSha: "merged-head" }
    const currentSuccess = { ...run("succeeded"), headSha: "open-head" }
    expect(chainTone(chain({ prs: [merged, open], runs: [failureOnMergedHead, currentSuccess] }))).toBe("success")
  })

  test("issues alone carry no tone until open", () => {
    expect(chainTone(chain({ prs: [], issues: [issue("closed")], runs: [] }))).toBeUndefined()
    expect(chainTone(chain({ prs: [], issues: [issue("open")], runs: [] }))).toBeUndefined()
  })
})

describe("preservePrEvidence", () => {
  test("carries a known thread count when the fresh read omits it", () => {
    const previous = pull({ unresolvedThreads: 0 })
    const next = pull()
    const carried = preservePrEvidence(previous, next)
    expect(carried.unresolvedThreads).toBe(0)
    // The carried count satisfies the resolved-threads gate again.
    expect(mergeReady(chain({ prs: [carried] }), undefined, true, false, true)).toBe(true)
  })

  test("a fresh thread count always wins over the carried one", () => {
    expect(preservePrEvidence(pull({ unresolvedThreads: 0 }), pull({ unresolvedThreads: 2 })).unresolvedThreads).toBe(2)
    expect(preservePrEvidence(pull({ unresolvedThreads: 2 }), pull({ unresolvedThreads: 0 })).unresolvedThreads).toBe(0)
  })

  test("evidence never carries across heads, identities, or past a merge", () => {
    const previous = pull({ unresolvedThreads: 0 })
    expect(preservePrEvidence(previous, pull({ headSha: "other-head" })).unresolvedThreads).toBeUndefined()
    expect(preservePrEvidence(previous, pull({ number: 7 })).unresolvedThreads).toBeUndefined()
    expect(preservePrEvidence(previous, pull({ state: "merged" })).unresolvedThreads).toBeUndefined()
    expect(preservePrEvidence(undefined, pull({ unresolvedThreads: 1 })).unresolvedThreads).toBe(1)
  })

  test("a failed review read with no verdict keeps the known complete verdict", () => {
    const previous = pull({ reviewState: "approved" })
    const carried = preservePrEvidence(previous, pull({ reviewsIncomplete: true, reviewState: null }))
    expect(carried.reviewState).toBe("approved")
    expect(carried.reviewsIncomplete).toBeUndefined()
    // A partial history that did find a verdict is fresher evidence: untouched.
    const partial = preservePrEvidence(previous, pull({ reviewsIncomplete: true, reviewState: "changes_requested" }))
    expect(partial.reviewState).toBe("changes_requested")
    expect(partial.reviewsIncomplete).toBe(true)
  })

  test("evidenceWasCarried reports exactly the carried cases, so cache ageing can skip renewal", () => {
    expect(evidenceWasCarried(pull({ unresolvedThreads: 0 }), pull())).toBe(true)
    expect(evidenceWasCarried(pull({ reviewState: "approved" }), pull({ reviewsIncomplete: true, reviewState: null }))).toBe(true)
    expect(evidenceWasCarried(pull({ statusChecks: greenSnapshot("abc123") }), pull({ statusChecks: { headSha: "abc123", state: "unavailable", contexts: [] } }))).toBe(true)
    // Fresh reads, other heads and merged pulls carry nothing.
    expect(evidenceWasCarried(pull({ unresolvedThreads: 0 }), pull({ unresolvedThreads: 1 }))).toBe(false)
    expect(evidenceWasCarried(pull({ unresolvedThreads: 0 }), pull({ headSha: "other-head" }))).toBe(false)
    expect(evidenceWasCarried(pull({ unresolvedThreads: 0 }), pull({ state: "merged" }))).toBe(false)
    expect(evidenceWasCarried(undefined, pull())).toBe(false)
  })

  test("an unavailable snapshot does not erase a known green one for the same head", () => {
    const previous = pull({ statusChecks: greenSnapshot("abc123") })
    const carried = preservePrEvidence(previous, pull({ statusChecks: { headSha: "abc123", state: "unavailable", contexts: [] } }))
    expect(carried.statusChecks).toEqual(greenSnapshot("abc123"))
    // A fresh available snapshot (even a failing one) always wins.
    const running = { headSha: "abc123", state: "available" as const, contexts: [{ name: "gate", status: "running" as const }] }
    expect(preservePrEvidence(previous, pull({ statusChecks: running })).statusChecks).toEqual(running)
  })
})

describe("pullForRun", () => {
  test("prefers explicit PR metadata, then SHA, then a unique branch", () => {
    const bySha = pull({ number: 1, headSha: "sha-1", headBranch: "same" })
    const byMetadata = pull({ number: 2, headSha: "sha-2", headBranch: "same" })
    const explicitRun = { ...run("succeeded"), headSha: "other", headBranch: "same", pullRequests: [2] }
    expect(pullForRun(explicitRun, [bySha, byMetadata])).toBe(byMetadata)

    const shaRun = { ...run("succeeded"), headSha: "sha-1", headBranch: "same", pullRequests: [] }
    expect(pullForRun(shaRun, [bySha, byMetadata])).toBe(bySha)

    const branchRun = { ...run("succeeded"), headSha: "other", headBranch: "unique", pullRequests: [] }
    const unique = pull({ number: 3, headBranch: "unique" })
    expect(pullForRun(branchRun, [unique])).toBe(unique)
  })

  test("retains every explicit PR association and shared head SHA", () => {
    const first = pull({ number: 1, headSha: "shared" })
    const second = pull({ number: 2, headSha: "shared" })
    const explicitRun = { ...run("failed"), pullRequests: [1, 2] }
    const shaRun = { ...run("failed"), headSha: "shared", pullRequests: [] }
    expect(pullsForRun(explicitRun, [first, second])).toEqual([first, second])
    expect(pullsForRun(shaRun, [first, second])).toEqual([first, second])
  })

  test("does not guess when branch-only association is ambiguous or metadata is unmatched", () => {
    const first = pull({ number: 1, headSha: "sha-1", headBranch: "same" })
    const second = pull({ number: 2, headSha: "sha-2", headBranch: "same" })
    const ambiguousRun = { ...run("succeeded"), headSha: "other", headBranch: "same", pullRequests: [] }
    expect(pullForRun(ambiguousRun, [first, second])).toBeUndefined()

    const unmatchedMetadata = { ...ambiguousRun, pullRequests: [99], headSha: "sha-1" }
    expect(pullForRun(unmatchedMetadata, [first, second])).toBeUndefined()
  })
})

describe("armedTargets", () => {
  const entry = (over: Partial<ArmedEntry> = {}): ArmedEntry => ({
    repo,
    number: 4821,
    method: "squash",
    ...over,
  })

  test("a green chain with a matching entry fires with its armed method", () => {
    const targets = armedTargets([entry({ method: "rebase" })], [chain({ prs: [pull({ mergeState: "ready" })] })])
    expect(targets).toEqual([{ pull: pull({ mergeState: "ready" }), chain: chain({ prs: [pull({ mergeState: "ready" })] }), method: "rebase" }])
  })

  test("default-on status waiting blocks armed dispatch until passed; opting out restores eligibility", () => {
    const pending = chain({ prs: [pull({ statusChecks: { headSha: "abc123", state: "available", contexts: [{ name: "fresnel/renovate-ci", status: "running" }] } })] })
    expect(armedTargets([entry()], [pending])).toEqual([])
    expect(armedTargets([entry()], [pending], false).length).toBe(1)
  })

  test("readiness is checked for the armed PR, not another PR leading its chain", () => {
    const lead = pull({ number: 1, mergeState: "blocked" })
    const target = pull({ number: 4821, mergeState: "ready" })
    const grouped = chain({ prs: [lead, target] })
    expect(armedTargets([entry()], [grouped])).toEqual([{ pull: target, chain: grouped, method: "squash" }])
  })

  test("blocked, conflicted and failing chains don't fire yet", () => {
    const blocked = chain({ prs: [pull({ mergeState: "blocked" })] })
    const conflicted = chain({ prs: [pull({ mergeState: "conflict" })] })
    const failing = chain({ runs: [run("failed")] })
    expect(armedTargets([entry()], [blocked, conflicted, failing])).toEqual([])
  })

  test("entries only match their own repo, number, and open PRs", () => {
    const otherRepo = entry({ repo: { host: "github.com", owner: "sst", repo: "ui" } })
    const otherNumber = entry({ number: 9999 })
    const merged = chain({ prs: [pull({ state: "merged" })] })
    expect(armedTargets([otherRepo], [chain()])).toEqual([])
    expect(armedTargets([otherNumber], [chain()])).toEqual([])
    expect(armedTargets([entry()], [merged])).toEqual([])
  })

  test("providers without merge state still fire on green checks alone", () => {
    // mergeState undefined: the fallback path — what a minimal forge returns.
    expect(armedTargets([entry()], [chain()]).length).toBe(1)
  })
})

describe("staleHeadRetryEligible", () => {
  const ready = {
    via: "when-ready" as const,
    headChanged: true,
    armed: true,
    refreshSucceeded: true,
    inFlight: false,
    rejectedHeadSha: "old-head",
    currentHeadSha: "new-head",
    ready: true,
  }

  test("retries only an armed, refreshed, newly changed head that is ready", () => {
    expect(staleHeadRetryEligible(ready)).toBe(true)
    expect(staleHeadRetryEligible({ ...ready, via: "manual" })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, headChanged: false })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, armed: false })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, refreshSucceeded: false })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, inFlight: true })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, currentHeadSha: "old-head" })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, currentHeadSha: undefined })).toBe(false)
    expect(staleHeadRetryEligible({ ...ready, ready: false })).toBe(false)
  })
})

describe("sessionAttemptCurrent", () => {
  test("rejects completions from a replaced session or directory", () => {
    const original = { id: "session-a", directory: "/repo/a" }
    expect(sessionAttemptCurrent(original, original)).toBe(true)
    expect(sessionAttemptCurrent(original, { ...original, id: "session-b" })).toBe(false)
    expect(sessionAttemptCurrent(original, { ...original, directory: "/repo/b" })).toBe(false)
    expect(sessionAttemptCurrent(original, undefined)).toBe(false)
  })
})

describe("targetRefreshConfirmed", () => {
  test("publishes no evidence after any stage fails, even if hydrate returned the PR", () => {
    expect(targetRefreshConfirmed({ refreshSucceeded: true, targetReturned: true, targetUnresolved: false })).toBe(true)
    expect(targetRefreshConfirmed({ refreshSucceeded: true, targetReturned: false, targetUnresolved: false })).toBe(false)
    // Hydration may succeed, but a later branch-run stage can fail; do not publish it.
    expect(targetRefreshConfirmed({ refreshSucceeded: false, targetReturned: true, targetUnresolved: false })).toBe(false)
    expect(targetRefreshConfirmed({ refreshSucceeded: true, targetReturned: false, targetUnresolved: true })).toBe(false)
  })
})

describe("staleHeadEvidenceUsable", () => {
  test("requires a confirmed refreshed head different from the rejected head and candidate", () => {
    expect(staleHeadEvidenceUsable({ rejectedHeadSha: "old", candidateHeadSha: "new", confirmedHeadSha: "new" })).toBe(true)
    expect(staleHeadEvidenceUsable({ rejectedHeadSha: "old", candidateHeadSha: "old", confirmedHeadSha: "old" })).toBe(false)
    expect(staleHeadEvidenceUsable({ rejectedHeadSha: "old", candidateHeadSha: "new", confirmedHeadSha: "other" })).toBe(false)
    expect(staleHeadEvidenceUsable({ rejectedHeadSha: "old", candidateHeadSha: "new" })).toBe(false)
  })
})

describe("pillPick", () => {
  test("a danger chain outranks a calm newer one", () => {
    const calm = chain({ key: "calm", updatedAt: 200, prs: [pull({ number: 100, mergeState: "ready" })] })
    const danger = chain({ key: "danger", updatedAt: 100, prs: [pull({ number: 101, reviewState: "changes_requested" })] })
    const picked = pillPick([calm, danger])
    expect(picked?.reason).toBe("danger")
    expect(picked?.chain.key).toBe("danger")
    expect(picked?.considered).toBe(2)
  })

  test("an older blocked chain outranks a calm newer chain", () => {
    const calm = chain({ key: "calm", updatedAt: 200, prs: [pull({ number: 100, mergeState: "ready" })] })
    const blocked = chain({ key: "blocked", updatedAt: 100, prs: [pull({ number: 101, mergeState: "blocked" })] })
    const picked = pillPick([calm, blocked])
    expect(picked?.reason).toBe("danger")
    expect(picked?.chain.key).toBe("blocked")
  })

  test("otherwise the most recently updated PR chain wins", () => {
    const older = chain({ key: "older", updatedAt: 100 })
    const newer = chain({ key: "newer", updatedAt: 200 })
    const picked = pillPick([older, newer])
    expect(picked?.reason).toBe("newest")
    expect(picked?.chain.key).toBe("newer")
  })

  test("merged PR chains never win ahead of a live PR", () => {
    const merged = chain({ key: "merged", updatedAt: 300, prs: [pull({ state: "merged", number: 1 })] })
    const live = chain({ key: "live", updatedAt: 100, prs: [pull({ state: "open", number: 2 })] })
    const picked = pillPick([merged, live])
    expect(picked?.chain.key).toBe("live")
    expect(picked?.considered).toBe(1)
  })

  test("a sole merged PR remains available as the terminal pill", () => {
    const merged = chain({ key: "merged", prs: [pull({ state: "merged", number: 1 })], runs: [] })
    expect(pillPick([merged])).toEqual({ chain: merged, reason: "merged", considered: 1 })
  })

  test("run-only chains are the last resort", () => {
    const runOnly = chain({ key: "run", prs: [], runs: [run("succeeded")] })
    const picked = pillPick([runOnly])
    expect(picked?.reason).toBe("runs-only")
    expect(picked?.chain.key).toBe("run")
  })

  test("issue-only chains do not win when the pill has nothing to show", () => {
    const issueOnly = chain({ key: "issue", prs: [], runs: [], issues: [issue("open")] })
    expect(pillPick([issueOnly])).toBeUndefined()
  })

  test("the runs-only fallback ignores issue-only chains and picks the newest run chain", () => {
    const stale = chain({ key: "stale", prs: [], runs: [run("failed")], updatedAt: 100 })
    const issueOnly = chain({ key: "issue", prs: [], runs: [], issues: [issue("open")], updatedAt: 500 })
    const fresh = chain({ key: "fresh", prs: [], runs: [run("running")], updatedAt: 300 })
    const picked = pillPick([stale, issueOnly, fresh])
    expect(picked?.reason).toBe("runs-only")
    expect(picked?.chain.key).toBe("fresh")
    expect(picked?.considered).toBe(2)
  })

  test("the merged pool outranks settled run-only chains; issue-only never wins", () => {
    const merged = chain({ key: "merged", prs: [pull({ state: "merged" })], runs: [], updatedAt: 500 })
    const issueOnly = chain({ key: "issue", prs: [], runs: [], issues: [issue("open")], updatedAt: 600 })
    const settled = chain({ key: "run", prs: [], runs: [run("succeeded")], updatedAt: 100 })
    expect(pillPick([merged, issueOnly, settled])?.chain.key).toBe("merged")
  })

  test("integration (eligible → pick): a failing run-only chain never pills on its own", () => {
    const merged = chain({
      key: "merged",
      updatedAt: 300,
      prs: [pull({ state: "merged", number: 1, headBranch: "feat/thing" })],
      runs: [run("succeeded")],
    })
    const failing = chain({ key: "failing", updatedAt: 100, prs: [], runs: [run("failed")] })
    const eligible = [merged, failing].filter((candidate) => pillEligible(candidate, { sessionBranch: "feat/thing", sessionRepo: repo }))
    expect(eligible.map((candidate) => candidate.key)).toEqual(["merged"])
    const picked = pillPick(eligible)
    expect(picked?.chain.key).toBe("merged")
    expect(picked?.reason).toBe("merged")
  })

  test("integration (eligible → pick): the newest merged chain is the terminal pill when several are eligible", () => {
    const older = chain({ key: "older", updatedAt: 100, prs: [pull({ state: "merged", number: 1, headBranch: "feat/thing" })], runs: [] })
    const newer = chain({ key: "newer", updatedAt: 300, prs: [pull({ state: "merged", number: 2, headBranch: "feat/thing" })], runs: [] })
    const eligible = [older, newer].filter((candidate) => pillEligible(candidate, { sessionBranch: "feat/thing", sessionRepo: repo }))
    const picked = pillPick(eligible)
    expect(picked?.chain.key).toBe("newer")
    expect(picked?.reason).toBe("merged")
    expect(picked?.considered).toBe(2)
  })

  test("integration (eligible → pick): a newer open PR outranks the session's merged one", () => {
    const merged = chain({ key: "merged", updatedAt: 500, prs: [pull({ state: "merged", number: 1, headBranch: "feat/thing" })], runs: [] })
    const open = chain({ key: "open", updatedAt: 300, prs: [pull({ state: "open", number: 2, headBranch: "feat/thing" })], runs: [] })
    const eligible = [merged, open].filter((candidate) => pillEligible(candidate, { sessionBranch: "feat/thing", sessionRepo: repo }))
    expect(pillPick(eligible)?.chain.key).toBe("open")
  })

  test("no chains, no pill", () => {
    expect(pillPick([])).toBeUndefined()
  })
})

describe("pillPicks", () => {
  test("first pick matches pillPick, then lists every eligible chain in priority order", () => {
    const calm = chain({ key: "calm", updatedAt: 200, prs: [pull({ number: 100, mergeState: "ready" })] })
    const danger = chain({ key: "danger", updatedAt: 100, prs: [pull({ number: 101, reviewState: "changes_requested" })] })
    const picks = pillPicks([calm, danger])
    expect(picks.map((p) => p.chain.key)).toEqual(["danger", "calm"])
    expect(picks[0]?.reason).toBe("danger")
    expect(picks[1]?.reason).toBe("newest")
    expect(pillPick([calm, danger])?.chain.key).toBe(picks[0]?.chain.key)
  })

  test("danger chains sort newest-first among themselves, then calm chains newest-first", () => {
    const oldDanger = chain({ key: "old-danger", updatedAt: 100, prs: [pull({ number: 1, mergeState: "blocked" })] })
    const newDanger = chain({ key: "new-danger", updatedAt: 150, prs: [pull({ number: 2, mergeState: "conflict" })] })
    const newCalm = chain({ key: "new-calm", updatedAt: 300, prs: [pull({ number: 3, mergeState: "ready" })] })
    const picks = pillPicks([newCalm, oldDanger, newDanger])
    expect(picks.map((p) => p.chain.key)).toEqual(["new-danger", "old-danger", "new-calm"])
  })

  test("open PRs outrank attention run-only, merged, and settled runs; issue-only never pills", () => {
    const open = chain({ key: "open", updatedAt: 100, prs: [pull({ number: 1 })] })
    const attention = chain({ key: "attention", updatedAt: 500, prs: [], runs: [run("failed")] })
    const merged = chain({ key: "merged", updatedAt: 400, prs: [pull({ number: 2, state: "merged" })], runs: [] })
    const settled = chain({ key: "settled", updatedAt: 450, prs: [], runs: [run("succeeded")] })
    const issueOnly = chain({ key: "issue", updatedAt: 600, prs: [], runs: [], issues: [issue("open")] })
    const picks = pillPicks([settled, merged, attention, issueOnly, open])
    expect(picks.map((p) => p.chain.key)).toEqual(["open", "attention", "merged", "settled"])
    expect(picks.map((p) => p.reason)).toEqual(["newest", "runs-only", "merged", "runs-only"])
  })

  test("no chains, no pills", () => {
    expect(pillPicks([])).toEqual([])
  })
})

describe("pillEligible", () => {
  const own = "feat/thing"
  const elsewhere = "fix/other-session"
  const branched = (headBranch: string, over: Partial<PullEntity> = {}): Chain =>
    chain({ prs: [pull({ headBranch, ...over })] })
  const ctx = (over: { sessionBranch?: string; sessionRepo?: RepoRef; sessionHeadSha?: string; created?: ReadonlySet<string>; mentioned?: ReadonlySet<string> } = {}) => ({
    sessionBranch: own,
    sessionRepo: repo,
    ...over,
  })

  test("the session's own PR is eligible while open or in draft", () => {
    expect(pillEligible(branched(own), ctx())).toBe(true)
    expect(pillEligible(branched(own, { state: "draft" }), ctx())).toBe(true)
  })

  test("the session's own PR stays eligible after merging — the pill is the session's work", () => {
    expect(pillEligible(branched(own, { state: "merged" }), ctx())).toBe(true)
  })

  test("a closed-without-merge own PR drops out", () => {
    expect(pillEligible(branched(own, { state: "closed" }), ctx())).toBe(false)
  })

  test("other branches' PRs never pill, open or merged — mention is not intent", () => {
    expect(pillEligible(branched(elsewhere), ctx())).toBe(false)
    expect(pillEligible(branched(elsewhere, { state: "merged" }), ctx())).toBe(false)
  })

  test("a foreign repo's PR on a coincidentally identical branch name never pills", () => {
    // The PR #5 incident itself was cross-repo: two agents can both cut
    // `feat/thing`, and a mention-recruited foreign PR must not pass the
    // branch rule — repo scoping is what makes it "the session's own work".
    const foreign = { host: "github.com", owner: "other", repo: "repo" }
    expect(pillEligible(branched(own, { repo: foreign }), ctx())).toBe(false)
    expect(pillEligible(branched(own, { repo: foreign, state: "merged" }), ctx())).toBe(false)
  })

  test("CI needing attention alone never pills — only session-created PRs pill", () => {
    const open = { prs: [pull({ headBranch: elsewhere })] }
    expect(pillEligible(chain({ ...open, runs: [run("queued")] }), ctx())).toBe(false)
    expect(pillEligible(chain({ ...open, runs: [run("running")] }), ctx())).toBe(false)
    expect(pillEligible(chain({ ...open, runs: [run("failed")] }), ctx())).toBe(false)
    expect(pillEligible(chain({ ...open, runs: [run("cancelled")] }), ctx())).toBe(false)
    // A closed PR's runs are history — same head, so only `state: "closed"`
    // can carry this assertion.
    const closed = { prs: [pull({ headBranch: elsewhere, state: "closed" })] }
    expect(pillEligible(chain({ ...closed, runs: [run("failed")] }), ctx())).toBe(false)
    // Run-only chains never pill on their own, even on a discovered failure.
    expect(pillEligible(chain({ prs: [], runs: [run("failed")] }), ctx())).toBe(false)
  })

  test("superseded workflow runs never pill on their own", () => {
    const oldFailure = { ...run("failed"), id: 80, series: { key: "workflow-1", sequence: 80 } }
    const latestSuccess = { ...run("succeeded"), id: 81, series: { key: "workflow-1", sequence: 81 } }
    expect(pillEligible(branched(elsewhere), ctx())).toBe(false)
    expect(pillEligible(chain({ prs: [pull({ headBranch: elsewhere })], runs: [oldFailure, latestSuccess] }), ctx())).toBe(false)
  })

  test("arming another branch's PR never pills it — arming is not creation", () => {
    const multi = chain({ prs: [pull({ headBranch: elsewhere, number: 1 }), pull({ headBranch: elsewhere, number: 2 })] })
    expect(pillEligible(multi, ctx())).toBe(false)
    // Same number, different repository: repo scoping still holds.
    const otherRepo = { host: "github.com", owner: "other", repo: "repo" }
    expect(pillEligible(chain({ prs: [pull({ headBranch: elsewhere, number: 1, repo: otherRepo })] }), ctx())).toBe(false)
  })

  test("issue-only chains and settled run-only chains stay in the sidebar", () => {
    expect(pillEligible(chain({ prs: [], runs: [], issues: [issue("open")] }), ctx())).toBe(false)
    expect(pillEligible(chain({ prs: [], runs: [run("succeeded")] }), ctx())).toBe(false)
  })

  test("a push from any local branch counts as own work via HEAD-SHA match", () => {
    const pushed = chain({ prs: [pull({ headBranch: elsewhere, headSha: "dd18b294" })] })
    expect(pillEligible(pushed, ctx({ sessionHeadSha: "dd18b294" }))).toBe(true)
    expect(pillEligible(pushed, ctx({ sessionHeadSha: "other-sha" }))).toBe(false)
    // Closed-without-merge still drops out, and the match stays repo-scoped.
    expect(pillEligible(chain({ prs: [pull({ headBranch: elsewhere, headSha: "dd18b294", state: "closed" })] }), ctx({ sessionHeadSha: "dd18b294" }))).toBe(false)
    const foreign = { host: "github.com", owner: "other", repo: "repo" }
    expect(pillEligible(chain({ prs: [pull({ headBranch: elsewhere, headSha: "dd18b294", repo: foreign })] }), ctx({ sessionHeadSha: "dd18b294" }))).toBe(false)
  })

  test("without a session branch, only HEAD-SHA or created memory pills", () => {
    const bare = { sessionBranch: undefined }
    expect(pillEligible(branched(own), bare)).toBe(false)
    expect(pillEligible(chain({ runs: [run("failed")] }), bare)).toBe(false)
    expect(pillEligible(branched(elsewhere), bare)).toBe(false)
    const shaOwned = chain({ prs: [pull({ headBranch: elsewhere, headSha: "dd18b294" })] })
    expect(pillEligible(shaOwned, { sessionRepo: repo, sessionBranch: undefined, sessionHeadSha: "dd18b294" })).toBe(true)
  })

  test("sticky created memory keeps prior own-work PRs after the checkout moves on", () => {
    const first = pull({ headBranch: elsewhere, number: 7, state: "open" })
    const created = new Set([entityKey(first)])
    // No live branch/SHA match anymore, but the session created it: still pills.
    expect(pillEligible(chain({ prs: [first], runs: [], updatedAt: 0 }), ctx({ created }))).toBe(true)
    // Closed-without-merge still drops out even when remembered.
    const closed = pull({ headBranch: elsewhere, number: 7, state: "closed" })
    expect(pillEligible(chain({ prs: [closed], runs: [], updatedAt: 0 }), ctx({ created }))).toBe(false)
    // Keys are repo-scoped: a same-number foreign PR never rides along.
    const foreign = pull({ headBranch: elsewhere, number: 7, state: "open", repo: { host: "github.com", owner: "other", repo: "repo" } })
    expect(pillEligible(chain({ prs: [foreign], runs: [], updatedAt: 0 }), ctx({ created }))).toBe(false)
  })

  test("regression (PR #5 recruiting incident): a transcript-recruited cross-branch chain forms but never pills", () => {
    // The session on `feat/thing` mentioned another session's PR in bare and
    // kind-word form ("maybe #5 exists", "PR 5 fixed it"). Extraction made both
    // candidates, hydration recruited the PR, associate chained it — and the
    // pill must still not show it.
    const other = { host: "github.com", owner: "esafak", repo: "muninn" }
    const recruited = pull({ repo: other, number: 5, headBranch: elsewhere, state: "open" })
    const chains = associate([recruited], [], own)
    expect(chains.length).toBe(1)
    const eligible = chains.filter((candidate) =>
      pillEligible(candidate, { sessionBranch: own, sessionRepo: repo }),
    )
    expect(eligible).toEqual([])
  })

  test("regression (PR #5, same-repo counterpart): a mentioned same-repo PR pills as a dot", () => {
    const mentioned = pull({ number: 5, headBranch: elsewhere, state: "open" })
    const chains = associate([mentioned], [], own)
    expect(chains.length).toBe(1)
    const mentionedKeys = new Set([entityKey(mentioned)])
    const eligible = chains.filter((candidate) =>
      pillEligible(candidate, { sessionBranch: own, sessionRepo: repo, mentioned: mentionedKeys }),
    )
    expect(eligible.map((candidate) => candidate.key)).toEqual(chains.map((candidate) => candidate.key))
  })

  test("mention path: same-repo open/draft/merged PRs recruit; closed and foreign never do", () => {
    const open = (n: number) => pull({ number: n, headBranch: elsewhere, state: "open" })
    const keys = (n: number) => new Set([entityKey(open(n))])
    expect(pillEligible(chain({ prs: [open(1)] }), ctx({ mentioned: keys(1) }))).toBe(true)
    expect(pillEligible(chain({ prs: [pull({ number: 2, headBranch: elsewhere, state: "draft" })] }), ctx({ mentioned: new Set([entityKey(pull({ number: 2, headBranch: elsewhere, state: "draft" }))]) }))).toBe(true)
    expect(pillEligible(chain({ prs: [pull({ number: 3, headBranch: elsewhere, state: "merged" })] }), ctx({ mentioned: new Set([entityKey(pull({ number: 3, headBranch: elsewhere, state: "merged" }))]) }))).toBe(true)
    const closedPull = pull({ number: 4, headBranch: elsewhere, state: "closed" })
    expect(pillEligible(chain({ prs: [closedPull] }), ctx({ mentioned: new Set([entityKey(closedPull)]) }))).toBe(false)
    const foreignPull = pull({ number: 5, headBranch: elsewhere, state: "open", repo: { host: "github.com", owner: "other", repo: "repo" } })
    expect(pillEligible(chain({ prs: [foreignPull] }), ctx({ mentioned: new Set([entityKey(foreignPull)]) }))).toBe(false)
    expect(pillEligible(chain({ prs: [open(6)], runs: [run("failed")] }), ctx())).toBe(false)
    expect(pillEligible(chain({ prs: [open(7)] }), ctx({ sessionRepo: undefined, mentioned: keys(7) }))).toBe(false)
    expect(pillEligible(chain({ prs: [], runs: [], issues: [issue("open")] }), ctx({ mentioned: new Set([entityKey(open(8))]) }))).toBe(false)
    expect(pillEligible(chain({ prs: [], runs: [run("succeeded")] }), ctx({ mentioned: new Set([entityKey(open(9))]) }))).toBe(false)
  })

  test("eligibilityProvenance names the winning rule in priority order", () => {
    const live = pull({ headBranch: own, number: 1 })
    expect(eligibilityProvenance(chain({ prs: [live] }), ctx())).toBe("branch")
    const shaOwned = pull({ headBranch: elsewhere, headSha: "dd18b294", number: 2 })
    expect(eligibilityProvenance(chain({ prs: [shaOwned] }), ctx({ sessionHeadSha: "dd18b294" }))).toBe("sha")
    const remembered = pull({ headBranch: elsewhere, number: 7, state: "open" })
    expect(
      eligibilityProvenance(chain({ prs: [remembered] }), ctx({ mentioned: new Set([entityKey(remembered)]) })),
    ).toBe("mention")
    expect(eligibilityProvenance(chain({ prs: [remembered] }), ctx())).toBe("none")
    // Live ownership outranks a mention on the same chain.
    expect(
      eligibilityProvenance(chain({ prs: [live] }), ctx({ mentioned: new Set([entityKey(live)]) })),
    ).toBe("branch")
  })

  test("eligibilityProvenances collects every applicable rule in priority order", () => {
    const live = pull({ headBranch: own, headSha: "dd18b294", number: 1, state: "open" })
    const full = ctx({
      sessionHeadSha: "dd18b294",
      created: new Set([entityKey(live)]),
      mentioned: new Set([entityKey(live)]),
    })
    expect(eligibilityProvenances(chain({ prs: [live] }), full)).toEqual(["branch", "sha", "created", "mention"])
    expect(eligibilityProvenances(chain({ prs: [pull({ headBranch: elsewhere, number: 9 })] }), ctx())).toEqual([])
    const mentioned = pull({ headBranch: elsewhere, number: 7, state: "open" })
    expect(
      eligibilityProvenances(chain({ prs: [mentioned] }), ctx({ mentioned: new Set([entityKey(mentioned)]) })),
    ).toEqual(["mention"])
  })

  test("mention removal unpills; another session's created set does not leak in", () => {
    const other = pull({ headBranch: elsewhere, number: 7, state: "open" })
    const key = entityKey(other)
    const c = chain({ prs: [other] })
    expect(pillEligible(c, ctx({ mentioned: new Set([key]) }))).toBe(true)
    expect(pillEligible(c, ctx({ mentioned: new Set() }))).toBe(false)
    expect(pillEligible(c, ctx({ created: new Set([key]) }))).toBe(true)
    expect(pillEligible(c, ctx({ created: new Set(["other-session-key"]) }))).toBe(false)
  })

  test("two distinct same-repo chains produce two picks; shared-issue PRs stay one dot", () => {
    const first = pull({ number: 1, headBranch: elsewhere, closes: [9], updatedAt: 100 })
    const second = pull({ number: 2, headBranch: elsewhere, closes: [9], updatedAt: 200 })
    const grouped = associate([first, second], [], own)
    expect(grouped).toHaveLength(1)
    expect(pillPicks(grouped)).toHaveLength(1)
    const separate = associate(
      [pull({ number: 3, headBranch: elsewhere, updatedAt: 100 }), pull({ number: 4, headBranch: elsewhere, updatedAt: 200 })],
      [],
      own,
    )
    expect(separate).toHaveLength(2)
    expect(pillPicks(separate)).toHaveLength(2)
  })

  test("six eligible open chains order danger-then-newest (display caps at five)", () => {
    const calm = (n: number) => chain({ key: `calm-${n}`, prs: [pull({ number: n })], updatedAt: n })
    const danger = chain({ key: "danger", prs: [pull({ number: 100, mergeState: "blocked" })], updatedAt: 1 })
    const picks = pillPicks([calm(2), calm(3), calm(4), calm(5), calm(6), danger])
    expect(picks.map((pick) => pick.chain.key)).toEqual(["danger", "calm-6", "calm-5", "calm-4", "calm-3", "calm-2"])
    expect(picks.slice(0, 5)).toHaveLength(5)
  })

  test("pillDisplay: pinned leads, dedupes when eligible, and caps at five", () => {
    const calm = (n: number) => chain({ key: `calm-${n}`, prs: [pull({ number: n })], updatedAt: n })
    const eligible = [calm(1), calm(2), calm(3), calm(4), calm(5), calm(6)]
    // No pin: first five in newest-first order.
    expect(pillDisplay(eligible, undefined).map((pick) => pick.chain.key)).toEqual([
      "calm-6", "calm-5", "calm-4", "calm-3", "calm-2",
    ])
    // Pin already eligible and in picks: pinned first, no duplicate, still capped.
    const pinned = pillDisplay(eligible, eligible[5])
    expect(pinned[0]).toMatchObject({ reason: "pinned" })
    expect(pinned.map((pick) => pick.chain.key)).toEqual(["calm-6", "calm-5", "calm-4", "calm-3", "calm-2"])
    // Pin ineligible (mentions only it): pinned first, then eligible order.
    const outsider = chain({ key: "outsider", prs: [pull({ number: 99 })], updatedAt: 0 })
    const withOutsider = pillDisplay(eligible, outsider)
    expect(withOutsider[0]).toMatchObject({ reason: "pinned" })
    expect(withOutsider.map((pick) => pick.chain.key)[0]).toBe("outsider")
    expect(withOutsider).toHaveLength(5)
  })
})

describe("pillLeadOf", () => {
  test("prefers the open PR, falling back to merged only for merged/pinned picks", () => {
    const open = pull({ number: 1, state: "open" })
    const merged = pull({ number: 2, state: "merged" })
    const grouped = chain({ prs: [merged, open] })
    expect(pillLeadOf(grouped, "newest")).toBe(open)
    expect(pillLeadOf(grouped, "danger")).toBe(open)
    expect(pillLeadOf(chain({ prs: [merged] }), "merged")).toBe(merged)
    expect(pillLeadOf(chain({ prs: [merged] }), "pinned")).toBe(merged)
    expect(pillLeadOf(chain({ prs: [merged] }), "newest")).toBeUndefined()
    expect(pillLeadOf(chain({ prs: [merged] }), "danger")).toBeUndefined()
  })

  test("draft counts as a lead; pinned falls back to prs[0], others stay empty", () => {
    const draft = pull({ number: 3, state: "draft" })
    expect(pillLeadOf(chain({ prs: [draft] }), "newest")).toBe(draft)
    const closed = pull({ state: "closed" })
    expect(pillLeadOf(chain({ prs: [closed] }), "pinned")).toBe(closed)
    expect(pillLeadOf(chain({ prs: [closed] }), "newest")).toBeUndefined()
  })
})

describe("rememberCreated", () => {
  test("accumulates owned keys per session without touching other sessions", () => {
    const a = "sA\n/dir-a"
    const b = "sB\n/dir-b"
    const first = rememberCreated(new Map(), a, ["github.com/sst/opencode#pr1"])
    expect(first.get(a)).toEqual(new Set(["github.com/sst/opencode#pr1"]))
    const second = rememberCreated(first, b, ["github.com/sst/opencode#pr2"])
    expect(second.get(a)).toEqual(new Set(["github.com/sst/opencode#pr1"]))
    expect(second.get(b)).toEqual(new Set(["github.com/sst/opencode#pr2"]))
    // No new keys: referential stability, so memos never recompute.
    expect(rememberCreated(second, b, ["github.com/sst/opencode#pr2"])).toBe(second)
    expect(rememberCreated(second, "sC\n/dir-c", [])).toBe(second)
  })

  test("evicts the least-recently-created session past the cap, never the writer", () => {
    let map: ReadonlyMap<string, ReadonlySet<string>> = new Map()
    map = rememberCreated(map, "s1\n/d1", ["k1"], 2)
    map = rememberCreated(map, "s2\n/d2", ["k2"], 2)
    map = rememberCreated(map, "s3\n/d3", ["k3"], 2)
    expect([...map.keys()]).toEqual(["s2\n/d2", "s3\n/d3"])
    // Re-touching the evicted session re-creates it, evicting the next oldest.
    map = rememberCreated(map, "s1\n/d1", ["k1"], 2)
    expect([...map.keys()]).toEqual(["s3\n/d3", "s1\n/d1"])
  })
})

describe("isFreshBaseSession", () => {
  test("fresh on base with zero refs, not fresh otherwise", () => {
    expect(isFreshBaseSession("main", 0)).toBe(true)
    expect(isFreshBaseSession("master", 0)).toBe(true)
    expect(isFreshBaseSession("main", 1)).toBe(false)
    expect(isFreshBaseSession("feat/thing", 0)).toBe(false)
    expect(isFreshBaseSession("", 0)).toBe(false)
    expect(isFreshBaseSession("Main", 0)).toBe(false)
  })
})

describe("jsonReady", () => {
  test("removes properties whose value is undefined, at any depth", () => {
    const input: Record<string, unknown> = { kind: "pr", mergedAt: undefined, repo: { host: "github.com", owner: undefined, repo: "x" } }
    expect(jsonReady(input)).toEqual({ kind: "pr", repo: { host: "github.com", repo: "x" } })
  })

  test("preserves JSON values that merely look falsy", () => {
    const kept = jsonReady({ a: null, b: 0, c: false, d: "", e: [], items: [{ f: null }] })
    expect(kept).toEqual({ a: null, b: 0, c: false, d: "", e: [], items: [{ f: null }] })
  })

  test("passes primitives through", () => {
    expect(jsonReady("x")).toBe("x")
    expect(jsonReady(0)).toBe(0)
    expect(jsonReady(null)).toBe(null)
  })
})

describe("pinnedChain", () => {
  test("resolves pull identity across lead changes and chain keys for groups", async () => {
    const mod = await import("./model")
    const repoA = { host: "github.com", owner: "sst", repo: "opencode" }
    const mkChain = (n: number, state: "open" | "merged" = "open"): import("./model").Chain => ({
      key: `github.com/sst/opencode#pr${n}`,
      prs: [pull({ repo: repoA, number: n, state })],
      issues: [],
      runs: [],
      updatedAt: n,
    })
    const chains = [mkChain(1), mkChain(2)]
    expect(mod.pinnedChain(chains, { repo: repoA, number: 2 })?.key).toBe(chains[1]!.key)
    expect(mod.pinnedChain(chains, { key: chains[0]!.key })?.key).toBe(chains[0]!.key)
    expect(mod.pinnedChain(chains, {})).toBeUndefined()
    expect(mod.pinnedChain(chains, { repo: repoA, number: 9 })).toBeUndefined()
    expect(mod.samePin({ repo: repoA, number: 2 }, { repo: repoA, number: 2 })).toBe(true)
    expect(mod.samePin(mod.pinForChain(chains[0]!), { repo: repoA, number: 1 })).toBe(true)
  })

  test("issue and run pins resolve by member identity, kinds never collide", async () => {
    const mod = await import("./model")
    const repoA = { host: "github.com", owner: "sst", repo: "opencode" }
    const issueChain: import("./model").Chain = {
      key: "github.com/sst/opencode#issue42",
      prs: [],
      issues: [{ kind: "issue", provider: "github", repo: repoA, number: 42, title: "t", state: "open", url: "u", updatedAt: 1 }],
      runs: [],
      updatedAt: 1,
    }
    const runChain: import("./model").Chain = {
      key: JSON.stringify(["run-series", "github.com/sst/opencode", "abc", "ci"]),
      prs: [],
      issues: [],
      runs: [{ kind: "run", provider: "github", repo: repoA, id: 42, name: "ci", headBranch: "b", headSha: "abc", series: { key: "ci", sequence: 1 }, status: "failed", checks: [], pullRequests: [], url: "u", updatedAt: 2 }],
      updatedAt: 2,
    }
    const chains = [issueChain, runChain]
    expect(mod.pinForChain(issueChain)).toEqual({ repo: repoA, number: 42, kind: "issue" })
    expect(mod.pinForChain(runChain)).toEqual({ repo: repoA, number: 42, kind: "run" })
    // Same number, different kinds: never the same pin.
    expect(mod.samePin({ repo: repoA, number: 42, kind: "issue" }, { repo: repoA, number: 42, kind: "run" })).toBe(false)
    expect(mod.samePin({ repo: repoA, number: 42 }, { repo: repoA, number: 42, kind: "pr" })).toBe(true)
    expect(mod.pinnedChain(chains, { repo: repoA, number: 42, kind: "issue" })?.key).toBe(issueChain.key)
    expect(mod.pinnedChain(chains, { repo: repoA, number: 42, kind: "run" })?.key).toBe(runChain.key)
    expect(mod.pinnedChain(chains, { repo: repoA, number: 42 })?.key).toBeUndefined()
    expect(mod.pinnedChain(chains, { repo: repoA, number: 42, kind: "issue", owner: "other-session" })?.key).toBe(issueChain.key)
  })
})
