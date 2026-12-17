/**
 * The GitHub provider: resolves repositories from parsed remotes, then hydrates
 * references over the REST API. Implements `SourceProvider` — swapping providers
 * means writing another file like this one, nothing else.
 */

import type { Credential, Plugin } from "@opencode/plugin"
import type { Entity, IssueEntity, MergeState, PullEntity, Ref, RepoRef, ReviewState, RunEntity } from "../model"
import type { Auth, MergeMethod, MergeOptions, MergeResult, MergeSettings, SourceProvider } from "./types"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { activeTelemetry, collectedQuota, credentialAlias, normalizeRoute, record, signalQuota, withQuotaCollector, type QuotaSignal, type TelemetryEvent, type TelemetryKind, type TelemetryOutcome } from "../telemetry"
import { asyncMergeResponse, ASYNC_MERGE_MAX_POLLS, asyncMergePollDelayMs, downstackFromStacks } from "./github-merge-response"
import type { AsyncMergeStatus } from "./github-merge-response"
import { branchPullSnapshot, checkStatus, closingIssues, collectStatusPages, combineStatusCheckResults, decodeStatusPage, epoch, runStatus, shouldLoadStatusChecks, shouldPreferCompletedOverQueued, STATUS_MAX_PAGES, statusSnapshotCacheKey, unavailableStatusChecks } from "./github-status"
import type { CheckRunJson, CommitStatusJson, RunJson } from "./github-status"

const exec = promisify(execFile)

const API = "https://api.github.com"

const note = (
  kind: TelemetryKind,
  resource: string,
  method: string,
  route: string,
  outcome: TelemetryOutcome,
  token: string | undefined,
  extra: Partial<TelemetryEvent> = {},
): void => {
  const state = activeTelemetry()
  if (!state) return
  record(state, {
    kind,
    at: Date.now(),
    provider: "github",
    resource,
    method,
    route,
    outcome,
    credential: credentialAlias(state, token),
    ...extra,
  })
}

/** Quota headers are nullable observations, never a per-request cost: other
 * clients on the same credential can move them between concurrent responses. */
const quotaObservation = (headers: Headers): Pick<TelemetryEvent, "limit" | "used" | "remaining" | "reset"> => {
  const number = (name: string): number | undefined => {
    const raw = headers.get(name)
    if (raw === null) return undefined
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return {
    limit: number("x-ratelimit-limit"),
    used: number("x-ratelimit-used"),
    remaining: number("x-ratelimit-remaining"),
    reset: number("x-ratelimit-reset"),
  }
}

const retrySeconds = (raw: string | null): number | undefined => {
  if (raw === null) return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

const noteQuota = (headers: Headers, token: string | undefined, resource: string): void => {
  const state = activeTelemetry()
  if (!state) return
  const observed = quotaObservation(headers)
  if (observed.remaining === undefined && observed.reset === undefined) return
  record(state, {
    kind: "quota",
    at: Date.now(),
    provider: "github",
    resource,
    method: "GET",
    route: "rate_limit",
    outcome: "ok",
    credential: credentialAlias(state, token),
    ...observed,
  })
}

/** A rate-limit response is distinct from an ordinary 403: only this class
 * engages a cooldown, and it carries the quota resource so core exhaustion
 * never suppresses GraphQL or a different credential. */
export class RateLimitError extends Error {
  /** Absolute cooldown deadline (epoch ms) recorded by `armCooldown` for this
   * instance. Lets reporting survive the probe-claim race where the map entry
   * is deleted while an operation still holds the error; `unavailable`
   * prefers a newer active record when one exists. */
  deadline: number | undefined = undefined
  constructor(
    readonly resource: string,
    readonly resetAt: number | undefined,
    readonly retryAfterSeconds: number | undefined,
    readonly credential: string,
    readonly reason: "primary" | "secondary" = "primary",
  ) {
    super(`${resource} quota exhausted`)
    this.name = "RateLimitError"
  }
}

interface Cooldown {
  until: number
  reason: "primary" | "secondary"
}
const cooldowns = new Map<string, Cooldown>()
const cooldownKey = (resource: string, credential: string): string => `${resource}\u0000${credential}`

const cooldownFor = (resource: string, credential: string, now = Date.now()): Cooldown | undefined => {
  const key = cooldownKey(resource, credential)
  const active = cooldowns.get(key)
  if (!active || active.until <= now) return undefined
  // Expiry transitions belong to acquireFetch so exactly one caller owns the
  // probe slot; callers here never delete the record.
  return active
}

/** Outbound governor defaults (conservative end, agreed with ds): leave most
 * of GitHub's burst budget (100 concurrent REST+GraphQL shared; 900 REST /
 * 2,000 GraphQL points per minute) for other clients on the same credential.
 * Tune from telemetry, not by feel. */
export const OUTBOUND_CONCURRENCY = 8
export const REST_POINTS_PER_MINUTE = 300
export const REST_BURST_POINTS = 16
export const GRAPHQL_POINTS_PER_MINUTE = 400
export const GRAPHQL_BURST_POINTS = 8
const MUTATION_SPACING_MS = 1_000
const MAX_COOLDOWN_MS = 15 * 60_000
const SECONDARY_BASE_MS = 60_000

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Token bucket with debt reservation: `takeTokens` commits synchronously
 * (tokens may go negative = scheduled debt) and returns the wait in ms, so
 * concurrent callers reserve in arrival order without overshoot. Pure over
 * its bucket argument, so tests drive it with a fake clock. */
export interface TokenBucket {
  tokens: number
  updatedAt: number
}
export const createTokenBucket = (capacity: number, now = Date.now()): TokenBucket => ({ tokens: capacity, updatedAt: now })
export const takeTokens = (bucket: TokenBucket, cost: number, capacity: number, perMinute: number, now = Date.now()): number => {
  const refillPerMs = perMinute / 60_000
  bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, now - bucket.updatedAt) * refillPerMs)
  bucket.updatedAt = now
  const waitMs = bucket.tokens >= cost ? 0 : Math.ceil((cost - bucket.tokens) / refillPerMs)
  bucket.tokens -= cost
  return waitMs
}

/** Consecutive secondary failures per (resource, credential): drives the
 * exponential backoff in `armCooldown`; cleared by a successful probe. */
const secondaryStreaks = new Map<string, number>()

export const armCooldown = (error: RateLimitError, now = Date.now(), rand: () => number = Math.random): Cooldown => {
  const key = cooldownKey(error.resource, error.credential)
  const armed = cooldowns.get(key)
  const activeUntil = armed && armed.until > now ? armed.until : undefined
  const hasHeader = error.retryAfterSeconds !== undefined && Number.isFinite(error.retryAfterSeconds)
  let retry: number
  if (error.reason === "secondary") {
    // One streak step per incident: while a cooldown for this key is already
    // active, further rejections (distinct in-flight siblings) are the same
    // incident and keep the streak. The probe still bumps — claim deleted
    // its record — as does the first rejection after an abandoned handoff
    // marker expires (its until is already past, so never "active" here).
    const previous = secondaryStreaks.get(key) ?? 0
    const streak = activeUntil !== undefined ? Math.max(1, previous) : previous + 1
    secondaryStreaks.set(key, streak)
    // GitHub: wait at least a minute after a secondary limit. Exponential
    // across consecutive secondaries, jittered upward so concurrent callers
    // do not all retry on the same instant; Retry-After wins when sent.
    // Never the primary reset: a secondary has no relation to the hourly window.
    retry = hasHeader
      ? (error.retryAfterSeconds as number) * 1_000
      : Math.min(MAX_COOLDOWN_MS, SECONDARY_BASE_MS * 2 ** (streak - 1)) * (1 + rand() * 0.25)
  } else {
    secondaryStreaks.delete(key)
    retry = hasHeader && error.retryAfterSeconds !== undefined
      ? error.retryAfterSeconds * 1_000
      : error.resetAt !== undefined && Number.isFinite(error.resetAt)
        ? error.resetAt * 1_000 - now
        : SECONDARY_BASE_MS
  }
  // A bounded probe after expiry clears a stale deadline without depending on
  // a blocked fetch; a missing or past reset cannot wedge the provider forever.
  // Never move admission earlier than an already-active deadline: a headerless
  // secondary sibling retains it exactly, a Retry-After only extends past it,
  // and a secondary never undercuts an active primary reset (or vice versa).
  const candidate = now + Math.min(MAX_COOLDOWN_MS, Math.max(1_000, retry))
  // Retain-exactly applies only inside an active secondary window: during a
  // primary window a headerless secondary still waits its own backoff, and
  // neither direction may move admission earlier than the active deadline.
  const until = activeUntil === undefined ? candidate
    : error.reason === "secondary" && !hasHeader && armed?.reason === "secondary" ? activeUntil
    : Math.max(candidate, activeUntil)
  const cooldown = { until, reason: until === activeUntil && armed ? armed.reason : error.reason }
  cooldowns.set(key, cooldown)
  error.deadline = until
  return cooldown
}

/** Exactly one caller may probe after a deadline; everyone else WAITS on the
 * probe outcome (never a synthetic failure): on success they re-enter the
 * gate normally, on a fresh limit they see the new cooldown and fail as
 * quota-unavailable. The probe slot covers one caller until it releases
 * after classifying its response. */
interface Probe {
  promise: Promise<boolean>
  resolve: (limited: boolean) => void
  reason: "primary" | "secondary"
}
const probing = new Map<string, Probe>()
const blockedError = (resource: string, credential: string, active: Cooldown): RateLimitError => {
  const error = new RateLimitError(resource, undefined, Math.ceil((active.until - Date.now()) / 1_000), credential, active.reason)
  // Carry the deadline without arming: reporting this rejection after a
  // probe claims (and deletes) the map record must not invent a fresh delay.
  error.deadline = active.until
  return error
}

interface OutboundState {
  inFlight: number
  mutationInFlight: boolean
  queue: { mutation: boolean; resolve: () => void }[]
  lastMutationAt: number
  rest: TokenBucket
  graphql: TokenBucket
}
const outboundStates = new Map<string, OutboundState>()
const outboundStateFor = (credential: string): OutboundState => {
  const existing = outboundStates.get(credential)
  if (existing) return existing
  const now = Date.now()
  const state: OutboundState = {
    inFlight: 0,
    mutationInFlight: false,
    queue: [],
    lastMutationAt: 0,
    rest: createTokenBucket(REST_BURST_POINTS, now),
    graphql: createTokenBucket(GRAPHQL_BURST_POINTS, now),
  }
  outboundStates.set(credential, state)
  return state
}
const pumpOutbound = (state: OutboundState): void => {
  for (;;) {
    const head = state.queue[0]
    if (!head || state.inFlight >= OUTBOUND_CONCURRENCY || (head.mutation && state.mutationInFlight)) return
    state.queue.shift()
    state.inFlight++
    if (head.mutation) state.mutationInFlight = true
    head.resolve()
  }
}
const releaseSlot = (state: OutboundState, mutation: boolean): void => {
  state.inFlight--
  if (mutation) state.mutationInFlight = false
  pumpOutbound(state)
}

