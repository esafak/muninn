import { describe, expect, test } from "bun:test"
import { armDispatchAttemptId, pollOutcomeAttributable, submitOutcomeAttributable } from "./armed-scheduler"
import type { MergeResult } from "./providers/types"

describe("armDispatchAttemptId", () => {
  test("stable across resumed ticks for the same arm and head", () => {
    expect(armDispatchAttemptId("arm-1", "head-a")).toBe(armDispatchAttemptId("arm-1", "head-a"))
  })
  test("differs for a different head, a different arm, and manual (random UUID) attempts", () => {
    const mine = armDispatchAttemptId("arm-1", "head-a")
    expect(armDispatchAttemptId("arm-1", "head-b")).not.toBe(mine)
    expect(armDispatchAttemptId("arm-2", "head-a")).not.toBe(mine)
    // A manual attempt's random UUID can never collide with the arm identity.
    expect(submitOutcomeAttributable({ merged: true, attemptId: "9b3d9f40-0000-4000-8000-000000000001" }, mine)).toBe(false)
    expect(submitOutcomeAttributable({ merged: true, attemptId: mine }, mine)).toBe(true)
  })
})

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
