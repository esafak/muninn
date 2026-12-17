/** Pure GitHub response normalization: payload shapes, status/check decoding,
 * snapshot combination, and cache-key derivation. No transport, no shared
 * cache maps, no auth — callers supply tokens, caches live in the provider. */

import { createHash } from "node:crypto"
import type { MergeState, PullEntity, RepoRef, RunEntity } from "../model"

export interface RunJson {
  id: number
  workflow_id?: number | null
  name: string
  display_title: string
  // GitHub also returns "pending" (and "waiting") for runs that have not
  // started yet — keep this open so unknown non-completed states warn.
  status: string
  conclusion:
    | "success"
    | "failure"
    | "cancelled"
    | "skipped"
    | "timed_out"
    | "action_required"
    | "startup_failure"
    | null
  head_branch: string
  head_sha: string
  html_url: string
  updated_at: string
  pull_requests?: readonly { number: number }[]
}

export interface CommitStatusJson {
  id: number
  context: string
  state: string
  updated_at: string
}

export interface CheckRunJson {
  id: number
  name: string
  // Same forward-compat as runs: only "completed" is terminal for tone.
  status: string
  conclusion: string | null
  app?: { id: number } | null
}

export const epoch = (iso: string): number => Date.parse(iso)

/** `Fixes #1, closes #2 and resolves #3` — the closing-keywords GitHub itself honors. */
const CLOSING = /\b(?:close[sd]?|closing|fix(?:e[sd]|ing)?|resolve[sd]?|resolving)\s*:?\s+#(\d+)/gi

export const closingIssues = (body: string | null): number[] => {
  if (!body) return []
  return [...body.matchAll(CLOSING)].map((match) => Number(match[1]))
}

export const runStatus = (run: RunJson): RunEntity["status"] => {
  // Only "completed" is terminal: pending/waiting/queued/in_progress and any
  // future non-completed state mean still in flight (warning, never danger).
  if (run.status !== "completed") return run.status === "in_progress" ? "running" : "queued"
  if (run.conclusion === "success") return "succeeded"
  if (run.conclusion === "skipped") return "succeeded"
  if (run.conclusion === "cancelled") return "cancelled"
  return "failed"
}

export const checkStatus = (job: { status: string; conclusion: string | null }): RunEntity["status"] => {
  if (job.status !== "completed") return job.status === "in_progress" ? "running" : "queued"
  if (job.conclusion === "success") return "succeeded"
  if (job.conclusion === "skipped") return "succeeded"
  if (job.conclusion === "cancelled") return "cancelled"
  return "failed"
}

const statusContextStatus = (state: string): RunEntity["status"] => {
  if (state === "success") return "succeeded"
  if (state === "pending") return "running"
  return "failed"
}

const checkRunStatus = (check: CheckRunJson): RunEntity["status"] => {
  if (check.status !== "completed") return check.status === "in_progress" ? "running" : "queued"
  return ["success", "neutral", "skipped"].includes(check.conclusion ?? "") ? "succeeded" : "failed"
}

const statusPageHasMore = (count: number): boolean => count === 100

export const decodeStatusPage = <T>(response: unknown, field?: string): readonly T[] | undefined => {
  if (Array.isArray(response)) return response as T[]
  if (!field || !response || typeof response !== "object") return undefined
  const rows = (response as Record<string, unknown>)[field]
  return Array.isArray(rows) ? rows as T[] : undefined
}

/** Hard page bound: a truncated read is `undefined` (fail-closed for merge
 * evidence), never a silently partial snapshot. 5 pages × 100 rows is a
 * deliberate budget bound — commits with more contexts/check-runs (matrix CI)
 * read as unavailable and are reported distinctly by `loadPages`. */
export const STATUS_MAX_PAGES = 5

export const collectStatusPages = async <T>(fetchPage: (page: number) => Promise<readonly T[] | undefined>, maxPages: number = STATUS_MAX_PAGES): Promise<T[] | undefined> => {
  const all: T[] = []
  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetchPage(page)
    if (!rows) return undefined
    all.push(...rows)
    if (!statusPageHasMore(rows.length)) return all
  }
  return undefined
}

/** Only a forge that reports the PR clean may supersede a queued duplicate.
 * `clean`/`has_hooks` means every required check passed, so a still-queued
 * duplicate cannot be a required check GitHub is waiting on. */
export const shouldPreferCompletedOverQueued = (mergeState: MergeState | null): boolean => mergeState === "ready"

/** Exported for tests: latest status per context/attempt, already scoped to one head SHA.
 * With `preferCompletedOverQueued` (only for a clean forge verdict), trailing
 * queued/pending attempts no longer erase the newest real verdict for the same
 * check on this exact commit. `in_progress` and failing results still win;
 * a bypassed success is named in `resolvedQueued`. Selection uses the full
 * per-key chronology so API response order cannot change the outcome. */
