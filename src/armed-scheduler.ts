/**
 * Window-independent executor for merge-when-ready. Arms, policy and required
 * runs live in server storage; final authorization and PUT dispatch share the
 * arm and policy mutation boundaries, and merge evidence is always read fresh
 * rather than reusing a display result.
 */

import type { Plugin } from "@opencode/plugin"
import { mergeEvidenceSufficient, mergeReadyEvidence } from "./model"
import {
  commitArmRequirements,
  commitArmRequirementsLocked,
  disarmArm,
  hasPolicy,
  needsRequirementRepair,
  withArmLock,
  withPolicyLock,
  readArm,
  readArms,
  readPolicy,
  readRequiredRuns,
  type ArmRecord,
} from "./armed-store"
import { coordinateMerge } from "./merge-coordinator"
import type { SourceProvider, Auth, MergeResult, UnavailableResult } from "./providers/types"
import { withTelemetry } from "./telemetry"

const TICK_MS = 30_000
const MIN_BACKOFF_MS = 5_000

export interface ArmedScheduler {
  start(): void
  stop(): void
  tick(): Promise<void>
}

interface Discovery {
  runIds: number[]
  complete: boolean
  unavailable?: UnavailableResult
}

export const createArmedScheduler = (
  ctx: Plugin.Context,
  source: SourceProvider,
  auth: Auth,
): ArmedScheduler => {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  const deferredUntil = new Map<string, number>()
  const keyOf = (arm: ArmRecord): string =>
    `${arm.repo.host}/${arm.repo.owner}/${arm.repo.repo}#${arm.number}`

  const schedule = (): void => {
    if (disposed) return
    if (timer) clearTimeout(timer)
    const soonest = Math.min(...deferredUntil.values(), Number.POSITIVE_INFINITY)
    const wait = Number.isFinite(soonest) ? Math.max(MIN_BACKOFF_MS, Math.min(TICK_MS, soonest - Date.now())) : TICK_MS
    timer = setTimeout(() => {
      void tick()
        .catch((error: unknown) => console.warn("[muninn] armed scheduler tick failed", error))
        .finally(() => {
          if (!disposed) schedule()
        })
    }, wait)
  }

  /** Run sets are always read fresh for a gate decision: a cached list could
   * miss a failing run that started seconds before the write. */
  const discover = async (arm: ArmRecord, headSha: string): Promise<Discovery> =>
    source.discoverRunIds(arm.repo, headSha, auth)
      .catch((): Discovery => ({ runIds: [], complete: false }))

  const stillConsented = async (arm: ArmRecord): Promise<boolean> => {
    const current = await readArm(ctx, arm.repo, arm.number)
    return current !== undefined && current.armID === arm.armID && current.method === arm.method
  }

  const tick = async (): Promise<void> => {
    if (running || disposed) return
    running = true
    try {
      await withTelemetry({ operation: "armed-scheduler", trigger: "recovery", cadence: "single" }, async () => {
        const arms = await readArms(ctx)
        // No durable policy means no authorized gate: fail closed until the
        // GUI or an arm RPC commits one.
        if (!await hasPolicy(ctx).catch(() => false)) return
        const policy = await readPolicy(ctx).catch(() => undefined)
        if (!policy) return
        for (const stored of arms) {
          if (disposed) return
          const key = keyOf(stored)
          if ((deferredUntil.get(key) ?? 0) > Date.now()) continue
          deferredUntil.delete(key)
          try {
          if (!await stillConsented(stored).catch(() => false)) continue
          const arm = await readArm(ctx, stored.repo, stored.number)
          if (!arm) continue
          let required = await readRequiredRuns(ctx, arm.repo, arm.number)

          // Outer probe is one fresh GET; full evidence is only fetched under
          // the locks at dispatch.
          const probe = await source.mergeHead(arm.repo, arm.number, auth)
          if (probe.unavailable) {
            deferredUntil.set(key, probe.unavailable.retryAfter + 1_000)
            continue
          }
          if (!probe.headSha || !probe.state) continue
          const pull = { headSha: probe.headSha, state: probe.state }
          if (pull.state === "merged" || pull.state === "closed") {
            await disarmArm(ctx, arm.repo, arm.number, arm.armID)
            continue
          }

          const head = pull.headSha
          if (needsRequirementRepair(arm, required) || required!.headSha !== head) {
            // Establish or repair requirements from verified server evidence.
            // A complete empty discovery is authoritative and reaches the gate.
            const found = await discover(arm, head)
            if (found.unavailable) {
              deferredUntil.set(key, found.unavailable.retryAfter + 1_000)
              continue
            }
            if (!found.complete) {
              deferredUntil.set(key, Date.now() + Math.max(MIN_BACKOFF_MS, TICK_MS))
              continue
            }
            const committed = await commitArmRequirements(ctx, arm.repo, arm.number, arm.armID, head, found.runIds)
            if (!committed) continue
            continue
          }
          // Readiness is judged only after the single locked discovery below:
          // a newer same-head run may supersede a tracked failure.

          // Both mutation boundaries are held across final authorization and
          // dispatch: neither a disarm nor a policy change can interleave.
          const result: MergeResult = await withPolicyLock(() => withArmLock(arm.repo, arm.number, async () => {
            const current = await readArm(ctx, arm.repo, arm.number).catch(() => undefined)
            if (!current || current.armID !== arm.armID || current.method !== arm.method) return { merged: false, message: "arm superseded" }
            if (!await hasPolicy(ctx).catch(() => false)) return { merged: false, message: "policy unavailable" }
            const currentPolicy = await readPolicy(ctx).catch(() => undefined)
            if (!currentPolicy) return { merged: false, message: "policy unavailable" }
            const currentRequired = await readRequiredRuns(ctx, arm.repo, arm.number)
            if (!currentRequired || currentRequired.rev !== required!.rev || currentRequired.headSha !== head)
              return { merged: false, message: "required runs changed" }
            // One authoritative discovery at the dispatch boundary. GitHub's
            // run list is outside our locks, so it must be read here.
            const latest = await discover(arm, head)
            if (latest.unavailable) return { merged: false, unavailable: latest.unavailable }
            if (!latest.complete) {
              deferredUntil.set(key, Date.now() + Math.max(MIN_BACKOFF_MS, TICK_MS))
              return { merged: false, message: "run discovery incomplete" }
            }
            if (latest.runIds.some((id) => !currentRequired.runIds.includes(id))) {
              await commitArmRequirementsLocked(ctx, arm.repo, arm.number, arm.armID, head, latest.runIds)
              return { merged: false, message: "run set expanded" }
            }
            const recheck = await source.mergeEvidence(
              arm.repo, arm.number, currentRequired.runIds, auth, currentPolicy.requireResolvedThreads,
            )
            if (recheck.unavailable) return { merged: false, unavailable: recheck.unavailable }
            if (!recheck.pull || recheck.pull.headSha !== head)
              return { merged: false, message: "evidence changed" }
            const recheckReady = mergeReadyEvidence(recheck.pull, recheck.runs, currentPolicy.waitForAllStatusChecks, currentPolicy.requireApproval, currentPolicy.requireResolvedThreads)
            if (!mergeEvidenceSufficient(recheck.missingRunIds, recheckReady))
              return { merged: false, message: "evidence no longer ready" }
            const beforePut = (generation: number): boolean =>
              !disposed && generation === recheck.generation && current.armID === arm.armID
            return coordinateMerge(
              `${arm.repo.host.toLowerCase()}/${arm.repo.owner.toLowerCase()}/${arm.repo.repo.toLowerCase()}#${arm.number}`,
              head,
              () => source.merge(arm.repo, arm.number, arm.method, head, auth, beforePut),
            )
          }))
          if ("unavailable" in result && result.unavailable) {
            deferredUntil.set(key, result.unavailable.retryAfter + 1_000)
            continue
          }
          // Enqueued hands the PR to the forge's merge queue, which owns the
          // outcome now; retrying would only re-report the same queue entry.
          if (result.merged || result.alreadyHandled || result.enqueued) {
            await disarmArm(ctx, arm.repo, arm.number, arm.armID)
            continue
          }
          deferredUntil.set(key, Date.now() + Math.max(MIN_BACKOFF_MS, TICK_MS))
          } catch (error) {
            // One broken arm (network blip, storage error) must not starve the
            // others or reject the timer-owned promise.
            console.warn("[muninn] armed scheduler arm failed", { key, error })
            deferredUntil.set(key, Date.now() + TICK_MS)
          }
        }
      })
    } finally {
      running = false
    }
  }

  return {
    start: schedule,
    stop: () => {
      disposed = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
    tick,
  }
}
