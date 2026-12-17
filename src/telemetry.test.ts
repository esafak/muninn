import { describe, expect, test } from "bun:test"
import {
  aggregateBuckets,
  createTelemetry,
  normalizeRoute,
  record,
  telemetrySnapshot,
  withQuotaCollector,
  collectedQuota,
  signalQuota,
  withTelemetry,
  type QuotaSignal,
  type TelemetryEvent,
} from "./telemetry"

const NOW = Date.now()
const event = (over: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
  kind: "fetch",
  at: NOW,
  provider: "github",
  resource: "core",
  method: "GET",
  route: "/repos/:owner/:repo/pulls/:n",
  outcome: "ok",
  ...over,
})

describe("normalizeRoute", () => {
  test("replaces identities and drops query values", () => {
    expect(normalizeRoute("/repos/acme/widget/pulls/4821/reviews?per_page=100&page=2", "github"))
      .toBe("/repos/:id/:id/pulls/:n/reviews")
  })
  test("names the GraphQL surface without exposing a query", () => {
    expect(normalizeRoute("/graphql", "github")).toBe("graphql")
    expect(normalizeRoute("/graphql?query=secret", "github")).toBe("graphql")
  })
  test("replaces full SHAs with a placeholder", () => {
    expect(normalizeRoute("/repos/acme/widget/commits/0123456789abcdef/statuses", "github"))
      .toBe("/repos/:id/:id/commits/:sha/statuses")
  })
  test("names the async merge surface and hides the request uuid", () => {
    expect(normalizeRoute("/repos/acme/widget/pulls/4821/merge-async", "github"))
      .toBe("/repos/:id/:id/pulls/:n/merge-async")
    expect(normalizeRoute("/repos/acme/widget/pulls/4821/merge-async/630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42", "github"))
      .toBe("/repos/:id/:id/pulls/:n/merge-async/:id")
  })
})

describe("record", () => {
  test("counters carry trigger and cadence independently of the sample", () => {
    const state = createTelemetry(1, 0)
    withTelemetry({ operation: "hydrate", trigger: "poll", cadence: "fast", windowId: "w1", sessionId: "s1" }, () => {
      record(state, event(), NOW)
      record(state, event({ cadence: "normal" }), NOW)
    })
    const counters = telemetrySnapshot(state, NOW).counters
    expect(counters).toHaveLength(2)
    expect(counters.find((row) => row.cadence === "fast")).toMatchObject({ trigger: "poll", operation: "hydrate", credential: "anonymous" })
    expect(counters.find((row) => row.cadence === "normal")?.count).toBe(1)
    expect(telemetrySnapshot(state, NOW).attribution).toEqual([{ windowId: "w1", sessionId: "s1", count: 2 }])
  })

  test("minute buckets aggregate into an hourly total and expire at read time", () => {
    const state = createTelemetry(1, 0)
    record(state, event({ at: NOW }), NOW)
    record(state, event({ at: NOW + 60_000 }), NOW + 60_000)
    expect(aggregateBuckets(state.buckets).find((row) => row.kind === "fetch")?.count).toBe(2)
    expect(telemetrySnapshot(state, NOW).windowMinutes).toBe(60)
    expect(telemetrySnapshot(state, NOW + 61 * 60_000).counters).toHaveLength(0)
  })

  test("detail ring reports eviction and partial coverage", () => {
    const state = createTelemetry(1, 0)
    for (let i = 0; i < 5_010; i++) record(state, event({ at: NOW + i }), NOW + i)
    const snapshot = telemetrySnapshot(state, NOW + 5_010)
    expect(snapshot.evicted).toBe(10)
    expect(snapshot.detail).toHaveLength(5_000)
    expect(snapshot.partial).toBe(true)
    expect(snapshot.coverage).toBeLessThan(1)
  })

  test("quota observations omit absent header values", () => {
    const state = createTelemetry(1, 0)
    record(state, event({ kind: "quota", resource: "core", limit: 5000, remaining: undefined, reset: 123 }), NOW)
    const quota = telemetrySnapshot(state, NOW).quota
    expect(quota).toHaveLength(1)
    expect(Object.keys(quota[0]!)).not.toContain("remaining")
    expect(quota[0]!.limit).toBe(5000)
  })

  test("window attribution overflows into a counted bucket", () => {
    const state = createTelemetry(1, 0)
    for (let i = 0; i < 257; i++)
      withTelemetry({ operation: "hydrate", trigger: "poll", cadence: "normal", windowId: `w${i}` }, () =>
        record(state, event({ at: NOW + i }), NOW + i))
    const snapshot = telemetrySnapshot(state, NOW + 257)
    expect(snapshot.attribution).toHaveLength(256)
    expect(snapshot.overflow).toBe(1)
  })

  test("a shared in-flight collector replays quota metadata to joining callers", () => {
    const sink: QuotaSignal[] = []
    withQuotaCollector(() => signalQuota({ resource: "core", reason: "primary", retryAfter: NOW + 600_000 }), sink)
    const joined = withQuotaCollector(() => {
      for (const signal of sink) signalQuota(signal)
      return collectedQuota()
    }, [])
    expect(joined).toEqual(sink)
    expect(joined[0]!.retryAfter).toBe(NOW + 600_000)
  })

  test("counters split by operation and credential, detail carries quota fields", () => {
    const state = createTelemetry(1, 0)
    withTelemetry({ operation: "hydrate", trigger: "poll", cadence: "normal" }, () =>
      record(state, event({ credential: "cred-a", status: 403, reason: "secondary", retryAfterSeconds: 60, inFlight: 3 }), NOW))
    withTelemetry({ operation: "branchRuns", trigger: "poll", cadence: "normal" }, () =>
      record(state, event({ credential: "cred-a" }), NOW))
    record(state, event({ credential: "cred-b" }), NOW)
    const snapshot = telemetrySnapshot(state, NOW)
    expect(snapshot.counters).toHaveLength(3)
    expect(snapshot.counters.find((row) => row.operation === "hydrate")).toMatchObject({ credential: "cred-a", count: 1 })
    expect(snapshot.counters.find((row) => row.operation === "branchRuns")).toMatchObject({ credential: "cred-a", count: 1 })
    expect(snapshot.counters.find((row) => row.operation === "")).toMatchObject({ credential: "cred-b", count: 1 })
    expect(snapshot.detail[0]).toMatchObject({ status: 403, reason: "secondary", retryAfterSeconds: 60, inFlight: 3 })
  })

  test("summary snapshots omit the detail ring", () => {
    const state = createTelemetry(1, 0)
    record(state, event(), NOW)
    expect(telemetrySnapshot(state, NOW, true).detail).toEqual([])
    expect(telemetrySnapshot(state, NOW, false).detail).toHaveLength(1)
  })
})
