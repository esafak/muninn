/**
 * The narrow seam every source provider implements. The split by runtime is
 * deliberate: lexicons and marks are pure (bundled into windows), while hydration
 * and merges run server-side behind the Muninn RPC — the GUI only ever sees
 * generic kinds, statuses, and this interface's outputs.
 */

import type { Entity, PullEntity, Ref, RepoRef, RunEntity } from "../model"

export type MergeMethod = "merge" | "squash" | "rebase"

/** A reference the provider recognized but could not hydrate (missing, private, or no access). */
type Unresolved = Ref & { repo: RepoRef }

/** A quota cooldown is a temporary unavailability, not a 404, empty list or
 * normal merge refusal: callers must retain arms and retry after the deadline. */
export interface UnavailableResult {
  unavailable: true
  reason: "primary" | "secondary"
  /** Epoch ms after which one bounded retry becomes eligible. */
  retryAfter: number
}

/** Fresh, non-cached evidence for one server-side armed merge attempt. */
interface MergeEvidence {
  pull?: PullEntity
  runs: RunEntity[]
  /** Required runs the forge did not return: a missing required run must block
   * the write, never be treated as a satisfied requirement. */
  missingRunIds: number[]
  /** Repository invalidation generation observed with these reads. */
  generation: number
  unavailable?: UnavailableResult
}

export interface Hydration {
  entities: Entity[]
  unresolved: Unresolved[]
  /** First provider error that prevented hydration (auth, rate limit, transport). Diagnostic only. */
  error?: string
  /** Set instead of a normal best-effort result while a quota cooldown is active. */
  unavailable?: UnavailableResult
}

/** The repo's merge policy, from the provider's repository settings. */
export interface MergeSettings {
  /** Allowed methods, in preference order. A single entry means never ask. */
  methods: MergeMethod[]
  default: MergeMethod
  /** The repo deletes head branches on merge by default (GitHub: delete_branch_on_merge). */
  deleteBranchByDefault: boolean
}

export type Auth = () => Promise<string | undefined>

export type MergeResult =
  | { merged: true; method?: MergeMethod; via?: "manual" | "armed"; attemptId?: string }
  | {
    merged: false
    message?: string
    headChanged?: boolean
    inFlight?: boolean
    alreadyHandled?: boolean
    enqueued?: boolean
    /** A merge request was accepted and this result is not terminal yet;
     * `uuid` identifies it for polling. */
    pending?: boolean
    uuid?: string
    /** This attempt chain submitted the request, so a later quota failure
     * happened after the merge was attempted — not instead of it. */
    attempted?: boolean
    /** The pending request was submitted by someone else and is only being
     * observed: its outcome must not be attributed to this caller. */
    external?: boolean
    /** The original submission's method and caller origin, when this
     * result resumes a request submitted earlier. */
    method?: MergeMethod
    via?: "manual" | "armed"
    /** Identity of the original confirmed attempt that submitted the
     * retained request. Only a caller presenting the same attempt may
     * claim its outcome; everyone else only observes it. */
    attemptId?: string
    /** The submission would merge PRs below this one in its stack and the
     * caller confirmed none of them: deterministic until the stack or the
     * caller's consent changes, so schedulers should defer long. */
    stackConsentRequired?: boolean
    /** The request's outcome could not be established (its status record
     * expired): unknown, not failed. */
    outcomeUnknown?: boolean
    /** A resume-only attempt found no retained request to resume. */
    attemptGone?: boolean
    unavailable?: UnavailableResult
  }

export interface MergeOptions {
  /** The exact PR numbers below this one the caller confirmed (after being
   * shown the scope) may be merged atomically with it. A submission whose
   * current included scope contains any other PR fails closed. */
  confirmedStackNumbers?: readonly number[]
  /** Who is submitting: a retained request may only be claimed (audited,
   * cleaned up after) by a caller matching this origin and method. */
  origin?: "manual" | "armed"
  /** Identity of this confirmed attempt (one dialog confirmation, or one
   * armed dispatch). Retained with the submitted request; only a caller
   * presenting the same attemptId may claim its outcome. */
  attemptId?: string
  /** Only resume the retained request for `attemptId`; never submit a new
   * one. Resolves `attemptGone` when nothing retained matches. */
  resumeOnly?: boolean
}

