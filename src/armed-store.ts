/**
 * Server-authoritative state for merge-when-ready. OpenCode's server plugin
 * `ctx.storage` is durable and shared by every window; the GUI's `Store.global`
 * is window state and is only a projection of this store.
 */

import type { Plugin } from "@opencode/plugin"
import type { MergeMethod } from "./providers/types"
import type { RepoRef } from "./model"

export interface ArmRecord {
  armID: string
  repo: RepoRef
  number: number
  method: MergeMethod
  /** Revision of the required-run set captured when the arm was made. */
  requiredRev: number
}

interface ArmPolicy {
  waitForAllStatusChecks: boolean
  requireApproval: boolean
  requireResolvedThreads: boolean
  mergeMethod: MergeMethod
  rev: number
}

interface RequiredRuns {
  headSha: string
  runIds: number[]
  rev: number
}

const DEFAULT_ARM_POLICY: ArmPolicy = {
  waitForAllStatusChecks: true,
  requireApproval: false,
  requireResolvedThreads: false,
  mergeMethod: "squash",
  rev: 0,
}

const armKey = (repo: RepoRef, number: number): string =>
  `arms/${repo.host}/${repo.owner}/${repo.repo}/${number}`
const requiredKey = (repo: RepoRef, number: number): string =>
  `arms/required/${repo.host}/${repo.owner}/${repo.repo}/${number}`
const landedKey = (repo: RepoRef, number: number): string =>
  // Top-level prefix, NOT under arms/: tombstones accumulate unboundedly
  // over years and must never crowd live arm records out of readArms'
  // single scan page.
  `landed/${repo.host}/${repo.owner}/${repo.repo}/${number}`
const POLICY_KEY = "arms/policy"

/** Durable evidence of which arm landed a merge, written before the arm
 * is cleared — only for outcomes attributable to that arm's own completed
 * merge (never queue admission, observation, or another attempt's
 * outcome). Without it, after the arm is gone no reader can tell the
 * landing arm from a superseded one — the GUI uses it to keep/revoke
 * quarantine consent recorded under an arm ID. One record per PR (latest
 * attributable landing wins), retention-bounded on read. */
export interface LandedArm {
  armID: string
  repo: RepoRef
  number: number
  at: number
}

export const LANDED_ARM_RETENTION_MS = 30 * 24 * 60 * 60_000

type JsonValue = Parameters<Plugin.Context["storage"]["set"]>[1]

const compact = <T extends object>(value: T): JsonValue =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as JsonValue

/** Serializes every mutation of one repo/PR arm. An arm-ID comparison and the
 * deletion it guards must happen inside the same boundary, or a re-arm between
 * them can be deleted by a stale disarm. */
const locks = new Map<string, Promise<unknown>>()
export const withArmLock = async <T>(repo: RepoRef, number: number, mutate: () => Promise<T>): Promise<T> => {
  const key = armKey(repo, number)
  const prior = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const chain = prior.then(() => gate)
  locks.set(key, chain)
  await prior
  try {
    return await mutate()
  } finally {
    release()
    void chain.then(() => { if (locks.get(key) === chain) locks.delete(key) })
  }
}

const isRepoRef = (value: unknown): value is RepoRef => {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.host === "string" && typeof candidate.owner === "string" && typeof candidate.repo === "string"
}

const isArm = (value: unknown): value is ArmRecord => {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.armID === "string" && isRepoRef(candidate.repo) &&
    typeof candidate.number === "number" &&
    typeof candidate.requiredRev === "number" &&
    ["merge", "squash", "rebase"].includes(String(candidate.method))
}

export const readArms = async (ctx: Plugin.Context): Promise<ArmRecord[]> => {
  const page = await ctx.storage.scan({ prefix: "arms/", limit: 1_000 })
  const arms: ArmRecord[] = []
  for (const entry of page.entries) {
    if (entry.key === POLICY_KEY || entry.key.startsWith("arms/required/")) continue
    if (isArm(entry.value)) arms.push(entry.value)
  }
  return arms
}

