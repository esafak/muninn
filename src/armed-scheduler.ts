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
  clearSubmittedArm,
  markArmSubmittedLocked,
  readSubmittedArm,
  submittedMarkerBlocksDispatch,
  submittedMarkerStale,
  settleArmSubmission,
  settleArmSubmissionLocked,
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
import { armSubmissionOutcome, pollSubmissionOutcome } from "./local-cleanup"
import { coordinateMerge } from "./merge-coordinator"
import type { SourceProvider, Auth, MergeResult, UnavailableResult } from "./providers/types"
import { withTelemetry } from "./telemetry"

const TICK_MS = 30_000
const MIN_BACKOFF_MS = 5_000
/** Cap for the per-arm full-check backoff below: an arm whose head and
 * not-ready verdict are unchanged re-runs the expensive discover+evidence
 * fan-out at most every 5 minutes instead of every 30s tick. */
const FULL_CHECK_MAX_MS = 300_000

/** Delay before the next full evidence check after `strikes` consecutive
 * not-ready/incomplete verdicts at the same head: 30s doubling to the cap.
 * Pure so the curve is pinned by tests; the per-arm strike count lives in
 * the scheduler closure. */
export const fullCheckBackoffMs = (strikes: number): number =>
  Math.min(FULL_CHECK_MAX_MS, TICK_MS * 2 ** Math.max(0, strikes - 1))
/** An arm that would merge a stack without consent can only proceed after a
 * manual, scope-confirmed merge changes the stack — retrying the full
 * evidence path every tick would just burn quota. */
const STACK_CONSENT_DEFER_MS = 10 * 60_000

interface ArmedScheduler {
  start(): void
  stop(): void
  tick(): Promise<void>
}

interface Discovery {
  runIds: number[]
  complete: boolean
  unavailable?: UnavailableResult
}

/** Stable attempt identity for one arm at one head: resumed ticks must
 * present the SAME attempt identity as the original submission or the
 * provider treats our own retained request as someone else's (external,
 * unattributable) and no landed evidence can ever be recorded for
 * merges spanning poll windows. Unique per arm+head — manual attempts
 * carry random UUIDs, replacement arms carry different arm IDs. */
export const armDispatchAttemptId = (armID: string, headSha: string): string => `${armID}:${headSha}`

