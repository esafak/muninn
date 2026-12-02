import { describe, expect, test } from "bun:test"
import { armCooldown, fetchGate, RateLimitError, unavailable } from "./github"

describe("fetchGate", () => {
  test("healthy parallel reads neither block nor acquire a probe slot", () => {
    const first = fetchGate("core", "healthy-token-a")
    const second = fetchGate("core", "healthy-token-a")
    expect(first.blocked).toBeUndefined()
    expect(second.blocked).toBeUndefined()
    expect(first.release).toBeUndefined()
    expect(second.release).toBeUndefined()
  })

  test("a different credential has an independent gate", () => {
    expect(fetchGate("core", "healthy-token-b").blocked).toBeUndefined()
    expect(fetchGate("graphql", "healthy-token-a").blocked).toBeUndefined()
  })

  test("a nested quota failure reports the recorded deadline, not a synthetic minute", () => {
    const now = Date.now()
    const error = new RateLimitError("core", Math.floor((now + 600_000) / 1_000), undefined, "deadline-token")
    const cooldown = armCooldown(error, now)
    expect(unavailable(error).retryAfter).toBe(cooldown.until)
    expect(cooldown.until - now).toBeGreaterThan(60_000)
  })
})
