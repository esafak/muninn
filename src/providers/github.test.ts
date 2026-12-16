import { describe, expect, test } from "bun:test"
import { asyncMergeResponse, asyncMergePollDelayMs, ASYNC_MERGE_MAX_POLLS, downstackFromStacks } from "./github-merge-response"
import { checkStatus, statusCheckSnapshot, combineStatusCheckResults, decodeStatusPage, collectStatusPages, STATUS_MAX_PAGES, statusCheckCacheKey, statusSnapshotCacheKey, shouldLoadStatusChecks, shouldPreferCompletedOverQueued, branchPullSnapshot } from "./github-status"
import { toPullEntity, runEntity, toIssueEntity, cachedPromise, tokenAuth, repoMetadataCacheKey, directRunKeys, shouldFetchBranchJobs, withCachedChecks, invalidatePullCacheEntries, entityTtlFor, repoFromUrl, repoFromFullName, unresolvedThreadCount } from "./github"
import { PullEntity, RunEntity as RunEntitySchema } from "../rpc"

describe("asyncMergeResponse", () => {
  const invalid = { status: "invalid", message: "GitHub returned an invalid async merge response" } as const

  test("a pending result carries its uuid, message, and submitted head", () => {
    expect(asyncMergeResponse({
      status: "pending",
      details: { message: "Merge request enqueued.", uuid: "u-1", merge_method: "squash", merge_action: "default", expected_head_sha: "abc" },
    })).toEqual({ status: "pending", uuid: "u-1", message: "Merge request enqueued.", expectedHeadSha: "abc" })
  })

  test("a pending result without a uuid cannot be polled and is invalid", () => {
    expect(asyncMergeResponse({ status: "pending", details: { message: "Merge request enqueued." } })).toEqual(invalid)
    expect(asyncMergeResponse({ status: "pending", details: { uuid: "" } })).toEqual(invalid)
    expect(asyncMergeResponse({ status: "pending" })).toEqual(invalid)
  })

  test("a merged result keeps its message when present", () => {
    expect(asyncMergeResponse({ status: "merged", details: { message: "Pull request was merged.", sha: "def" } }))
      .toEqual({ status: "merged", message: "Pull request was merged." })
    expect(asyncMergeResponse({ status: "merged", details: { sha: "def" } })).toEqual({ status: "merged" })
  })

  test("an enqueued result defaults its message — queued is not merged", () => {
    expect(asyncMergeResponse({ status: "enqueued", details: { message: "Pull request was added to the merge queue." } }))
      .toEqual({ status: "enqueued", message: "Pull request was added to the merge queue." })
    expect(asyncMergeResponse({ status: "enqueued", details: {} }))
      .toEqual({ status: "enqueued", message: "GitHub added the pull request to the merge queue" })
  })

  test("a failed result keeps the provider's message, with a default fallback", () => {
    expect(asyncMergeResponse({ status: "failed", details: { message: "Merge conflict." } }))
      .toEqual({ status: "failed", message: "Merge conflict." })
    expect(asyncMergeResponse({ status: "failed" })).toEqual({ status: "failed", message: "GitHub async merge failed" })
  })

  test("unknown statuses and non-object bodies are invalid", () => {
    expect(asyncMergeResponse({ status: "running", details: {} })).toEqual(invalid)
    expect(asyncMergeResponse({})).toEqual(invalid)
    expect(asyncMergeResponse(null)).toEqual(invalid)
    expect(asyncMergeResponse(undefined)).toEqual(invalid)
    expect(asyncMergeResponse("merged")).toEqual(invalid)
    expect(asyncMergeResponse(42)).toEqual(invalid)
  })
})

describe("asyncMergePollDelayMs", () => {
  test("backs off exponentially from 1s and caps at 8s", () => {
    expect(Array.from({ length: 6 }, (_, attempt) => asyncMergePollDelayMs(attempt)))
      .toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000])
  })

  test("the bounded poll budget stays near two minutes and sixteen reads", () => {
    const total = Array.from({ length: ASYNC_MERGE_MAX_POLLS }, (_, attempt) => asyncMergePollDelayMs(attempt))
      .reduce((sum, delay) => sum + delay, 0)
    expect(ASYNC_MERGE_MAX_POLLS).toBe(16)
    expect(total).toBe(111_000)
  })
})

