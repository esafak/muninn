/**
 * Muninn's durable GUI stores on the Psychoscript Store service. Shapes and
 * defaults mirror the old Effect-Schema definition (which also decoded them);
 * the host now persists plain data, so reads trust values written by Muninn
 * itself and fall back to these defaults when a store is empty. Store names
 * are the manifest's `[[stores]]` entries in `gui/plugin.toml`.
 */
import type { StoreService, StoreValue } from "./host"
import type { ArmedEntry, Entity, Pin, RepoRef, RunEntity } from "../model"
import { DEFAULT_DECISION_PROVIDER_ID } from "../providers/decision-catalog"

export interface Settings {
  retentionDays: number
  debugMode: boolean
  mergeMethod: "squash" | "merge" | "rebase"
  deleteBranch: boolean
  skipHooksOnBranchDelete?: boolean
  fastForwardBase?: boolean
  waitForAllStatusChecks?: boolean
  requireApproval?: boolean
  requireResolvedThreads?: boolean
  decisionModelsEnabled?: boolean
  candidateProviderID?: string
  candidateModel?: string
}

export const DEFAULT_SETTINGS: Settings = {
  retentionDays: 30,
  debugMode: true,
  mergeMethod: "squash",
  deleteBranch: true,
  skipHooksOnBranchDelete: true,
  fastForwardBase: false,
  waitForAllStatusChecks: true,
  requireApproval: false,
  requireResolvedThreads: false,
  decisionModelsEnabled: false,
  candidateProviderID: DEFAULT_DECISION_PROVIDER_ID,
}

interface CacheValue {
  entries: Record<string, Entity>
  at: Record<string, number>
}

interface BranchRunsValue {
  entries: Record<string, RunEntity[]>
  at: Record<string, number>
}

interface ArmedValue {
  entries: ArmedEntry[]
}

type ActivityKind =
  | "merged"
  | "branch-deleted"
  | "branch-delete-failed"
  | "cleanup-failed"
  | "merge-failed"
  | "merge-enqueued"

export interface ActivityEntry {
  at: number
  repo: RepoRef
  number: number
  kind: ActivityKind
  method?: "merge" | "squash" | "rebase"
  via: "manual" | "when-ready"
  detail?: string
}

interface ActivityValue {
  entries: ActivityEntry[]
}

interface DeclinedCleanupEntry {
  repo: RepoRef
  number: number
  headSha: string
}

interface DeclinedCleanupsValue {
  entries: DeclinedCleanupEntry[]
}

type StoredCleanupStep =
  | "list-leftovers"
  | "prompt-user"
  | "delete-leftovers"
  | "move-session"
  | "switch-base"
  | "fast-forward-base"
  | "remove-worktree"
  | "delete-branch"
  | "settle"

/** One cleanup still owed to a session checkout (see plugin.toml stores). */
export interface PendingCleanupEntry {
  repo: RepoRef
  number: number
  headSha: string
  sessionID: string
  directory: string
  armID?: string
  confirmationRequired?: boolean
  confirmationAccepted?: boolean
  step?: StoredCleanupStep
  dispatchedStep?: StoredCleanupStep
  outcome?: "deleted" | "failed" | "deferred" | "declined" | "busy-suppressed" | "ff-retry" | "unconfirmed"
  checkout?: "linked" | "canonical"
  trigger?: "manual-merge" | "explicit-action" | "observed-merge"
  baseDirectory?: string
  rootDirectory?: string
  physicalRoot?: string
  retryAt?: number
  moved?: boolean
  removed?: boolean
  branchDeleted?: boolean
  branchDeleteAttempted?: boolean
  ffOnly?: boolean
  ffOutcome?: "fast-forwarded" | "already-current" | "retryable" | "refused" | "unknown"
  promptKind?: "leftovers" | "occupancy" | "confirmation"
  consentedManifestKey?: string
  consentedOccupants?: string[]
  promptBusySuppressedFor?: string
  leftoversDeletedPaths?: string[]
  leftoverRemaining?: string
  removalHolding?: string
  leftoversChanged?: boolean
  durableDecline?: boolean
  failureMessage?: string
  at: number
}

interface PendingCleanupsValue {
  entries: PendingCleanupEntry[]
}

export interface MuninnStores {
  cache: StoreValue<CacheValue>
  branchRuns: StoreValue<BranchRunsValue>
  settings: StoreValue<Settings>
  armed: StoreValue<ArmedValue>
  activity: StoreValue<ActivityValue>
  pinned: StoreValue<Pin>
  declinedCleanups: StoreValue<DeclinedCleanupsValue>
  pendingCleanups: StoreValue<PendingCleanupsValue>
}

export const createStores = (store: StoreService): MuninnStores => ({
  cache: store.Value<CacheValue>("cache", { entries: {}, at: {} }),
  branchRuns: store.Value<BranchRunsValue>("branchRuns", { entries: {}, at: {} }),
  settings: store.Value<Settings>("settings", { ...DEFAULT_SETTINGS }),
  armed: store.Value<ArmedValue>("armed", { entries: [] }),
  activity: store.Value<ActivityValue>("activity", { entries: [] }),
  pinned: store.Value<Pin>("pinned", {}),
  declinedCleanups: store.Value<DeclinedCleanupsValue>("declinedCleanups", { entries: [] }),
  pendingCleanups: store.Value<PendingCleanupsValue>("pendingCleanups", { entries: [] }),
})

/**
 * Draft-mutation update over a plain-data store value: mutate the `Get()`
 * result in place, then `Set`. The host decodes a fresh JS value on every
 * `Get()` (its cache holds Rust-side data), so the draft never aliases the
 * stored value — no clone needed, which keeps large-store writes cheap.
 */
export const updateStore = <T>(value: StoreValue<T>, mutate: (draft: T) => void): void => {
  const draft = value.Get()
  mutate(draft)
  value.Set(draft)
}
