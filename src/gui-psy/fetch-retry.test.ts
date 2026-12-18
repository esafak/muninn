import { describe, expect, test } from "bun:test"
import { fetchBlocked, initialFetchRetryState, recordFetchFailure, type FetchRetryState } from "./fetch-retry"

const fail = (state: FetchRetryState, sessionID: string, version: number): { state: FetchRetryState; schedule: boolean } =>
  recordFetchFailure(state, sessionID, version)

describe("recordFetchFailure budget", () => {
  test("initial attempt + 5 retries schedule; the 6th failure exhausts", () => {
    let state = initialFetchRetryState()
    const schedules: boolean[] = []
    for (let attempt = 0; attempt < 7; attempt++) {
      const result = fail(state, "s1", 10)
      state = result.state
      schedules.push(result.schedule)
    }
    expect(schedules).toEqual([true, true, true, true, true, false, false])
    expect(state.count).toBe(7)
  })

  test("a newer version starts a fresh budget", () => {
    let state = initialFetchRetryState()
    for (let i = 0; i < 6; i++) state = fail(state, "s1", 10).state
    expect(state.count).toBeGreaterThan(5)
    const result = fail(state, "s1", 11)
    expect(result.schedule).toBe(true)
    expect(result.state.count).toBe(1)
  })

  test("a different session starts a fresh budget", () => {
    let state = initialFetchRetryState()
    for (let i = 0; i < 6; i++) state = fail(state, "s1", 10).state
    const result = fail(state, "s2", 10)
    expect(result.schedule).toBe(true)
    expect(result.state.count).toBe(1)
  })
})

describe("fetchBlocked gate", () => {
  const exhausted = (): FetchRetryState => {
    let state = initialFetchRetryState()
    for (let i = 0; i < 6; i++) state = fail(state, "s1", 10).state
    return state
  }

  test("same failed version blocked while retry pending or exhausted", () => {
    expect(fetchBlocked(exhausted(), "s1", 10, false)).toBe(true)
    expect(fetchBlocked(exhausted(), "s1", 10, true)).toBe(true)
    const mid = fail(initialFetchRetryState(), "s1", 10).state
    expect(fetchBlocked(mid, "s1", 10, true)).toBe(true)
    expect(fetchBlocked(mid, "s1", 10, false)).toBe(false)
  })

  test("newer version or other session is never blocked", () => {
    const state = exhausted()
    expect(fetchBlocked(state, "s1", 11, false)).toBe(false)
    expect(fetchBlocked(state, "s2", 10, false)).toBe(false)
  })

  test("unknown version (-1) is its own same-session bucket", () => {
    let state = fail(initialFetchRetryState(), "s1", -1).state
    expect(fetchBlocked(state, "s1", -1, true)).toBe(true)
    expect(fetchBlocked(state, "s1", -1, false)).toBe(false)
    for (let i = 0; i < 5; i++) state = fail(state, "s1", -1).state
    expect(state.count).toBe(6)
    expect(fetchBlocked(state, "s1", -1, false)).toBe(true)
    expect(fetchBlocked(state, "s1", 10, false)).toBe(false)
    expect(fetchBlocked(state, "s2", -1, false)).toBe(false)
  })

  test("initial state blocks nothing", () => {
    expect(fetchBlocked(initialFetchRetryState(), "s1", 10, false)).toBe(false)
    expect(fetchBlocked(initialFetchRetryState(), "s1", 10, true)).toBe(false)
  })
})