describe("downstackFromStacks", () => {
  const entry = (number: number, overrides: Record<string, unknown> = {}) =>
    ({ number, state: "open", draft: false, merged_at: null, ...overrides })

  test("returns the open PRs below the requested one, bottom first", () => {
    const stacks = [{ number: 7, pull_requests: [entry(101), entry(102), entry(103), entry(104)] }]
    expect(downstackFromStacks(stacks, 103)).toEqual([101, 102])
    expect(downstackFromStacks(stacks, 101)).toEqual([])
  })

  test("closed and merged entries below are not included", () => {
    const stacks = [{ pull_requests: [entry(101), entry(102, { state: "closed" }), entry(103, { merged_at: "2026-11-10T00:33:47Z" }), entry(104)] }]
    expect(downstackFromStacks(stacks, 104)).toEqual([101])
  })

  test("draft entries below still count as included scope", () => {
    const stacks = [{ pull_requests: [entry(101, { draft: true }), entry(102)] }]
    expect(downstackFromStacks(stacks, 102)).toEqual([101])
  })

  test("finds the containing stack among several", () => {
    const stacks = [
      { pull_requests: [entry(201), entry(202)] },
      { pull_requests: [entry(101), entry(102)] },
    ]
    expect(downstackFromStacks(stacks, 102)).toEqual([101])
    expect(downstackFromStacks(stacks, 999)).toEqual([])
    expect(downstackFromStacks([], 999)).toEqual([])
  })

  test("undecodable or malformed responses have unknown scope, never empty", () => {
    expect(downstackFromStacks(null, 101)).toBeUndefined()
    expect(downstackFromStacks(undefined, 101)).toBeUndefined()
    expect(downstackFromStacks({}, 101)).toBeUndefined()
    expect(downstackFromStacks([null, { pull_requests: "nope" }], 101)).toBeUndefined()
    const malformed = [{ pull_requests: [entry(101), { number: "102" }] }]
    expect(downstackFromStacks(malformed, 102)).toBeUndefined()
    expect(downstackFromStacks([{ pull_requests: [entry(101), { number: 102, state: 3 }] }], 102)).toBeUndefined()
  })
})

describe("PullEntity RPC schema", () => {
  test("accepts merge timestamps while remaining compatible with cached entities", () => {
    const entity = {
      kind: "pr",
      provider: "github",
      repo: { host: "github.com", owner: "octo", repo: "repo" },
      number: 1,
      title: "Merged change",
      state: "merged",
      headBranch: "feature",
      baseBranch: "main",
      closes: [],
      headSha: "abc",
      url: "https://github.com/octo/repo/pull/1",
      updatedAt: 1,
    }
    const timestamp = 1_794_192_637_000
    expect(PullEntity.parse({ ...entity, mergedAt: timestamp }).mergedAt).toBe(timestamp)
    expect(PullEntity.parse(entity).mergedAt).toBeUndefined()
    const checks = { headSha: "abc", state: "available" as const, contexts: [{ name: "gate", status: "running" as const }] }
    expect(PullEntity.parse({ ...entity, statusChecks: checks }).statusChecks).toEqual(checks)
    expect(PullEntity.parse({ ...entity, unresolvedThreads: 2 }).unresolvedThreads).toBe(2)
    expect(PullEntity.parse(entity).unresolvedThreads).toBeUndefined()
    expect(PullEntity.parse({ ...entity, reviewsIncomplete: true }).reviewsIncomplete).toBe(true)
    expect(PullEntity.parse(entity).reviewsIncomplete).toBeUndefined()
  })
})

describe("unresolvedThreadCount", () => {
  test("counts only threads that are unresolved and not outdated", () => {
    expect(unresolvedThreadCount([])).toBe(0)
    expect(unresolvedThreadCount([
      { isResolved: false, isOutdated: false },
      { isResolved: false, isOutdated: true },
      { isResolved: true, isOutdated: false },
      { isResolved: true, isOutdated: true },
      { isResolved: false, isOutdated: false },
    ])).toBe(2)
  })
})

describe("RunEntity RPC schema", () => {
  test("accepts optional workflow-series metadata and legacy runs", () => {
    const run = {
      kind: "run",
      provider: "github",
      repo: { host: "github.com", owner: "octo", repo: "repo" },
      id: 1,
      name: "CI",
      headBranch: "feature",
      headSha: "abc",
      status: "succeeded",
      checks: [],
      pullRequests: [1],
      url: "https://github.com/octo/repo/actions/runs/1",
      updatedAt: 1,
    }
    expect(RunEntitySchema.parse(run).series).toBeUndefined()
    expect(RunEntitySchema.parse({ ...run, series: { key: "workflow-1", sequence: 1 } }).series).toEqual({
      key: "workflow-1",
      sequence: 1,
    })
  })
})

