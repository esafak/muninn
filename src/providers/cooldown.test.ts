import { describe, expect, test } from "bun:test"
import { acquireFetch, armCooldown, createTokenBucket, rateLimitedError, RateLimitError, takeTokens, unavailable } from "./github"
import { credentialAlias, createTelemetry, setTelemetry } from "../telemetry"

const NOW = 1_700_000_000_000

describe("takeTokens", () => {
  test("serves burst capacity immediately, then schedules by refill", () => {
    // 60,000/min = exactly 1 token/ms: integer arithmetic, no float edges.
    const bucket = createTokenBucket(16, 0)
    expect(takeTokens(bucket, 16, 16, 60_000, 0)).toBe(0)
    expect(bucket.tokens).toBe(0)
    expect(takeTokens(bucket, 1, 16, 60_000, 0)).toBe(1)
    expect(bucket.tokens).toBe(-1)
    // 1000ms later: 1000 tokens refilled, capped at capacity.
    expect(takeTokens(bucket, 1, 16, 60_000, 1000)).toBe(0)
    expect(bucket.tokens).toBe(15)
  })

  test("caps refill at capacity after a long idle gap", () => {
    const bucket = createTokenBucket(8, 0)
    expect(takeTokens(bucket, 8, 8, 60_000, 0)).toBe(0)
    expect(takeTokens(bucket, 8, 8, 60_000, 60_000)).toBe(0)
    expect(bucket.tokens).toBe(0)
  })
})

describe("armCooldown", () => {
  test("secondary without Retry-After backs off exponentially from 60s, never the primary reset", () => {
    const credential = "secondary-backoff-token"
    const resetFar = Math.floor((NOW + 3_600_000) / 1_000)
    const make = (): RateLimitError => new RateLimitError("core", resetFar, undefined, credential, "secondary")
    expect(armCooldown(make(), NOW, () => 0).until - NOW).toBe(60_000)
    // Each step starts after the previous deadline: a new incident, bumped once.
    expect(armCooldown(make(), NOW + 61_000, () => 0).until - (NOW + 61_000)).toBe(120_000)
    // Jitter is upward only: rand 0.5 -> +12.5% on the 240s step.
    expect(armCooldown(make(), NOW + 182_000, () => 0.5).until - (NOW + 182_000)).toBe(270_000)
  })

  test("siblings inside an active window keep the streak and never shorten the deadline", () => {
    const credential = "sibling-incident-token"
    const first = new RateLimitError("core", undefined, undefined, credential, "secondary")
    const firstCooldown = armCooldown(first, NOW, () => 0)
    expect(firstCooldown.until - NOW).toBe(60_000)
    expect(first.deadline).toBe(firstCooldown.until)
    // Distinct sibling, no header: same incident, same absolute deadline.
    const sibling = new RateLimitError("core", undefined, undefined, credential, "secondary")
    expect(armCooldown(sibling, NOW + 50_000, () => 0).until).toBe(firstCooldown.until)
    expect(sibling.deadline).toBe(firstCooldown.until)
    // A shorter Retry-After cannot shorten the live cooldown.
    const short = new RateLimitError("core", undefined, 1, credential, "secondary")
    expect(armCooldown(short, NOW + 10_000, () => 0).until).toBe(firstCooldown.until)
    // A longer Retry-After extends it.
    const long = new RateLimitError("core", undefined, 300, credential, "secondary")
    const extended = armCooldown(long, NOW + 10_000, () => 0)
    expect(extended.until).toBe(NOW + 310_000)
    // The next incident after the extended deadline bumps exactly once.
    const next = new RateLimitError("core", undefined, undefined, credential, "secondary")
    expect(armCooldown(next, extended.until + 1, () => 0).until - (extended.until + 1)).toBe(120_000)
  })

  test("a headerless secondary during a primary window waits the later of both deadlines", () => {
    // Primary expiring in 2s: the secondary still waits its full 60s backoff.
    const shortCredential = "mixed-mode-short-token"
    armCooldown(new RateLimitError("core", Math.floor((NOW + 2_000) / 1_000), undefined, shortCredential, "primary"), NOW, () => 0)
    const secondary = new RateLimitError("core", undefined, undefined, shortCredential, "secondary")
    const shortened = armCooldown(secondary, NOW + 1_000, () => 0)
    expect(shortened.until).toBe(NOW + 61_000)
    expect(shortened.reason).toBe("secondary")
    expect(secondary.deadline).toBe(NOW + 61_000)
    // Primary far in the future: the secondary never moves admission earlier.
    const longCredential = "mixed-mode-long-token"
    const primary = armCooldown(new RateLimitError("core", Math.floor((NOW + 600_000) / 1_000), undefined, longCredential, "primary"), NOW, () => 0)
    const late = armCooldown(new RateLimitError("core", undefined, undefined, longCredential, "secondary"), NOW + 1_000, () => 0)
    expect(late.until).toBe(primary.until)
    expect(late.reason).toBe("primary")
    // Reverse: a nearer primary reset during an active secondary window never
    // shortens it — and the primary arm breaks the secondary streak even
    // though the window stays secondary-labelled, so the next secondary
    // incident restarts at 60s rather than continuing the streak.
    const reverseCredential = "mixed-mode-reverse-token"
    const active = armCooldown(new RateLimitError("core", undefined, undefined, reverseCredential, "secondary"), NOW, () => 0)
    const earlier = armCooldown(new RateLimitError("core", Math.floor((NOW + 10_000) / 1_000), undefined, reverseCredential, "primary"), NOW + 1_000, () => 0)
    expect(earlier.until).toBe(active.until)
    expect(earlier.reason).toBe("secondary")
    const restarted = armCooldown(new RateLimitError("core", undefined, undefined, reverseCredential, "secondary"), active.until + 1, () => 0)
    expect(restarted.until - (active.until + 1)).toBe(60_000)
  })

  test("secondary Retry-After wins over the backoff", () => {
    const error = new RateLimitError("core", undefined, 42, "secondary-retry-token", "secondary")
    expect(armCooldown(error, NOW, () => 0).until - NOW).toBe(42_000)
  })

  test("an armed error carries its deadline past probe-claim deletion of the map record", async () => {
    const resource = "core-deadline"
    const error = new RateLimitError(resource, undefined, undefined, "anonymous", "secondary")
    const cooldown = armCooldown(error, Date.now() - 120_000, () => 0)
    expect(error.deadline).toBe(cooldown.until)
    // The probe claim deletes the map entry; reporting an operation that
    // still holds the error reads the carried deadline, not a fresh minute.
    const owner = await acquireFetch(resource, undefined, { kind: "graphql", points: 1 })
    expect(unavailable(error).retryAfter).toBe(cooldown.until)
    owner.release(false)
  })

  test("primary uses the quota reset, and a nested failure reports the recorded deadline", () => {
    const error = new RateLimitError("core", Math.floor((NOW + 600_000) / 1_000), undefined, "deadline-token")
    const cooldown = armCooldown(error, NOW)
    expect(cooldown.until - NOW).toBe(600_000)
    expect(unavailable(error).retryAfter).toBe(cooldown.until)
  })
})