export interface SourceProvider {
  /** Registry id, e.g. "github". */
  id: string
  /** URL hosts this provider claims, e.g. ["github.com"]. Dispatch is by host. */
  hosts: readonly string[]
  /** Resolves a write/read credential; undefined means anonymous public access. */
  auth: (ctx: unknown) => Promise<string | undefined>
  /** The repo's merge policy; undefined when unknown or unsupported. */
  mergeSettings: (repo: RepoRef, auth: Auth) => Promise<MergeSettings | undefined>
  /** Canonical owner/repo following renames; undefined when unknown. Defaults to the input. */
  canonicalRepo?: (repo: RepoRef, auth: Auth) => Promise<RepoRef | undefined>
  /** Hydrates references into entities; everything not hydrated is reported unresolved. */
  hydrate: (refs: readonly (Ref & { repo: RepoRef })[], sessionRepo: RepoRef | undefined, auth: Auth) => Promise<Hydration>
  /** Recent runs of one branch plus the branch's open PRs, for GUI-side association. */
  branchRuns: (repo: RepoRef, branch: string, auth: Auth) => Promise<{ runs: RunEntity[]; prs: PullEntity[]; unavailable?: UnavailableResult }>
  /** Merge a pull request end to end (submit, then poll to a terminal
   * result); `expectedHeadSha` guards against stale renders. */
  merge: (
    repo: RepoRef,
    number: number,
    method: "merge" | "squash" | "rebase",
    expectedHeadSha: string,
    auth: Auth,
    beforePut?: (generation: number) => boolean,
    options?: MergeOptions,
  ) => Promise<MergeResult>
  /** Whether a previously submitted async merge request owned by this exact
   * attempt and head is still retained. A transport-recovered retry of that
   * attempt resumes it instead of submitting anew, so callers must not gate
   * it as a fresh submission. Absent on providers without retained requests. */
  retainedAttempt?: (repo: RepoRef, number: number, attemptId: string, expectedHeadSha: string) => boolean
  /** Submit a merge request without waiting for its outcome. Resolves
   * `pending` with the request UUID when the provider accepted it for
   * background execution; terminal outcomes resolve as a normal result. A
   * previously submitted, still-retained request for the same head resumes
   * as `pending` without a second submission. */
  submitMerge: (
    repo: RepoRef,
    number: number,
    method: "merge" | "squash" | "rebase",
    expectedHeadSha: string,
    auth: Auth,
    /** Called after auth and preparation, immediately before the PUT. An armed
     * write fails closed if consent, policy or evidence changed meanwhile. */
    beforePut?: (generation: number) => boolean,
    options?: MergeOptions,
  ) => Promise<MergeResult>
  /** Poll one submitted merge request to a terminal result (or until the
   * provider's poll budget expires, resolving `pending` again). `known` is
   * false for a request submitted by someone else: only observed, never
   * attributed to the caller. */
  pollMerge: (
    repo: RepoRef,
    number: number,
    uuid: string,
    expectedHeadSha: string,
    auth: Auth,
    known: boolean,
  ) => Promise<MergeResult>
  /** Numbers of the open PRs below this one that a merge of this PR would
   * include atomically (a provider stack), bottom first; empty when none. */
  downstackNumbers: (repo: RepoRef, number: number, auth: Auth) => Promise<number[]>
  /** Cheap fresh probe for an armed PR: one detail GET, no reviews/statuses. */
  mergeHead: (repo: RepoRef, number: number, auth: Auth) => Promise<{
    headSha?: string
    state?: PullEntity["state"]
    unavailable?: UnavailableResult
  }>
  /** Server-derived run identities for a head, used to establish armed
   * requirements without depending on any window's payload. */
  discoverRunIds: (repo: RepoRef, headSha: string, auth: Auth) => Promise<{
    runIds: number[]
    /** False on cooldown, transport error, or a truncated page. */
    complete: boolean
    unavailable?: UnavailableResult
  }>
  /** Fresh evidence for an armed write. Never served from the display caches. */
  mergeEvidence: (repo: RepoRef, number: number, requiredRunIds: readonly number[], auth: Auth, requireThreads: boolean) => Promise<MergeEvidence>
  /** Arms (or disarms) auto-merge: merge when checks pass and required reviews approve. */
  setAutoMerge: (
    repo: RepoRef,
    number: number,
    enable: boolean,
    method: "merge" | "squash" | "rebase",
    auth: Auth,
  ) => Promise<{ armed: boolean; message?: string; unavailable?: UnavailableResult }>
}