describe("toPullEntity", () => {
  const repo = { host: "github.com", owner: "octo", repo: "repo" }
  const basePull = {
    node_id: "n1",
    number: 7,
    title: "T",
    state: "open",
    draft: false,
    merged_at: null,
    body: null,
    html_url: "https://github.com/octo/repo/pull/7",
    head: { sha: "abc", ref: "feature" },
    base: { ref: "main" },
    mergeable: null,
    mergeable_state: "unknown",
    auto_merge: null,
    updated_at: "2026-11-10T00:00:00Z",
  } as const

  test("an open pull carries no mergedAt key at all — undefined fails strict JSON", () => {
    const entity = toPullEntity(repo, { ...basePull })
    expect("mergedAt" in entity).toBe(false)
  })

  test("a merged pull carries the merge timestamp", () => {
    const entity = toPullEntity(repo, { ...basePull, merged_at: "2026-11-10T00:33:47Z", state: "closed" })
    expect(entity.mergedAt).toBe(Date.parse("2026-11-10T00:33:47Z"))
    expect(entity.state).toBe("merged")
  })

  test("carries a provider-specific review URL for the GUI blocker link", () => {
    expect(toPullEntity(repo, { ...basePull }).reviewUrl).toBe("https://github.com/octo/repo/pull/7/files")
  })

  test("list-shaped pull responses may omit mergeability", () => {
    const listPull = { ...basePull, mergeable: undefined, mergeable_state: undefined }
    expect(toPullEntity(repo, listPull).mergeState).toBeNull()
  })
})

describe("entityTtlFor", () => {
  const repo = { host: "github.com", owner: "octo", repo: "repo" }
  const basePull = {
    node_id: "n1", number: 7, title: "T", state: "open", draft: false, merged_at: null,
    body: null, html_url: "https://github.com/octo/repo/pull/7",
    head: { sha: "abc", ref: "feature" }, base: { ref: "main" },
    mergeable: null, mergeable_state: "unknown", auto_merge: null,
    updated_at: "2026-11-10T00:00:00Z",
  } as const
  const entity = (state: "open" | "merged" | "closed") => toPullEntity(repo, {
    ...basePull,
    ...(state === "open" ? {} : { state: "closed" as const }),
    ...(state === "merged" ? { merged_at: "2026-11-10T00:33:47Z" } : {}),
  })
  test("merged and closed PRs get the same longer cache life", () => {
    expect(entityTtlFor(entity("open"))).toBeLessThan(entityTtlFor(entity("merged")))
    expect(entityTtlFor(entity("closed"))).toBe(entityTtlFor(entity("merged")))
    expect(entityTtlFor(undefined)).toBe(entityTtlFor(entity("open")))
  })
})

describe("branchPullSnapshot", () => {
  const repo = { host: "github.com", owner: "octo", repo: "repo" }
  const listed = toPullEntity(repo, {
    node_id: "n1",
    number: 7,
    title: "T",
    state: "open",
    draft: false,
    merged_at: null,
    body: null,
    html_url: "https://github.com/octo/repo/pull/7",
    head: { sha: "abc", ref: "feature" },
    base: { ref: "main" },
    updated_at: "2026-11-10T00:00:00Z",
    auto_merge: null,
  })

  test("prefers the detail snapshot over list data and fallback checks", () => {
    const detail = { ...listed, mergeState: "ready" as const, reviewState: "approved" as const }
    const fallbackChecks = { headSha: "abc", state: "available" as const, contexts: [] }
    expect(branchPullSnapshot(listed, detail, fallbackChecks)).toBe(detail)
  })

  test("preserves list data and fallback checks when detail hydration fails", () => {
    const fallbackChecks = { headSha: "abc", state: "available" as const, contexts: [] }
    expect(branchPullSnapshot(listed, undefined, fallbackChecks)).toEqual({
      ...listed,
      reviewsIncomplete: true,
      statusChecks: fallbackChecks,
    })
    expect(branchPullSnapshot(listed, undefined, undefined)).toBe(listed)
  })
})

