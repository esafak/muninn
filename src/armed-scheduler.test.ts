import { describe, expect, test } from "bun:test"
import { acquireSharedScheduler, armDispatchAttemptId, fullCheckBackoffMs } from "./armed-scheduler"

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

describe("fullCheckBackoffMs", () => {
  const cases: [number, number][] = [
    [0, 30_000],
    [1, 30_000],
    [2, 60_000],
    [3, 120_000],
    [4, 240_000],
    [5, 300_000],
    [9, 300_000],
  ]
  for (const [strikes, expected] of cases)
    test(`${strikes} strikes -> ${expected}ms`, () => {
      expect(fullCheckBackoffMs(strikes)).toBe(expected)
    })
})

describe("acquireSharedScheduler", () => {
  const fake = () => {
    const calls = { created: 0, started: 0, stopped: 0 }
    const create = () => {
      calls.created++
      return {
        start: () => { calls.started++ },
        stop: () => { calls.stopped++ },
        tick: async (): Promise<void> => {},
      }
    }
    return { calls, create }
  }

  test("concurrent instances share one started scheduler until the last release", () => {
    const { calls, create } = fake()
    const first = acquireSharedScheduler(create)
    const second = acquireSharedScheduler(create)
    expect(calls).toEqual({ created: 1, started: 1, stopped: 0 })
    first.stop()
    expect(calls.stopped).toBe(0)
    second.stop()
    expect(calls.stopped).toBe(1)
    // After the last release the slot is clear: a fresh acquire recreates.
    const third = acquireSharedScheduler(create)
    expect(calls).toEqual({ created: 2, started: 2, stopped: 1 })
    third.stop()
  })

  test("double release of one handle does not stop a still-held scheduler", () => {
    const { calls, create } = fake()
    const first = acquireSharedScheduler(create)
    const second = acquireSharedScheduler(create)
    first.stop()
    first.stop()
    expect(calls.stopped).toBe(0)
    second.stop()
    expect(calls.stopped).toBe(1)
  })
})
