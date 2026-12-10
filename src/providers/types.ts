/**
 * The narrow seam every source provider implements. The split by runtime is
 * deliberate: lexicons and marks are pure (bundled into windows), while hydration
 * and merges run server-side behind the Muninn RPC — the GUI only ever sees
 * generic kinds, statuses, and this interface's outputs.
 */

import type { Entity, PullEntity, Ref, RepoRef, RunEntity } from "../model"

export type MergeMethod = "merge" | "squash" | "rebase"

/** A reference the provider recognized but could not hydrate (missing, private, or no access). */
export type Unresolved = Ref & { repo: RepoRef }

/** A quota cooldown is a temporary unavailability, not a 404, empty list or
 * normal merge refusal: callers must retain arms and retry after the deadline. */
export interface UnavailableResult {
  unavailable: true
  reason: "primary" | "secondary"
  /** Epoch ms after which one bounded retry becomes eligible. */
  retryAfter: number
}

/** Fresh, non-cached evidence for one server-side armed merge attempt. */
export interface MergeEvidence {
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
  | { merged: true }
  | { merged: false; message?: string; headChanged?: boolean; inFlight?: boolean; alreadyHandled?: boolean; enqueued?: boolean; unavailable?: UnavailableResult }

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
  /** Merge a pull request; `expectedHeadSha` guards against stale renders. Returns a user-facing message on failure. */
  merge: (
    repo: RepoRef,
    number: number,
    method: "merge" | "squash" | "rebase",
    expectedHeadSha: string,
    auth: Auth,
    /** Called after auth and preparation, immediately before the PUT. An armed
     * write fails closed if consent, policy or evidence changed meanwhile. */
    beforePut?: (generation: number) => boolean,
  ) => Promise<MergeResult>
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