describe("invalidatePullCacheEntries", () => {
  test("clears both PR entity keys and branch lookups for only that repository", () => {
    const repo = { host: "github.com", owner: "Octo", repo: "Repo" }
    const entityCache = new Map([
      ["octo/repo#pr7", "detailed"],
      ["octo/repo#any7", "resolved"],
      ["octo/repo#pr8", "other pull"],
      ["another/repo#pr7", "other repo"],
    ])
    const branchCache = new Map([
      ["octo/repo:main", "cached listing"],
      ["octo/repo:release", "cached listing"],
      ["another/repo:main", "other repo"],
    ])

    invalidatePullCacheEntries(entityCache, branchCache, repo, 7)

    expect([...entityCache]).toEqual([
      ["octo/repo#pr8", "other pull"],
      ["another/repo#pr7", "other repo"],
    ])
    expect([...branchCache]).toEqual([["another/repo:main", "other repo"]])
  })
})

describe("statusCheckSnapshot", () => {
  test("keeps the latest state for each context and maps GitHub states conservatively", () => {
    const snapshot = statusCheckSnapshot("head-1", [
      { id: 1, context: "fresnel/renovate-ci", state: "pending", updated_at: "2026-11-10T00:00:00Z" },
      { id: 2, context: "fresnel/renovate-ci", state: "success", updated_at: "2026-11-10T00:01:00Z" },
      { id: 3, context: "legacy-check", state: "error", updated_at: "2026-11-10T00:00:30Z" },
    ])
    expect(snapshot).toEqual({
      headSha: "head-1",
      state: "available",
      contexts: [
        { name: "status-context:fresnel/renovate-ci", status: "succeeded" },
        { name: "status-context:legacy-check", status: "failed" },
      ],
    })
  })

  test("uses the latest attempt per app and check name; GitHub treats success, neutral, and skipped as passed", () => {
    const snapshot = statusCheckSnapshot("head-2", [], [
      { id: 1, name: "Build", status: "completed", conclusion: "failure", app: { id: 10 } },
      { id: 2, name: "Build", status: "completed", conclusion: "success", app: { id: 10 } },
      { id: 3, name: "Build", status: "completed", conclusion: "success", app: { id: 11 } },
      { id: 4, name: "Deploy", status: "completed", conclusion: "skipped", app: { id: 10 } },
      { id: 6, name: "Lint", status: "completed", conclusion: "neutral", app: { id: 10 } },
      { id: 5, name: "Test", status: "in_progress", conclusion: null, app: { id: 10 } },
      { id: 7, name: "Audit", status: "completed", conclusion: "timed_out", app: { id: 10 } },
      { id: 8, name: "Missing conclusion", status: "completed", conclusion: null, app: { id: 10 } },
      { id: 9, name: "Unknown conclusion", status: "completed", conclusion: "future", app: { id: 10 } },
    ])
    expect(snapshot.contexts).toEqual([
      { name: "check-run:10:Build", status: "succeeded" },
      { name: "check-run:11:Build", status: "succeeded" },
      { name: "check-run:10:Deploy", status: "succeeded" },
      { name: "check-run:10:Lint", status: "succeeded" },
      { name: "check-run:10:Test", status: "running" },
      { name: "check-run:10:Audit", status: "failed" },
      { name: "check-run:10:Missing conclusion", status: "failed" },
      { name: "check-run:10:Unknown conclusion", status: "failed" },
    ])
  })

  test("a queued duplicate cannot erase a completed result when the forge is clean", () => {
    const checks = [
      { id: 135160777193, name: "Check commit author", status: "completed", conclusion: "success", app: { id: 15368 } },
      { id: 135209849612, name: "Check commit author", status: "queued", conclusion: null, app: { id: 15368 } },
    ]
    const bypassed = statusCheckSnapshot("head", [], checks, true)
    expect(bypassed.contexts).toEqual([{ name: "check-run:15368:Check commit author", status: "succeeded" }])
    expect(bypassed.resolvedQueued).toEqual(["check-run:15368:Check commit author"])
    // Without the clean-forge flag the current, conservative behavior is pinned.
    const conservative = statusCheckSnapshot("head", [], checks)
    expect(conservative.contexts).toEqual([{ name: "check-run:15368:Check commit author", status: "queued" }])
    expect(conservative.resolvedQueued).toBeUndefined()
  })

  test("in_progress duplicates are never bypassed", () => {
    const checks = [
      { id: 1, name: "Build", status: "completed", conclusion: "success", app: { id: 10 } },
      { id: 2, name: "Build", status: "in_progress", conclusion: null, app: { id: 10 } },
    ]
    expect(statusCheckSnapshot("head", [], checks, true).contexts).toEqual([{ name: "check-run:10:Build", status: "running" }])
  })

  test("a queued duplicate never hides a failing completed result", () => {
    const checks = [
      { id: 1, name: "Build", status: "completed", conclusion: "failure", app: { id: 10 } },
      { id: 2, name: "Build", status: "queued", conclusion: null, app: { id: 10 } },
    ]
    expect(statusCheckSnapshot("head", [], checks, true).contexts).toEqual([{ name: "check-run:10:Build", status: "failed" }])
  })

  test("pending commit-status duplicates are superseded the same way", () => {
    const statuses = [
      { id: 1, context: "gate", state: "success", updated_at: "2026-11-18T21:00:00Z" },
      { id: 2, context: "gate", state: "pending", updated_at: "2026-11-18T22:00:00Z" },
    ]
    const snapshot = statusCheckSnapshot("head", statuses, [], true)
    expect(snapshot.contexts).toEqual([{ name: "status-context:gate", status: "succeeded" }])
    expect(snapshot.resolvedQueued).toEqual(["status-context:gate"])
  })

  test("a resolved duplicate leaves other checks untouched", () => {
    const checks = [
      { id: 1, name: "A", status: "completed", conclusion: "success", app: { id: 10 } },
      { id: 2, name: "A", status: "queued", conclusion: null, app: { id: 10 } },
      { id: 3, name: "B", status: "queued", conclusion: null, app: { id: 10 } },
    ]
    expect(statusCheckSnapshot("head", [], checks, true).contexts).toEqual([
      { name: "check-run:10:A", status: "succeeded" },
      { name: "check-run:10:B", status: "queued" },
    ])
  })

  test("a check bypassed by several queued duplicates is named once", () => {
    const checks = [
      { id: 1, name: "A", status: "completed", conclusion: "success", app: { id: 10 } },
      { id: 2, name: "A", status: "queued", conclusion: null, app: { id: 10 } },
      { id: 3, name: "A", status: "queued", conclusion: null, app: { id: 10 } },
    ]
    expect(statusCheckSnapshot("head", [], checks, true).resolvedQueued).toEqual(["check-run:10:A"])
  })

  const permutations = <T>(items: readonly T[]): T[][] =>
    items.length <= 1
      ? [[...items]]
      : items.flatMap((item, index) =>
          permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]))

  test("commit-status selection is independent of API response order", () => {
    const attempts = [
      { id: 1, context: "gate", state: "success", updated_at: "2026-11-18T21:00:00Z" },
      { id: 2, context: "gate", state: "error", updated_at: "2026-11-18T22:00:00Z" },
      { id: 3, context: "gate", state: "pending", updated_at: "2026-11-18T23:00:00Z" },
    ]
    for (const order of permutations(attempts)) {
      const snapshot = statusCheckSnapshot("head", order, [], true)
      expect(snapshot.contexts).toEqual([{ name: "status-context:gate", status: "failed" }])
      expect(snapshot.resolvedQueued).toBeUndefined()
    }
  })

  test("a newer success clears an older queued marker regardless of response order", () => {
    const attempts = [
      { id: 1, name: "A", status: "completed", conclusion: "success", app: { id: 10 } },
      { id: 2, name: "A", status: "queued", conclusion: null, app: { id: 10 } },
      { id: 3, name: "A", status: "completed", conclusion: "success", app: { id: 10 } },
    ]
    for (const order of permutations(attempts)) {
      const snapshot = statusCheckSnapshot("head", [], order, true)
      expect(snapshot.contexts).toEqual([{ name: "check-run:10:A", status: "succeeded" }])
      expect(snapshot.resolvedQueued).toBeUndefined()
    }
  })

  test("decodes both GitHub response shapes and accumulates every page", async () => {
    const first = Array.from({ length: 100 }, (_, id) => ({ id }))
    const last = [{ id: 100 }]
    expect(decodeStatusPage<{ id: number }>(first)).toEqual(first)
    expect(decodeStatusPage<{ id: number }>({ check_runs: first }, "check_runs")).toEqual(first)
    expect(decodeStatusPage({ malformed: [] }, "check_runs")).toBeUndefined()
    const all = await collectStatusPages(async (page) => (page === 1 ? first : last))
    expect(all).toHaveLength(101)
    expect(await collectStatusPages(async (page) => (page === 1 ? first : undefined))).toBeUndefined()
    // Endless full pages hit the cap: truncated reads fail closed (undefined).
    let pages = 0
    expect(await collectStatusPages(async () => { pages++; return first })).toBeUndefined()
    expect(pages).toBe(STATUS_MAX_PAGES)
  })

  test("does not mark partial API discovery available, but accepts two complete empty results", () => {
    expect(combineStatusCheckResults("head", [], undefined)).toEqual({ headSha: "head", state: "unavailable", contexts: [] })
    expect(combineStatusCheckResults("head", undefined, [])).toEqual({ headSha: "head", state: "unavailable", contexts: [] })
    expect(combineStatusCheckResults("head", [], [])).toEqual({ headSha: "head", state: "available", contexts: [] })
  })
})