describe("rateLimitedError", () => {
  const cases: { name: string; status: number; remaining: number | undefined; retryAfter: number | undefined; message: string | undefined; reason: "primary" | "secondary" | undefined }[] = [
    { name: "remaining 0 with a plain quota message is primary", status: 403, remaining: 0, retryAfter: undefined, message: "API rate limit exceeded for user ID 1", reason: "primary" },
    { name: "Retry-After is secondary even with quota remaining", status: 403, remaining: 4000, retryAfter: 60, message: undefined, reason: "secondary" },
    { name: "scraping wording is secondary even with forced remaining 0", status: 403, remaining: 0, retryAfter: undefined, message: "API rate limit exceeded for user ID 3928300. If you reach out to GitHub Support, please include the request ID and review our terms on scraping GitHub", reason: "secondary" },
    { name: "429 is secondary", status: 429, remaining: undefined, retryAfter: undefined, message: undefined, reason: "secondary" },
    { name: "ordinary 403 with quota remaining is not limited", status: 403, remaining: 4000, retryAfter: undefined, message: "Forbidden", reason: undefined },
    { name: "500 is never limited", status: 500, remaining: 0, retryAfter: undefined, message: "boom", reason: undefined },
  ]
  for (const entry of cases)
    test(entry.name, () => {
      const error = rateLimitedError("core", entry.status, entry.remaining, undefined, entry.retryAfter, entry.message, "cred")
      if (entry.reason === undefined) expect(error).toBeUndefined()
      else expect(error?.reason).toBe(entry.reason)
    })
})

