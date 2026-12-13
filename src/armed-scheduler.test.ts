import { describe, expect, test } from "bun:test"
import { pollOutcomeAttributable, submitOutcomeAttributable } from "./armed-scheduler"
import type { MergeResult } from "./providers/types"

describe("pollOutcomeAttributable", () => {
  test("only a completed merge attributes; queue admission and alreadyHandled do not", () => {
    expect(pollOutcomeAttributable({ merged: true })).toBe(true)
    expect(pollOutcomeAttributable({ merged: false, enqueued: true, attempted: true })).toBe(false)
    expect(pollOutcomeAttributable({ merged: false, alreadyHandled: true })).toBe(false)
    expect(pollOutcomeAttributable({ merged: false, pending: true, uuid: "u" })).toBe(false)
    expect(pollOutcomeAttributable({ merged: false })).toBe(false)
  })
})

describe("submitOutcomeAttributable", () => {
  const merged: MergeResult = { merged: true, attemptId: "attempt-1" }
  test("a completed merge attributes only to its own dispatch attempt", () => {
    expect(submitOutcomeAttributable(merged, "attempt-1")).toBe(true)
    expect(submitOutcomeAttributable(merged, "attempt-2")).toBe(false)
    expect(submitOutcomeAttributable({ merged: true }, "attempt-1")).toBe(false)
  })
  test("enqueued and alreadyHandled never attribute, even with our attempt id", () => {
    expect(submitOutcomeAttributable({ merged: false, enqueued: true, attemptId: "attempt-1" }, "attempt-1")).toBe(false)
    expect(submitOutcomeAttributable({ merged: false, alreadyHandled: true, attemptId: "attempt-1" }, "attempt-1")).toBe(false)
  })
})