describe("shouldPreferCompletedOverQueued", () => {
  test("only a clean forge verdict licenses the bypass", () => {
    expect(shouldPreferCompletedOverQueued("ready")).toBe(true)
    expect(shouldPreferCompletedOverQueued("pending")).toBe(false)
    expect(shouldPreferCompletedOverQueued("blocked")).toBe(false)
    expect(shouldPreferCompletedOverQueued("conflict")).toBe(false)
    expect(shouldPreferCompletedOverQueued(null)).toBe(false)
  })
})

describe("status-check caching", () => {
  test("shares in-flight promises and refreshes once the fixed TTL expires", async () => {
    const cache = new Map<string, { at: number; promise: Promise<string> }>()
    let loads = 0
    const load = async () => String(++loads)
    const first = cachedPromise(cache, "key", 20, load, 0)
    const concurrent = cachedPromise(cache, "key", 20, load, 10)
    expect(concurrent).toBe(first)
    expect(await concurrent).toBe("1")
    const refreshed = cachedPromise(cache, "key", 20, load, 20)
    expect(refreshed).not.toBe(first)
    expect(await refreshed).toBe("2")
    expect(loads).toBe(2)
  })

  test("a failed refresh replaces the prior success instead of falling back to it", async () => {
    const cache = new Map<string, { at: number; promise: Promise<string> }>()
    const success = cachedPromise(cache, "key", 20, async () => "available", 0)
    expect(await success).toBe("available")
    const failedRefresh = cachedPromise(cache, "key", 20, async () => "unavailable", 20)
    expect(await failedRefresh).toBe("unavailable")
    expect(await cachedPromise(cache, "key", 20, async () => "should-not-load", 21)).toBe("unavailable")
  })

  test("scopes cache identity by host, repository, SHA, and opaque credential fingerprint", () => {
    const repo = { host: "github.com", owner: "octo", repo: "repo" }
    const first = statusCheckCacheKey(repo, "sha-1", "secret-token-one")
    expect(statusCheckCacheKey(repo, "sha-1", "secret-token-one")).toBe(first)
    expect(statusCheckCacheKey(repo, "sha-1", "secret-token-two")).not.toBe(first)
    expect(statusCheckCacheKey(repo, "sha-2", "secret-token-one")).not.toBe(first)
    expect(statusCheckCacheKey({ ...repo, host: "ghe.example" }, "sha-1", "secret-token-one")).not.toBe(first)
    expect(first).not.toContain("secret-token-one")
  })

  test("only open pull requests need status discovery", () => {
    expect(shouldLoadStatusChecks({ state: "open" })).toBe(true)
    expect(shouldLoadStatusChecks({ state: "draft" })).toBe(false)
    expect(shouldLoadStatusChecks({ state: "closed" })).toBe(false)
    expect(shouldLoadStatusChecks({ state: "merged" })).toBe(false)
  })
})