export interface FetchAcquisition {
  inFlight: number
  /** `limited` = the response was a rate limit (arms already applied by the
   * caller). `abandoned` = cancelled before dispatch: no quota evidence, so
   * a held probe hands off to a follower without clearing the streak. */
  release: (limited: boolean, abandoned?: boolean) => void
}

/** The single outbound gate every fetch site passes through. Admission
 * (cooldown active → throw; expired → claim the one probe; probe in flight →
 * wait) comes FIRST, so blocked callers spend no pacing budget. Only once
 * admitted does the caller reserve its token-bucket pacing (once, retained
 * across loop iterations) and take a shared per-credential concurrency slot
 * (mutations additionally serialized and spaced ≥1s). After the slot wait a
 * revalidation pass releases and re-enters admission if a cooldown armed and
 * expired or another caller claimed the probe meanwhile — dispatching then
 * would race the single-probe rule. The caller releases after classifying
 * its response: `limited=true` only for a rate-limit outcome, which resolves
 * probe followers into the freshly armed cooldown. */
export const acquireFetch = async (
  resource: string,
  token: string | undefined,
  options: { kind: "rest" | "graphql"; points: number; mutation?: boolean },
): Promise<FetchAcquisition> => {
  const credential = credentialAlias(activeTelemetry(), token)
  const key = cooldownKey(resource, credential)
  const state = outboundStateFor(credential)
  const mutation = options.mutation ?? false
  let probe: Probe | undefined
  let waitMs = 0
  let reserved = false
  for (;;) {
    const active = cooldowns.get(key)
    if (active && active.until > Date.now()) {
      if (probe && probing.get(key) === probe) { probing.delete(key); probe.resolve(true) }
      throw blockedError(resource, credential, active)
    }
    const existing = probing.get(key)
    if (existing && existing !== probe) {
      await existing.promise
      continue
    }
    if (active && !probe) {
      cooldowns.delete(key)
      let resolve!: (limited: boolean) => void
      const promise = new Promise<boolean>((res) => { resolve = res })
      probe = { promise, resolve, reason: active.reason }
      probing.set(key, probe)
    }
    if (!reserved) {
      reserved = true
      const now = Date.now()
      waitMs = options.kind === "rest"
        ? takeTokens(state.rest, options.points, REST_BURST_POINTS, REST_POINTS_PER_MINUTE, now)
        : takeTokens(state.graphql, options.points, GRAPHQL_BURST_POINTS, GRAPHQL_POINTS_PER_MINUTE, now)
      if (mutation) {
        const scheduled = Math.max(now, state.lastMutationAt + MUTATION_SPACING_MS)
        state.lastMutationAt = scheduled
        waitMs = Math.max(waitMs, scheduled - now)
      }
    }
    if (waitMs > 0) { await sleep(waitMs); waitMs = 0 }
    await new Promise<void>((resolve) => { state.queue.push({ mutation, resolve }); pumpOutbound(state) })
    const rearmed = cooldowns.get(key)
    if (rearmed && rearmed.until > Date.now()) {
      releaseSlot(state, mutation)
      if (probe && probing.get(key) === probe) { probing.delete(key); probe.resolve(true) }
      throw blockedError(resource, credential, rearmed)
    }
    const currentProbe = probing.get(key)
    if ((currentProbe && currentProbe !== probe) || (rearmed && !probe)) {
      releaseSlot(state, mutation)
      continue
    }
    if (rearmed && probe) cooldowns.delete(key)
    break
  }
  let released = false
  return {
    inFlight: state.inFlight,
    release: (limited: boolean, abandoned = false) => {
      if (released) return
      released = true
      releaseSlot(state, mutation)
      if (probe && probing.get(key) === probe) {
        probing.delete(key)
        if (abandoned) {
          // Cancelled before dispatch (e.g. consent lost): no quota evidence
          // either way. Hand the expired probe to a follower — reinsert the
          // expired record unless a newer cooldown already landed — without
          // clearing the secondary streak.
          if (!cooldowns.has(key)) cooldowns.set(key, { until: Date.now() - 1, reason: probe.reason })
          probe.resolve(true)
        } else {
          if (!limited) secondaryStreaks.delete(key)
          probe.resolve(limited)
        }
      }
    },
  }
}

/** `acquireFetch` plus the cooldown-skip telemetry note, shared by all four
 * fetch sites so gate rejections are attributable everywhere. Non-quota
 * failures propagate untouched; the note records only `RateLimitError`. */
const acquireNoted = async (
  resource: string,
  token: string | undefined,
  route: string,
  method: string,
  options: { kind: "rest" | "graphql"; points: number; mutation?: boolean },
): Promise<FetchAcquisition> => {
  try {
    return await acquireFetch(resource, token, options)
  } catch (error) {
    if (error instanceof RateLimitError)
      note("cooldown-skip", resource, method, route, "skipped", token, { reason: error.reason, retryAfterSeconds: error.retryAfterSeconds })
    throw error
  }
}

export const unavailable = (error: RateLimitError | Cooldown) => {
  // Prefer a live record (newest); fall back to the deadline this error
  // instance carries, so reporting survives probe-claim deletion of the map
  // entry while an operation still holds the error. An expired record (e.g.
  // an abandoned probe's handoff marker) never overrides the carried one.
  let recorded: number | undefined
  if ("until" in error) recorded = error.until
  else {
    const live = cooldowns.get(cooldownKey(error.resource, error.credential))
    recorded = live && live.until > Date.now() ? live.until : error.deadline ?? live?.until
  }
  return {
    unavailable: true as const,
    reason: error.reason,
    retryAfter: recorded ?? Date.now() + 60_000,
  }
}

/** Nested loaders degrade to partial results; this carries the real quota
 * deadline to the operation boundary without changing their return types. */
const signalRateLimit = (cause: unknown): void => {
  if (!(cause instanceof RateLimitError)) return
  signalQuota({ resource: cause.resource, reason: cause.reason, retryAfter: unavailable(cause).retryAfter })
}

/** Called at each provider method boundary so suppressed reads never populate
 * success, negative or long-lived association caches. */
const cooldownGate = (resource: string, token: string | undefined): ReturnType<typeof unavailable> | undefined => {
  const state = activeTelemetry()
  const credential = credentialAlias(state, token)
  const active = cooldownFor(resource, credential)
  if (!active) return undefined
  note("cooldown-skip", resource, "GET", "cooldown", "skipped", token, { durationMs: Math.max(0, active.until - Date.now()), reason: active.reason })
  return unavailable(active)
}

/** A fixed auth function built from an already-resolved token. Each top-level
 * provider method resolves `auth()` once and threads this down, so the many
 * REST/GraphQL reads in one operation never re-resolve the credential. */
export const tokenAuth = (token: string | undefined): Auth => async () => token

// ── REST ────────────────────────────────────────────────────────────────────

interface IssueJson {
  number: number
  title: string
  state: "open" | "closed"
  body: string | null
  html_url: string
  updated_at: string
  pull_request?: unknown
}

interface PullJson {
  node_id: string
  number: number
  title: string
  state: "open" | "closed"
  draft: boolean
  merged_at: string | null
  body: string | null
  html_url: string
  updated_at: string
  head: { sha: string; ref: string }
  base: { ref: string }
  mergeable?: boolean | null
  mergeable_state?: "clean" | "blocked" | "unstable" | "dirty" | "draft" | "has_hooks" | "unknown" | string | null
  auto_merge: { merge_method: "merge" | "squash" | "rebase" } | null
}

interface ReviewJson {
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING"
  user: { login: string } | null
  submitted_at: string | null
}

interface ReviewThreadJson {
  isResolved: boolean
  isOutdated: boolean
}

