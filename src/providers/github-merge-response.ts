/** Pure async-merge response shapes: decoding the submit/poll endpoints and stack scope. No transport, no cache, no auth. */

/** Normalized async-merge result shared by the submit (`PUT .../merge-async`)
 * and poll (`GET .../merge-async/{uuid}`) endpoints. `pending` carries the
 * request UUID to poll, plus the head SHA the request was submitted for when
 * GitHub reports it. `enqueued` is terminal for the request but NOT a merge:
 * the merge queue owns the outcome from there. */
export type AsyncMergeStatus =
  | { status: "pending"; uuid: string; message?: string; expectedHeadSha?: string }
  | { status: "merged"; message?: string }
  | { status: "enqueued"; message: string }
  | { status: "failed"; message: string }
  | { status: "invalid"; message: string }

const ASYNC_MERGE_INVALID = "GitHub returned an invalid async merge response"

export const asyncMergeResponse = (body: unknown): AsyncMergeStatus => {
  if (!body || typeof body !== "object") return { status: "invalid", message: ASYNC_MERGE_INVALID }
  const result = body as { status?: unknown; details?: unknown }
  const raw = result.details && typeof result.details === "object"
    ? result.details as { message?: unknown; uuid?: unknown; expected_head_sha?: unknown }
    : {}
  const message = typeof raw.message === "string" && raw.message ? raw.message : undefined
  switch (result.status) {
    case "pending": {
      const uuid = typeof raw.uuid === "string" && raw.uuid ? raw.uuid : undefined
      if (!uuid) return { status: "invalid", message: ASYNC_MERGE_INVALID }
      const expectedHeadSha = typeof raw.expected_head_sha === "string" && raw.expected_head_sha ? raw.expected_head_sha : undefined
      return {
        status: "pending",
        uuid,
        ...(message ? { message } : {}),
        ...(expectedHeadSha ? { expectedHeadSha } : {}),
      }
    }
    case "merged":
      return { status: "merged", ...(message ? { message } : {}) }
    case "enqueued":
      return { status: "enqueued", message: message ?? "GitHub added the pull request to the merge queue" }
    case "failed":
      return { status: "failed", message: message ?? "GitHub async merge failed" }
    default:
      return { status: "invalid", message: ASYNC_MERGE_INVALID }
  }
}

/** Bounded polling for an async merge: exponential backoff 1s→8s across
 * `ASYNC_MERGE_MAX_POLLS` waits (~110s total, at most 16 result reads). A
 * stack merge can take minutes; a still-pending request is then reported
 * in-flight instead of blocking forever, and the caller's next attempt
 * resumes the same request through the submit endpoint's 409. */
export const ASYNC_MERGE_MAX_POLLS = 16
const ASYNC_MERGE_POLL_BASE_MS = 1_000
const ASYNC_MERGE_POLL_MAX_MS = 8_000
export const asyncMergePollDelayMs = (attempt: number): number =>
  Math.min(ASYNC_MERGE_POLL_MAX_MS, ASYNC_MERGE_POLL_BASE_MS * 2 ** attempt)

/** Open PRs below `number` in its stack, bottom first, from a stacks-list
 * response. Entries are ordered bottom→top; anything at or above `number`,
 * closed, or merged is not included in an async merge of `number`.
 * `undefined` means the scope is unknown (undecodable or malformed
 * response) — callers must fail closed rather than treat it as empty. */
export const downstackFromStacks = (body: unknown, number: number): number[] | undefined => {
  if (!Array.isArray(body)) return undefined
  let found: number[] | undefined
  for (const stack of body) {
    if (!stack || typeof stack !== "object") return undefined
    const entries = (stack as { pull_requests?: unknown }).pull_requests
    if (!Array.isArray(entries)) return undefined
    const rows: { number: number; state: string; merged_at: string | null }[] = []
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") return undefined
      const row = entry as { number?: unknown; state?: unknown; merged_at?: unknown }
      if (typeof row.number !== "number" || typeof row.state !== "string") return undefined
      if (row.merged_at !== null && row.merged_at !== undefined && typeof row.merged_at !== "string") return undefined
      rows.push({ number: row.number, state: row.state, merged_at: typeof row.merged_at === "string" ? row.merged_at : null })
    }
    const index = rows.findIndex((row) => row.number === number)
    if (index >= 0 && !found)
      found = rows.slice(0, index).filter((row) => row.state === "open" && !row.merged_at).map((row) => row.number)
  }
  return found ?? []
}