describe("tokenAuth", () => {
  test("carries an already-resolved token without re-resolving it", async () => {
    expect(await tokenAuth("secret")()).toBe("secret")
    expect(await tokenAuth(undefined)()).toBeUndefined()
  })
})

describe("repoMetadataCacheKey", () => {
  test("is case-insensitive and shared by settings and canonical resolution", () => {
    const repo = { host: "github.com", owner: "Octo", repo: "Repo" }
    expect(repoMetadataCacheKey(repo)).toBe("octo/repo")
    expect(repoMetadataCacheKey({ ...repo, owner: "octo", repo: "repo" })).toBe(repoMetadataCacheKey(repo))
  })
})

describe("statusSnapshotCacheKey", () => {
  test("ignores the client-side queued-supersession preference", () => {
    const repo = { host: "github.com", owner: "octo", repo: "repo" }
    const first = statusSnapshotCacheKey(repo, "sha-1", "secret-token")
    expect(statusSnapshotCacheKey(repo, "sha-1", "secret-token")).toBe(first)
    expect(statusSnapshotCacheKey(repo, "sha-1", "other-token")).not.toBe(first)
    expect(statusSnapshotCacheKey(repo, "sha-2", "secret-token")).not.toBe(first)
    expect(first).not.toContain("secret-token")
  })
})