interface ReviewThreadsJson {
  node: { reviewThreads: { nodes: ReviewThreadJson[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null
}

/** Threads that still need attention: unresolved and not outdated. Outdated
 * threads are anchored to a superseded diff, so they never gate a current head. */
export const unresolvedThreadCount = (threads: readonly ReviewThreadJson[]): number =>
  threads.filter((thread) => !thread.isResolved && !thread.isOutdated).length

interface JobsJson {
  jobs: readonly { name: string; status: string; conclusion: string | null }[]
}

interface RepoJson {
  full_name?: string
  allow_merge_commit: boolean
  allow_squash_merge: boolean
  allow_rebase_merge: boolean
  delete_branch_on_merge: boolean
}

/** The synchronous GitHub error shape (`{message, ...}`), for failures that
 * are not async-merge results. */
const apiErrorMessage = (body: unknown): string | undefined => {
  if (!body || typeof body !== "object") return undefined
  const message = (body as { message?: unknown }).message
  return typeof message === "string" && message ? message : undefined
}

/** GitHub's secondary/abuse wordings. A secondary rejection may carry forced
 * `remaining: 0` headers (observed live), so the body signal outranks the
 * quota headers when classifying. */
const SECONDARY_MESSAGE = /secondary rate limit|abuse detection|scraping|too many concurrent/i
export const isSecondaryMessage = (message: string | undefined): boolean =>
  message !== undefined && SECONDARY_MESSAGE.test(message)

/** One classification for every fetch site. Limited iff: a secondary signal
 * is present (Retry-After header, secondary/abuse message, or status 429) —
 * reason "secondary" — or the primary quota is exhausted (`remaining`
 * exactly 0 with no secondary signal) — reason "primary". Any other
 * 403/429 is an ordinary error and returns undefined (no cooldown). */
export const rateLimitedError = (
  resource: string,
  status: number,
  remaining: number | undefined,
  reset: number | undefined,
  retryAfterSeconds: number | undefined,
  message: string | undefined,
  credential: string,
): RateLimitError | undefined => {
  if (status !== 403 && status !== 429) return undefined
  if (retryAfterSeconds !== undefined || status === 429 || isSecondaryMessage(message))
    return new RateLimitError(resource, reset, retryAfterSeconds, credential, "secondary")
  if (remaining === 0)
    return new RateLimitError(resource, reset, retryAfterSeconds, credential, "primary")
  return undefined
}

/** Best-effort error message from a non-ok response: the JSON `{message}`
 * when decodable, else a bounded raw prefix. Reads the body once. */
const responseMessage = async (response: Response): Promise<string | undefined> => {
  const text = await response.text().catch(() => "")
  if (!text) return undefined
  try {
    return apiErrorMessage(JSON.parse(text)) ?? text.slice(0, 300)
  } catch {
    return text.slice(0, 300)
  }
}

const request = async <T>(path: string, auth: Auth): Promise<T | undefined> => {
  const token = await auth()
  const route = normalizeRoute(path, "github")
  const gate = await acquireNoted("core", token, route, "GET", { kind: "rest", points: 1 })
  const started = Date.now()
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "muninn",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  let response: Response
  try {
    response = await fetch(`${API}${path}`, { headers, signal: AbortSignal.timeout(20_000) })
  } catch (error) {
    gate.release(false)
    note("fetch", "core", "GET", route, "error", token, { durationMs: Date.now() - started, inFlight: gate.inFlight })
    throw error
  }
  const durationMs = Date.now() - started
  const observed = quotaObservation(response.headers)
  noteQuota(response.headers, token, "core")
  if (response.status === 404) {
    gate.release(false)
    note("fetch", "core", "GET", route, "not-found", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    return undefined
  }
  if (!response.ok) {
    const message = await responseMessage(response)
    const error = rateLimitedError("core", response.status, observed.remaining, observed.reset, retrySeconds(response.headers.get("retry-after")), message, credentialAlias(activeTelemetry(), token))
    if (error) {
      note("fetch", "core", "GET", route, "rate-limited", token, { durationMs, status: response.status, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds, inFlight: gate.inFlight, ...observed })
      armCooldown(error)
      gate.release(true)
      throw error
    }
    gate.release(false)
    note("fetch", "core", "GET", route, "error", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    throw new Error(`GitHub ${response.status} on ${path}`)
  }
  gate.release(false)
  note("fetch", "core", "GET", route, "ok", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
  return (await response.json()) as T
}

/** GraphQL call — the only way to arm or disarm a pull request's auto-merge.
 * Mutations cost 5 points and serialize/spaced like other writes; reads cost 1. */
const graphql = async <T>(query: string, variables: Record<string, unknown>, auth: Auth): Promise<T> => {
  const token = await auth()
  const credential = credentialAlias(activeTelemetry(), token)
  const mutation = /^\s*mutation\b/.test(query)
  const gate = await acquireNoted("graphql", token, "graphql", "POST", { kind: "graphql", points: mutation ? 5 : 1, mutation })
  const started = Date.now()
  const response = await fetch(`${API}/graphql`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "muninn",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  }).catch((error: unknown) => {
    gate.release(false)
    note("fetch", "graphql", "POST", "graphql", "error", token, { durationMs: Date.now() - started, inFlight: gate.inFlight })
    throw error
  })
  const durationMs = Date.now() - started
  const observed = quotaObservation(response.headers)
  noteQuota(response.headers, token, "graphql")
  const retryAfter = retrySeconds(response.headers.get("retry-after"))
  if (!response.ok) {
    const message = await responseMessage(response)
    const error = rateLimitedError("graphql", response.status, observed.remaining, observed.reset, retryAfter, message, credential)
    if (error) {
      note("fetch", "graphql", "POST", "graphql", "rate-limited", token, { durationMs, status: response.status, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds, inFlight: gate.inFlight, ...observed })
      armCooldown(error)
      gate.release(true)
      throw error
    }
    gate.release(false)
    note("fetch", "graphql", "POST", "graphql", "error", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    throw new Error(`GitHub GraphQL ${response.status}`)
  }
  // Parse defensively: the slot (and any probe followers) must be released
  // on every path past classification. An undecodable body or malformed
  // errors envelope is an ordinary error, never quota evidence.
  const body = (await response.json().catch(() => undefined)) as { data?: T; errors?: unknown } | undefined
  const rawErrors = body?.errors
  const malformed = rawErrors !== undefined && !(Array.isArray(rawErrors) && rawErrors.every((entry) => typeof entry === "object" && entry !== null && "message" in entry && typeof entry.message === "string"))
  if (!body || malformed) {
    gate.release(false)
    note("fetch", "graphql", "POST", "graphql", "error", token, { durationMs: Date.now() - started, status: response.status, inFlight: gate.inFlight, ...observed })
    throw new Error("GitHub GraphQL returned an undecodable body")
  }
  const messages = Array.isArray(rawErrors) ? rawErrors.map((entry) => (entry as { message: string }).message) : []
  if (messages.length > 0) {
    const joined = messages.join("; ")
    // GraphQL reports quota exhaustion in-body on HTTP 200 (primary points
    // exhausted, or a secondary rejection). Classify with the same signals:
    // secondary wording/Retry-After (or quota still remaining) outranks a
    // forced remaining=0 header.
    if (/rate.?limit|too many requests/i.test(joined)) {
      const reason = isSecondaryMessage(joined) || retryAfter !== undefined || observed.remaining !== 0 ? "secondary" : "primary"
      const error = new RateLimitError("graphql", observed.reset, retryAfter, credential, reason)
      note("fetch", "graphql", "POST", "graphql", "rate-limited", token, { durationMs, status: response.status, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds, inFlight: gate.inFlight, ...observed })
      armCooldown(error)
      gate.release(true)
      throw error
    }
    gate.release(false)
    note("fetch", "graphql", "POST", "graphql", "error", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    throw new Error(joined)
  }
  gate.release(false)
  note("fetch", "graphql", "POST", "graphql", "ok", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
  return body.data as T
}

const REVIEW_THREADS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequest {
      reviewThreads(first: 100, after: $after) {
        nodes { isResolved isOutdated }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`
const REVIEW_THREAD_PAGES = 5

/** Unresolved, non-outdated review threads for a PR. GraphQL-only: REST has no
 * thread resolution state. Returns undefined when the fetch fails so the merge
 * gate can fail closed on unknown state (an empty result must not be inferred
 * from a transport error). Bounded pagination keeps one PR from dominating a
 * hydration cycle. */
const loadUnresolvedThreads = async (nodeId: string, auth: Auth): Promise<number | undefined> => {
  try {
    const threads: ReviewThreadJson[] = []
    let after: string | null = null
    for (let page = 0; page < REVIEW_THREAD_PAGES; page++) {
      const data: ReviewThreadsJson = await graphql<ReviewThreadsJson>(REVIEW_THREADS_QUERY, { id: nodeId, after }, auth)
      const connection = data.node?.reviewThreads
      if (!connection) return undefined
      threads.push(...connection.nodes)
      if (!connection.pageInfo.hasNextPage) return unresolvedThreadCount(threads)
      after = connection.pageInfo.endCursor
      // More pages but no cursor: the count is incomplete, not zero.
      if (!after) return undefined
    }
    // Page cap hit with more pages remaining: unknown, never a partial count.
    return undefined
  } catch (cause) {
    signalRateLimit(cause)
    return undefined
  }
}

const loadPages = async <T>(path: string, field: "statuses" | "check_runs", auth: Auth): Promise<T[] | undefined> => {
  try {
    let pages = 0
    let lastCount = 0
    const result = await collectStatusPages(async (page) => {
      pages = page
      const separator = path.includes("?") ? "&" : "?"
      const response = await request<unknown>(`${path}${separator}per_page=100&page=${page}`, auth)
      const rows = decodeStatusPage<T>(response, field === "statuses" ? undefined : field)
      lastCount = rows?.length ?? 0
      return rows
    })
    // Truncation (cap hit with a full final page) must be diagnosable, not
    // indistinguishable from a transport failure in the server log.
    if (result === undefined && pages >= STATUS_MAX_PAGES && lastCount >= 100)
      console.warn("[muninn] status pages truncated at cap", { route: normalizeRoute(path, "github"), field })
    return result
  } catch (cause) {
    signalRateLimit(cause)
    return undefined
  }
}

/** The two status endpoints, cached before client-side combination. */
interface StatusCheckRaw {
  statuses: readonly CommitStatusJson[] | undefined
  checkRuns: readonly CheckRunJson[] | undefined
}

/** The shared promise carries quota metadata so every consumer of one status
 * read sees the same deadline, not just the operation that started it. */
interface StatusCheckResult extends StatusCheckRaw {
  signals: QuotaSignal[]
}

/** Auth-scoped identity for the branch-runs fan-out, so one window's poll
 * collapses into the shared in-flight result for every other window. */
const branchRunsCacheKey = (repo: RepoRef, branch: string, token: string | undefined): string => {
  const credential = token ? createHash("sha256").update(token).digest("hex") : "anonymous"
  return JSON.stringify([repo.host, repositoryCacheKey(repo), branch, credential])
}

export const cachedPromise = <T>(
  cache: Map<string, { at: number; promise: Promise<T> }>,
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
  now = Date.now(),
): Promise<T> => {
  const hit = cache.get(key)
  if (hit && now - hit.at < ttlMs) return hit.promise
  const promise = load()
  cache.set(key, { at: now, promise })
  return promise
}

/** Fetch both complete API surfaces; a partial response must stay distinguishable
 * from an empty one so the caller fails closed on unknown check state. */
const fetchStatusChecks = async (
  repo: RepoRef,
  headSha: string,
  token: string | undefined,
): Promise<StatusCheckRaw> => {
  const base = `/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(headSha)}`
  const auth: Auth = async () => token
  const [statuses, checkRuns] = await Promise.all([
    loadPages<CommitStatusJson>(`${base}/statuses`, "statuses", auth),
    loadPages<CheckRunJson>(`${base}/check-runs?filter=latest`, "check_runs", auth),
  ])
  return { statuses, checkRuns }
}

const loadStatusChecks = async (
  repo: RepoRef,
  headSha: string,
  auth: Auth,
  preferCompletedOverQueued = false,
): Promise<NonNullable<PullEntity["statusChecks"]>> => {
  let token: string | undefined
  try {
    token = await auth()
  } catch {
    return unavailableStatusChecks(headSha)
  }
  const key = statusSnapshotCacheKey(repo, headSha, token)
  const load = (): Promise<StatusCheckResult> => {
    const signals: QuotaSignal[] = []
    return withQuotaCollector(async () => ({ ...await fetchStatusChecks(repo, headSha, token), signals }), signals)
  }
  const raw = await cachedPromise(statusCheckCache, key, STATUS_TTL_MS, load)
  for (const signal of raw.signals) signalQuota(signal)
  if (statusCheckCache.size > STATUS_CACHE_MAX_ENTRIES) {
    const oldest = statusCheckCache.keys().next().value
    if (oldest) statusCheckCache.delete(oldest)
  }
  const { statuses, checkRuns } = await raw
  // A cooldown-suppressed or truncated fan-out must not become a cached
  // negative snapshot; evict it so the next tick re-reads instead.
  if (!statuses || !checkRuns) statusCheckCache.delete(key)
  return combineStatusCheckResults(headSha, statuses, checkRuns, preferCompletedOverQueued)
}

const mergeMethods = (repo: RepoJson): MergeSettings => {
  const methods: MergeMethod[] = []
  if (repo.allow_merge_commit) methods.push("merge")
  if (repo.allow_squash_merge) methods.push("squash")
  if (repo.allow_rebase_merge) methods.push("rebase")
  const fallback: MergeMethod = methods.includes("squash") ? "squash" : (methods[0] ?? "merge")
  return { methods, default: fallback, deleteBranchByDefault: repo.delete_branch_on_merge }
}

// ── Caching ─────────────────────────────────────────────────────────────────
// Three tiers, by how the underlying fact changes:
// - entity snapshots (statuses, titles) change fast — short TTL;
// - branch → open-PR membership changes when PRs merge or close — medium TTL;
// - run id → PR association and repo merge policy are effectively immutable —
//   cached for the life of the process, never re-queried once learned.

const ENTITY_TTL_MS = 45_000
// Merged and closed PRs change state slowly (or never). A 5-minute cache
// avoids spending pull+reviews calls on them every 45s poll while still
// catching a reopen. Explicit merge invalidation forces a fresh confirmation.
const TERMINAL_PR_TTL_MS = 5 * 60_000
const BRANCH_PR_TTL_MS = 5 * 60_000
const MERGE_TTL_MS = 10 * 60_000
// Fixed from request start: shorter than the 30s refresh interval and shared by
// concurrent hydration paths; stale data is never used as fallback after expiry.
const STATUS_TTL_MS = 20_000
const STATUS_CACHE_MAX_ENTRIES = 512
// branchRuns fans out (runs list + jobs per run + branch PRs). Every window
// polls it on each refresh, so without a shared TTL N windows cost N× the REST
// calls and exhaust GitHub's hourly core quota. One minute spans both the 30s
// normal and 5s fast polls, so a tick reuses the fan-out instead of repeating
// it; branch rows are display/association only (merge evidence is hydrated
// directly), so bounded staleness is safe.
const BRANCH_RUNS_TTL_MS = 60_000
const BRANCH_RUNS_CACHE_MAX_ENTRIES = 256

type BranchRunsResult = { runs: RunEntity[]; prs: PullEntity[]; unavailable?: ReturnType<typeof unavailable> }

const cache = new Map<string, { at: number; entity?: Entity; credential?: string }>()
const statusCheckCache = new Map<string, { at: number; promise: Promise<StatusCheckResult> }>()
const branchRunsCache = new Map<string, { at: number; promise: Promise<BranchRunsResult> }>()
const repositoryEpochs = new Map<string, number>()
const repositoryCacheKey = (repo: RepoRef): string => `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
/** Shared identity for the single `/repos/{owner}/{repo}` payload read by both
 * merge-settings and canonical-repo resolution. */
export const repoMetadataCacheKey = (repo: RepoRef): string => repositoryCacheKey(repo)
const repositoryEpoch = (repo: RepoRef): number => repositoryEpochs.get(repositoryCacheKey(repo)) ?? 0
export const invalidatePullCacheEntries = <EntityEntry, BranchEntry>(
  entityCache: Map<string, EntityEntry>,
  branchCache: Map<string, BranchEntry>,
  repo: RepoRef,
  number: number,
): void => {
  const key = repositoryCacheKey(repo)
  entityCache.delete(`${key}#pr${number}`)
  entityCache.delete(`${key}#any${number}`)
  for (const branchKey of branchCache.keys())
    if (branchKey.toLowerCase().startsWith(`${key}:`)) branchCache.delete(branchKey)
}

const invalidatePullCaches = (repo: RepoRef, number: number): void => {
  const key = repositoryCacheKey(repo)
  repositoryEpochs.set(key, repositoryEpoch(repo) + 1)
  invalidatePullCacheEntries(cache, branchPullsCache, repo, number)
  // A merge changes the branch's PR list immediately; don't serve the pre-merge
  // fan-out for the rest of the short TTL.
  for (const cacheKey of branchRunsCache.keys())
    if (cacheKey.includes(`"${key}"`)) branchRunsCache.delete(cacheKey)
}

/** Cache lifetime for one hydrated entity: terminal PRs are stable facts. */
export const entityTtlFor = (entity: Entity | undefined): number =>
  entity?.kind === "pr" && (entity.state === "merged" || entity.state === "closed")
    ? TERMINAL_PR_TTL_MS
    : ENTITY_TTL_MS

/** Concurrent cache misses for the same identity share one in-flight read.
 * The entity cache itself only stores a value after `await load()`, so without
 * this single-flight N windows each pay for the same REST fan-out. */
interface CachedResult {
  entity: Entity | undefined
  signals: QuotaSignal[]
}

const entityPending = new Map<string, Promise<CachedResult>>()

const cached = async (
  key: string,
  repo: RepoRef,
  load: () => Promise<Entity | undefined>,
  retries = 2,
  credential = "anonymous",
): Promise<Entity | undefined> => {
  const replay = (signals: readonly QuotaSignal[]): void => {
    for (const signal of signals) signalQuota(signal)
  }
  for (;;) {
    // Recomputed on every retry so a post-invalidation caller joins the new
    // generation's promise rather than the discarded one.
    const pendingKey = `${credential}\u0000${repositoryEpoch(repo)}\u0000${key}`
    const hit = cache.get(key)
    if (hit && hit.credential === credential && Date.now() - hit.at < entityTtlFor(hit.entity)) {
      note("cache-hit", "core", "GET", normalizeRoute(key, "github"), "ok", undefined)
      return hit.entity
    }
    const pending = entityPending.get(pendingKey)
    if (pending) {
      note("shared", "core", "GET", normalizeRoute(key, "github"), "ok", undefined)
      const shared = await pending
      replay(shared.signals)
      return shared.entity
    }
    const signals: QuotaSignal[] = []
    // The load's own collector is captured in the shared promise; every caller
    // replays those signals into its own operation collector.
    const promise = withQuotaCollector(async (): Promise<CachedResult> => {
      const epoch = repositoryEpoch(repo)
      const entity = await load()
      if (epoch !== repositoryEpoch(repo)) return { entity: undefined, signals }
      // A quota-suppressed partial result is never a successful cache entry.
      if (signals.length === 0) cache.set(key, { at: Date.now(), entity, credential })
      return { entity, signals }
    }, signals)
    entityPending.set(pendingKey, promise)
    const result = await promise.finally(() => {
      if (entityPending.get(pendingKey) === promise) entityPending.delete(pendingKey)
    })
    replay(result.signals)
    if (result.entity !== undefined) return result.entity
    // Invalidated by a concurrent write: retry under the new generation.
    if (retries <= 0) return undefined
    retries--
  }
}

/** run id → PR numbers. An association learned once is a fact forever. */
const runPullsCache = new Map<string, number[]>()

const branchPullsCache = new Map<string, { at: number; prs: PullEntity[] }>()

/** One `/repos/{owner}/{repo}` payload per repo per window, shared by merge
 * settings and canonical-repo resolution. The promise cache also collapses a
 * concurrent pair of callers into a single REST read. A genuine 404 becomes a
 * cached `undefined`; a transport failure is evicted so the next tick retries. */
const repoMetadataCache = new Map<string, { at: number; promise: Promise<RepoJson | undefined> }>()

const loadRepoMetadata = (repo: RepoRef, auth: Auth): Promise<RepoJson | undefined> => {
  const key = repoMetadataCacheKey(repo)
  return cachedPromise(repoMetadataCache, key, MERGE_TTL_MS, async () => {
    const resolved = tokenAuth(await auth())
    try {
      return await request<RepoJson>(`/repos/${repo.owner}/${repo.repo}`, resolved)
    } catch {
      repoMetadataCache.delete(key)
      return undefined
    }
  })
}

const hydrateOne = async (ref: Ref & { repo: RepoRef }, auth: Auth): Promise<Entity | undefined> => {
  const base = `/repos/${ref.repo.owner}/${ref.repo.repo}`
  if (ref.kind === "run") return hydrateRun(ref.repo, ref.number, auth)

  // A PR kind is a syntactic hint, not a verified type: "PR #123" can name an
  // issue. Probe only on a miss so real PRs skip the extra round trip.
  if (ref.kind === "pr") {
    const pull = await hydratePull(ref.repo, ref.number, auth)
    if (pull) return pull
    const issue = await request<IssueJson>(`${base}/issues/${ref.number}`, auth)
    return issue && !issue.pull_request ? toIssueEntity(ref.repo, issue) : undefined
  }
  // The issues API serves both; a bare `#123` learns its kind from the payload.
  const issue = await request<IssueJson>(`${base}/issues/${ref.number}`, auth)
  if (!issue) return undefined
  if (ref.kind !== "issue" && issue.pull_request) return hydratePull(ref.repo, ref.number, auth)
  return toIssueEntity(ref.repo, issue)
}

/** Repo coordinates as GitHub spells them after renames: `html_url` carries the
 * canonical `owner/repo`, while the request ref may use a stale alias that only
 * redirects. Falls back to the request repo when the URL is missing or malformed. */
export const repoFromUrl = (url: string | undefined, fallback: RepoRef): RepoRef => {
  try {
    const parsed = new URL(url ?? "")
    const segments = parsed.pathname.split("/").filter(Boolean)
    if (segments.length >= 2 && segments[0] && segments[1])
      return { host: parsed.hostname.toLowerCase(), owner: segments[0], repo: segments[1] }
  } catch {
    // Malformed URL: keep the request repo.
  }
  return fallback
}

/** `full_name` is `owner/repo` in GitHub's canonical casing after renames. */
export const repoFromFullName = (fullName: string | undefined, fallback: RepoRef): RepoRef => {
  const parts = (fullName ?? "").split("/")
  if (parts.length === 2 && parts[0] && parts[1]) return { host: fallback.host, owner: parts[0], repo: parts[1] }
  return fallback
}

/** Exported for tests: the entity contract this provider returns for an issue. */
export const toIssueEntity = (repo: RepoRef, issue: IssueJson): IssueEntity => ({
  kind: "issue",
  provider: "github",
  repo: repoFromUrl(issue.html_url, repo),
  number: issue.number,
  title: issue.title,
  state: issue.state,
  url: issue.html_url,
  updatedAt: epoch(issue.updated_at),
})

/** GitHub's `mergeable_state`, in Muninn's terms. `clean` (or `has_hooks`,
 * which still merges) is ready; `unstable`/`unknown` are checks still settling. */
const mergeState = (pull: PullJson): MergeState | null => {
  if (pull.state === "open" && !pull.draft) {
    if (pull.mergeable_state === "clean" || pull.mergeable_state === "has_hooks") return "ready"
    if (pull.mergeable_state === "blocked") return "blocked"
    if (pull.mergeable_state === "dirty") return "conflict"
    if (pull.mergeable_state) return "pending"
  }
  return null
}

const reviewState = (reviews: ReviewJson[] | undefined): ReviewState | null => {
  if (!reviews || reviews.length === 0) return null
  // Latest submitted review per user decides; a request for changes anywhere outranks approvals.
  const latest = new Map<string, ReviewJson["state"]>()
  for (const review of reviews)
    if (review.user && review.submitted_at && review.state !== "COMMENTED" && review.state !== "PENDING")
      latest.set(review.user.login, review.state)
  const states = [...latest.values()]
  if (states.includes("CHANGES_REQUESTED")) return "changes_requested"
  if (states.includes("APPROVED")) return "approved"
  return "pending"
}

/** Exported for tests: the entity contract this provider returns for a pull. */
export const toPullEntity = (repo: RepoRef, pull: PullJson): PullEntity => ({
  kind: "pr",
  provider: "github",
  repo: repoFromUrl(pull.html_url, repo),
  number: pull.number,
  title: pull.title,
  state: pull.merged_at ? "merged" : pull.draft ? "draft" : pull.state,
  // Absent, not undefined: the response transport encodes strict JSON, and a
  // key whose value is undefined fails the whole hydrate response.
  ...(pull.merged_at ? { mergedAt: epoch(pull.merged_at) } : {}),
  headBranch: pull.head.ref,
  baseBranch: pull.base.ref,
  closes: closingIssues(pull.body),
  headSha: pull.head.sha,
  nodeId: pull.node_id,
  mergeState: mergeState(pull),
  autoMerge: pull.auto_merge?.merge_method ?? null,
  url: pull.html_url,
  reviewUrl: `${pull.html_url}/files`,
  updatedAt: epoch(pull.updated_at),
})

const REVIEW_PAGES = 5

interface ReviewHistory {
  reviews: ReviewJson[] | undefined
  /** False on truncation or any failed page — the history may be missing a
   * later dismissal or change request. Consumers must not treat it as a
   * decision, either for or against merging. */
  complete: boolean
}

/** Review history for one PR, up to a bounded page count. The latest submitted
 * review per user decides, so a truncated tail could hide a later dismissal or
 * change request. Keep whatever was fetched (a known block must survive) but
 * mark the result incomplete so no gate can rely on it as a full decision. */
const loadReviews = async (repo: RepoRef, number: number, auth: Auth): Promise<ReviewHistory> => {
  const all: ReviewJson[] = []
  try {
    for (let page = 1; page <= REVIEW_PAGES; page++) {
      const rows = await request<ReviewJson[]>(
        `/repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews?per_page=100&page=${page}`,
        auth,
      )
      if (!rows) break
      all.push(...rows)
      if (rows.length < 100) return { reviews: all, complete: true }
    }
  } catch (cause) {
    signalRateLimit(cause)
    // Fall through with whatever was read; incomplete either way.
  }
  return { reviews: all.length > 0 ? all : undefined, complete: false }
}

const hydratePull = async (repo: RepoRef, number: number, auth: Auth): Promise<PullEntity | undefined> => {
  const pull = await request<PullJson>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}`, auth)
  if (!pull) return undefined
  const entity = toPullEntity(repo, pull)
  // Reviews and commit statuses are extra reads per PR; a failing detail read
  // must not lose the PR itself, or one flaky endpoint hides the pill.
  const [reviewHistory, statusChecks, unresolvedThreads] = await Promise.all([
    loadReviews(repo, number, auth),
    shouldLoadStatusChecks(entity)
      ? loadStatusChecks(repo, pull.head.sha, auth, shouldPreferCompletedOverQueued(entity.mergeState ?? null))
      : Promise.resolve(undefined),
    entity.state === "open" && entity.nodeId ? loadUnresolvedThreads(entity.nodeId, auth) : Promise.resolve(undefined),
  ])
  return {
    ...entity,
    reviewState: reviewHistory.reviews ? reviewState(reviewHistory.reviews) : null,
    ...(reviewHistory.complete ? {} : { reviewsIncomplete: true }),
    ...(statusChecks ? { statusChecks } : {}),
    ...(unresolvedThreads !== undefined ? { unresolvedThreads } : {}),
  }
}

/**
 * Open PRs whose head matches `branch` — the association for push-triggered runs,
 * whose pull_requests array comes back empty.
 */
const pullsForBranch = async (repo: RepoRef, branch: string, auth: Auth, retries = 2): Promise<PullEntity[]> => {
  const key = `${repositoryCacheKey(repo)}:${branch}`
  const epoch = repositoryEpoch(repo)
  const hit = branchPullsCache.get(key)
  if (hit && Date.now() - hit.at < BRANCH_PR_TTL_MS) return hit.prs

  // Merged PRs must match too: a run's association outlives the merge.
  const pulls = await request<PullJson[]>(
    `/repos/${repo.owner}/${repo.repo}/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=all&per_page=5`,
    auth,
  )
  if (epoch !== repositoryEpoch(repo))
    return retries > 0 ? pullsForBranch(repo, branch, auth, retries - 1) : []
  const prs = (pulls ?? []).map((pull) => ({ ...toPullEntity(repo, pull), associationOnly: true as const }))
  branchPullsCache.set(key, { at: Date.now(), prs })
  return prs
}

/** Exported for tests: pure when `withChecks` is false — the jobs request is skipped. */
export const runEntity = async (repo: RepoRef, run: RunJson, auth: Auth, withChecks: boolean): Promise<RunEntity> => {
  let checks: RunEntity["checks"] = []
  if (withChecks) {
    // Jobs are detail, not identity: a failing jobs read must not lose the run.
    const jobs = await request<JobsJson>(
      `/repos/${repo.owner}/${repo.repo}/actions/runs/${run.id}/jobs?per_page=20`,
      auth,
    ).catch((error: unknown) => {
      if (error instanceof RateLimitError) throw error
      return undefined
    })
    checks = (jobs?.jobs ?? []).slice(0, 12).map((job) => ({ name: job.name, status: checkStatus(job) }))
  }
  return {
    kind: "run",
    provider: "github",
    repo: repoFromUrl(run.html_url, repo),
    id: run.id,
    name: run.name || run.display_title,
    headBranch: run.head_branch,
    headSha: run.head_sha,
    ...(run.workflow_id == null ? {} : { series: { key: String(run.workflow_id), sequence: run.id } }),
    status: runStatus(run),
    checks,
    pullRequests: (run.pull_requests ?? []).map((pr) => pr.number),
    url: run.html_url,
    updatedAt: epoch(run.updated_at),
  }
}

/** A directly hydrated run is cached under the ref's kind (`#run<id>`), or
 * under `#any<id>` when the transcript ref was bare. Both mean "already read". */
export const directRunKeys = (repoKey: string, id: number): readonly string[] => [
  `${repoKey}#run${id}`,
  `${repoKey}#any${id}`,
]

/** Branch-listed runs whose direct counterpart was already hydrated get their
 * checks from that entity instead of paying for a fresh `/jobs` read. */
export const shouldFetchBranchJobs = (repoKey: string, id: number, cachedKeys: ReadonlySet<string>): boolean =>
  !directRunKeys(repoKey, id).some((key) => cachedKeys.has(key))

/** Take only `checks` from the cached entity. Jobs change under a stable run
 * id; identity, status, head and time must come from the fresh list payload. */
export const withCachedChecks = (fresh: RunEntity, cached: RunEntity | undefined): RunEntity =>
  cached ? { ...fresh, checks: cached.checks } : fresh

const hydrateRun = async (repo: RepoRef, id: number, auth: Auth): Promise<RunEntity | undefined> => {
  const run = await request<RunJson>(`/repos/${repo.owner}/${repo.repo}/actions/runs/${id}`, auth)
  if (!run) return undefined
  return runEntity(repo, run, auth, true)
}

/** token from an integration connection, or the environment as fallback. */
const resolveToken = async (ctx: Plugin.Context): Promise<string | undefined> => {
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  if (fromEnv) return fromEnv

  // The GitHub CLI is the most common already-authenticated credential: use it
  // when present, before falling back to integration connections.
  const fromGh = await ghAuthToken()
  if (fromGh) return fromGh

  // The integration API is newer than some app versions; treat absence as no
  // credential rather than letting a synchronous access error reject the caller.
  // Raced with a timeout: an integration promise that never settles in some app
  // contexts must not hang the RPC (this froze refresh at "no response logged").
  try {
    const connection = await race(ctx.integration.connection.active("github"), 5_000)
    if (!connection) return undefined
    const credential = await race(ctx.integration.connection.resolve(connection), 5_000)
    return tokenFrom(credential)
  } catch {
    return undefined
  }
}

/** Resolves with the promise's value, or undefined after `ms` without settling. */
const race = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<T | undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** `gh auth token`, cached once resolved; failures share one lookup with a short cooldown. */
const GH_TOKEN_RETRY_MS = 10_000
let ghTokenCache: string | undefined = undefined
let ghTokenResolved = false
let ghTokenFailedAt = 0
let ghTokenPending: Promise<string | undefined> | undefined
const ghAuthToken = async (): Promise<string | undefined> => {
  // A success is sticky; a failure is not, so a transient startup failure (e.g.
  // keyring not ready) can recover. Concurrent callers share one in-flight
  // lookup instead of each spawning subprocesses, and failures back off briefly.
  if (ghTokenResolved) return ghTokenCache
  if (ghTokenPending) return ghTokenPending
  if (Date.now() - ghTokenFailedAt < GH_TOKEN_RETRY_MS) return undefined
  // The desktop server can run with a minimal PATH (GUI-launched): gh is often a
  // shell-version-manager shim (mise, asdf) that only a user shell resolves.
  const attempts = [
    () => exec("gh", ["auth", "token"], { timeout: 10_000 }),
    () => exec("/bin/zsh", ["-ic", "gh auth token"], { timeout: 10_000 }),
  ]
  ghTokenPending = (async () => {
    for (const run of attempts) {
      try {
        const { stdout } = await run()
        const token = stdout.trim()
        if (token) {
          ghTokenCache = token
          ghTokenResolved = true
          return token
        }
      } catch {
        // Try the next resolution strategy.
      }
    }
    ghTokenFailedAt = Date.now()
    return undefined
  })()
  try {
    return await ghTokenPending
  } finally {
    ghTokenPending = undefined
  }
}

const tokenFrom = (credential: Credential.Value | undefined): string | undefined => {
  if (!credential) return undefined
  return credential.type === "oauth" ? credential.access : credential.type === "key" ? credential.key : undefined
}

/** The uncached branch-runs fan-out. Called only through branchRunsCache, so
 * every window polling the same branch shares one set of REST calls. */
const loadBranchRuns = async (repo: RepoRef, branch: string, auth: Auth, retries = 2): Promise<BranchRunsResult> => {
  const credential = credentialAlias(activeTelemetry(), await auth())
  const epoch = repositoryEpoch(repo)
  // Runs and PRs are independent: a failing runs list must not lose the
  // branch PRs (the pill), and vice versa.
  let runs: { workflow_runs: readonly RunJson[] } | undefined
  try {
    runs = await request<{ workflow_runs: readonly RunJson[] }>(
      `/repos/${repo.owner}/${repo.repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=8`,
      auth,
    )
  } catch (error) {
    if (error instanceof RateLimitError)
      return { runs: [], prs: [], unavailable: unavailable(error) }
    runs = undefined
  }
  // A failed runs request (e.g. 404 on a private repo without access) is
  // swallowed by request() as undefined, which is otherwise
  // indistinguishable from a branch with no runs. Log the failure; an
  // empty but successful response is normal and must stay silent.
  if (runs === undefined) console.warn("[muninn] branchRuns: runs request failed", { owner: repo.owner, repo: repo.repo, branch })
  // A run hydrated directly this cycle is already in the entity cache. The GUI
  // replaces the branch-listed copy with it (window.tsx), so its `/jobs` read
  // would be thrown away. Count only fresh entries; a stale one must not lend
  // stale checks to a fresh runs-list row.
  const repoKey = repositoryCacheKey(repo)
  const cachedRunKeys = new Set(
    [...cache.entries()]
      .filter(([, entry]) => entry.entity?.kind === "run" && entry.credential === credential && Date.now() - entry.at < entityTtlFor(entry.entity))
      .map(([key]) => key),
  )
  let limited: RateLimitError | undefined
  const runEntities = (
    await Promise.all(
      (runs?.workflow_runs ?? []).map((run) => {
        const cachedRun = directRunKeys(repoKey, run.id)
          .map((key) => {
            const hit = cache.get(key)
            return cachedRunKeys.has(key) && hit?.credential === credential ? hit.entity : undefined
          })
          .find((entity): entity is RunEntity => entity?.kind === "run")
        const withChecks = shouldFetchBranchJobs(repoKey, run.id, cachedRunKeys)
        return runEntity(repo, run, auth, withChecks)
          .then((fresh) => withCachedChecks(fresh, cachedRun))
          .catch((error: unknown) => {
            if (error instanceof RateLimitError) limited ??= error
            return undefined
          })
      }),
    )
  ).filter((entity): entity is RunEntity => entity !== undefined)
  if (limited) return { runs: [], prs: [], unavailable: unavailable(limited) }
  // Branch runs are push-triggered: their pull_requests array comes back empty,
  // so query the branch's open PRs and let the GUI associate by head SHA.
  const pulls = await pullsForBranch(repo, branch, auth).catch((error: unknown) => {
    if (error instanceof RateLimitError) limited ??= error
    return [] as PullEntity[]
  })
  if (limited) return { runs: [], prs: [], unavailable: unavailable(limited) }
  // Branch-listed PRs are association-only: a full detail fan-out (pull,
  // reviews, statuses, threads) here duplicates hydration and is thrown away
  // in the GUI whenever a direct identity is hydrated. Return list rows and
  // let promotion to a display/armed identity request the detail.
  const prs = pulls.map((pull) => branchPullSnapshot(pull, undefined, undefined))
  if (epoch !== repositoryEpoch(repo))
    return retries > 0 ? loadBranchRuns(repo, branch, auth, retries - 1) : { runs: [], prs: [] }
  return { runs: runEntities, prs }
}

// ── Async merges ────────────────────────────────────────────────────────────
// The synchronous endpoint cannot merge stacked PRs (403: "Merging stacked
// PRs via this endpoint is not supported. Use the asynchronous merge
// endpoint instead"), so submissions go through `PUT .../merge-async` and
// outcomes are polled from `GET .../merge-async/{uuid}`. Accepted request UUIDs that
// Muninn itself submitted are retained for this server's lifetime: a retry
// resumes by polling the retained result instead of resubmitting and
// hoping GitHub's 409 still carries it. UUIDs from a 409 that Muninn did
// not submit are never retained or attributed — they are only observed.

interface RetainedAsyncMerge {
  uuid: string
  expectedHeadSha: string
  /** The submission's own method, caller origin, and confirmed-attempt
   * identity. A later caller on the same head may observe this request,
   * but only the original attempt may claim its outcome (audit
   * attribution, local cleanup). */
  method: MergeMethod
  via: "manual" | "armed"
  attemptId: string
}
const retainedAsyncMerges = new Map<string, RetainedAsyncMerge>()
const retainedMergeKey = (repo: RepoRef, number: number): string =>
  `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}#${number}`

/** The authoritative stack scope for one PR, from the stacks API (which
 * needs the 2026 API version). A 404 means stacks are unavailable for this
 * repository/PR — no other PR can be included. `undefined` is an unknown
 * scope (undecodable response); rate limits throw `RateLimitError` so
 * submitters can fail closed as unavailable. */
const fetchDownstackNumbers = async (repo: RepoRef, number: number, token: string | undefined): Promise<number[] | undefined> => {
  const route = normalizeRoute(`/repos/${repo.owner}/${repo.repo}/stacks`, "github")
  const gate = await acquireNoted("core", token, route, "GET", { kind: "rest", points: 1 })
  const started = Date.now()
  let response: Response
  try {
    response = await fetch(`${API}/repos/${repo.owner}/${repo.repo}/stacks?pull_request=${number}&per_page=100`, {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2026-03-10",
        "user-agent": "muninn",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    gate.release(false)
    note("fetch", "core", "GET", route, "error", token, { durationMs: Date.now() - started, inFlight: gate.inFlight })
    throw error
  }
  const durationMs = Date.now() - started
  const observed = quotaObservation(response.headers)
  noteQuota(response.headers, token, "core")
  if (response.status === 404) {
    gate.release(false)
    note("fetch", "core", "GET", route, "not-found", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    return []
  }
  if (!response.ok) {
    const message = await responseMessage(response)
    const error = rateLimitedError("core", response.status, observed.remaining, observed.reset, retrySeconds(response.headers.get("retry-after")), message, credentialAlias(activeTelemetry(), token))
    if (error) {
      note("fetch", "core", "GET", route, "rate-limited", token, { durationMs, status: response.status, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds, inFlight: gate.inFlight, ...observed })
      armCooldown(error)
      gate.release(true)
      throw error
    }
    gate.release(false)
    note("fetch", "core", "GET", route, "error", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
    throw new Error(`GitHub ${response.status} on /repos/${repo.owner}/${repo.repo}/stacks`)
  }
  gate.release(false)
  note("fetch", "core", "GET", route, "ok", token, { durationMs, status: response.status, inFlight: gate.inFlight, ...observed })
  return downstackFromStacks(await response.json().catch(() => undefined), number)
}

type MergeFailure = Extract<MergeResult, { merged: false }>

/** A failed async merge classified against a fresh pull read: the PR may
 * have merged anyway, or its head may have moved past the guarded SHA (a
 * push between submit and execution cancels the request). */
const classifyAsyncFailure = async (repo: RepoRef, number: number, expectedHeadSha: string, message: string, resolved: Auth): Promise<MergeFailure> => {
  const latest = await request<PullJson>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}`, resolved).catch(() => undefined)
  if (latest?.merged_at) {
    invalidatePullCaches(repo, number)
    return { merged: false, alreadyHandled: true }
  }
  if (latest && latest.head.sha !== expectedHeadSha) {
    invalidatePullCaches(repo, number)
    return { merged: false, headChanged: true, message }
  }
  return { merged: false, message }
}

/** Poll one async merge request until it resolves or the bounded poll
 * budget expires (still `pending`, UUID retained for the next attempt).
 * A request Muninn did not submit (`known: false`) is observed only: its
 * merge is reported already-handled and its failure external, so neither
 * audit attribution nor local cleanup can attach to it. */
const pollAsyncMerge = async (repo: RepoRef, number: number, uuid: string, expectedHeadSha: string, auth: Auth, known: boolean): Promise<MergeResult> => {
  const key = retainedMergeKey(repo, number)
  const resolved = tokenAuth(await auth())
  // Lifecycle is separate from attribution: any observer of a terminal or
  // expired result clears the matching retained UUID, so a finished
  // request can never block a fresh submission on the same head. Clearing
  // grants no claim — known=false results below stay external.
  const clearRetained = (): void => {
    if (retainedAsyncMerges.get(key)?.uuid === uuid) retainedAsyncMerges.delete(key)
  }
  const external = known ? {} : { external: true }
  // The original submission's intent rides along on known results so a
  // caller that resumed someone else's request cannot claim it as its own.
  const retained = known ? retainedAsyncMerges.get(key) : undefined
  const intent = retained && retained.uuid === uuid ? { method: retained.method, via: retained.via, attemptId: retained.attemptId } : {}
  for (let attempt = 0; attempt < ASYNC_MERGE_MAX_POLLS; attempt++) {
    await sleep(asyncMergePollDelayMs(attempt))
    let result: AsyncMergeStatus
    try {
      const body = await request<unknown>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}/merge-async/${encodeURIComponent(uuid)}`, resolved)
      if (body === undefined) {
        // The retained result expired (24h) or never existed: classify
        // against a fresh pull read, but an unconfirmed outcome stays
        // unknown — losing the status record does not prove failure.
        clearRetained()
        const message = "GitHub no longer has the async merge result and Muninn could not confirm the outcome; check the pull request before retrying"
        const classified = await classifyAsyncFailure(repo, number, expectedHeadSha, message, resolved)
        if (classified.alreadyHandled || classified.headChanged)
          return known ? { ...classified, ...intent } : { ...classified, external: true }
        return { merged: false, outcomeUnknown: true, message, attempted: known, ...external, ...intent }
      }
      result = asyncMergeResponse(body)
    } catch (error) {
      if (error instanceof RateLimitError)
        return { merged: false, unavailable: unavailable(error), pending: true, uuid, attempted: known, ...external, ...intent }
      throw error
    }
    if (result.status === "pending") continue
    if (result.status === "merged") {
      clearRetained()
      if (!known) {
        invalidatePullCaches(repo, number)
        return { merged: false, alreadyHandled: true, external: true }
      }
      invalidatePullCaches(repo, number)
      return { merged: true, ...intent }
    }
    if (result.status === "enqueued") {
      clearRetained()
      return { merged: false, enqueued: true, message: result.message, attempted: known, ...external, ...intent }
    }
    if (result.status === "failed") {
      clearRetained()
      const classified = await classifyAsyncFailure(repo, number, expectedHeadSha, result.message, resolved)
      return known ? { ...classified, ...intent } : { ...classified, external: true }
    }
    return { merged: false, message: result.message, attempted: known, ...external, ...intent }
  }
  return { merged: false, inFlight: true, pending: true, uuid, attempted: known, message: "GitHub is still merging this pull request in the background; retry to resume checking its status", ...external, ...intent }
}

/** Submit one async merge request (or resume the retained one for this
 * head). The current stack scope is established before dispatch: an
 * unknown scope, or any included PR the caller did not confirm by number,
 * fails closed without submitting. */
const submitAsyncMerge = async (
  repo: RepoRef,
  number: number,
  method: MergeMethod,
  expectedHeadSha: string,
  auth: Auth,
  beforePut: ((generation: number) => boolean) | undefined,
  options?: MergeOptions,
): Promise<MergeResult> => {
  const token = await auth()
  const resolved = tokenAuth(token)
  const suppressed = cooldownGate("core", token)
  // A resume-only caller already submitted this request earlier: a
  // submit-stage cooldown still happened after that attempt, so report it
  // attempted (without attemptId — the GUI keeps its stored attempt).
  if (suppressed) return { merged: false, unavailable: suppressed, ...(options?.resumeOnly ? { attempted: true } : {}) }
  const key = retainedMergeKey(repo, number)
  const consented = (): boolean => !beforePut || beforePut(repositoryEpoch(repo))
  const superseded: MergeFailure = { merged: false, message: "arm superseded before dispatch" }
  // Resume, never resubmit: a retained request for this exact head is
  // polled by the caller via its UUID.
  const retained = retainedAsyncMerges.get(key)
  // Resume-only callers (a GUI re-presenting its confirmed attempt) must
  // never silently submit a new request: without the matching retained
  // entry there is nothing to resume.
  if (options?.resumeOnly && (!retained || retained.attemptId !== options.attemptId || retained.expectedHeadSha !== expectedHeadSha))
    return { merged: false, attemptGone: true, attemptId: options.attemptId, message: "The pending merge request from that confirmation is no longer retained; confirm a new merge to submit it again" }
  if (retained && retained.expectedHeadSha === expectedHeadSha) {
    if (!consented()) return superseded
    return { merged: false, pending: true, uuid: retained.uuid, attempted: true, method: retained.method, via: retained.via, attemptId: retained.attemptId }
  }
  let downstack: number[] | undefined
  try {
    downstack = await fetchDownstackNumbers(repo, number, token)
  } catch (error) {
    if (error instanceof RateLimitError) return { merged: false, unavailable: unavailable(error) }
    return { merged: false, message: `Could not verify the stack scope for PR #${number}; refusing to merge without it` }
  }
  if (downstack === undefined)
    return { merged: false, message: `Could not verify the stack scope for PR #${number}; refusing to merge without it` }
  const confirmed = new Set(options?.confirmedStackNumbers ?? [])
  const unconfirmed = downstack.filter((entry) => !confirmed.has(entry))
  if (unconfirmed.length)
    return {
      merged: false,
      stackConsentRequired: true,
      message: `Merging PR #${number} would also merge ${
        unconfirmed.map((entry) => `#${entry}`).join(", ")
      } below it in the stack; confirm the full stack scope to merge it`,
    }
  if (!consented()) return superseded
  const route = normalizeRoute(`/repos/${repo.owner}/${repo.repo}/pulls/${number}/merge-async`, "github")
  let gate: FetchAcquisition
  try {
    gate = await acquireNoted("core", token, route, "PUT", { kind: "rest", points: 5, mutation: true })
  } catch (error) {
    if (error instanceof RateLimitError) return { merged: false, unavailable: unavailable(error) }
    throw error
  }
  // Consent is a dispatch-boundary contract: the gate wait can span seconds
  // (spacing/pacing/FIFO), so re-check immediately before the PUT. Abandoned
  // release hands any held probe to a follower without clearing the streak.
  if (!consented()) { gate.release(false, true); return superseded }
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "muninn",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  const started = Date.now()
  const submit = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls/${number}/merge-async`, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ sha: expectedHeadSha, merge_method: method, merge_action: "default" }),
    signal: AbortSignal.timeout(20_000),
  }).catch((error: unknown) => {
    gate.release(false)
    note("fetch", "core", "PUT", route, "error", token, { durationMs: Date.now() - started, inFlight: gate.inFlight })
    throw error
  })
  const durationMs = Date.now() - started
  const observed = quotaObservation(submit.headers)
  noteQuota(submit.headers, token, "core")
  const body: unknown = await submit.json().catch(() => undefined)
  if (!submit.ok) {
    const error = rateLimitedError("core", submit.status, observed.remaining, observed.reset, retrySeconds(submit.headers.get("retry-after")), apiErrorMessage(body), credentialAlias(activeTelemetry(), token))
    if (error) {
      note("fetch", "core", "PUT", route, "rate-limited", token, { durationMs, status: submit.status, reason: error.reason, retryAfterSeconds: error.retryAfterSeconds, inFlight: gate.inFlight, ...observed })
      armCooldown(error)
      gate.release(true)
      return { merged: false, unavailable: unavailable(error) }
    }
    gate.release(false)
    note("fetch", "core", "PUT", route, "error", token, { durationMs, status: submit.status, inFlight: gate.inFlight, ...observed })
    const parsed = asyncMergeResponse(body)
    // 409: a merge request is already pending. Resume polling it only when
    // it is the request Muninn itself submitted (retained above); an
    // unknown request is observed externally, never attributed. A pending
    // request for a different head SHA is not ours to wait on either way.
    if (submit.status === 409 && parsed.status === "pending") {
      const knownRetained = retainedAsyncMerges.get(key)
      const known = knownRetained?.uuid === parsed.uuid
      const external = known ? {} : { external: true }
      const intent = known && knownRetained ? { method: knownRetained.method, via: knownRetained.via, attemptId: knownRetained.attemptId } : {}
      if (parsed.expectedHeadSha && parsed.expectedHeadSha !== expectedHeadSha)
        return { merged: false, inFlight: true, message: "A merge for a different head SHA is already in progress on GitHub", attempted: known, ...external, ...intent }
      return { merged: false, pending: true, uuid: parsed.uuid, attempted: known, ...external, ...intent }
    }
    // Terminal for this submission only: never clear a retained UUID here —
    // it may belong to an earlier submission (e.g. a different head) whose
    // own terminal poll result is the only thing that may clear it.
    if (submit.status === 400 && parsed.status === "failed") return classifyAsyncFailure(repo, number, expectedHeadSha, parsed.message, resolved)
    const detail = `GitHub ${submit.status}: ${apiErrorMessage(body) ?? submit.statusText}`
    // Non-envelope refusals that may mean stale head or already-merged
    // (the synchronous endpoint's 409/405 heritage) get the same fresh
    // pull classification; the original detail survives when neither fits.
    if (submit.status === 405 || submit.status === 409 || submit.status === 422)
      return classifyAsyncFailure(repo, number, expectedHeadSha, detail, resolved)
    return { merged: false, message: detail }
  }
  gate.release(false)
  note("fetch", "core", "PUT", route, "ok", token, { durationMs, status: submit.status, inFlight: gate.inFlight, ...observed })
  const parsed = asyncMergeResponse(body)
  if (parsed.status === "pending") {
    const via = options?.origin ?? "manual"
    const attemptId = options?.attemptId ?? randomUUID()
    retainedAsyncMerges.set(key, { uuid: parsed.uuid, expectedHeadSha, method, via, attemptId })
    return { merged: false, pending: true, uuid: parsed.uuid, attempted: true, method, via, attemptId }
  }
  // No retained entry is cleared by this submission's response (see the
  // 409 path): only polling that UUID to a terminal result may clear it.
  if (parsed.status === "invalid") return { merged: false, message: parsed.message }
  // A merged submit result (200) means the PR was already merged before
  // this request; only a polled merge is one this attempt waited for.
  if (parsed.status === "merged") {
    invalidatePullCaches(repo, number)
    return { merged: false, alreadyHandled: true }
  }
  // Likewise an enqueued submit result (200) means the PR was already in
  // the queue before this request: observed, never Muninn's queue entry.
  if (parsed.status === "enqueued") return { merged: false, enqueued: true, external: true, message: parsed.message }
  return classifyAsyncFailure(repo, number, expectedHeadSha, parsed.message, resolved)
}

// ── The provider ────────────────────────────────────────────────────────────

export const github: SourceProvider = {
  id: "github",
  hosts: ["github.com"],

  auth: (ctx) => resolveToken(ctx as Plugin.Context),

  mergeSettings: async (repo, auth) => {
    if (cooldownGate("core", await auth())) return undefined
    const json = await loadRepoMetadata(repo, auth)
    return json ? mergeMethods(json) : undefined
  },

  canonicalRepo: async (repo, auth) => {
    if (cooldownGate("core", await auth())) return undefined
    const json = await loadRepoMetadata(repo, auth)
    if (!json?.full_name) return undefined
    return repoFromFullName(json.full_name, repo)
  },

  hydrate: async (refs, _sessionRepo, auth) => withQuotaCollector(async () => {
    let quotaFailure: RateLimitError | undefined
    const token = await auth()
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { entities: [], unresolved: refs.map((ref) => ({ ...ref })), unavailable: suppressed }
    const resolved = tokenAuth(token)
    const credential = credentialAlias(activeTelemetry(), token)
    const unique = new Map<string, Ref & { repo: RepoRef }>()
    for (const ref of refs) unique.set(`${ref.repo.owner}/${ref.repo.repo}#${ref.number}`, ref)
    const epochs = new Map<string, number>()
    for (const ref of unique.values()) epochs.set(repositoryCacheKey(ref.repo), repositoryEpoch(ref.repo))
    let error: string | undefined

    const results = await Promise.all(
      [...unique.values()].map(async (ref) => {
        try {
          const entity = await cached(
            `${repositoryCacheKey(ref.repo)}#${ref.kind ?? "any"}${ref.number}`,
            ref.repo,
            () => hydrateOne(ref, resolved),
            2,
            credential,
          )
          return { ref, entity }
        } catch (cause) {
          // One failing ref (transient 502, rate limit) must not wedge the
          // whole batch: it becomes unresolved while the rest still hydrate,
          // so a PR pill survives a bad run ref. Keep the first cause for the
          // diagnostic footer — a bad token otherwise looks like a bad ref.
          error ??= cause instanceof Error ? cause.message : String(cause)
          if (cause instanceof RateLimitError) {
            quotaFailure ??= cause
            error = cause.message
          }
          return { ref, entity: undefined }
        }
      }),
    )

    const entities: Entity[] = []
    const unresolved: (Ref & { repo: RepoRef })[] = []
    for (const result of results) {
      if (result.entity) entities.push(result.entity)
      else unresolved.push(result.ref)
    }

    // Runs belong to pull requests the session may never have mentioned. The
    // association is an immutable fact: pull_requests from the run payload, else
    // learned once from the head branch (push runs report it empty) and kept in
    // runPullsCache forever after.
    const related = new Map<string, Ref & { repo: RepoRef }>()
    for (const entity of entities) {
      if (entity.kind !== "run") continue
      const runKey = `${entity.repo.owner}/${entity.repo.repo}:${entity.id}`
      let numbers = entity.pullRequests.length > 0 ? entity.pullRequests : runPullsCache.get(runKey)
      if (!numbers) {
        const prs = await pullsForBranch(entity.repo, entity.headBranch, resolved).catch((cause: unknown) => {
          error ??= cause instanceof Error ? cause.message : String(cause)
          if (cause instanceof RateLimitError) quotaFailure ??= cause
          return []
        })
        numbers = prs.map((pr) => pr.number)
        // A suppressed/failed lookup must not become a permanent association.
        if (numbers.length > 0) runPullsCache.set(runKey, numbers)
      }
      for (const number of numbers) {
        const key = `${entity.repo.owner}/${entity.repo.repo}#${number}`
        if (![...unique.values()].some((ref) => ref.repo.owner === entity.repo.owner && ref.repo.repo === entity.repo.repo && ref.number === number))
          related.set(key, { kind: "pr", number, repo: entity.repo })
      }
    }
    const relatedEntities = await Promise.all(
      [...related.values()].map(async (ref) => {
        try {
          const entity = await cached(
            `${repositoryCacheKey(ref.repo)}#pr${ref.number}`,
            ref.repo,
            () => hydratePull(ref.repo, ref.number, resolved),
            2,
            credential,
          )
          return { entity }
        } catch (cause) {
          error ??= cause instanceof Error ? cause.message : String(cause)
          if (cause instanceof RateLimitError) quotaFailure ??= cause
          return { entity: undefined }
        }
      }),
    )
    entities.push(...relatedEntities.filter((result) => result.entity !== undefined).map((result) => result.entity!))

    const staleRepos = new Set(
      [...epochs].filter(([key, epoch]) => (repositoryEpochs.get(key) ?? 0) !== epoch).map(([key]) => key),
    )
    const collected = collectedQuota()[0]
    const quota = quotaFailure
      ? unavailable(quotaFailure)
      : collected
        ? { unavailable: true as const, reason: collected.reason, retryAfter: collected.retryAfter }
        : undefined
    if (staleRepos.size === 0)
      return {
        entities,
        unresolved,
        ...(error !== undefined ? { error } : {}),
        ...(quota ? { unavailable: quota } : {}),
      }
    return {
      entities: entities.filter((entity) => !staleRepos.has(repositoryCacheKey(entity.repo))),
      unresolved: [
        ...unresolved,
        ...[...unique.values()].filter((ref) => staleRepos.has(repositoryCacheKey(ref.repo))),
      ],
      ...(error !== undefined ? { error } : {}),
      ...(quota ? { unavailable: quota } : {}),
    }
  }),
  branchRuns: async (repo, branch, auth) => {
    let token: string | undefined
    try {
      token = await auth()
    } catch {
      return { runs: [], prs: [] }
    }
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { runs: [], prs: [], unavailable: suppressed }
    if (branchRunsCache.size >= BRANCH_RUNS_CACHE_MAX_ENTRIES) {
      const oldest = branchRunsCache.keys().next().value
      if (oldest) branchRunsCache.delete(oldest)
    }
    const key = branchRunsCacheKey(repo, branch, token)
    const result = await cachedPromise(
      branchRunsCache,
      key,
      BRANCH_RUNS_TTL_MS,
      () => loadBranchRuns(repo, branch, tokenAuth(token)),
    )
    if (result.unavailable) branchRunsCache.delete(key)
    return result
  },

  /** One fresh detail GET for the outer armed probe. No reviews, statuses,
   * threads or runs are fetched; the locked recheck remains authoritative. */
  mergeHead: async (repo, number, auth) => {
    const token = await auth()
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { unavailable: suppressed }
    try {
      const pull = await request<PullJson>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}`, tokenAuth(token))
      if (!pull) return {}
      const entity = toPullEntity(repo, pull)
      return { headSha: entity.headSha, state: entity.state }
    } catch (error) {
      if (error instanceof RateLimitError) return { unavailable: unavailable(error) }
      throw error
    }
  },

  discoverRunIds: async (repo, headSha, auth) => {
    const token = await auth()
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { runIds: [], complete: false, unavailable: suppressed }
    const resolved = tokenAuth(token)
    const runIds: number[] = []
    try {
      for (let page = 1; page <= 3; page++) {
        const result = await request<{ workflow_runs: readonly RunJson[] }>(
          `/repos/${repo.owner}/${repo.repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20&page=${page}`,
          resolved,
        )
        if (!result) return { runIds: [], complete: false }
        const rows = result.workflow_runs.filter((run) => run.head_sha === headSha)
        runIds.push(...rows.map((run) => run.id))
        // Page completion comes from the API page size, not from the count
        // after filtering by head SHA.
        if (result.workflow_runs.length < 20) return { runIds, complete: true }
      }
      return { runIds, complete: false }
    } catch (error) {
      if (error instanceof RateLimitError) return { runIds: [], complete: false, unavailable: unavailable(error) }
      return { runIds: [], complete: false }
    }
  },

  /** Fresh, uncached reads for one armed merge attempt. A display result can
   * never satisfy this path: detail, reviews, checks and threads are all read
   * now, and only a read observed for this attempt is returned. */
  mergeEvidence: async (repo, number, requiredRunIds, auth, requireThreads) => withQuotaCollector(async () => {
    const generation = repositoryEpoch(repo)
    const token = await auth()
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { runs: [], missingRunIds: [...requiredRunIds], generation, unavailable: suppressed }
    const resolved = tokenAuth(token)
    try {
      const pull = await request<PullJson>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}`, resolved)
      if (!pull) return { runs: [], missingRunIds: [...requiredRunIds], generation }
      const entity = toPullEntity(repo, pull)
      const open = entity.state === "open"
      const [reviews, checks, threads, runs] = await Promise.all([
        loadReviews(repo, number, resolved),
        open && shouldLoadStatusChecks(entity)
          ? fetchStatusChecks(repo, pull.head.sha, token).then((raw) =>
              combineStatusCheckResults(pull.head.sha, raw.statuses, raw.checkRuns, shouldPreferCompletedOverQueued(entity.mergeState ?? null)))
          : Promise.resolve(undefined),
        open && requireThreads && entity.nodeId ? loadUnresolvedThreads(entity.nodeId, resolved) : Promise.resolve(undefined),
        Promise.all(requiredRunIds.map(async (id) => {
          const run = await request<RunJson>(`/repos/${repo.owner}/${repo.repo}/actions/runs/${id}`, resolved)
          // A required run from another head is not evidence for this head.
          return run && run.head_sha === pull.head.sha ? runEntity(repo, run, resolved, false) : undefined
        })),
      ])
      return {
        pull: {
          ...entity,
          reviewState: reviews.reviews ? reviewState(reviews.reviews) : null,
          ...(reviews.complete ? {} : { reviewsIncomplete: true }),
          ...(checks ? { statusChecks: checks } : {}),
          ...(threads !== undefined ? { unresolvedThreads: threads } : {}),
        },
        runs: runs.filter((run): run is RunEntity => run !== undefined),
        missingRunIds: requiredRunIds.filter((id) => !runs.some((run) => run?.id === id)),
        generation,
        ...(collectedQuota()[0] ? { unavailable: { unavailable: true as const, ...collectedQuota()[0]! } } : {}),
      }
    } catch (error) {
      if (error instanceof RateLimitError) return { runs: [], missingRunIds: [...requiredRunIds], generation, unavailable: unavailable(error) }
      throw error
    }
  }),
  submitMerge: async (repo, number, method, expectedHeadSha, auth, beforePut, options) =>
    submitAsyncMerge(repo, number, method, expectedHeadSha, auth, beforePut, options),

  pollMerge: async (repo, number, uuid, expectedHeadSha, auth, known) =>
    pollAsyncMerge(repo, number, uuid, expectedHeadSha, auth, known),

  downstackNumbers: async (repo, number, auth) => {
    const token = await auth()
    if (cooldownGate("core", token)) return []
    try {
      // Best-effort disclosure source: an unknown scope reads as empty
      // here, but submission rechecks authoritatively and fails closed.
      return await fetchDownstackNumbers(repo, number, token) ?? []
    } catch {
      return []
    }
  },

  /** Submit then poll to a terminal result (bounded; see submitAsyncMerge).
   * The manual convenience path claims a resumed request only when it
   * presents the original confirmed attempt's identity — a second click
   * (even same method, same head) only observes the first attempt's. */
  merge: async (repo, number, method, expectedHeadSha, auth, beforePut, options) => {
    const attemptId = options?.attemptId ?? randomUUID()
    const submitted = await submitAsyncMerge(repo, number, method, expectedHeadSha, auth, beforePut, { ...options, origin: "manual", attemptId })
    if (submitted.merged || !submitted.uuid) return submitted
    if (!submitted.pending) return submitted
    const mine = submitted.external !== true && submitted.attemptId === attemptId
    return pollAsyncMerge(repo, number, submitted.uuid, expectedHeadSha, auth, mine)
  },
  retainedAttempt: (repo, number, attemptId, expectedHeadSha) => {
    const retained = retainedAsyncMerges.get(retainedMergeKey(repo, number))
    return retained?.attemptId === attemptId && retained.expectedHeadSha === expectedHeadSha
  },

  /** Arms or disarms auto-merge — merge when CI is green and required reviews pass.
   * GraphQL-only on GitHub's side; needs the PR's node id. */
  setAutoMerge: async (repo, number, enable, method, auth) => {
    const token = await auth()
    const suppressed = cooldownGate("core", token)
    if (suppressed) return { armed: false, unavailable: suppressed }
    const resolved = tokenAuth(token)
    const pull = await request<PullJson>(`/repos/${repo.owner}/${repo.repo}/pulls/${number}`, resolved)
    if (!pull?.node_id) return { armed: false, message: "pull request not found" }
    try {
      if (enable) {
        await graphql(
          "mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }",
          { id: pull.node_id, method },
          resolved,
        )
      } else {
        await graphql(
          "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
          { id: pull.node_id },
          resolved,
        )
      }
      return { armed: enable }
    } catch (error) {
      return { armed: false, message: error instanceof Error ? error.message : "auto-merge failed" }
    }
  },
}