const isLandedArm = (value: unknown): value is LandedArm => {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.armID === "string" && candidate.armID !== "" && isRepoRef(candidate.repo) &&
    typeof candidate.number === "number" && typeof candidate.at === "number"
}

/** Records which arm landed this PR's merge, under the arm lock, before
 * the caller clears the arm. Failures are the caller's to tolerate: the
 * arm is cleared regardless, and missing evidence only costs the GUI its
 * unattended-quarantine shortcut (it prompts instead). */
export const recordLandedArm = async (ctx: Plugin.Context, arm: ArmRecord): Promise<void> =>
  withArmLock(arm.repo, arm.number, () =>
    ctx.storage.set(landedKey(arm.repo, arm.number), compact({ armID: arm.armID, repo: arm.repo, number: arm.number, at: Date.now() })))

export const readLandedArms = async (ctx: Plugin.Context, now: number = Date.now()): Promise<LandedArm[]> => {
  const cutoff = now - LANDED_ARM_RETENTION_MS
  const landed: LandedArm[] = []
  const seen = new Set<string>()
  let after: string | undefined
  for (;;) {
    const page = await ctx.storage.scan({ prefix: "landed/", limit: 1_000, ...(after !== undefined ? { after } : {}) })
    for (const entry of page.entries) {
      if (!isLandedArm(entry.value)) continue
      if (entry.value.at >= cutoff) {
        landed.push(entry.value)
        continue
      }
      // Prune expired tombstones so they cannot crowd fresh records out
      // of later scan pages. Best-effort: a failed delete leaves the key
      // for a later read and never suppresses valid evidence. Expiry is
      // rechecked under the arm lock so a tombstone rewritten since the
      // scan was taken is never deleted.
      await withArmLock(entry.value.repo, entry.value.number, async () => {
        const current = await ctx.storage.get(entry.key)
        if (isLandedArm(current) && current.at < cutoff) await ctx.storage.remove(entry.key)
      }).catch(() => undefined)
    }
    if (!page.next || seen.has(page.next)) break
    seen.add(page.next)
    after = page.next
  }
  return landed
}

export const readArm = async (ctx: Plugin.Context, repo: RepoRef, number: number): Promise<ArmRecord | undefined> => {
  const value = await ctx.storage.get(armKey(repo, number))
  return isArm(value) ? value : undefined
}

export const writeArm = async (ctx: Plugin.Context, arm: ArmRecord): Promise<void> =>
  withArmLock(arm.repo, arm.number, () => ctx.storage.set(armKey(arm.repo, arm.number), compact(arm)))

/** Atomic disarm: the arm-ID check and deletion share one mutation boundary. */
export const disarmArm = async (ctx: Plugin.Context, repo: RepoRef, number: number, armID: string): Promise<boolean> =>
  withArmLock(repo, number, async () => {
    const value = await ctx.storage.get(armKey(repo, number))
    if (!isArm(value) || value.armID !== armID) return false
    await ctx.storage.remove(armKey(repo, number))
    await ctx.storage.remove(requiredKey(repo, number))
    return true
  })

export const readPolicy = async (ctx: Plugin.Context): Promise<ArmPolicy> => {
  const value = await ctx.storage.get(POLICY_KEY)
  if (!value || typeof value !== "object") return DEFAULT_ARM_POLICY
  const candidate = value as Record<string, unknown>
  const method = ["merge", "squash", "rebase"].includes(String(candidate.mergeMethod))
    ? candidate.mergeMethod as MergeMethod
    : DEFAULT_ARM_POLICY.mergeMethod
  return {
    waitForAllStatusChecks: typeof candidate.waitForAllStatusChecks === "boolean" ? candidate.waitForAllStatusChecks : true,
    requireApproval: typeof candidate.requireApproval === "boolean" ? candidate.requireApproval : false,
    requireResolvedThreads: typeof candidate.requireResolvedThreads === "boolean" ? candidate.requireResolvedThreads : false,
    mergeMethod: method,
    rev: typeof candidate.rev === "number" ? candidate.rev : 0,
  }
}

let policyWrites: Promise<unknown> = Promise.resolve()
/** Policy updates and armed PUT dispatches share this boundary so a stricter
 * policy cannot land between final authorization and the write. */