describe("branch-run job discovery", () => {
  test("recognizes both direct-cache key forms", () => {
    expect(directRunKeys("octo/repo", 42)).toEqual(["octo/repo#run42", "octo/repo#any42"])
    expect(shouldFetchBranchJobs("octo/repo", 42, new Set(["octo/repo#run42"]))).toBe(false)
    expect(shouldFetchBranchJobs("octo/repo", 42, new Set(["octo/repo#any42"]))).toBe(false)
    expect(shouldFetchBranchJobs("octo/repo", 42, new Set(["octo/repo#run43"]))).toBe(true)
    expect(shouldFetchBranchJobs("octo/repo", 42, new Set())).toBe(true)
  })

  test("keeps cached checks but takes every other field from the fresh list", () => {
    const fresh = {
      kind: "run" as const,
      provider: "github",
      repo: { host: "github.com", owner: "octo", repo: "repo" },
      id: 42,
      name: "CI",
      headBranch: "feat",
      headSha: "new-sha",
      status: "running" as const,
      checks: [],
      pullRequests: [7],
      url: "https://github.com/octo/repo/actions/runs/42",
      updatedAt: 200,
    }
    const cached = {
      ...fresh,
      headSha: "old-sha",
      status: "queued" as const,
      updatedAt: 100,
      checks: [{ name: "test", status: "succeeded" as const }],
    }
    expect(withCachedChecks(fresh, cached)).toEqual({ ...fresh, checks: cached.checks })
    expect(withCachedChecks(fresh, undefined)).toEqual(fresh)
  })
})

describe("strict JSON boundary", () => {
  // The transport encodes responses with a strict JSON schema: a property
  // whose value is undefined (or a non-finite number) fails the ENTIRE
  // response — zod's optional() is lenient where the wire is not, so schema
  // tests alone cannot catch this class. Scan every entity kind a provider
  // can emit.
  const jsonIssues = (value: unknown, path = "output"): string[] => {
    if (value === undefined) return [`${path} = undefined`]
    if (typeof value === "number" && !Number.isFinite(value)) return [`${path} = ${value}`]
    if (Array.isArray(value)) return value.flatMap((item, index) => jsonIssues(item, `${path}[${index}]`))
    if (value !== null && typeof value === "object")
      return Object.entries(value).flatMap(([key, item]) => jsonIssues(item, `${path}.${key}`))
    return []
  }

  const repo = { host: "github.com", owner: "octo", repo: "repo" }
  const pullFixture = (overrides: Record<string, unknown>) =>
    toPullEntity(repo, {
      node_id: "n1",
      number: 7,
      title: "T",
      state: "open",
      draft: false,
      merged_at: null,
      body: null,
      html_url: "https://github.com/octo/repo/pull/7",
      head: { sha: "abc", ref: "feature" },
      base: { ref: "main" },
      mergeable: null,
      mergeable_state: "unknown",
      auto_merge: null,
      updated_at: "2026-11-10T00:00:00Z",
      ...overrides,
    })

  test("every pull shape is strict-JSON safe", () => {
    const shapes = [
      pullFixture({}), // open
      pullFixture({ state: "closed" }), // closed, unmerged
      pullFixture({ state: "closed", merged_at: "2026-11-10T00:33:47Z" }), // merged
      pullFixture({ draft: true }), // draft
      pullFixture({ auto_merge: { merge_method: "squash" } }), // armed on the forge
    ]
    for (const entity of shapes) expect(jsonIssues(entity)).toEqual([])
  })

  test("run and issue builders emit strict-JSON-safe entities", async () => {
    // Real builders, not literals: a `cond ? value : undefined` regression in
    // either one must fail here, not the wire.
    const run = await runEntity(
      repo,
      {
        id: 1,
        workflow_id: 777,
        name: "",
        display_title: "ci: unit",
        status: "completed",
        conclusion: "success",
        head_branch: "main",
        head_sha: "abc",
        html_url: "https://github.com/octo/repo/actions/runs/1",
        updated_at: "2026-11-10T00:00:00Z",
        pull_requests: [],
      },
      async () => undefined,
      false,
    )
    expect(run.name).toBe("ci: unit") // the display_title fallback behavior
    expect(run.series).toEqual({ key: "777", sequence: 1 })
    expect(jsonIssues(run)).toEqual([])

    const issue = toIssueEntity(repo, {
      number: 2,
      title: "T",
      state: "open",
      body: null,
      html_url: "https://github.com/octo/repo/issues/2",
      updated_at: "2026-11-10T00:00:00Z",
    })
    expect(jsonIssues(issue)).toEqual([])
  })

})

