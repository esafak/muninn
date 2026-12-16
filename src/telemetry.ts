/**
 * Server-side, provider-neutral call telemetry. Every provider fetch attempt,
 * cache hit, cooldown skip and quota-header observation is recorded here so a
 * rate-limit incident can be attributed to an endpoint, trigger and window.
 *
 * Nothing here is bundled into the GUI: it lives in the server process only,
 * uses Node's AsyncLocalStorage to carry operation context across awaits, and
 * never stores a token, header, raw path or response body.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"

/** Bounded quota signal collected within one provider operation. Nested
 * loaders degrade to partial results but must still report the real deadline
 * to the RPC boundary. */
export interface QuotaSignal {
  resource: string
  reason: "primary" | "secondary"
  retryAfter: number
}

const quotaStorage = new AsyncLocalStorage<QuotaSignal[]>()
/** An explicit sink lets a shared in-flight read carry its quota metadata to
 * every caller that joins it, not just the operation that started it. */
export const withQuotaCollector = <T>(fn: () => T, sink: QuotaSignal[] = []): T => quotaStorage.run(sink, fn)
export const signalQuota = (signal: QuotaSignal): void => {
  quotaStorage.getStore()?.push(signal)
}
export const collectedQuota = (): QuotaSignal[] => quotaStorage.getStore() ?? []

type TelemetryTrigger = "poll" | "message" | "visibility" | "explicit" | "recovery"
type TelemetryCadence = "normal" | "fast" | "single"
export type TelemetryKind = "fetch" | "cache-hit" | "shared" | "cooldown-skip" | "quota"
export type TelemetryOutcome = "ok" | "not-found" | "rate-limited" | "error" | "skipped"

export interface OperationTrace {
  operation: string
  trigger: TelemetryTrigger
  cadence: TelemetryCadence
  windowId?: string
  sessionId?: string
}

export interface TelemetryEvent {
  kind: TelemetryKind
  at: number
  provider: string
  resource: string
  method: string
  route: string
  outcome: TelemetryOutcome
  durationMs?: number
  status?: number
  reason?: "primary" | "secondary"
  retryAfterSeconds?: number
  inFlight?: number
  limit?: number
  used?: number
  remaining?: number
  reset?: number
  credential?: string
  operation?: string
  trigger?: TelemetryTrigger
  cadence?: TelemetryCadence
  windowId?: string
  sessionId?: string
}

interface TelemetryCounter {
  provider: string
  resource: string
  method: string
  route: string
  operation: string
  credential: string
  trigger: string
  cadence: string
  kind: TelemetryKind
  outcome: TelemetryOutcome
  count: number
}

interface TelemetryAttribution {
  windowId: string
  sessionId: string
  count: number
}

interface TelemetryQuota {
  provider: string
  resource: string
  credential?: string
  limit: number | undefined
  used: number | undefined
  remaining: number | undefined
  reset: number | undefined
  at: number
}

interface TelemetrySnapshot {
  processId: number
  providerInstanceId: string
  startedAt: number
  now: number
  windowMinutes: number
  counters: TelemetryCounter[]
  attribution: TelemetryAttribution[]
  overflow: number
  detail: TelemetryEvent[]
  evicted: number
  coverage: number
  quota: TelemetryQuota[]
  partial: boolean
}

interface TelemetryState {
  readonly processId: number
  readonly providerInstanceId: string
  readonly startedAt: number
  readonly buckets: Map<number, Map<string, TelemetryCounter>>
  readonly detail: TelemetryEvent[]
  readonly attribution: Map<string, TelemetryAttribution>
  readonly quota: TelemetryQuota[]
  readonly credentials: Map<string, string>
  evicted: number
  overflow: number
  recorded: number
}

const storage = new AsyncLocalStorage<OperationTrace>()
const WINDOW_MINUTES = 60
const DETAIL_CAP = 5_000
const ATTRIBUTION_CAP = 256
const QUOTA_CAP = 100

/** Replaces every identity-bearing segment with a stable placeholder. The
 * allowlist is by shape, not value: only known route grammars are named, and
 * anything else collapses to a generic `:id` so a novel path cannot leak. */
export const normalizeRoute = (path: string, provider: string): string => {
  const base = path.split("?", 1)[0] ?? ""
  if (provider === "github" && base === "/graphql") return "graphql"
  const segments = base.split("/").filter(Boolean)
  const named = segments.map((segment) => {
    if (/^[0-9a-f]{7,40}$/i.test(segment)) return ":sha"
    if (/^\d+$/.test(segment)) return ":n"
    if (segment.includes(":") && segment.split(":").length === 2) return ":ref"
    if (["users", "repos", "issues", "pulls", "commits", "actions", "runs", "jobs", "statuses", "check-runs", "reviews", "comments", "graphql", "contents", "searches", "merge", "merge-async", "rate_limit"].includes(segment)) return segment
    return ":id"
  })
  return `/${named.join("/")}`
}

/** Process-local alias for a credential. The stable hash never leaves the
 * process; windows only ever see a random alias that cannot identify a token. */
export const credentialAlias = (state: TelemetryState | undefined, token: string | undefined): string => {
  if (!token || !state) return "anonymous"
  const stable = createHash("sha256").update(token).digest("hex")
  const existing = state.credentials.get(stable)
  if (existing) return existing
  const alias = `cred-${randomUUID().slice(0, 8)}`
  state.credentials.set(stable, alias)
  return alias
}