export const withPolicyLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  const prior = policyWrites
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  policyWrites = prior.then(() => gate)
  await prior
  try {
    return await fn()
  } finally {
    release()
  }
}

/** Caller must already hold the policy lock. */
export const writePolicyLocked = (ctx: Plugin.Context, next: Omit<ArmPolicy, "rev">): Promise<ArmPolicy> =>
  commitPolicy(ctx, next)

export const policyEqual = (left: Omit<ArmPolicy, "rev">, right: Omit<ArmPolicy, "rev">): boolean =>
  left.waitForAllStatusChecks === right.waitForAllStatusChecks &&
  left.requireApproval === right.requireApproval &&
  left.requireResolvedThreads === right.requireResolvedThreads &&
  left.mergeMethod === right.mergeMethod

/** Pure policy transition: missing or changed settings produce the next
 * durable record; stored identical settings produce no write at all. */
export const nextPolicyRecord = (
  current: { policy: ArmPolicy; stored: boolean } | undefined,
  desired: Omit<ArmPolicy, "rev">,
): { write: boolean; policy: ArmPolicy } => {
  if (!current) return { write: true, policy: { ...desired, rev: 1 } }
  if (current.stored && policyEqual(current.policy, desired)) return { write: false, policy: current.policy }
  return { write: true, policy: { ...desired, rev: current.policy.rev + 1 } }
}

export const hasPolicy = async (ctx: Plugin.Context): Promise<boolean> =>
  (await ctx.storage.get(POLICY_KEY)) !== undefined

/** One read distinguishes a missing record from an unreadable one. A storage
 * error must not be mistaken for "no policy" (which would skip the revision
 * check) or for a policy conflict (which would trigger a tight retry loop). */
export const readPolicyState = async (ctx: Plugin.Context): Promise<{ policy: ArmPolicy; stored: boolean } | undefined> => {
  const raw = await ctx.storage.get(POLICY_KEY)
  if (raw === undefined) return { policy: DEFAULT_ARM_POLICY, stored: false }
  if (!raw || typeof raw !== "object") return undefined
  const candidate = raw as Record<string, unknown>
  const method = ["merge", "squash", "rebase"].includes(String(candidate.mergeMethod))
    ? candidate.mergeMethod as MergeMethod
    : DEFAULT_ARM_POLICY.mergeMethod
  return {
    stored: true,
    policy: {
      waitForAllStatusChecks: typeof candidate.waitForAllStatusChecks === "boolean" ? candidate.waitForAllStatusChecks : true,
      requireApproval: typeof candidate.requireApproval === "boolean" ? candidate.requireApproval : false,
      requireResolvedThreads: typeof candidate.requireResolvedThreads === "boolean" ? candidate.requireResolvedThreads : false,
      mergeMethod: method,
      rev: typeof candidate.rev === "number" ? candidate.rev : 0,
    },
  }
}

const commitPolicy = async (ctx: Plugin.Context, desired: Omit<ArmPolicy, "rev">): Promise<ArmPolicy> => {
  const current = await readPolicyState(ctx)
  const next = nextPolicyRecord(current, desired)
  // A missing record is distinct from stored defaults: the first write is
  // durable even when it equals the defaults. Identical stored settings are
  // a true no-op.
  if (!next.write) return next.policy
  await ctx.storage.set(POLICY_KEY, compact(next.policy))
  // Arms read the current policy on each fresh attempt; no per-arm rewrite.
  return next.policy
}

export const readRequiredRuns = async (ctx: Plugin.Context, repo: RepoRef, number: number): Promise<RequiredRuns | undefined> => {
  const value = await ctx.storage.get(requiredKey(repo, number))
  if (!value || typeof value !== "object") return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.headSha !== "string" || !Array.isArray(candidate.runIds)) return undefined
  return {
    headSha: candidate.headSha,
    runIds: candidate.runIds.filter((id): id is number => typeof id === "number"),
    rev: typeof candidate.rev === "number" ? candidate.rev : 0,
  }
}