describe("acquireFetch", () => {
  const armExpired = (resource: string): void => {
    // Credential "anonymous" matches acquireFetch with no telemetry installed.
    armCooldown(new RateLimitError(resource, undefined, undefined, "anonymous", "secondary"), Date.now() - 120_000, () => 0)
  }

  test("healthy parallel reads acquire slots and release independently", async () => {
    const first = await acquireFetch("core-healthy", undefined, { kind: "rest", points: 1 })
    const second = await acquireFetch("core-healthy", undefined, { kind: "rest", points: 1 })
    expect(first.inFlight).toBe(1)
    expect(second.inFlight).toBe(2)
    first.release(false)
    second.release(false)
    const third = await acquireFetch("graphql-healthy", undefined, { kind: "graphql", points: 1 })
    expect(third.inFlight).toBe(1)
    third.release(false)
  })

  test("a follower waits for the probe outcome instead of failing synthetically", async () => {
    armExpired("core-probe-wait")
    const owner = await acquireFetch("core-probe-wait", undefined, { kind: "rest", points: 1 })
    let settled = false
    const follower = acquireFetch("core-probe-wait", undefined, { kind: "rest", points: 1 }).then((gate) => { settled = true; return gate })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    owner.release(false)
    const gate = await follower
    expect(settled).toBe(true)
    gate.release(false)
  })

  test("a follower of a limited probe fails with the freshly armed cooldown", async () => {
    armExpired("core-probe-limited")
    const owner = await acquireFetch("core-probe-limited", undefined, { kind: "rest", points: 1 })
    const follower = acquireFetch("core-probe-limited", undefined, { kind: "rest", points: 1 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const armNow = Date.now()
    const armed = armCooldown(new RateLimitError("core-probe-limited", undefined, undefined, "anonymous", "secondary"), armNow, () => 0)
    // The failed probe is the second consecutive incident: 120s, not 60s.
    expect(armed.until - armNow).toBe(120_000)
    owner.release(true)
    const settled = await follower.then(() => null, (error: unknown) => error)
    expect(settled).toBeInstanceOf(RateLimitError)
    expect((settled as RateLimitError).reason).toBe("secondary")
    expect((settled as RateLimitError).deadline).toBe(armed.until)
  })

  test("an active cooldown blocks acquire with the recorded reason", async () => {
    armCooldown(new RateLimitError("core-blocked", undefined, 30, "anonymous", "secondary"))
    const settled = await acquireFetch("core-blocked", undefined, { kind: "rest", points: 1 }).then(() => null, (error: unknown) => error)
    expect(settled).toBeInstanceOf(RateLimitError)
    expect((settled as RateLimitError).reason).toBe("secondary")
  })

  test("a gate rejection reports its deadline after a probe claims the record, past an expired handoff marker", async () => {
    const resource = "core-blocked-deadline"
    const cooldown = armCooldown(new RateLimitError(resource, undefined, 1, "anonymous", "secondary"))
    const blocked = await acquireFetch(resource, undefined, { kind: "graphql", points: 1 }).then(() => null, (error: unknown) => error)
    expect(blocked).toBeInstanceOf(RateLimitError)
    expect((blocked as RateLimitError).deadline).toBe(cooldown.until)
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    const owner = await acquireFetch(resource, undefined, { kind: "graphql", points: 1 })
    expect(unavailable(blocked as RateLimitError).retryAfter).toBe(cooldown.until)
    owner.release(false, true)
    expect(unavailable(blocked as RateLimitError).retryAfter).toBe(cooldown.until)
  })

  test("an abandoned probe hands off to a follower without clearing the streak", async () => {
    armExpired("core-abandoned")
    const owner = await acquireFetch("core-abandoned", undefined, { kind: "rest", points: 1 })
    let settled = false
    const follower = acquireFetch("core-abandoned", undefined, { kind: "rest", points: 1 }).then((gate) => { settled = true; return gate })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    owner.release(false, true)
    const gate = await follower
    expect(settled).toBe(true)
    gate.release(false, true)
    const now = Date.now()
    const error = new RateLimitError("core-abandoned", undefined, undefined, "anonymous", "secondary")
    expect(armCooldown(error, now, () => 0).until - now).toBe(120_000)
  })

  test("a caller queued before expiry does not dispatch alongside the probe", async () => {
    const telemetry = createTelemetry(7, 0)
    setTelemetry(telemetry)
    try {
      const token = "race-token"
      const credential = credentialAlias(telemetry, token)
      const resource = "core-race"
      const held = await Promise.all(Array.from({ length: 8 }, () => acquireFetch(resource, token, { kind: "rest", points: 1 })))
      let aSettled = false
      const aPromise = acquireFetch(resource, token, { kind: "rest", points: 1 }).then((gate) => { aSettled = true; return gate })
      // A passed admission (no cooldown yet) and is queued for a slot. Now an
      // already-expired cooldown lands, and B arrives and claims the probe.
      armCooldown(new RateLimitError(resource, undefined, undefined, credential, "secondary"), Date.now() - 120_000, () => 0)
      const bPromise = acquireFetch(resource, token, { kind: "rest", points: 1 })
      held[0]!.release(false)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const bGate = await bPromise
      expect(aSettled).toBe(false)
      bGate.release(false)
      const aGate = await aPromise
      expect(aSettled).toBe(true)
      aGate.release(false)
      for (const gate of held.slice(1)) gate.release(false)
    } finally {
      setTelemetry(undefined)
    }
  })
})