export const statusCheckSnapshot = (
  headSha: string,
  statuses: readonly CommitStatusJson[],
  checkRuns: readonly CheckRunJson[] = [],
  preferCompletedOverQueued = false,
): NonNullable<PullEntity["statusChecks"]> => {
  const resolvedQueued: string[] = []
  const latest = new Map<string, CommitStatusJson>()
  const byContext = new Map<string, CommitStatusJson[]>()
  for (const status of statuses) {
    const group = byContext.get(status.context) ?? []
    group.push(status)
    byContext.set(status.context, group)
  }
  for (const [context, group] of byContext) {
    const ordered = group.toSorted((a, b) =>
      Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id)
    const newest = ordered[ordered.length - 1]
    if (!newest) continue
    let selected = newest
    let skippedQueued = false
    if (preferCompletedOverQueued && selected.state === "pending") {
      let i = ordered.length - 1
      while (i >= 0) {
        const candidate = ordered[i]
        if (!candidate || candidate.state !== "pending") break
        skippedQueued = true
        i--
      }
      const predecessor = ordered[i]
      if (predecessor) selected = predecessor
    }
    latest.set(context, selected)
    if (skippedQueued && selected.state === "success") resolvedQueued.push(`status-context:${context}`)
  }
  const latestChecks = new Map<string, CheckRunJson>()
  const byKey = new Map<string, CheckRunJson[]>()
  for (const check of checkRuns) {
    const key = `${check.app?.id ?? "unknown"}:${check.name}`
    const group = byKey.get(key) ?? []
    group.push(check)
    byKey.set(key, group)
  }
  for (const [key, group] of byKey) {
    const ordered = group.toSorted((a, b) => a.id - b.id)
    const newest = ordered[ordered.length - 1]
    if (!newest) continue
    let selected = newest
    let skippedQueued = false
    if (preferCompletedOverQueued && selected.status === "queued") {
      let i = ordered.length - 1
      while (i >= 0) {
        const candidate = ordered[i]
        if (!candidate || candidate.status !== "queued") break
        skippedQueued = true
        i--
      }
      const predecessor = ordered[i]
      if (predecessor) selected = predecessor
    }
    latestChecks.set(key, selected)
    if (skippedQueued && selected.status === "completed" &&
      ["success", "neutral", "skipped"].includes(selected.conclusion ?? ""))
      resolvedQueued.push(`check-run:${key}`)
  }
  const snapshot: NonNullable<PullEntity["statusChecks"]> = {
    headSha,
    state: "available",
    contexts: [
      ...[...latest.values()].map((status) => ({ name: `status-context:${status.context}`, status: statusContextStatus(status.state) })),
      ...[...latestChecks.entries()].map(([key, check]) => ({ name: `check-run:${key}`, status: checkRunStatus(check) })),
    ],
  }
  if (resolvedQueued.length === 0) return snapshot
  console.warn("[muninn] superseded queued checks with completed results", { headSha, contexts: resolvedQueued })
  return { ...snapshot, resolvedQueued }
}

export const unavailableStatusChecks = (headSha: string): NonNullable<PullEntity["statusChecks"]> => ({
  headSha,
  state: "unavailable",
  contexts: [],
})

export const combineStatusCheckResults = (
  headSha: string,
  statuses: readonly CommitStatusJson[] | undefined,
  checkRuns: readonly CheckRunJson[] | undefined,
  preferCompletedOverQueued = false,
): NonNullable<PullEntity["statusChecks"]> =>
  statuses && checkRuns
    ? statusCheckSnapshot(headSha, statuses, checkRuns, preferCompletedOverQueued)
    : unavailableStatusChecks(headSha)

/** Whether this PR state can be merged and therefore needs current checks. */
export const shouldLoadStatusChecks = (pull: Pick<PullEntity, "state">): boolean => pull.state === "open"

/** Keep detail-endpoint evidence when branch discovery also found this PR. */
export const branchPullSnapshot = (
  listed: PullEntity,
  detailed: PullEntity | undefined,
  fallbackChecks: PullEntity["statusChecks"],
): PullEntity => detailed ?? (!fallbackChecks ? listed : {
  ...listed,
  // A branch-list row carries no review history. Without this marker a green
  // checks snapshot alone could authorize an armed merge with changes
  // requested by a reviewer we never loaded.
  reviewsIncomplete: true,
  statusChecks: fallbackChecks,
})

/** Opaque, auth-scoped status cache identity. Never stores or logs the raw token. */
export const statusCheckCacheKey = (repo: RepoRef, headSha: string, token: string | undefined): string => {
  const credential = token ? createHash("sha256").update(token).digest("hex") : "anonymous"
  return JSON.stringify([repo.host, repo.owner, repo.repo, headSha, credential])
}

/** Status identity for one immutable head. The queued-supersession preference
 * changes only how the raw results are combined, never which results are
 * fetched, so it is deliberately absent from the key. */
export const statusSnapshotCacheKey = statusCheckCacheKey
