import { repoKey } from "../model"
import type { PullEntity, RepoRef } from "../model"
import { latestCleanupOutcome } from "../local-cleanup"

interface AuditEntry {
  at: number
  repo: RepoRef
  number: number
  kind: "merged" | "branch-deleted" | "branch-delete-failed" | "cleanup-failed" | "merge-failed" | "merge-enqueued"
  method?: "merge" | "squash" | "rebase"
  via: "manual" | "when-ready"
  detail?: string
}

/**
 * Row clock time, truncated to the minute and formatted manually: locale
 * options are not honored everywhere (rows showed seconds). Dates are
 * local wall time.
 */
export const time = (epoch: number): string => {
  const quantized = Math.floor(epoch / 60_000) * 60_000
  const date = new Date(quantized)
  const pad = (value: number): string => String(value).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * What Muninn actually did to one PR — merge, branch deletion, failures —
 * straight from the activity ledger. Hover-only on that PR's merge icon, so
 * merged chains stay compact. A merged PR with no ledger entry was merged on
 * the forge, not by Muninn.
 */
export const auditTitle = (entries: readonly AuditEntry[], pull: PullEntity): string | undefined => {
  const match = (kind: AuditEntry["kind"]) =>
    entries.find(
      (entry) => entry.kind === kind && entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo),
    )
  // Latest cleanup outcome wins: a retry or manual cleanup that eventually
  // deletes the branch supersedes an older block, and a newer block
  // supersedes an older deletion failure.
  const cleanup = latestCleanupOutcome(entries, pull.repo, pull.number)
  const cleanupSuffix = !cleanup
    ? ""
    : cleanup.kind === "branch-deleted"
      ? " · branch deleted"
      : cleanup.detail
        ? ` · local cleanup failed (${time(cleanup.at)}) — ${cleanup.detail}`
        : cleanup.kind === "branch-delete-failed"
          ? " · branch deletion failed"
          : ` · local cleanup failed (${time(cleanup.at)})`
  const merged = match("merged")
  if (merged)
    return `${merged.method ?? "squash"} merged by Muninn (${time(merged.at)})${merged.via === "when-ready" ? " · when ready" : ""}${cleanupSuffix}`
  // Pre-merge states only: once the PR is merged, an older enqueue/failure
  // must not hide the cleanup outcome below.
  if (pull.state !== "merged") {
    // A queue handoff is not terminal: a newer failure (e.g. the queue later
    // ejected the PR and a retry failed) outranks an older enqueue.
    const enqueued = match("merge-enqueued")
    const failed = match("merge-failed")
    if (failed && (!enqueued || failed.at >= enqueued.at))
      return `merge failed (${time(failed.at)})${failed.detail ? ` — ${failed.detail}` : ""}`
    if (enqueued) return `added to the merge queue by Muninn (${time(enqueued.at)})${enqueued.via === "when-ready" ? " · when ready" : ""}`
    return undefined
  }
  return `merged on the forge — not by Muninn${cleanupSuffix}`
}
