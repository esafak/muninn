import { describe, expect, test } from "bun:test"
import type { ArmRecord } from "./armed-store"
import { canCommitArm, mergeRunSet, needsRequirementRepair, nextPolicyRecord, nextRequired, policyEqual } from "./armed-store"

const repo = { host: "github.com", owner: "sst", repo: "opencode" }
const arm = (over: Partial<ArmRecord> = {}): ArmRecord => ({
  armID: "arm-1",
  repo,
  number: 4821,
  method: "squash",
  requiredRev: 2,
  ...over,
})

describe("mergeRunSet", () => {
  test("same-head requirements only grow and report no change when identical", () => {
    const previous = { headSha: "abc", runIds: [1, 2], rev: 2 }
    expect(mergeRunSet(previous, "abc", [2, 3])).toEqual({ runIds: [1, 2, 3], unchanged: false })
    expect(mergeRunSet(previous, "abc", [2, 1])).toEqual({ runIds: [1, 2], unchanged: true })
  })

  test("a head change resets the set to the supplied runs", () => {
    const previous = { headSha: "old", runIds: [1, 2], rev: 2 }
    expect(mergeRunSet(previous, "new", [3])).toEqual({ runIds: [3], unchanged: false })
    expect(mergeRunSet(undefined, "new", [])).toEqual({ runIds: [], unchanged: false })
  })

  test("non-integer run ids are ignored", () => {
    expect(mergeRunSet(undefined, "abc", [1, 1.5, Number.NaN]).runIds).toEqual([1])
  })
})

describe("nextRequired", () => {
  const previous = { headSha: "abc", runIds: [1, 2], rev: 4 }
  test("grow mode keeps the old revision and skips an unchanged write", () => {
    expect(nextRequired(previous, "abc", [2, 1], "grow-idempotent"))
      .toEqual({ headSha: "abc", runIds: [1, 2], rev: 4, write: false })
  })
  test("grow mode advances on a new run or head", () => {
    expect(nextRequired(previous, "abc", [3], "grow-idempotent"))
      .toEqual({ headSha: "abc", runIds: [1, 2, 3], rev: 5, write: true })
    expect(nextRequired(previous, "new", [], "grow-idempotent"))
      .toEqual({ headSha: "new", runIds: [], rev: 5, write: true })
  })
  test("authoritative mode always advances, even for identical input", () => {
    expect(nextRequired(previous, "abc", [1, 2], "authoritative"))
      .toEqual({ headSha: "abc", runIds: [1, 2], rev: 5, write: true })
  })
})

describe("nextPolicyRecord", () => {
  const desired = { waitForAllStatusChecks: true, requireApproval: true, requireResolvedThreads: false, mergeMethod: "squash" as const }
  test("a missing record is written with revision one, even with default values", () => {
    expect(nextPolicyRecord(undefined, desired)).toEqual({ write: true, policy: { ...desired, rev: 1 } })
    expect(nextPolicyRecord({ stored: false, policy: { ...desired, rev: 0 } }, desired))
      .toEqual({ write: true, policy: { ...desired, rev: 1 } })
  })
  test("stored identical settings are a no-op with the existing revision", () => {
    expect(nextPolicyRecord({ stored: true, policy: { ...desired, rev: 7 } }, desired))
      .toEqual({ write: false, policy: { ...desired, rev: 7 } })
  })
  test("changed settings advance the revision", () => {
    expect(nextPolicyRecord({ stored: true, policy: { ...desired, requireApproval: false, rev: 7 } }, desired))
      .toEqual({ write: true, policy: { ...desired, rev: 8 } })
  })
})

describe("canCommitArm", () => {
  test("only the current consent can be committed", () => {
    expect(canCommitArm("arm-1", "arm-1")).toBe(true)
    expect(canCommitArm("arm-2", "arm-1")).toBe(false)
    expect(canCommitArm(undefined, "arm-1")).toBe(false)
    expect(canCommitArm("", "")).toBe(false)
  })
})

describe("needsRequirementRepair", () => {
  test("a split revision or missing head is repaired", () => {
    expect(needsRequirementRepair(arm(), undefined)).toBe(true)
    expect(needsRequirementRepair(arm(), { headSha: "abc", runIds: [], rev: 1 })).toBe(true)
    expect(needsRequirementRepair(arm(), { headSha: "", runIds: [], rev: 2 })).toBe(true)
    expect(needsRequirementRepair(arm(), { headSha: "abc", runIds: [], rev: 2 })).toBe(false)
  })
})

describe("policyEqual", () => {
  test("identical settings are a no-op, any stricter field differs", () => {
    const base = { waitForAllStatusChecks: true, requireApproval: false, requireResolvedThreads: false, mergeMethod: "squash" as const }
    expect(policyEqual(base, { ...base })).toBe(true)
    expect(policyEqual(base, { ...base, requireApproval: true })).toBe(false)
    expect(policyEqual(base, { ...base, requireResolvedThreads: true })).toBe(false)
    expect(policyEqual(base, { ...base, mergeMethod: "merge" })).toBe(false)
  })
})