/** Pure same-head transition: the set only grows; a head change resets it. */
export const mergeRunSet = (
  previous: RequiredRuns | undefined,
  headSha: string,
  incoming: readonly number[],
): { runIds: number[]; unchanged: boolean } => {
  const sameHead = previous?.headSha === headSha
  const merged = [...new Set([...(sameHead ? previous?.runIds ?? [] : []), ...incoming])]
    .filter((id) => Number.isSafeInteger(id))
  return {
    runIds: merged,
    unchanged: sameHead && merged.length === (previous?.runIds.length ?? 0) && merged.every((id, index) => id === previous?.runIds[index]),
  }
}

type RequiredWriteMode = "grow-idempotent" | "authoritative"

/** Pure revision transition. The grow path skips an unchanged write; the
 * authoritative dispatch path always advances the revision and both records. */
export const nextRequired = (
  previous: RequiredRuns | undefined,
  headSha: string,
  runIds: readonly number[],
  mode: RequiredWriteMode,
): { headSha: string; runIds: number[]; rev: number; write: boolean } => {
  const merged = mergeRunSet(previous, headSha, runIds)
  const rev = (previous?.rev ?? 0) + 1
  if (mode === "authoritative") return { headSha, runIds: merged.runIds, rev, write: true }
  if (merged.unchanged && previous) return { headSha, runIds: merged.runIds, rev: previous.rev, write: false }
  return { headSha, runIds: merged.runIds, rev, write: true }
}

/** A captured arm may only be committed while it is still the live consent. */
export const canCommitArm = (currentArmID: string | undefined, expectedArmID: string): boolean =>
  currentArmID === expectedArmID && expectedArmID !== ""

/** A revision mismatch means the durable arm and its requirements are split. */
export const needsRequirementRepair = (arm: ArmRecord, required: RequiredRuns | undefined): boolean =>
  required === undefined || required.headSha === "" || required.rev !== arm.requiredRev

/** Requirements only ever grow for one head; a GUI payload cannot shrink the
 * server's set. A head change resets the set and bumps the revision. */
export const mergeRequiredRuns = async (
  ctx: Plugin.Context,
  repo: RepoRef,
  number: number,
  headSha: string,
  runIds: readonly number[],
): Promise<RequiredRuns> => {
  return withArmLock(repo, number, async () => {
    const previous = await readRequiredRuns(ctx, repo, number)
    const next = nextRequired(previous, headSha, runIds, "grow-idempotent")
    if (!next.write && previous) return previous
    const record: RequiredRuns = { headSha: next.headSha, runIds: next.runIds, rev: next.rev }
    await ctx.storage.set(requiredKey(repo, number), compact(record))
    return record
  })
}

/** Commits discovered requirements and the arm's revision under one boundary,
 * conditional on the exact arm ID. A disarm/re-arm between discovery and
 * commit cannot be overwritten by the stale attempt. */
/** Caller must already hold the arm lock. */
export const commitArmRequirementsLocked = async (
  ctx: Plugin.Context,
  repo: RepoRef,
  number: number,
  armID: string,
  headSha: string,
  runIds: readonly number[],
): Promise<RequiredRuns | undefined> => {
  const raw = await ctx.storage.get(armKey(repo, number))
  if (!isArm(raw) || !canCommitArm(raw.armID, armID)) return undefined
  const previous = await readRequiredRuns(ctx, repo, number)
  const next = nextRequired(previous, headSha, runIds, "authoritative")
  const record: RequiredRuns = { headSha: next.headSha, runIds: next.runIds, rev: next.rev }
  await ctx.storage.set(requiredKey(repo, number), compact(record))
  const current: ArmRecord = raw
  await ctx.storage.set(armKey(repo, number), compact({ ...current, requiredRev: record.rev }))
  return record
}

export const commitArmRequirements = (
  ctx: Plugin.Context,
  repo: RepoRef,
  number: number,
  armID: string,
  headSha: string,
  runIds: readonly number[],
): Promise<RequiredRuns | undefined> =>
  withArmLock(repo, number, () => commitArmRequirementsLocked(ctx, repo, number, armID, headSha, runIds))
