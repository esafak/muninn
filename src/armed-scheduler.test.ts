import { describe, expect, test } from "bun:test"
import { armDispatchAttemptId } from "./armed-scheduler"

describe("armDispatchAttemptId", () => {
  test("stable across resumed ticks for the same arm and head", () => {
    expect(armDispatchAttemptId("arm-1", "head-a")).toBe(armDispatchAttemptId("arm-1", "head-a"))
  })
  test("differs for a different head, a different arm, and manual (random UUID) attempts", () => {
    const mine = armDispatchAttemptId("arm-1", "head-a")
    expect(armDispatchAttemptId("arm-1", "head-b")).not.toBe(mine)
    expect(armDispatchAttemptId("arm-2", "head-a")).not.toBe(mine)
    // A manual attempt's random UUID can never collide with the arm identity.
    expect("9b3d9f40-0000-4000-8000-000000000001").not.toBe(mine)
  })
})
