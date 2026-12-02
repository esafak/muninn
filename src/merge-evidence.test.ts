import { describe, expect, test } from "bun:test"
import type { PullEntity, RunEntity, StatusCheckSnapshot } from "./model"
import { mergeEvidenceSufficient, mergeReadyEvidence } from "./model"

const repo = { host: "github.com", owner: "sst", repo: "opencode" }
const green: StatusCheckSnapshot = {
  headSha: "abc123",
  state: "available",
  contexts: [{ name: "ci", status: "succeeded" }],
}
const pull = (over: Partial<PullEntity> = {}): PullEntity => ({
  kind: "pr",
  provider: "github",
  repo,
  number: 4821,
  title: "feat: thing",
  state: "open",
  headBranch: "feat/thing",
  baseBranch: "main",
  closes: [],
  headSha: "abc123",
  url: "https://github.com/sst/opencode/pull/4821",
  updatedAt: 0,
  statusChecks: green,
  ...over,
})
const run = (status: RunEntity["status"], id = 906): RunEntity => ({
  kind: "run",
  provider: "github",
  repo,
  id,
  name: "ci",
  headBranch: "feat/thing",
  headSha: "abc123",
  status,
  checks: [],
  pullRequests: [4821],
  url: `https://github.com/sst/opencode/actions/runs/${id}`,
  updatedAt: 0,
})

describe("mergeReadyEvidence", () => {
  test("incomplete review history blocks even when explicit approval is off", () => {
    expect(mergeReadyEvidence(pull({ reviewsIncomplete: true }), [], true, false)).toBe(false)
    expect(mergeReadyEvidence(pull(), [], true, false)).toBe(true)
  })

  test("requested changes block regardless of the approval setting", () => {
    expect(mergeReadyEvidence(pull({ reviewState: "changes_requested" }), [], true, false)).toBe(false)
  })

  test("fresh green checks override a pending merge state without requiring all checks", () => {
    expect(mergeReadyEvidence(pull({ mergeState: "pending" }), [], false, false)).toBe(true)
  })

  test("stale checks never override a pending merge state", () => {
    expect(mergeReadyEvidence(pull({ mergeState: "pending", statusChecks: { ...green, headSha: "old" } }), [], false, false)).toBe(false)
  })

  test("fresh green checks clear a still-running required run", () => {
    expect(mergeReadyEvidence(pull(), [run("running")], false, false)).toBe(true)
  })

  test("a missing required run leaves no merge evidence", () => {
    expect(mergeReadyEvidence(pull({ statusChecks: undefined, mergeState: null }), [], true, false)).toBe(false)
  })

  test("a missing required run blocks even with otherwise green evidence", () => {
    const ready = mergeReadyEvidence(pull(), [run("succeeded")], false, false)
    expect(ready).toBe(true)
    expect(mergeEvidenceSufficient([906], ready)).toBe(false)
    expect(mergeEvidenceSufficient([], ready)).toBe(true)
  })

  test("unknown thread state fails closed when the gate requires resolution", () => {
    expect(mergeReadyEvidence(pull(), [], true, false, true)).toBe(false)
    expect(mergeReadyEvidence(pull({ unresolvedThreads: 0 }), [], true, false, true)).toBe(true)
  })
})