describe("runEntity", () => {
  test("treats skipped workflow runs as succeeded and cancelled runs as cancelled", async () => {
    const repo = { host: "github.com", owner: "octo", repo: "repo" }
    const run = (id: number, conclusion: "skipped" | "cancelled") => runEntity(repo, {
      id,
      workflow_id: 777,
      name: "optional",
      display_title: "optional",
      status: "completed",
      conclusion,
      head_branch: "main",
      head_sha: "abc",
      html_url: `https://github.com/octo/repo/actions/runs/${id}`,
      updated_at: "2026-11-10T00:00:00Z",
      pull_requests: [],
    }, async () => undefined, false)

    expect((await run(3, "skipped")).status).toBe("succeeded")
    expect((await run(4, "cancelled")).status).toBe("cancelled")
  })

  test("treats pending runs as queued, never failed", async () => {
    const repo = { host: "github.com", owner: "octo", repo: "repo" }
    const entity = await runEntity(repo, {
      id: 5,
      workflow_id: 777,
      name: "build",
      display_title: "build",
      status: "pending",
      conclusion: null,
      head_branch: "feat",
      head_sha: "abc",
      html_url: "https://github.com/octo/repo/actions/runs/5",
      updated_at: "2026-11-10T00:00:00Z",
      pull_requests: [],
    }, async () => undefined, false)
    expect(entity.status).toBe("queued")
  })
})

describe("checkStatus", () => {
  test("treats skipped jobs as succeeded and cancelled jobs as cancelled", () => {
    expect(checkStatus({ status: "completed", conclusion: "skipped" })).toBe("succeeded")
    expect(checkStatus({ status: "completed", conclusion: "cancelled" })).toBe("cancelled")
  })

  test("treats non-completed jobs as in flight, never failed", () => {
    expect(checkStatus({ status: "pending", conclusion: null })).toBe("queued")
    expect(checkStatus({ status: "waiting", conclusion: null })).toBe("queued")
    expect(checkStatus({ status: "queued", conclusion: null })).toBe("queued")
    expect(checkStatus({ status: "in_progress", conclusion: null })).toBe("running")
    expect(checkStatus({ status: "completed", conclusion: null })).toBe("failed")
  })
})

describe("repo canonicalization (renames)", () => {
  const stale = { host: "github.com", owner: "esafak", repo: "kotlinx-serialization-typescript-generator" }

  test("html_url wins over a stale request repo", () => {
    const pull = toPullEntity(stale, {
      node_id: "n1",
      number: 99,
      title: "T",
      state: "open",
      draft: false,
      merged_at: null,
      body: null,
      html_url: "https://github.com/esafak/kotlin-tsgen/pull/99",
      head: { sha: "abc", ref: "feat/branded-types" },
      base: { ref: "main" },
      updated_at: "2026-11-10T00:00:00Z",
      auto_merge: null,
    })
    expect(pull.repo).toEqual({ host: "github.com", owner: "esafak", repo: "kotlin-tsgen" })
  })

  test("full_name wins over a stale remote", () => {
    expect(repoFromFullName("esafak/kotlin-tsgen", stale)).toEqual({
      host: "github.com",
      owner: "esafak",
      repo: "kotlin-tsgen",
    })
    expect(repoFromFullName(undefined, stale)).toEqual(stale)
    expect(repoFromFullName("bogus", stale)).toEqual(stale)
  })

  test("malformed urls fall back to the request repo", () => {
    expect(repoFromUrl(undefined, stale)).toEqual(stale)
    expect(repoFromUrl("not a url", stale)).toEqual(stale)
  })
})