export const createArmedScheduler = (
  ctx: Plugin.Context,
  source: SourceProvider,
  auth: Auth,
): ArmedScheduler => {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  const deferredUntil = new Map<string, number>()
  /** Consecutive not-ready/incomplete full checks per arm at one head.
   * Drives the capped backoff between expensive discover+evidence passes;
   * a head change resets the count (the next non-deferred tick's fresh probe sees the push),
   * and settlement/disarm prunes the entry with the deferrals below. */
  const fullCheckStrikes = new Map<string, { headSha: string; strikes: number }>()
  const nextFullCheckDelay = (dkey: string, headSha: string): number => {
    const previous = fullCheckStrikes.get(dkey)
    const strikes = previous?.headSha === headSha ? previous.strikes + 1 : 1
    fullCheckStrikes.set(dkey, { headSha, strikes })
    return fullCheckBackoffMs(strikes)
  }
  /** Arms with a background result poll in flight: ticks skip them until
   * the poll settles, so one accepted merge is never submitted twice. */
  const pollingKeys = new Set<string>()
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

  /** Poll an accepted merge request outside the policy/arm locks and the
   * serial tick loop: GitHub owns the request once submitted, so waiting
   * for it must not block disarming, policy changes, or other arms. The
   * next tick resumes a still-pending request (the provider retained its
   * UUID) and polls again from there. */
  const launchPoll = (arm: ArmRecord, head: string, uuid: string, known: boolean): void => {
    const key = keyOf(arm)
    const dkey = `${key}@${arm.armID}`
    if (pollingKeys.has(key)) return
    pollingKeys.add(key)
    void (async (): Promise<void> => {
      try {
        const result = await source.pollMerge(arm.repo, arm.number, uuid, head, auth, known)
        if (disposed) return
        if ("unavailable" in result && result.unavailable) {
          deferredUntil.set(dkey, result.unavailable.retryAfter + 1_000)
          return
        }
        // Settle every terminal poll outcome under the per-PR lock so the
        // exact arm's submission marker can never stay `submitted` after
        // the request finished: only a known (our retained UUID) completed
        // merge writes the landed tombstone — alreadyHandled/external
        // observations and queue admission settle without one, and a
        // terminal failure/disappearance clears the marker while keeping
        // the arm for a fresh retry. Still-pending polls keep the marker
        // and defer; thrown/unavailable polls above already deferred as
        // transient evidence that proves nothing about the request.
        const outcome = pollSubmissionOutcome(result, known)
        if (outcome === "submitted") {
          deferredUntil.set(dkey, Date.now() + TICK_MS)
          return
        }
        await settleArmSubmission(ctx, arm, outcome).catch(() => undefined)
        if (outcome === "failed") deferredUntil.set(dkey, Date.now() + TICK_MS)
        return
      } catch (error) {
        if (!disposed) {
          console.warn("[muninn] armed scheduler result poll failed", { key, error })
          deferredUntil.set(dkey, Date.now() + TICK_MS)
        }
      } finally {
        pollingKeys.delete(key)
      }
    })()
  }

  const tick = async (): Promise<void> => {
    if (running || disposed) return
    running = true
    try {
      await withTelemetry({ operation: "armed-scheduler", trigger: "recovery", cadence: "single" }, async () => {
        const arms = await readArms(ctx)
        // Prune deferrals for arm IDs no longer listed (disarmed/re-armed):
        // schedule() derives its cadence from every entry, and a stale
        // expired key would otherwise force permanent 5s ticks.
        const activeDeferKeys = new Set(arms.map((arm) => `${keyOf(arm)}@${arm.armID}`))
        for (const deferKey of deferredUntil.keys())
          if (!activeDeferKeys.has(deferKey)) deferredUntil.delete(deferKey)
        for (const strikeKey of fullCheckStrikes.keys())
          if (!activeDeferKeys.has(strikeKey)) fullCheckStrikes.delete(strikeKey)
        // No durable policy means no authorized gate: fail closed until the
        // GUI or an arm RPC commits one.
        if (!await hasPolicy(ctx).catch(() => false)) return
        const policy = await readPolicy(ctx).catch(() => undefined)
        if (!policy) return
        for (const stored of arms) {
          if (disposed) return
          const key = keyOf(stored)
          const dkey = `${key}@${stored.armID}`
          if (pollingKeys.has(key)) continue
          if ((deferredUntil.get(dkey) ?? 0) > Date.now()) continue
          deferredUntil.delete(dkey)
          try {
          if (!await stillConsented(stored).catch(() => false)) continue
          const arm = await readArm(ctx, stored.repo, stored.number)
          if (!arm) continue
          let required = await readRequiredRuns(ctx, arm.repo, arm.number)

          // Outer probe is one fresh GET; full evidence is only fetched under
          // the locks at dispatch.
          const probe = await source.mergeHead(arm.repo, arm.number, auth)
          if (probe.unavailable) {
            deferredUntil.set(dkey, probe.unavailable.retryAfter + 1_000)
            continue
          }
          if (!probe.headSha || !probe.state) continue
          const pull = { headSha: probe.headSha, state: probe.state }
          if (pull.state === "merged" || pull.state === "closed") {
            // Observation is not attribution: a probe seeing the PR merged
            // proves nothing about which arm (or human) merged it, so no
            // landed evidence is recorded here — the GUI prompts instead of
            // skipping its quarantine confirmation on a guess. The one
            // exception is our own retained submission for this exact
            // arm+head finishing between poll windows: resume polling that
            // exact UUID so its attributable completed outcome can record
            // the tombstone before the arm is cleared. resumeOnly makes a
            // fresh PUT impossible even if the retained request vanished
            // between the check and the call; retryable failures (thrown
            // transport, quota unavailable) back off instead of disarming
            // and losing the recovery chance. Only a pending resume whose
            // returned attempt identity matches ours is polled; anything
            // else (attemptGone, external, mismatch) falls through to the
            // plain disarm with no evidence recorded.
            let probeOutcome: "landed" | "unattributed" = "unattributed"
            if (pull.state === "merged") {
              const attemptId = armDispatchAttemptId(arm.armID, pull.headSha)
              if (source.retainedAttempt?.(arm.repo, arm.number, attemptId, pull.headSha)) {
                const resumed = await source.submitMerge(arm.repo, arm.number, arm.method, pull.headSha, auth, undefined, { origin: "armed", attemptId, resumeOnly: true }).catch(() => undefined)
                if (!resumed) {
                  deferredUntil.set(dkey, Date.now() + TICK_MS)
                  continue
                }
                if (!resumed.merged && resumed.unavailable) {
                  deferredUntil.set(dkey, resumed.unavailable.retryAfter + 1_000)
                  continue
                }
                if (!resumed.merged && resumed.pending && resumed.uuid && resumed.attemptId === attemptId) {
                  launchPoll(arm, pull.headSha, resumed.uuid, resumed.external !== true)
                  continue
                }
                // A resumed completed merge carrying this attempt identity
                // is attributable; anything else falling through is a plain
                // observation and settles without a tombstone below.
                if (resumed.merged && resumed.attemptId === attemptId) probeOutcome = "landed"
              }
            }
            // Observation settles the exact arm (marker cleared, matching
            // arm removed, tombstone only for the attributable resume
            // above) so a submitted marker can never strand the arm.
            await settleArmSubmission(ctx, arm, probeOutcome)
            continue
          }

          const head = pull.headSha
          // A persisted submission marker whose submitted head has
          // positively advanced would strand `disarm` on "submitted"
          // forever on an open PR (the forge can no longer land the old
          // SHA): clear the exact arm's marker under lock and proceed with
          // a fresh dispatch. Lost local retained-attempt memory alone
          // (server restart) proves nothing and never clears it; a live
          // poll in flight owns the marker until it settles.
          if (!pollingKeys.has(key)) {
            const marker = await readSubmittedArm(ctx, arm.repo, arm.number).catch(() => undefined)
            if (marker && submittedMarkerStale({ markerArmID: marker.armID, markerHeadSha: marker.headSha, armID: arm.armID, currentHeadSha: head }))
              await clearSubmittedArm(ctx, arm).catch(() => undefined)
          }
          if (needsRequirementRepair(arm, required) || required!.headSha !== head) {
            // Establish or repair requirements from verified server evidence.
            // A complete empty discovery is authoritative and reaches the gate.
            const found = await discover(arm, head)
            if (found.unavailable) {
              deferredUntil.set(dkey, found.unavailable.retryAfter + 1_000)
              continue
            }
            if (!found.complete) {
              deferredUntil.set(dkey, Date.now() + nextFullCheckDelay(dkey, head))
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
          // One attempt identity per arm+head, stable across resumed ticks:
          // only this arm at this head may claim its retained request; a
          // request from another attempt (manual or a replacement arm) is
          // only observed.
          const dispatchAttemptId = armDispatchAttemptId(arm.armID, head)
          const result: MergeResult = await withPolicyLock(() => withArmLock(arm.repo, arm.number, async () => {
            const current = await readArm(ctx, arm.repo, arm.number).catch(() => undefined)
            if (!current || current.armID !== arm.armID || current.method !== arm.method) return { merged: false, message: "arm superseded" }
            // Durable-marker guard under the lock, BEFORE readiness rechecks:
            // if this exact arm already submitted at this head and no terminal
            // outcome settled it, readiness changes (failed check, dismissed
            // review, conflict) must NEVER strand polling of the live retained
            // request. A marker READ ERROR fails closed (defer without
            // submitting). When the exact request is still retained in memory,
            // resume it immediately with `resumeOnly: true` and
            // `beforePut: undefined` so launchPoll can settle it regardless of
            // readiness changes; `attemptGone` is preserved as `"submitted"`
            // so the next tick cannot resubmit. When NOT retained (e.g. after
            // a server restart), preserve the marker and defer without
            // submitting a duplicate.
            const markerRead = await readSubmittedArm(ctx, arm.repo, arm.number)
              .then((marker) => ({ ok: true as const, marker }), () => ({ ok: false as const, marker: undefined }))
            if (!markerRead.ok)
              return { merged: false, pending: true, message: "could not verify prior submission state; awaiting its outcome" }
            if (submittedMarkerBlocksDispatch(markerRead.marker, arm.armID, head)) {
              const retainedRequest = source.retainedAttempt?.(arm.repo, arm.number, dispatchAttemptId, head) === true
              if (!retainedRequest)
                return { merged: false, pending: true, message: "merge already submitted for this head; awaiting its outcome" }
              const resumed = await coordinateMerge(
                `${arm.repo.host.toLowerCase()}/${arm.repo.owner.toLowerCase()}/${arm.repo.repo.toLowerCase()}#${arm.number}`,
                head,
                () => source.submitMerge(arm.repo, arm.number, arm.method, head, auth, undefined, { origin: "armed", attemptId: dispatchAttemptId, resumeOnly: true }),
              )
              if (!("unavailable" in resumed && resumed.unavailable) && !("inFlight" in resumed && resumed.inFlight)) {
                const outcome = armSubmissionOutcome(resumed, dispatchAttemptId, true)
                if (outcome === "submitted") await markArmSubmittedLocked(ctx, arm, head)
                else await settleArmSubmissionLocked(ctx, arm, outcome)
              }
              return resumed
            }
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
              deferredUntil.set(dkey, Date.now() + nextFullCheckDelay(dkey, head))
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
            // Submit only, under the locks: an accepted request is polled
            // after they release (launchPoll below). No stack consent is
            // ever inferred for an arm — a submission that would also merge
            // PRs below this one in its stack fails closed here and waits
            // for a manual, scope-confirmed merge instead.
            const submitted = await coordinateMerge(
              `${arm.repo.host.toLowerCase()}/${arm.repo.owner.toLowerCase()}/${arm.repo.repo.toLowerCase()}#${arm.number}`,
              head,
              () => source.submitMerge(arm.repo, arm.number, arm.method, head, auth, beforePut, { origin: "armed", attemptId: dispatchAttemptId }),
            )
            // Submission evidence is recorded/settled BEFORE the arm lock
            // releases: a pending owned request marks this exact arm
            // submitted; every other outcome settles its marker here
            // (landed tombstone for this attempt's completed merge, plain
            // arm removal for queue admission/unattributed completions,
            // marker-only clear for failures that keep the arm). A quota
            // result proves nothing about the forge request, so the marker
            // is left untouched for the deferred retry to resolve.
            if (!("unavailable" in submitted && submitted.unavailable)) {
              const outcome = armSubmissionOutcome(submitted, dispatchAttemptId)
              if (outcome === "submitted") await markArmSubmittedLocked(ctx, arm, head)
              else await settleArmSubmissionLocked(ctx, arm, outcome)
            }
            return submitted
          }))
          if ("unavailable" in result && result.unavailable) {
            deferredUntil.set(dkey, result.unavailable.retryAfter + 1_000)
            continue
          }
          // Enqueued hands the PR to the forge's merge queue, which owns the
          // outcome now; retrying would only re-report the same queue entry.
          if (result.merged || result.alreadyHandled || result.enqueued) {
            // Already settled under the arm lock at dispatch (tombstone
            // only for this attempt's completed merge; queue admission and
            // unattributed completions settled without one). Retry would
            // only re-report the same terminal entry.
            continue
          }
          if (result.stackConsentRequired) {
            deferredUntil.set(dkey, Date.now() + STACK_CONSENT_DEFER_MS)
            continue
          }
          if (result.pending && result.uuid) {
            // Claimable only by the dispatch that submitted it; a resumed
            // request from any other attempt is only observed.
            const mine = result.external !== true && result.attemptId === dispatchAttemptId
            fullCheckStrikes.delete(dkey)
            launchPoll(arm, head, result.uuid, mine)
            continue
          }
          deferredUntil.set(dkey, Date.now() + nextFullCheckDelay(dkey, head))
          } catch (error) {
            // One broken arm (network blip, storage error) must not starve the
            // others or reject the timer-owned promise.
            console.warn("[muninn] armed scheduler arm failed", { key, error })
            deferredUntil.set(dkey, Date.now() + TICK_MS)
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

/** Process-wide shared scheduler slot. The host calls `setup()` once per
 * location (directory), so a plain module variable would still multiply
 * schedulers whenever the host loads isolated module copies; `Symbol.for`
 * on `globalThis` survives that. The first acquirer's factory wins — its
 * captured ctx keeps serving storage/auth while any instance lives. That
 * pinning assumes the first instance's storage/integration facades remain
 * callable after it unloads (cleanup here only unregisters RPC and stops
 * per-instance work; nothing disposes those services). The SDK documents
 * no explicit post-cleanup lifetime guarantee for a Context, so this is a
 * stated assumption, not a proven host contract. */
interface SharedSchedulerSlot {
  current?: { scheduler: ArmedScheduler; refs: number }
}
const SHARED_SCHEDULER_KEY = Symbol.for("muninn.armedScheduler")
const sharedSchedulerSlot = (): SharedSchedulerSlot => {
  const host = globalThis as unknown as Record<symbol, SharedSchedulerSlot | undefined>
  return host[SHARED_SCHEDULER_KEY] ??= {}
}

/** Acquire the one process-wide armed scheduler, creating and starting it
 * on first use. Each `setup()` acquires once and releases via the returned
 * handle's `stop()` (the existing setup-cleanup call); the underlying
 * scheduler stops only when the last instance releases. Without this,
 * every location instance runs its own 30s arm loop over the same shared
 * arm storage, multiplying the discover+evidence fan-out per arm. */
export const acquireSharedScheduler = (create: () => ArmedScheduler): { stop: () => void } => {
  const slot = sharedSchedulerSlot()
  slot.current ??= { scheduler: create(), refs: 0 }
  const current = slot.current
  if (current.refs === 0) current.scheduler.start()
  current.refs++
  let released = false
  return {
    stop: () => {
      if (released) return
      released = true
      current.refs--
      if (current.refs <= 0) {
        current.scheduler.stop()
        if (slot.current === current) slot.current = undefined
      }
    },
  }
}