export const createTelemetry = (processId = process.pid, startedAt = Date.now()): TelemetryState => ({
  processId,
  providerInstanceId: randomUUID(),
  startedAt,
  buckets: new Map(),
  detail: [],
  attribution: new Map(),
  quota: [],
  credentials: new Map(),
  evicted: 0,
  overflow: 0,
  recorded: 0,
})

/** The RPC encoder rejects keys whose value is undefined: drop them at the
 * boundary instead of relying on every caller to omit them. */
const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T

export const withTelemetry = <T>(trace: OperationTrace, fn: () => T): T => storage.run(trace, fn)

const currentTrace = (): OperationTrace | undefined => storage.getStore()

/** The server installs one state at setup; providers read it through this seam.
 * Tests and standalone scripts leave it unset and record nothing. */
let active: TelemetryState | undefined
export const setTelemetry = (state: TelemetryState | undefined): void => { active = state }
export const activeTelemetry = (): TelemetryState | undefined => active

const counterKey = (row: Omit<TelemetryCounter, "count">): string =>
  JSON.stringify([row.provider, row.resource, row.method, row.route, row.operation, row.credential, row.trigger, row.cadence, row.kind, row.outcome])

/** Pure aggregation used by tests and by the snapshot. Buckets are minute-keyed
 * so a full hour survives independently of the bounded detail ring. */
export const aggregateBuckets = (buckets: ReadonlyMap<number, Map<string, TelemetryCounter>>): TelemetryCounter[] => {
  const totals = new Map<string, TelemetryCounter>()
  for (const minute of buckets.values())
    for (const [key, row] of minute)
      totals.set(key, totals.has(key) ? { ...row, count: row.count + (totals.get(key)?.count ?? 0) } : { ...row })
  return [...totals.values()].toSorted((a, b) => b.count - a.count || counterKey(a).localeCompare(counterKey(b)))
}

export const record = (state: TelemetryState, event: TelemetryEvent, now = Date.now()): void => {
  const trace = currentTrace()
  const full: TelemetryEvent = compact({
    ...event,
    at: event.at || now,
    ...(trace ? {
      operation: event.operation ?? trace.operation,
      trigger: event.trigger ?? trace.trigger,
      cadence: event.cadence ?? trace.cadence,
      ...(trace.windowId ? { windowId: event.windowId ?? trace.windowId } : {}),
      ...(trace.sessionId ? { sessionId: event.sessionId ?? trace.sessionId } : {}),
    } : {}),
  })
  if (full.kind === "quota") {
    if (state.quota.length >= QUOTA_CAP) state.quota.shift()
    state.quota.push(compact({
      provider: full.provider,
      resource: full.resource,
      credential: full.credential,
      limit: full.limit,
      used: full.used,
      remaining: full.remaining,
      reset: full.reset,
      at: full.at,
    }))
    return
  }

  const trigger = full.trigger ?? "explicit"
  const cadence = full.cadence ?? "single"
  const minute = Math.floor(full.at / 60_000)
  let bucket = state.buckets.get(minute)
  if (!bucket) {
    bucket = new Map()
    state.buckets.set(minute, bucket)
  }
  const row: Omit<TelemetryCounter, "count"> = {
    provider: full.provider,
    resource: full.resource,
    method: full.method,
    route: full.route,
    operation: full.operation ?? "",
    credential: full.credential ?? "anonymous",
    trigger,
    cadence,
    kind: full.kind,
    outcome: full.outcome,
  }
  const key = counterKey(row)
  const current = bucket.get(key)
  if (current) current.count++
  else bucket.set(key, { ...row, count: 1 })
  // Prune before insertion so an idle process cannot retain unbounded minutes.
  for (const stale of state.buckets.keys()) if (minute - stale >= WINDOW_MINUTES) state.buckets.delete(stale)

  state.recorded++
  if (state.detail.length >= DETAIL_CAP) {
    state.detail.shift()
    state.evicted++
  }
  state.detail.push(full)

  if (full.windowId) {
    const key2 = `${full.windowId}\u0000${full.sessionId ?? ""}`
    const existing = state.attribution.get(key2)
    if (existing) existing.count++
    else if (state.attribution.size >= ATTRIBUTION_CAP) state.overflow++
    else state.attribution.set(key2, { windowId: full.windowId, sessionId: full.sessionId ?? "", count: 1 })
  }
}

export const telemetrySnapshot = (state: TelemetryState, now = Date.now(), summary = false): TelemetrySnapshot => {
  // Expire at read time too: a quiet process must not report stale counts as
  // this hour's traffic.
  const minutes = [...state.buckets.keys()]
  const newest = Math.max(now, ...minutes.map((minute) => minute * 60_000))
  for (const minute of minutes) if ((newest - minute * 60_000) / 60_000 >= WINDOW_MINUTES) state.buckets.delete(minute)
  const counters = aggregateBuckets(state.buckets)
  const counted = counters.reduce((sum, row) => sum + row.count, 0)
  return {
    processId: state.processId,
    providerInstanceId: state.providerInstanceId,
    startedAt: state.startedAt,
    now,
    windowMinutes: WINDOW_MINUTES,
    counters,
    attribution: [...state.attribution.values()].toSorted((a, b) => b.count - a.count),
    overflow: state.overflow,
    detail: summary ? [] : state.detail.slice(),
    evicted: state.evicted,
    coverage: counted === 0 ? 1 : Math.min(1, state.detail.length / counted),
    quota: state.quota.slice(),
    partial: state.evicted > 0,
  }
}
