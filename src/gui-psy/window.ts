/**
 * Muninn's Psychoscript window half: the controller ported from the old
 * Electron/Solid GUI (`src/gui/window.tsx`). Solid's reactive primitives are
 * replaced by plain state plus a `changed` signal the render memos key on;
 * timers run on the host `task` scheduler; stores are draft-clone updates
 * over the host Store service; server calls go through `client` (see
 * ./client.ts). Pure decision logic is reused unchanged from ../model,
 * ../local-cleanup, ./hydration-policy (src/gui) and friends.
 */
import type { Rpc } from "@opencode/plugin/rpc"
import type { MuninnRpc } from "../rpc"
import { associate } from "../associate"
import { messageBuckets, messageBucketsAsync, WIRE_REF_CAP, wireRefs } from "../extract"
import type { TieredRef } from "../extract"
import {
  commitDiscovery,
  createDiscoveryLedger,
  excludeCoveredRefs,
  freshKeyFor,
  freshKeysFor,
  isOperationCurrent,
  isRefreshCurrent,
  pollInterval,
  quotaUnavailableMessage,
  POLL_FAST_MS,
  POLL_NORMAL_MS,
  partitionRefs,
  planDiscovery,
  releaseReservations,
  safetyRefs,
  shouldSettle,
  type DiscoveryLedger,
  type DiscoveryPlan,
  type FreshSafety,
} from "../gui/hydration-policy"
import { heuristicExtract, heuristicExtractAsync } from "../candidates/heuristic"
import { snippetWindow } from "../candidates/constants"
import { bareKindKept, bareSurvives } from "../candidates/filtering"
import {
  decisionProviderIds,
  decisionProviderLabel,
  DEFAULT_DECISION_PROVIDER_ID,
  defaultModelForProvider,
} from "../providers/decision-catalog"
import { CUSTOM_PROVIDER, mergeProviderOptions, resolveCustomCommit } from "../gui/provider-options"
import { validateModelSyntax } from "../candidates/model-id"
import type { ArmedEntry, Chain, Entity, PillReason, Pin, PullEntity, RepoRef, RunEntity, RunStatus } from "../model"
import { chainTone, sessionAttemptCurrent, pillPick, pillDisplay, pillEligible, eligibilityProvenances, pillLeadOf, pinnedChain, pinForChain, rememberCreated, isFreshBaseSession, mergeDisplayState, mergeReady, mergeWhy, pendingReviewNotice, preservePrEvidence, evidenceWasCarried, latestRun, pullForRun, pullsForRun, prConflicted, refKey, repoKey, entityKey } from "../model"
import { mentionEvidence } from "../candidates/mention-evidence"
import { prCreateBranchLinks, prCreateBranchLinksAsync, prCreateRefs, prCreateRefsAsync, validateCreateLinks } from "../candidates/created"
import { githubLexicon } from "../providers/github/lexicon"
import { advanceCleanupAttempt, attemptFromPendingRecord, AUTO_CLEANUP_RETRY_MS, autoCleanupRetryDue, baseCheckoutDecision, cleanFromCheck, cleanupActionAvailable, cleanupActionFresh, cleanupDecision, cleanupOutcomeRecorded, cleanupSessionMatches, cleanupWakeDecision, deferredPendingStep, deriveArmedState, disarmOutcomeDecision, formatLeftoverEntries, isResumedCleanupRecord, leftoverCleanupOccupancyDecision, leftoverEntriesEqual, leftoverManifestKey, locateCleanupProject, MAX_AUTO_RESUME_WAITS, MAX_CONFIRMABLE_LEFTOVER_PATHS, nextCleanupAction, occupancyFacts, occupancyReadNeeded, originSessionInTree, PENDING_CLEANUP_CHECKPOINT_KEYS, pendingCleanupCheckpoint, pendingCleanupFields, pullStateKey, reconcileCleanupAttempt, safeFastForward, shouldResumePendingCleanup, shouldAutoResumeMerge, shouldFastForwardBase, shouldShowCleanupToast, summarizeCleanupOutcome, treeRemovedBranchUnconfirmedMessage, worktreeOccupancyDecision, type CleanupAttempt, type CleanupCheckoutKind, type CleanupFacts, type CleanupEffect, type CleanupEffectResult, type CleanupFinalFacts, type CleanupPromptKind, type CleanupSummary, type CleanupTrigger, type GitWorktreeKind } from "../local-cleanup"
import type { CheckoutKind, LeftoverEntry } from "../local-cleanup"
import { pillIcon, markIcon } from "./marks"
import { applyDismissal, lastMenuIndex, mergedActionView, overflowCount, overflowLabel, pickableChains, pillViewForPick, type PillView } from "../gui/pill-view"
import { pillPullDiagnostics } from "../gui/pill-diagnostics"
import { mergeGlyphDisplay } from "../gui/pill-status"
import { refreshKeyFor, shouldClearActiveRefresh, shouldRunAutoRefresh } from "../gui/refresh-guard"
import { renderHistory, mergeButton, type HistoryHandlers } from "./history"
import {
  plugin, ui,
  type AppService,
  type DialogService,
  type I18nService,
  type LayoutService,
  type MenuService,
  type ServerService,
  type SessionInfo,
  type SessionsService,
  type StoreService,
  type SystemService,
  type TaskHandle,
  type ToastHandle,
  type ToastService,
  type ToastSpec,
  type UiEvent,
  type UiNode,
  type WindowContext,
} from "./host"
import { createClient } from "./client"
import { fetchBlocked, initialFetchRetryState, recordFetchFailure } from "./fetch-retry"
import { createStores, updateStore, type MuninnStores, type PendingCleanupEntry } from "./stores"

type MuninnMethod = keyof MuninnRpc["methods"]
type RpcOut<M extends MuninnMethod> = Rpc.Output<MuninnRpc["methods"][M]["output"]>

declare const __MN_BUILD__: string

/** Debounce for scan -> hydrate while a message streams in. */
const HYDRATE_DEBOUNCE_MS = 600
/** How long a forge-reported merge blocks retries while hydration catches up. */
const MERGE_CONFIRM_GRACE_MS = 60_000
const EMPTY_CREATED: ReadonlySet<string> = new Set()
type TraceTrigger = "poll" | "message" | "visibility" | "explicit" | "recovery"
type TraceCadence = "normal" | "fast" | "single"

export const setup = (ctx: WindowContext): void => {
  const Sessions = ctx.GetService<SessionsService>("Sessions")
  const Server = ctx.GetService<ServerService>("Server")
  const storeService = ctx.GetService<StoreService>("Store")
  const Toast = ctx.GetService<ToastService>("Toast")
  const Dialog = ctx.GetService<DialogService>("Dialog")
  const Layout = ctx.GetService<LayoutService>("Layout")
  const sys = ctx.GetService<SystemService>("System")
  const I18n = ctx.GetService<I18nService>("I18n")
  const App = ctx.GetService<AppService>("App")
  const stores: MuninnStores = createStores(storeService)
  const client = createClient(Server)
  const rpcCall = <M extends MuninnMethod>(method: M, input?: unknown): Promise<RpcOut<M>> =>
    client.rpc<RpcOut<M>>(method, input)
  const t = (key: string, args?: Record<string, string | number>): string => I18n.T(key, args)

  /** Redraw signal: every state mutation fires it; render memos key on its version. */
  const changed = ctx.CreateSignal()
  // Slow-stretch telemetry for the host CPU slice: sync segments over 50ms
  // are recorded (label + duration) and surfaced in the debug footer, so a
  // >250ms slice-stop names its stretch without opening DevTools. The ring
  // and the in-flight phase marker persist in the durable diagnostics store:
  // a slice-stop is uncatchable (finally blocks do not run), so the phase
  // written before a segment survives reload/restart and the next half's
  // footer shows `died-in:<phase>` for the segment that never returned.
  const slowSpots: { label: string; ms: number }[] = []
  const diagnosticsStore = storeService.Value<{ slow?: { label: string; ms: number }[]; phase?: string }>("diagnostics", {})
  let currentPhase: string | undefined
  let lastPersistAt = 0
  const persistDiagnostics = (force = false): void => {
    const now = sys.Now()
    if (!force && now - lastPersistAt < 250) return
    lastPersistAt = now
    diagnosticsStore.Set({
      slow: slowSpots.filter((spot) => !spot.label.startsWith("died-in:") && spot.label !== "fetch-transcript" && spot.label !== "extract"),
      ...(currentPhase ? { phase: currentPhase } : {}),
    })
  }
  const setPhase = (label: string): void => {
    if (currentPhase === label) return
    // Force the write when the segment prefix changes (e.g. extract:* ->
    // panel-render): a throttled write would leave the previous segment's
    // phase durable and misattribute a death in the new segment to it.
    // Same-prefix progress (extract:N per piece) stays throttled.
    const prefixChanged = currentPhase === undefined || currentPhase.split(":")[0] !== label.split(":")[0]
    currentPhase = label
    persistDiagnostics(prefixChanged)
  }
  const clearPhase = (label?: string): void => {
    if (currentPhase === undefined || (label !== undefined && currentPhase !== label && !currentPhase.startsWith(`${label}:`))) return
    currentPhase = undefined
    // Clears are once-per-phase and must never be throttled away: a
    // surviving durable phase renders a false died-in marker on reload.
    persistDiagnostics(true)
  }
  const recordSlow = (label: string, startedAt: number): void => {
    const ms = Math.round(sys.Now() - startedAt)
    if (ms <= 50) return
    slowSpots.push({ label, ms })
    if (slowSpots.length > 3) slowSpots.shift()
    persistDiagnostics(true)
  }
  const timedSync = <T,>(label: string, run: () => T): T => {
    const startedAt = sys.Now()
    const marked = currentPhase === undefined
    if (marked) setPhase(label)
    try {
      return run()
    } finally {
      recordSlow(label, startedAt)
      if (marked) clearPhase(label)
    }
  }
  {
    const persisted = diagnosticsStore.Get()
    for (const spot of persisted.slow ?? [])
      if (!spot.label.startsWith("died-in:") && spot.label !== "fetch-transcript" && spot.label !== "extract") slowSpots.push(spot)
    if (persisted.phase) slowSpots.push({ label: `died-in:${persisted.phase}`, ms: 0 })
    while (slowSpots.length > 3) slowSpots.shift()
    // Clear the persisted phase now that it has been surfaced: the died-in
    // entry itself is never written back (filtered in persistDiagnostics).
    persistDiagnostics(true)
  }
  let disposed = false
  const disposers: Array<() => void> = []
  const onCleanup = (dispose: () => void): void => {
    disposers.push(dispose)
  }
  ctx.Disposing.Connect(() => {
    disposed = true
    for (const dispose of disposers) dispose()
  })
  let windowVisibleState = true
  /** Signal shim for the old Solid `createSignal`: a getter/setter pair that
   * fires `changed` on every write (the setter accepts an updater function). */
  const signal = <T,>(initial: T): [() => T, (next: T | ((previous: T) => T)) => void] => {
    let value = initial
    return [
      () => value,
      (next) => {
        value = typeof next === "function" ? (next as (previous: T) => T)(value) : next
        changed.Fire()
      },
    ]
  }
  /** Memo shim: memos become plain functions computed on read. Render memos
   * (keyed on `changed.Version()` plus store versions) keep frame cost low. */
  const createMemo = <T,>(read: () => T): (() => T) => read
  const later = ((run: () => void | Promise<void>, ms: number): TaskHandle =>
    task.delay(ms / 1000, () => {
      void run()
    })) as {
    (run: () => void | Promise<void>, ms: number): TaskHandle
    (run: (value: unknown) => void, ms: number): TaskHandle
  }
  const cancelLater = (handle: TaskHandle | undefined): void => {
    handle?.cancel()
  }
  /** Projected session messages from the last fetch, keyed by session id. */
  const EMPTY_MESSAGES: readonly unknown[] = []
  let projectedMessages: readonly unknown[] = EMPTY_MESSAGES
  let projectedFor = ""
  /** Opaque per-window identity for server-side quota attribution. */
  const windowId = sys.RandomId()
  /** A hidden window does no automatic forge work; it catches up once on return. */
  const windowVisible = (): boolean => windowVisibleState
  /** Full telemetry is deliberately not requested during refreshes: pull it
   * on demand from the command palette and copy the JSON for debugging. */
  ctx.AddCommand({
    id: "api-telemetry",
    title: t("command.apiTelemetry"),
    run: async () => {
      const snapshot = await rpcCall<"telemetry">("telemetry", {}).catch(() => undefined)
      if (!snapshot) {
        toast({ title: "API telemetry unavailable", description: "The server could not be reached.", variant: "error" })
        return
      }
      sys.CopyText(JSON.stringify(snapshot, null, 2))
      toast({
        title: "API telemetry copied",
        description: `${snapshot.counters.reduce((sum, row) => sum + row.count, 0)} calls · ${snapshot.detail.length} rows · ${snapshot.partial ? "partial sample" : "complete"}`,
        variant: "success",
      })
    },
  })
  const traceFor = (operation: string, trigger: TraceTrigger, cadence: TraceCadence = "single") => ({
    operation,
    trigger,
    cadence,
    windowId,
    ...(session()?.id ? { sessionId: session()!.id } : {}),
  })

  interface MetaState {
    sessionID: string
    repo: RepoRef | null
    provider: string | null
    branch: string
    headSha: string | null
    authenticated: boolean
    unresolved: number
    error: string | null
    debug: string | null
    api: string | null
    stats: string | null
  }
  let meta: MetaState = {
    sessionID: "",
    repo: null,
    provider: null,
    branch: "",
    headSha: null,
    authenticated: false,
    unresolved: 0,
    error: null,
    debug: null,
    api: null,
    stats: null,
  }
  const setMeta = (arg: Partial<MetaState> | ((previous: MetaState) => Partial<MetaState>) | string, value?: unknown): void => {
    if (typeof arg === "string") meta = { ...meta, [arg]: value }
    else if (typeof arg === "function") meta = { ...meta, ...arg(meta) }
    else meta = { ...meta, ...arg }
    changed.Fire()
  }
  const DAY_MS = 24 * 60 * 60 * 1000
  // Hydrated entities, seeded from the durable cache (global stores load before
  // setup) and written through on every merge, so session reopen renders instantly.
  // Entries live for the configured retention days, then the lifecycle prunes them.
  const retentionMs = () => Math.max(1, Math.round(stores.settings.Get().retentionDays)) * DAY_MS
  const cached = (): Record<string, Entity> => {
    // The store decodes the readonly flavor; entities are only ever read here.
    const cache = stores.cache.Get()
    const entries = cache.entries as Record<string, Entity>
    const { at } = cache
    const cutoff = Date.now() - retentionMs()
    const fresh: Record<string, Entity> = {}
    // Entries written before the `at` stamps existed (schema migration) read as
    // fresh rather than being filtered out by the lifecycle on first load.
    for (const [key, entity] of Object.entries(entries)) if ((at[key] ?? Date.now()) > cutoff) fresh[key] = entity
    return fresh
  }
  let entities: Record<string, Entity> = cached()
  const setEntities = (next: Record<string, Entity> | ((previous: Record<string, Entity>) => Record<string, Entity>)): void => {
    entities = typeof next === "function" ? next(entities) : next
    changed.Fire()
  }
  // Object.values(entities) is repeated across rechain/refresh paths; the
  // record is replaced wholesale on every merge, so memoize by identity.
  let entitiesListCache: { entities: Record<string, Entity>; all: Entity[]; pulls: PullEntity[] } | undefined
  const entityLists = (): { all: Entity[]; pulls: PullEntity[] } => {
    if (!entitiesListCache || entitiesListCache.entities !== entities) {
      const all = Object.values(entities)
      entitiesListCache = { entities, all, pulls: all.filter((entity): entity is PullEntity => entity.kind === "pr") }
    }
    return entitiesListCache
  }

  /** List-only rows are association evidence: they can add a row but never
   * replace a hydrated detail entity with the same identity. */
  const ordinary = (entity: Entity): boolean =>
    !(entity.kind === "pr" && entity.associationOnly === true)
  const merge = (hydrated: readonly Entity[]) => {
    if (hydrated.length === 0) {
      const cache = stores.cache.Get()
      const cutoff = Date.now() - retentionMs()
      if (Object.values(cache.at).some((stamped) => stamped < cutoff))
        updateStore(stores.cache, (draft) => {
          for (const [key, stamped] of Object.entries(draft.at))
            if (stamped < cutoff) {
              delete draft.entries[key]
              delete draft.at[key]
            }
        })
      return
    }
    // A fresh hydrate that omits same-head evidence (a throttled thread,
    // review, or check read) must not erase the known values already on
    // display — see preservePrEvidence.
    const carried = (previous: Entity | undefined, entity: Entity): Entity =>
      entity.kind === "pr" && previous?.kind === "pr" ? preservePrEvidence(previous, entity) : entity
    setEntities((previous) => {
      const next = { ...previous }
      for (const entity of hydrated) {
        if (!ordinary(entity) && next[entityKey(entity)] !== undefined) continue
        next[entityKey(entity)] = carried(next[entityKey(entity)], entity)
      }
      return next
    })
    updateStore(stores.cache, (draft) => {
      const cutoff = Date.now() - retentionMs()
      for (const [key, stamped] of Object.entries(draft.at)) if (stamped < cutoff) { delete draft.entries[key]; delete draft.at[key] }
      for (const entity of hydrated) {
        if (!ordinary(entity) && draft.entries[entityKey(entity)] !== undefined) continue
        const previous = draft.entries[entityKey(entity)] as Entity | undefined
        draft.entries[entityKey(entity)] = carried(previous, entity)
        // Carried evidence must not renew the entry's age: repeated failed
        // reads would otherwise keep stale evidence alive past retention.
        const wasCarried = entity.kind === "pr" && previous?.kind === "pr" && evidenceWasCarried(previous, entity)
        if (!wasCarried) draft.at[entityKey(entity)] = Date.now()
      }
    })
  }
  /**
   * Pending-cleanup records (definition.ts `pendingCleanups`): bounded,
   * retention-pruned evidence that a session's checkout still owes a
   * merged PR its local cleanup. Created at arm time or on an observed
   * open→merged transition while the PR still owns the live checkout;
   * dropped on branch deletion, decline, or disarm. No record ever
   * pre-authorizes leftover deletion: that always prompts. The refresh
   * loop's safety batch re-hydrates recorded PRs every poll, which is
   * what re-drives automatic cleanup after a busy-origin abort at
   * async-merge landing time.
   */
  const notePendingCleanup = (pull: PullEntity, opts: { origin?: { id: string; directory: string }; armID?: string; insertOnly?: boolean; confirmationRequired?: boolean }): void => {
    const current = opts.origin ?? session()
    if (!current) return
    updateStore(stores.pendingCleanups, (draft) => {
      const cutoff = Date.now() - retentionMs()
      const entries = draft.entries.filter((entry) => entry.at >= cutoff)
      const existing = entries.find((entry) =>
        entry.sessionID === current.id && entry.directory === current.directory &&
        entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo))
      if (existing) {
        // Grant field semantics live in pendingCleanupFields: verified
        // arm-time writes replace wholesale, transition writes preserve,
        // and insert-only (unverified) acknowledgements leave an existing
        // record — e.g. a newer same-checkout grant — completely untouched.
        if (!opts.insertOnly) {
          const fields = pendingCleanupFields(existing, opts)
          existing.headSha = pull.headSha
          existing.at = Date.now()
          if (fields.armID !== undefined) existing.armID = fields.armID
          // A verified arm-time write is fresh originating consent for
          // this checkout: any legacy confirmation requirement is spent.
          if (opts.armID !== undefined) delete existing.confirmationRequired
        }
      } else {
        entries.push({ repo: pull.repo, number: pull.number, headSha: pull.headSha, sessionID: current.id, directory: current.directory, ...(opts.armID !== undefined ? { armID: opts.armID } : {}), ...(opts.confirmationRequired ? { confirmationRequired: true } : {}), at: Date.now() })
      }
      draft.entries = entries.slice(-32)
    })
  }
  /** Drops pending records for this pull, scoped to one session when given:
   * independent checkouts of the same PR keep their own records. (A durable
   * decline still blocks unattended cleanup globally via
   * `autoCleanupDeclined`, so a lingering record elsewhere can only poll.) */
  const dropPendingCleanup = (pull: PullEntity, origin: { id: string; directory: string }): void => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) =>
        entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo) ||
        entry.sessionID !== origin.id || entry.directory !== origin.directory)
    })
  }
  /** Drops every record bound to one server arm, whichever session
   * created it: the arm is repo-scoped, so a disarm clicked in another
   * session clears the creating session's record too. */
  const dropPendingCleanupForArm = (pull: PullEntity, armID: string): void => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) =>
        entry.armID !== armID || entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo))
    })
  }
  /** The server arm is repo-scoped: arming it again (from any checkout)
   * supersedes the previous arm, so grants recorded under older arm IDs
   * for this PR — including other sessions' records — are revoked.
   * Transition records (no armID, never consent-bearing) are untouched. */
  const dropSupersededArmGrants = (pull: PullEntity, keepArmID: string): void => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) =>
        entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo) ||
        entry.armID === undefined || entry.armID === keepArmID)
    })
  }
  /** Latest landed-arm evidence per repo+PR from the last successful
   * authoritative arms read (refresh sync or armPull), kept for the
   * pending-cleanup resume decisions that distinguish a fresh merge from
   * a historical one. No record carries deletion consent: leftover
   * disposal always prompts, whoever armed or landed the merge. */
  let landedByKey = new Map<string, string>()
  const reconcilePendingArmGrants = (
    landed: readonly { repo: RepoRef; number: number; armID: string }[],
  ): void => {
    landedByKey = new Map(landed.map((entry) => [`${repoKey(entry.repo)}#${entry.number}`, entry.armID] as const))
  }
  /** The valid pending-cleanup record for this pull at this checkout:
   * session+directory match and within retention. Expiry bounds both the
   * retrigger. */
  const pendingFor = (pull: PullEntity, origin: { id: string; directory: string }) =>
    stores.pendingCleanups.Get().entries.find((entry) =>
      entry.sessionID === origin.id && entry.directory === origin.directory &&
      entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo) &&
      entry.at >= Date.now() - retentionMs())
  /** The same session's pending record at ANY directory: after relocation
   * (session moved to base, canonical switched) the record's directory is
   * the pre-move spelling, so wake-up resume must find it by session. */
  const pendingEntryForSession = (pull: PullEntity, sessionID: string) =>
    stores.pendingCleanups.Get().entries.find((entry) =>
      entry.sessionID === sessionID &&
      entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo) &&
      entry.at >= Date.now() - retentionMs())
  /** Call BEFORE merge() lands a hydration batch: a PR this session owns
   * (live branch + head) whose stored state was KNOWN open/draft just
   * transitioned to merged — record the pending cleanup (without
   * deletion always prompts). A first-ever
   * sighting (cache miss → merged row) is not transition evidence: an old
   * historical merge on a coincidentally matching checkout must not
   * enqueue unattended cleanup.
   *
   * `verified` marks pipelines whose meta coordinates were loaded moments
   * ago (refresh). The message debounce reuses meta from the last refresh,
   * which may lag a checkout that advanced since: it must not consume a
   * transition against stale coordinates and then save the merged row
   * (the next verified refresh would see merged→merged and never enqueue).
   * Unverified candidates are stashed by entity key and drained against
   * fresh coordinates at the next refresh. */
  const unverifiedTransitions = new Set<string>()
  const stashKeyFor = (current: { id: string; directory: string }, key: string): string => `${current.id}\u0000${current.directory}\u0000${key}`
  const noteObservedMergeTransitions = (incoming: readonly Entity[], verified: boolean): void => {
    const current = session()
    for (const entity of incoming) {
      if (entity.kind !== "pr" || entity.state !== "merged") continue
      const previous = entities[entityKey(entity)]
      if (previous?.kind !== "pr" || (previous.state !== "open" && previous.state !== "draft")) continue
      const liveMatch = meta.repo !== null && repoKey(entity.repo) === repoKey(meta.repo) &&
        entity.headBranch === meta.branch && entity.headSha === meta.headSha
      if (liveMatch) {
        if (current) unverifiedTransitions.delete(stashKeyFor(current, entityKey(entity)))
        notePendingCleanup(entity, {})
      } else if (!verified) {
        if (current) {
          unverifiedTransitions.add(stashKeyFor(current, entityKey(entity)))
          if (unverifiedTransitions.size > 64) unverifiedTransitions.delete(unverifiedTransitions.values().next().value!)
        }
      } else if (current) {
        // Verified coordinates prove THIS checkout does not own the PR;
        // another session's stash entry for the same PR is not ours to drop.
        unverifiedTransitions.delete(stashKeyFor(current, entityKey(entity)))
      }
    }
  }
  /** Drains stashed debounce transitions FOR THE CAPTURED origin session
   * against the refresh's freshly loaded coordinates (passed in, never
   * re-read live: a stale refresh resuming after a session switch must
   * not drain — or discard — another session's evidence with its own
   * branch). Other sessions' entries stay stashed. Called by refresh
   * after its currency recheck, before hydration admission, so a drained
   * record rides the same refresh. */
  const drainUnverifiedTransitions = (origin: { id: string; directory: string }, repo: RepoRef, branch: string, headSha: string | null | undefined): void => {
    if (unverifiedTransitions.size === 0 || !branch || !headSha) return
    const prefix = stashKeyFor(origin, "")
    for (const composite of [...unverifiedTransitions]) {
      if (!composite.startsWith(prefix)) continue
      unverifiedTransitions.delete(composite)
      const entity = entities[composite.slice(prefix.length)]
      if (entity?.kind !== "pr" || entity.state !== "merged") continue
      if (repoKey(entity.repo) !== repoKey(repo)) continue
      if (entity.headBranch !== branch || entity.headSha !== headSha) continue
      notePendingCleanup(entity, { origin })
    }
  }
  /** Resumes pending-cleanup records for merges that landed across a
   * plugin upgrade/reload before any record could be written (arm
   * confirmed under a previous version, landing observed only as an
   * already-merged cache row). Predicate: shouldResumePendingCleanup.
   * Records created here never pre-authorize deletion and are
   * confirmationRequired: automatic cleanup asks once (even on a clean
   * tree) before deleting anything for them. */
  const resumeStalePendingCleanups = (args: {
    origin: { id: string; directory: string }
    repo: RepoRef
    branch: string
    headSha: string | null | undefined
    priorArmedKeys: ReadonlySet<string>
    serverArmKeys: ReadonlySet<string> | undefined
  }): void => {
    if (!args.branch || !args.headSha) return
    const now = Date.now()
    // Lazy: the stamps decode only when an entity reaches the resume check.
    let stamps: Record<string, number> | undefined
    for (const entity of entityLists().all) {
      if (entity.kind !== "pr" || entity.state !== "merged") continue
      if (repoKey(entity.repo) !== repoKey(args.repo)) continue
      if (entity.headBranch !== args.branch || entity.headSha !== args.headSha) continue
      // A durable decline (repo/PR/head-scoped) is authoritative: without
      // this skip the dropped record would be recreated every refresh
      // for as long as the landed tombstone lives, keeping polling and
      // safety-ref hydration alive for up to 30 days.
      if (autoCleanupDeclined(entity)) continue
      if (pendingFor(entity, args.origin)) continue
      const key = `${repoKey(entity.repo)}#${entity.number}`
      if (shouldResumePendingCleanup({
        priorArmed: args.priorArmedKeys.has(key),
        serverArmPresent: args.serverArmKeys?.has(key),
        landedPresent: landedByKey.has(key),
        pullMerged: true,
        liveMatch: true,
        cacheStamp: (stamps ??= stores.cache.Get().at)[entityKey(entity)],
        now,
      })) notePendingCleanup(entity, { origin: args.origin, confirmationRequired: true })
    }
  }
  /** A stashed transition for the current checkout is itself a reason to
   * refresh: only a verified-coordinates refresh can drain it. */
  const hasUnverifiedTransition = (current: { id: string; directory: string }): boolean => {
    const prefix = stashKeyFor(current, "")
    for (const composite of unverifiedTransitions) if (composite.startsWith(prefix)) return true
    return false
  }
  // Branch runs are durable too, keyed by repo+branch (the RPC is branch-scoped).
  const branchRunsKey = (repo: RepoRef, branch: string): string => `${repoKey(repo)}#${branch}`
  const cachedRuns = (): Record<string, readonly RunEntity[]> => {
    const branchRuns = stores.branchRuns.Get()
    const entries = branchRuns.entries as Record<string, readonly RunEntity[]>
    const { at } = branchRuns
    const cutoff = Date.now() - retentionMs()
    const fresh: Record<string, readonly RunEntity[]> = {}
    for (const [key, runs] of Object.entries(entries)) if ((at[key] ?? Date.now()) > cutoff) fresh[key] = runs
    return fresh
  }
  const saveRuns = (repo: RepoRef, branch: string, runs: readonly RunEntity[]): void => {
    const key = branchRunsKey(repo, branch)
    updateStore(stores.branchRuns, (draft) => {
      const cutoff = Date.now() - retentionMs()
      for (const [stored, stamped] of Object.entries(draft.at)) if (stamped < cutoff) { delete draft.entries[stored]; delete draft.at[stored] }
      draft.entries[key] = runs.slice()
      draft.at[key] = Date.now()
    })
  }
  let runs: Record<string, readonly RunEntity[]> = cachedRuns()
  const setRuns = (
    arg: Record<string, readonly RunEntity[]> | string,
    value?: readonly RunEntity[],
  ): void => {
    runs = typeof arg === "string" ? { ...runs, [arg]: value ?? [] } : arg
    changed.Fire()
  }
  const [chains, setChains] = signal<readonly Chain[]>([])
  const [sessionReady, setSessionReady] = signal(false)
  /** Sticky memory of PRs each session owned (branch/SHA matched while live):
   * sequential multi-PR sessions keep every created PR pilled after moving to
   * the next branch, and navigating away and back never drops them. Keyed by
   * session identity + directory (the same key that reseeds the session);
   * oldest sessions evicted past the cap. Keys are repo-scoped entity keys. */
  const createdKeyFor = (): string => `${session()?.id ?? ""}\n${session()?.directory ?? ""}`
  const [createdBySession, setCreatedBySession] = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  const createdKeys = (): ReadonlySet<string> => createdBySession().get(createdKeyFor()) ?? EMPTY_CREATED
  /** Chains removed from the composer row via unpin (pill popover or sidebar
   * share `togglePin`), keyed like created memory (session identity +
   * directory). Unpinning records the dismissal; pinning clears it, so the
   * sidebar pin re-adds the pill. */
  const [dismissedBySession, setDismissedBySession] = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  const dismissedKeys = (): ReadonlySet<string> => dismissedBySession().get(createdKeyFor()) ?? EMPTY_CREATED
  /** Output-tier discovery ledgers, keyed like created memory (session identity
   * + directory). Plain Maps — ledger reads/writes never need reactivity, and
   * entries are scoped per session so navigating away can never poison another
   * session's backoff. Capped like created memory. */
  const discoveryLedgers = new Map<string, DiscoveryLedger>()
  const discoveryLedger = (): DiscoveryLedger => {
    const key = createdKeyFor()
    let ledger = discoveryLedgers.get(key)
    if (!ledger) {
      ledger = createDiscoveryLedger()
      discoveryLedgers.set(key, ledger)
      while (discoveryLedgers.size > 20) {
        const victim = [...discoveryLedgers.keys()].find((candidate) => candidate !== key)
        if (victim === undefined) break
        discoveryLedgers.delete(victim)
      }
    }
    return ledger
  }
  /** Distinct hydrate-operation sequence shared by refresh and the debounce:
   * concurrent executions must not share reservation ownership, and freshness
   * evidence is keyed by operation — never by the refresh generation both
   * pipelines can share. Monotonic: only increasing op ids publish. */
  let hydrateOp = 0
  /** Op id of the latest hydrate execution that sent requests (for the gate:
   * evidence is actionable only while no newer operation has started). */
  let lastSentOp = 0
  /** Freshness evidence for the latest accepted hydrate operation: kind-qualified
   * PR/run keys observed by that operation, for this session only. Armed-merge
   * driving requires membership here — a snapshot that merely matches the head
   * is not proof it was just observed. */
  let freshSafety: FreshSafety | undefined
  /** Run requirements for armed PRs, kept for as long as the arm lives on the
   * same head. Once a run has been part of an armed merge decision it stays
   * required and re-requested even if a failed read drops it from the chain. */
  interface ArmedRunRequirement {
    headSha: string
    /** fresh key → the run ref needed to re-request it. */
    runs: Map<string, TieredRef>
  }
  let requiredArmedRuns = new Map<string, ArmedRunRequirement>()
  /** Publish accepted evidence once per completed operation. Monotonic: an older
   * completion racing a newer one never overwrites fresher evidence. */
  const publishFreshSafety = (
    op: number,
    keys: ReadonlySet<string>,
    required: ReadonlyMap<string, ArmedRunRequirement>,
  ): void => {
    if (freshSafety !== undefined && op <= freshSafety.op) return
    freshSafety = { op, sessionKey: createdKeyFor(), keys }
    for (const [prKey, entry] of required) {
      const existing = requiredArmedRuns.get(prKey)
      if (!existing || existing.headSha !== entry.headSha)
        requiredArmedRuns.set(prKey, { headSha: entry.headSha, runs: new Map(entry.runs) })
      else
        for (const [runKey, ref] of entry.runs) existing.runs.set(runKey, ref)
    }
    const armedKeys = new Set(stores.armed.Get().entries.map((entry) => mergeKey(entry.repo, entry.number)))
    for (const prKey of requiredArmedRuns.keys())
      if (!armedKeys.has(prKey)) requiredArmedRuns.delete(prKey)
    trackMissingArmedRuns(required)
  }
  /** Consecutive accepted operations in which an armed PR's required run was
   * absent from fresh evidence — a visible, bounded recovery path when a run
   * vanishes from GitHub rather than an infinite silent retry. */
  const missingRunTicks = new Map<string, number>()
  const missingRunNotified = new Set<string>()
  /** One notice pass per accepted hydrate operation, for every armed PR —
   * including ones whose retained run snapshot currently fails readiness. */
  const trackMissingArmedRuns = (
    required: ReadonlyMap<string, ArmedRunRequirement>,
  ): void => {
    const evidence = freshSafety
    if (!evidence) return
    for (const arm of stores.armed.Get().entries) {
      const prKey = mergeKey(arm.repo, arm.number)
      // Only runs this operation actually requested can be "missing" from it.
      const requirement = required.get(prKey)
      if (!requirement) continue
      for (const runKey of requirement.runs.keys()) {
        const noticeKey = `${prKey}\u0000${arm.armID ?? ""}\u0000${requirement.headSha}\u0000${runKey}`
        if (evidence.keys.has(runKey)) {
          missingRunTicks.delete(noticeKey)
          missingRunNotified.delete(noticeKey)
          continue
        }
        const ticks = (missingRunTicks.get(noticeKey) ?? 0) + 1
        missingRunTicks.set(noticeKey, ticks)
        if (ticks >= 5 && !missingRunNotified.has(noticeKey)) {
          missingRunNotified.add(noticeKey)
          toast({
            title: `PR #${arm.number} merge-when-ready is waiting on a check`,
            description: "Muninn can't confirm a check on this head. Turn the toggle off and on to retry.",
            variant: "default",
          })
        }
      }
    }
  }
  const mergeInFlight = new Set<string>()
  const serverBusyUntil = new Map<string, number>()
  const mergedAwaitingRefresh = new Map<string, number>()
  /** Still inside the post-merge confirm window; expired entries are dropped so
   * an open-after-merged retries instead of wedging until restart. */
  const mergeAwaiting = (key: string, now = Date.now()): boolean => {
    const at = mergedAwaitingRefresh.get(key)
    if (at === undefined) return false
    if (now - at >= MERGE_CONFIRM_GRACE_MS) {
      mergedAwaitingRefresh.delete(key)
      return false
    }
    return true
  }
  let refreshGeneration = 0
  /** Coalescing for automatic recovery refreshes: an identical auto refresh
   * already pending skips instead of overlapping (each start resets meta.repo,
   * so overlap can keep discovery permanently uncommitted). */
  let refreshActiveKey: string | undefined
  let refreshActiveGeneration = 0
  let branchRunsBranch: string | undefined
  let resumePendingBranch: string | undefined
  let resumeInFlightBranch: string | undefined
  /** Whether refresh completed a vcs branch read: distinguishes a completed
   * detached-HEAD (""/detached) from not-yet-loaded or mid-refresh (""). */
  let branchLoaded = false
  const mergeKey = (repo: RepoRef, number: number): string => `${repoKey(repo)}#${number}`
  /** A manual merge this window confirmed whose outcome is still pending
   * on the forge. Only a later click bound to the same session, checkout,
   * head, and preserved choices may re-present its attemptId to claim the
   * result; every other caller only observes. */
  type PendingMergeAttempt = {
    attemptId: string
    sessionID: string
    directory: string
    headSha: string
    method: "merge" | "squash" | "rebase"
    deleteBranch: boolean
    fastForward: boolean
    /** Gate policy captured at confirmation, bound to every dispatch of
     * this attempt (including transport retries and resumes). */
    policyRev: number
    waitForAllStatusChecks: boolean
    requireApproval: boolean
    requireResolvedThreads: boolean
  }
  const pendingMergeAttempts = new Map<string, PendingMergeAttempt>()
  const sameArm = (candidate: ArmedEntry, original: ArmedEntry): boolean =>
    mergeKey(candidate.repo, candidate.number) === mergeKey(original.repo, original.number) &&
    candidate.method === original.method &&
    candidate.armID === original.armID
  const clearMissingRunNotices = (prKey: string): void => {
    for (const key of missingRunTicks.keys()) if (key.startsWith(`${prKey}\u0000`)) missingRunTicks.delete(key)
    for (const key of missingRunNotified) if (key.startsWith(`${prKey}\u0000`)) missingRunNotified.delete(key)
  }
  const removeArm = (original: ArmedEntry): void => {
    const prKey = mergeKey(original.repo, original.number)
    // A late completion for a superseded arm must not erase a replacement
    // arm's run ledger or its notice state.
    const current = stores.armed.Get().entries.find((entry) => mergeKey(entry.repo, entry.number) === prKey)
    if (!current || sameArm(current, original)) {
      requiredArmedRuns.delete(prKey)
      clearMissingRunNotices(prKey)
    }
    updateStore(stores.armed, (draft) => {
      draft.entries = draft.entries.filter((entry) => !sameArm(entry, original))
    })
  }
  const removeArmsForPR = (repo: RepoRef, number: number): void => {
    clearMissingRunNotices(mergeKey(repo, number))
    requiredArmedRuns.delete(mergeKey(repo, number))
    updateStore(stores.armed, (draft) => {
      draft.entries = draft.entries.filter((entry) => mergeKey(entry.repo, entry.number) !== mergeKey(repo, number))
    })
  }

  const session = (): SessionInfo | undefined => Sessions.Routed() ?? undefined

  /** This window's still-pending confirmed attempt for a pull, when it is
   * bound to the live session/checkout and the pull's current head. */
  const resumableAttemptFor = (pull: PullEntity): PendingMergeAttempt | undefined => {
    const stored = pendingMergeAttempts.get(mergeKey(pull.repo, pull.number))
    const current = session()
    return stored && current && stored.sessionID === current.id && stored.directory === current.directory && stored.headSha === pull.headSha
      ? stored
      : undefined
  }

  /** The projected messages of the mounted session — the only text Muninn scans. */
  const messageList = (): readonly unknown[] => {
    const current = session()
    return current && projectedFor === current.id ? projectedMessages : EMPTY_MESSAGES
  }

  /** Provenance buckets: what the user typed vs what the agent's tools dragged
   * through, so incidental discoveries never become candidates. */
  // The old Solid memos recomputed only when their tracked reads changed;
  // these read the fetched projection on every call, so cache by identity:
  // the projection array is replaced wholesale on each fetch.
  // Buckets are computed only by the chunked async pass in ensureBuckets:
  // a synchronous first pass over a mega-transcript's host-object parts can
  // outrun the CPU slice (and an uncatchable slice-stop records nothing).
  // Sync readers get the cached value or the shared empty buckets.
  const EMPTY_BUCKETS: ReturnType<typeof messageBuckets> = { user: [], commands: [], prose: [], outputs: [] }
  let bucketsCache: { messages: readonly unknown[]; value: ReturnType<typeof messageBuckets> } | undefined
  let bucketsInFlight: { messages: readonly unknown[]; promise: Promise<ReturnType<typeof messageBuckets>> } | undefined
  const buckets = createMemo((): ReturnType<typeof messageBuckets> => {
    const messages = messageList()
    return bucketsCache && bucketsCache.messages === messages ? bucketsCache.value : EMPTY_BUCKETS
  })
  const ensureBuckets = async (): Promise<ReturnType<typeof messageBuckets>> => {
    const messages = messageList()
    if (bucketsCache && bucketsCache.messages === messages) return bucketsCache.value
    if (bucketsInFlight && bucketsInFlight.messages === messages) return bucketsInFlight.promise
    setPhase("buckets")
    const promise = messageBucketsAsync(messages, () => task.wait(0)).then((value) => {
      if (messageList() === messages) bucketsCache = { messages, value }
      return value
    })
    bucketsInFlight = { messages, promise }
    try {
      return await promise
    } finally {
      clearPhase("buckets")
      if (bucketsInFlight?.promise === promise) bucketsInFlight = undefined
    }
  }

  /** Toggle for the one-shot decision-model judge; off keeps heuristic tier rules. */
  const decisionModelsEnabled = () => stores.settings.Get().decisionModelsEnabled === true
  /** Model.Ref providerID: the stored value verbatim (or the default when
   * blank). Unknown IDs are never coerced here — they flow to resolveModel's
   * footer warning and fail-open judging. */
  const candidateProviderID = () => {
    const stored = stores.settings.Get().candidateProviderID as string | undefined
    return stored?.trim() || DEFAULT_DECISION_PROVIDER_ID
  }
  const candidateModel = () => stores.settings.Get().candidateModel

  /** One extraction: refs plus their evidence snippets. A single scan feeds
   * both the tiers and the judge — the two never diverge. */
  // Extraction is the one synchronous stretch that can outrun the host's
  // 250ms CPU slice on long transcripts ("ran longer than 250ms without
  // awaiting" stops the call and blanks the panel). It therefore only runs
  // through `ensureExtracted`, chunked across awaits, from the async
  // pipelines below; the synchronous accessor reads the cache (empty until
  // the chunked pass lands, never stale across buckets/repo/mode changes).
  type ExtractedValue = ReturnType<typeof heuristicExtract>
  const EMPTY_EXTRACTED: ExtractedValue = { refs: [], snippets: new Map() }
  interface ExtractedKey {
    buckets: ReturnType<typeof buckets>
    repoKey: string
    permissive: boolean
  }
  let extractedCache: (ExtractedKey & { value: ExtractedValue }) | undefined
  let extractedInFlight: (ExtractedKey & { promise: Promise<ExtractedValue> }) | undefined
  const extractedKeyNow = (): ExtractedKey & { repo: RepoRef | undefined } => {
    const repo = meta.repo ?? undefined
    return { buckets: buckets(), repo, repoKey: repo ? repoKey(repo) : "", permissive: decisionModelsEnabled() }
  }
  const extracted = createMemo((): ExtractedValue => {
    const current = extractedKeyNow()
    return extractedCache &&
      extractedCache.buckets === current.buckets &&
      extractedCache.repoKey === current.repoKey &&
      extractedCache.permissive === current.permissive
      ? extractedCache.value
      : EMPTY_EXTRACTED
  })
  const ensureExtracted = async (): Promise<ExtractedValue> => {
    await ensureBuckets()
    const current = extractedKeyNow()
    if (
      extractedCache &&
      extractedCache.buckets === current.buckets &&
      extractedCache.repoKey === current.repoKey &&
      extractedCache.permissive === current.permissive
    )
      return extractedCache.value
    if (
      extractedInFlight &&
      extractedInFlight.buckets === current.buckets &&
      extractedInFlight.repoKey === current.repoKey &&
      extractedInFlight.permissive === current.permissive
    )
      return extractedInFlight.promise
    const promise = heuristicExtractAsync(
      current.buckets,
      current.repo,
      [githubLexicon],
      current.permissive ? "permissive" : "strict",
      () => task.wait(0),
      (scanned) => setPhase(`extract:${scanned}`),
    ).then((value) => {
      const now = extractedKeyNow()
      if (now.buckets === current.buckets && now.repoKey === current.repoKey && now.permissive === current.permissive) {
        extractedCache = { buckets: current.buckets, repoKey: current.repoKey, permissive: current.permissive, value }
        // Landing is a state mutation like any other: without this fire, the
        // redraw from the transcript fetch renders EMPTY refs (blanked pills)
        // until the debounce's rechain.
        if (!disposed) changed.Fire()
      }
      return value
    })
    extractedInFlight = { buckets: current.buckets, repoKey: current.repoKey, permissive: current.permissive, promise }
    setPhase("extract")
    try {
      // No recordSlow here: the awaited extraction yields between pieces,
      // so its duration is wall-clock, not a synchronous stretch, and
      // would evict real CPU-slice timings from the ring on every
      // re-extraction. The extract:* phase marker still names a death.
      return await promise
    } finally {
      clearPhase("extract")
      if (extractedInFlight?.promise === promise) extractedInFlight = undefined
    }
  }
  const refs = () => extracted().refs

  /** Snippets for the DecisionModel: first bucket string (+command) per ref. */
  const snippets = () => extracted().snippets

  /**
   * Dedicated creation candidates: branch-linked `push && pr create`
   * compounds hydrate their PR for branch validation even when ordinary
   * extraction drops the output URL. Command-tier evidence (the invocation
   * names the branch); deduped against the base refs by entity key.
   */
  // prCreate* scans re-walk every output command/text; like extraction they
  // run only through the chunked async `ensureCreateScan` (a synchronous
  // first pass over a long transcript can outrun the host CPU slice), are
  // memoized per buckets identity, and read as empty until computed.
  type CreateScan = { links: ReturnType<typeof prCreateBranchLinks>; refs: ReturnType<typeof prCreateRefs> }
  const EMPTY_CREATE_SCAN: CreateScan = { links: [], refs: [] }
  let createScanCache: ({ buckets: ReturnType<typeof buckets> } & CreateScan) | undefined
  let createScanInFlight: { buckets: ReturnType<typeof buckets>; promise: Promise<CreateScan> } | undefined
  const createScan = (): CreateScan => {
    const current = buckets()
    return createScanCache && createScanCache.buckets === current ? createScanCache : EMPTY_CREATE_SCAN
  }
  const ensureCreateScan = async (): Promise<CreateScan> => {
    const current = buckets()
    if (createScanCache && createScanCache.buckets === current) return createScanCache
    if (createScanInFlight && createScanInFlight.buckets === current) return createScanInFlight.promise
    const promise = (async (): Promise<CreateScan> => {
      const links = await prCreateBranchLinksAsync(current, [githubLexicon], () => task.wait(0))
      const refs = await prCreateRefsAsync(current, [githubLexicon], () => task.wait(0))
      const value: CreateScan = { links, refs }
      if (buckets() === current) createScanCache = { buckets: current, ...value }
      return value
    })()
    createScanInFlight = { buckets: current, promise }
    try {
      return await promise
    } finally {
      if (createScanInFlight?.promise === promise) createScanInFlight = undefined
    }
  }

  const creationRequests = (base: readonly TieredRef[]): TieredRef[] => {
    const have = new Set(base.map((ref) => refKey(ref)))
    const extra: TieredRef[] = []
    for (const link of createScan().links) {
      const candidate: TieredRef = { repo: link.repo, number: link.number, kind: "pr", tier: "command" }
      const key = refKey(candidate)
      if (!have.has(key)) {
        have.add(key)
        extra.push(candidate)
      }
    }
    return extra
  }

  /**
   * Per-ref keep/drop verdicts, scoped to the session + directory + provider +
   * model that produced them. `undefined` (or a scope mismatch) means heuristic
   * keep-all: verdicts never leak across sessions, models, or provider switches.
   */
  interface JudgeVerdicts {
    sessionID: string
    directory: string
    providerID: string
    model?: string
    kept: Map<string, boolean>
  }
  const [verdicts, setVerdicts] = signal<JudgeVerdicts | undefined>(undefined)
  /**
   * Operation epoch: refresh and the message debounce share it, and the
   * LATEST pipeline to start wins. Captured before any await — a slow
   * refresh that started first must never overwrite a newer debounce
   * judgment, and a stale session's callbacks must never invalidate the
   * current session's pending judgment.
   */
  let judgeEpoch = 0
  // Stale verdicts never apply across toggle/provider switches. Track ONLY the
  // toggle/provider/model here: rechain() reads verdicts, so running it tracked
  // would make every committed judgment immediately wipe itself.

  /** Verdicts only when they belong to this session, directory, toggle, provider, and model. */
  const verdictsForSession = (): Map<string, boolean> | undefined => {
    const v = verdicts()
    const current = session()
    if (!v || !current || v.sessionID !== current.id || v.directory !== current.directory) return undefined
    if (!decisionModelsEnabled()) return undefined
    if (v.providerID !== candidateProviderID()) return undefined
    if ((v.model ?? undefined) !== (candidateModel() ?? undefined)) return undefined
    return v.kept
  }

  /** Refs after the DecisionModel filter; toggle-off returns refs unchanged.
   * Bare-ref survival is judged over ACTUAL hydrated kinds (`bareSurvives`):
   * all-explicit-drops drops, anything unanswered fails open — so a sliced-off
   * kind can never silently kill its bare ref. */
  let filteredRefsCache:
    | { extracted: ExtractedValue; judged: Map<string, boolean> | undefined; entities: Record<string, Entity>; value: TieredRef[] }
    | undefined
  const filteredRefs = createMemo((): TieredRef[] => {
    const currentExtracted = extracted()
    const judged = verdictsForSession()
    if (filteredRefsCache && filteredRefsCache.extracted === currentExtracted && filteredRefsCache.judged === judged && filteredRefsCache.entities === entities)
      return filteredRefsCache.value
    const value = computeFilteredRefs(currentExtracted, judged)
    filteredRefsCache = { extracted: currentExtracted, judged, entities, value }
    return value
  })
  const computeFilteredRefs = (currentExtracted: ExtractedValue, judged: Map<string, boolean> | undefined): TieredRef[] => {
    if (!decisionModelsEnabled()) return currentExtracted.refs
    if (!judged) return currentExtracted.refs
    return currentExtracted.refs.filter((ref) => {
      if (ref.kind) return judged.get(refKey(ref)) !== false
      if (!ref.repo) return true
      const base = repoKey(ref.repo)
      const hydrated = (["issue", "pr", "run"] as const).filter(
        (kind) => entities[`${base}#${kind}${ref.number}`] !== undefined,
      )
      return bareSurvives(judged, base, ref.number, hydrated)
    })
  }

  const fresh = createMemo(() => isFreshBaseSession(meta.branch, refs().length))

  const rechainInner = () => {
    const repo = meta.repo
    // Chains are session-associated: only entities this session's transcript
    // references join, joined against the (global, durable) entity cache. Bare
    // references fan out to their hydrated kinds — but only kept kinds join:
    // a dropped kind is filtered here, not just at the ref level, so an
    // issue-keeps/PR-drops verdict can't smuggle the PR into its chain.
    // Runs pull in their pull requests (matched by head SHA), so the
    // association is visible without a mention.
    // When the DecisionModel judged, dropped refs never reach chains.
    const judged = verdictsForSession()
    // Branch runs are associated evidence too: a run the transcript never
    // mentioned still belongs to the PR whose head it tested. Those PRs are
    // pulled in below, not only for transcript runs.
    const sessionRuns = repo ? (runs[branchRunsKey(repo, meta.branch)] ?? []) : []
    const relevant = filteredRefs().flatMap((ref) => {
      if (ref.kind) {
        const entity = entities[refKey(ref)]
        return entity ? [entity] : []
      }
      if (!ref.repo) return []
      const base = repoKey(ref.repo)
      return (["issue", "pr", "run"] as const)
        .map((kind) => ({ kind, entity: entities[`${base}#${kind}${ref.number}`] as Entity | undefined }))
        .filter((entry): entry is { kind: "issue" | "pr" | "run"; entity: Entity } => entry.entity !== undefined)
        .filter(({ kind }) => bareKindKept(judged, base, ref.number, kind))
        .map(({ entity }) => entity)
    })
    const related: Entity[] = []
    // Explicit intent beats model verdicts: the pinned member joins even
    // when filtered out, so a drop can never hide the user's override.
    // Member identity (repo+number+kind) resolves run-series groups that
    // chain keys (JSON tuples) could never address.
    {
      const pin = stores.pinned.Get()
      const pinnedExtra: Entity[] = []
      if (pin.number !== undefined && pin.repo) {
        const peer = entities[`${repoKey(pin.repo)}#${pin.kind ?? "pr"}${pin.number}`]
        if (peer && !relevant.includes(peer)) pinnedExtra.push(peer)
      } else if (pin.key !== undefined) {
        const peer = (entities as Record<string, Entity | undefined>)[pin.key]
        if (peer && !relevant.includes(peer)) pinnedExtra.push(peer)
      }
      relevant.push(...pinnedExtra)
    }
    // Runs required by an armed PR must reach the merge decision even when the
    // branch listing omits them: use the directly hydrated snapshot we have.
    const armedRunKeys = new Set([...requiredArmedRuns.values()].flatMap((entry) => [...entry.runs.keys()]))
    const knownArmedRuns = entityLists().all.filter((entity): entity is RunEntity =>
      entity.kind === "run" && armedRunKeys.has(freshKeyFor(entity.repo, "run", entity.id)),
    )
    const runsToLink: RunEntity[] = [
      ...relevant.filter((entity): entity is RunEntity => entity.kind === "run"),
      ...sessionRuns,
      ...knownArmedRuns,
    ]
    const cachedPulls = entityLists().pulls
    for (const entity of runsToLink) {
      // Same rules associate() uses to bind runs: explicit PR ids, head SHA,
      // then unique head branch. Pulling the PR in lets a run that only came
      // from branchRuns (never mentioned in the transcript) join its chain.
      for (const candidate of pullsForRun(entity, cachedPulls)) {
        if (!relevant.includes(candidate) && !related.includes(candidate)) related.push(candidate)
      }
    }
    // Branch-linked creates hydrate through the dedicated path even when
    // ordinary extraction drops their URL: admit validated PRs so they
    // chain, and the owned block below seeds created-memory from the same
    // links. Validation (repo + number + headBranch, still open) runs
    // against hydrated entities, never against transcript prose.
    if (repo) {
      const links = createScan().links.filter(
        (link) => repoKey(link.repo) === repoKey(repo),
      )
      if (links.length > 0) {
        const prs = entityLists().pulls
        for (const key of validateCreateLinks(links, prs)) {
          const pull = entities[key]
          if (pull && !relevant.includes(pull) && !related.includes(pull)) related.push(pull)
        }
      }
    }
    if (isFreshBaseSession(meta.branch, refs().length)) {
      setChains([])
      pillState()
      return
    }
    // Directly hydrated armed-run snapshots go last so they win the equal-
    // timestamp dedupe over a replayed branch row carrying stale status.
    const next = associate([...relevant, ...related, ...sessionRuns, ...knownArmedRuns], [])
    setChains(next)
    pillState()
    // Remember PRs this session owns right now (branch/SHA match): the sticky
    // session-created set behind multi-pill sessions. Later branch switches
    // must not drop earlier created PRs from the pills. A detached-HEAD
    // `gh pr create --head` never matches branch/SHA, so its output URL also
    // seeds created-memory: creation evidence, not a mention.
    if (repo) {
      const owned: string[] = []
      for (const chain of next)
        for (const pull of chain.prs) {
          if (pull.state === "closed") continue
          if (repoKey(pull.repo) !== repoKey(repo)) continue
          if (
            (meta.branch !== "" && pull.headBranch === meta.branch) ||
            (meta.headSha !== null && pull.headSha === meta.headSha)
          )
            owned.push(entityKey(pull))
        }
      const createdViaCli = createScan().refs.filter(
        (ref) => ref.repo && repoKey(ref.repo) === repoKey(repo),
      )
      if (createdViaCli.length > 0) {
        const createdViaCliKeys = new Set(
          createdViaCli.map((ref) => `${repoKey(ref.repo!)}#pr${ref.number}`),
        )
        for (const chain of next)
          for (const pull of chain.prs) {
            if (pull.state === "closed") continue
            if (repoKey(pull.repo) !== repoKey(repo)) continue
            if (createdViaCliKeys.has(entityKey(pull)) && !owned.includes(entityKey(pull)))
              owned.push(entityKey(pull))
          }
      }
      // Branch-linked compound creates (`git push … && gh pr create --head B`):
      // seed only after hydration confirms the PR's head branch equals `--head`
      // (same-repo; closed work drops out in the validator).
      const branchLinks = createScan().links.filter(
        (link) => repoKey(link.repo) === repoKey(repo),
      )
      if (branchLinks.length > 0) {
        const linkKeys = validateCreateLinks(
          branchLinks,
          next.flatMap((chain) => chain.prs),
        )
        for (const key of linkKeys) if (!owned.includes(key)) owned.push(key)
      }
      if (owned.length > 0)
        setCreatedBySession((previous) => rememberCreated(previous, createdKeyFor(), owned))
    }
    // Expiry: a pin whose chain is gone unpins so a stale override can't stick
    // the pill — but only in the session that owns it (legacy ownerless pins
    // keep the same-repo rule). Another session's refresh must never erase it.
    const pin = stores.pinned.Get()
    const currentId = session()?.id
    const pinOwnedHere = (() => {
      if (pin.repo === undefined && pin.key === undefined) return false
      if (!repo) return false
      const sameRepo = pin.repo ? repoKey(pin.repo) === repoKey(repo) : pin.key!.startsWith(`${repoKey(repo)}#`)
      if (!sameRepo) return false
      return pin.owner === undefined || (currentId !== undefined && pin.owner === currentId)
    })()
    if (pinOwnedHere && !pinnedChain(chains(), pin))
      updateStore(stores.pinned, (draft) => {
        delete draft.repo
        delete draft.number
        delete draft.kind
        delete draft.key
        delete draft.owner
      })
  }

  const rechain = (): void => timedSync("rechain", rechainInner)

  const open = (url: string) => sys.OpenExternal(url)

  /** Names the step that failed, in the panel message and the console: "the
   * forge is unreachable" is only ever one of several ways a refresh fails. */
  const stage = async <T,>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      console.warn(`[muninn] ${name} failed`, error)
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** One post-hydration policy: judge heuristic survivors with hydrated
   * titles/states, then rechain. Used by both refresh and the message
   * debounce so model filtering never depends on which path hydrated last.
   * - Refs are validated exactly like hydration input (`wireRefs`): an
   *   invalid number drops out instead of rejecting the whole batch.
   * - Only the latest call may commit (generation guard): overlapping calls
   *   from refresh and the debounce can't complete backwards.
   * - Verdicts are scoped to session + directory + toggle + provider + model; a
   *   response that arrives after any of those changed is discarded. RPC
   *   failure clears same-scope verdicts (fail-open keep-all) under the
   *   same guard instead of retaining stale drops. */
  const judgeFound = async (
    sessionID: string,
    directory: string,
    foundRefs: readonly TieredRef[],
    epoch: number,
  ): Promise<void> => {
    if (!decisionModelsEnabled() || foundRefs.length === 0) return
    const providerID = candidateProviderID()
    if (epoch !== judgeEpoch) return
    const judgedModel = candidateModel()
    const fresh = (): boolean => {
      const live = session()
      return epoch === judgeEpoch && !!live && live.id === sessionID && live.directory === directory &&
        decisionModelsEnabled() && candidateProviderID() === providerID && (candidateModel() ?? undefined) === (judgedModel ?? undefined)
    }
    const judgeBuildStartedAt = sys.Now()
    // Same marked guard as timedSync: judge-build runs after an await and
    // must not clobber (or clear) a phase a newer async segment owns.
    const marked = currentPhase === undefined
    if (marked) setPhase("judge-build")
    try {
      // Validate like hydration: invalid numbers drop out instead of wedging
      // the whole judge call. The wire cap keeps the most deliberate tiers.
      const wire = wireRefs(foundRefs)
      // Bare refs fan out post-hydration: one JudgeInput per hydrated kind
      // (issue/PR/run title+state each), capped at 64 for the RPC schema.
      // Typed verdicts map back: bare stays iff any typed keeps.
      const candidates = wire.refs.flatMap((ref) => {
        const snippet = snippets().get(refKey(ref))
        const base = { tier: ref.tier, snippet: snippet ? snippetWindow(snippet.text, ref.number) : "", ...(snippet?.command ? { command: snippet.command } : {}) }
        if (ref.kind) {
          const entity = entities[refKey(ref)]
          const title = entity === undefined ? undefined : entity.kind === "run" ? entity.name : entity.title
          const state = entity === undefined ? undefined : entity.kind === "run" ? entity.status : entity.state
          return [{
            number: ref.number, kind: ref.kind,
            ...(ref.repo ? { repo: ref.repo } : {}),
            ...base,
            ...(title ? { title } : {}),
            ...(state ? { state } : {}),
          }]
        }
        if (!ref.repo) return [{ number: ref.number, ...base }]
        const repoBase = repoKey(ref.repo)
        const hydrated = (["issue", "pr", "run"] as const)
          .map((kind) => ({ kind, entity: entities[`${repoBase}#${kind}${ref.number}`] as Entity | undefined }))
          .filter((entry): entry is { kind: "issue" | "pr" | "run"; entity: Entity } => entry.entity !== undefined)
        if (hydrated.length === 0) return [{ number: ref.number, ...(ref.repo ? { repo: ref.repo } : {}), ...base }]
        return hydrated.map(({ kind, entity }) => ({
          number: ref.number, kind,
          ...(ref.repo ? { repo: ref.repo } : {}),
          ...base,
          title: entity.kind === "run" ? entity.name : entity.title,
          state: entity.kind === "run" ? entity.status : entity.state,
        }))
      }).slice(0, 64)
      recordSlow("judge-build", judgeBuildStartedAt)
      if (marked) clearPhase("judge-build")
      const judged = await rpcCall<"judge">("judge", { directory, providerID, ...(judgedModel ? { model: judgedModel } : {}), candidates })
        .catch(() => undefined)
      // Commit or clear under the same freshness guard: a stale success must
      // not overwrite newer verdicts, and a failure must not retain stale drops.
      if (!fresh()) return
      if (judged)
        setVerdicts({ sessionID, directory, providerID, ...(judgedModel ? { model: judgedModel } : {}), kept: new Map(judged.verdicts.map((v) => [v.key, v.keep])) })
      else setVerdicts(undefined)
    } catch {
      if (marked) clearPhase("judge-build")
      if (fresh()) setVerdicts(undefined)
    }
  }

  /** Compact "#123, #456" for the stats line; repos outside the session's get a prefix. */
  const unresolvedLabel = (refs: readonly { number: number; repo?: RepoRef }[] | undefined, repo: RepoRef | undefined): string => {
    const labels = (refs ?? []).slice(0, 6).map((ref) =>
      ref.repo && repo && (ref.repo.owner !== repo.owner || ref.repo.repo !== repo.repo) ? `${ref.repo.owner}/${ref.repo.repo}#${ref.number}` : `#${ref.number}`,
    )
    const more = (refs?.length ?? 0) > 6 ? ` +${refs!.length - 6}` : ""
    return `${labels.join(", ")}${more}`
  }

  /** Re-reads repository coordinates, then hydrates and re-chains. Cheap when cached.
   * Explicit refreshes (session change, user actions) hydrate the full discovery
   * set; polls and targeted retries hydrate only new live refs plus due retries —
   * output-tier discovery otherwise stays frozen (see hydration-policy). */
  const refresh = async (input?: { full?: boolean; trigger?: TraceTrigger; cadence?: TraceCadence }): Promise<boolean> => {
    const full = input?.full ?? false
    const trigger = input?.trigger ?? "explicit"
    const cadence = input?.cadence ?? "single"
    const current = session()
    if (!current) return false
    const generation = ++refreshGeneration
    const key = refreshKeyFor(current.id, current.directory)
    refreshActiveKey = key
    refreshActiveGeneration = generation
    try {
    // Operation epoch shared with the message debounce: whichever pipeline
    // starts last owns the next judgment. Captured before any network I/O so
    // a slow refresh can never overwrite a newer debounce judgment.
    const epoch = ++judgeEpoch
    const currentRefresh = () =>
      isRefreshCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration)
    setSessionReady(true)
    // Gate pills on this session before any network: identity is known up front.
    branchLoaded = false
    setMeta((previous) => ({ ...previous, sessionID: current.id, repo: null, provider: null, branch: "", headSha: null }))

    const refreshed = await (async (): Promise<boolean> => {
      try {
        const info = await stage("repo", () => rpcCall<"repo">("repo", { directory: current.directory, trace: traceFor("repo", trigger, cadence) }))
        if (!currentRefresh()) return false
        const repo = info.repo
        setMeta({
          sessionID: current.id,
          repo: info.repo,
          provider: info.provider,
          authenticated: info.authenticated,
          branch: "",
          headSha: info.headSha,
        })
        if (!repo) {
          setMeta("error", null)
          return false
        }
        // Server arms are authoritative; the GUI store is a projection. Any
        // legacy GUI-only arm is dropped here and needs an explicit re-arm.
        // Snapshot the pre-sync projection first: entries the server no
        // longer lists are resume evidence for merges that landed across
        // an upgrade (see resumeStalePendingCleanups).
        const priorArmedKeys = new Set(stores.armed.Get().entries.map((entry) => `${repoKey(entry.repo)}#${entry.number}`))
        const serverArms = await rpcCall<"arms">("arms", {}).catch(() => undefined)
        // An unavailable read is not an empty arm list: keep the prior
        // projection and landed evidence untouched rather than syncing
        // against unknown state.
        if (serverArms && !serverArms.unavailable && currentRefresh()) {
          // Projection derives from server arms + landed tombstones + pull
          // states (deriveArmedState): replace, never merge — the server
          // arm ID is authoritative, and a landed matching armID is dropped
          // while a replacement armID is preserved.
          const projected = deriveArmedState({
            current: stores.armed.Get().entries,
            serverArms: serverArms.entries,
            landedArms: serverArms.landed,
            pullStates: new Map(entityLists().pulls.map((pull) => [pullStateKey(pull.repo, pull.number), pull.state] as const)),
            unavailable: false,
          })
          updateStore(stores.armed, (draft) => {
            draft.entries = projected
          })
          reconcilePendingArmGrants(serverArms.landed)
        }

        const branch = await client.vcsBranch(current.directory).catch(() => undefined)
        // A session switch during the await must not let this stale
        // refresh write coordinates or drain another session's stash.
        if (!currentRefresh()) return false
        setMeta("branch", branch ?? "")
        branchLoaded = true
        // Fresh coordinates known: drain any debounce-stashed merge
        // transitions for THIS captured session before admission so their
        // records ride this refresh.
        drainUnverifiedTransitions(current, repo, branch ?? "", info.headSha)
        resumeStalePendingCleanups({
          origin: current,
          repo,
          branch: branch ?? "",
          headSha: info.headSha,
          priorArmedKeys,
          serverArmKeys: serverArms && !serverArms.unavailable ? new Set(serverArms.entries.map((entry) => `${repoKey(entry.repo)}#${entry.number}`)) : undefined,
        })

        const found = (await ensureExtracted()).refs
        // Extraction is chunked across awaits: a session switch or newer refresh
        // may have superseded this one meanwhile — never admit from a stale
        // refresh (it would burn the shared op token for the live session).
        if (!currentRefresh()) return false
        await ensureCreateScan()
        if (!currentRefresh()) return false
        const recoveryTargets: { repo: RepoRef; number: number }[] = []
        const requestedBase: TieredRef[] = [
          ...found,
          ...recoveryTargets.map((entry) => ({
            repo: entry.repo,
            number: entry.number,
            kind: "pr" as const,
            tier: "user" as const,
          })),
        ]
        // Dedicated creation path: branch-linked `push && pr create`
        // compounds hydrate their PR for branch validation even when
        // ordinary extraction drops the output URL (listing, judge drop).
        // Creation evidence is not a mention, so this bypasses mention-drop
        // filtering by design; the URL still only seeds on a head-branch
        // match in rechain.
        const creation = creationRequests(requestedBase)
        const requested = [...requestedBase, ...creation]
        // One shared admission boundary (see admitHydration): safety always
        // rides along, discovery is budgeted, reservations are op-scoped.
        const creationRefs = creation
        const admission = admitHydration({
          requested,
          recovery: recoveryTargets,
          creation: creationRefs,
          full,
          gen: generation,
          sessionRepo: repo,
        })
        const { sendList, batches, plan, ledger, opId, invalid: invalidDropped, armedRuns } = admission
        // Locally accumulated evidence for this operation only. Published once,
        // after every hydration stage below accepts it — branch results extend
        // the same set rather than overwriting hydrate's.
        const freshKeys = new Set<string>()
        let hydrateError: string | undefined
        // Quota cooldowns get their own first-wins slot: the message names the
        // reason (primary hourly wallet vs secondary burst penalty) and the
        // armed deadline, which the provider's generic `core quota exhausted`
        // error string cannot express. Published ahead of hydrateError below.
        let quotaError: string | undefined
        const allEntities: Entity[] = []
        // Merged rows this operation actually returned (direct hydration
        // first, branch discovery appended): the only automatic-cleanup
        // candidates. Selecting from these rows — not from store keys —
        // keeps a cached entity from becoming a candidate just because a
        // fresh association-only row shared its identity.
        const freshMergedPulls: PullEntity[] = []
        const allUnresolved: { number: number; repo?: RepoRef }[] = []
        if (sendList.length > 0) {
          let results
          try {
            results = await stage("hydrate", () =>
              Promise.all(batches.map((refs) => rpcCall<"hydrate">("hydrate", { directory: current.directory, refs, trace: traceFor("hydrate", trigger, cadence) }))),
            )
          } catch (error) {
            releaseReservations(ledger, opId)
            throw error
          }
          for (const result of results) {
            if (result.unavailable) quotaError ??= quotaUnavailableMessage(result.unavailable, "hydration")
            hydrateError ??= result.error
          }
          const completed = settleHydration({
            admission,
            results,
            sessionRepo: repo,
            isCurrent: currentRefresh,
            latestOp: lastSentOp,
            onStale: () => {
              resumeInFlightBranch = undefined
            },
          })
          if (!completed) return false
          allEntities.push(...completed.entities)
          allUnresolved.push(...completed.unresolved)
          for (const key of freshKeysFor(allEntities)) freshKeys.add(key)
          for (const entity of completed.entities)
            if (entity.kind === "pr" && entity.state === "merged" && repoKey(entity.repo) === repoKey(repo)) freshMergedPulls.push(entity)
          noteObservedMergeTransitions(allEntities, true)
          merge(allEntities)
        }
        // Diagnostics split attempted/deferred/frozen/unresolved every refresh,
        // even when nothing was sent (all discovery frozen or backing off).
        {
          const totalUnresolved = allUnresolved.length + plan.awaitingRetry
          setMeta("unresolved", totalUnresolved)
          const byKind = new Map<string, number>()
          for (const entity of allEntities) byKind.set(entity.kind, (byKind.get(entity.kind) ?? 0) + 1)
          const breakdown = [...byKind].map(([kind, count]) => `${count} ${kind}`).join(", ") || "none"
          const batched = batches.length > 1 ? ` in ${batches.length} calls` : ""
          const unresolved = totalUnresolved > 0 ? ` · ${totalUnresolved} unresolved (${unresolvedLabel(allUnresolved, repo)})` : " · 0 unresolved"
          const deferred = plan.deferred > 0 ? ` · ${plan.deferred} deferred` : ""
          const frozen = plan.frozen > 0 ? ` · ${plan.frozen} up-to-date` : ""
          const dropped = invalidDropped > 0 ? ` · ${invalidDropped} invalid dropped` : ""
          setMeta("stats", `${sendList.length} refs${batched} → ${allEntities.length} hydrated (${breakdown})${unresolved}${deferred}${frozen}${dropped}`)
        }
        if (branch && !isFreshBaseSession(branch ?? "", found.length)) {
          const branchResult = await stage("branch-runs", () => rpcCall<"branchRuns">("branchRuns", { directory: current.directory, branch, trace: traceFor("branchRuns", trigger, cadence) }))
          const { runs: branchRuns, prs } = branchResult
          if (branchResult.unavailable) quotaError ??= quotaUnavailableMessage(branchResult.unavailable, "branch runs")
          // Branch runs are fetched by a separate RPC, not by the hydrate
          // operation: a newer hydrate op (e.g. the message debounce firing
          // right after this refresh's hydrate) does not invalidate them.
          // Requiring opId === lastSentOp here discarded every branch-run
          // result and left the run rows empty. Session + generation is enough.
          if (!currentRefresh()) {
            resumeInFlightBranch = undefined
            return false
          }
          // Direct hydration from this operation is authoritative: a branch-run
          // PR or run (possibly replayed from the shared short-TTL server cache)
          // must not overwrite a fresher state we just fetched, nor supply merge
          // evidence for something we did not recheck here. Branch-only rows
          // still render and associate normally.
          const hydratedKeys = new Set(allEntities.map(entityKey))
          const branchPrs = prs.filter((pull) => !hydratedKeys.has(entityKey(pull)))
          // Keep every branch-discovered run for display/association, but use
          // the directly hydrated counterpart where one exists: dropping it
          // could remove the only link to a branch-discovered PR.
          const directRuns = new Map(
            allEntities.filter((entity): entity is RunEntity => entity.kind === "run").map((run) => [entityKey(run), run]),
          )
          const branchRunsForStore = branchRuns.map((run) => directRuns.get(entityKey(run)) ?? run)
          if (!branchResult.unavailable) {
            // Keep the last good branch display during cooldown: an empty
            // suppressed result must not replace it.
            setRuns(branchRunsKey(repo, branch), branchRunsForStore)
            saveRuns(repo, branch, branchRunsForStore)
          }
          branchRunsBranch = branch
          if (resumeInFlightBranch === branch) resumeInFlightBranch = undefined
          noteObservedMergeTransitions(branchPrs, true)
          merge(branchPrs)
          for (const pull of branchPrs)
            if (pull.state === "merged" && repoKey(pull.repo) === repoKey(repo)) freshMergedPulls.push(pull)
        }
        // Single publication point: accepted evidence for this operation, after
        // judgment and the final combined currency check below. Later stages
        // (rechain, armed merges) run only on accepted evidence, so a
        // superseded operation can never publish over — or act on — a newer
        // one's evidence.
        if (!isOperationCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration, opId, lastSentOp)) {
          resumeInFlightBranch = undefined
          return false
        }
        setMeta("error", quotaError ?? hydrateError ?? null)
        await judgeFound(current.id, current.directory, found, epoch)
        // Re-verify after the async judgment (operation token included): a newer
        // hydrate operation may have started while judging. Publish this
        // operation's evidence only now, immediately before accepted
        // rechaining, so a failed judgment can never leave an incomplete
        // operation marked fresh. Never rechain or drive merges on superseded
        // evidence.
        if (!isOperationCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration, opId, lastSentOp)) return false
        publishFreshSafety(opId, freshKeys, armedRuns)
        rechain()
        if (isFreshBaseSession(branch ?? "", found.length) && resumeInFlightBranch === branch) resumeInFlightBranch = undefined
        const knownPulls = entityLists().pulls.filter((entity) => repoKey(entity.repo) === repoKey(repo))
        for (const pull of knownPulls) {
          const key = mergeKey(pull.repo, pull.number)
          if (pull.state === "open") {
            // Forge said merged but hydration still sees open: keep blocking
            // only inside the confirm grace, then release so a retry (manual
            // or armed) fires without a restart.
            mergeAwaiting(key)
            continue
          }
          removeArmsForPR(pull.repo, pull.number)
          mergedAwaitingRefresh.delete(key)
        }
        // Standing-consent cleanup for merges that landed outside a Muninn
        // merge flow (forge UI, or the repo-scoped armed executor): their
        // local tree/branch deletion is otherwise nobody's job. Only the
        // merged rows THIS operation returned qualify (direct hydration
        // first, branch discovery appended, deduped first-wins) — a merged
        // pull that merely sits in the durable cache must never trigger
        // deletion just because a session opened on its checkout.
        const freshMerged = new Map<string, PullEntity>()
        for (const pull of freshMergedPulls)
          if (!freshMerged.has(entityKey(pull))) freshMerged.set(entityKey(pull), pull)
        for (const pull of freshMerged.values()) void admitObservedCleanup(pull, current, repo)
        return true
      } catch (error) {
        // Reservation release already happened at the hydrate site (same op
        // token, idempotent); anything else failing here holds no reservations.
        resumeInFlightBranch = undefined
        setMeta("error", error instanceof Error ? error.message : String(error))
        return false
      }
    })()

    const dbg = await rpcCall<"debug">("debug", {}).catch(() => null)
    setMeta("debug", dbg ? `srv ${dbg.server}` : "srv ?")
    const api = await rpcCall<"telemetry">("telemetry", { summary: true }).catch(() => null)
    if (api) {
      const fetches = api.counters.filter((row) => row.kind === "fetch")
      const hourly = fetches.reduce((sum, row) => sum + row.count, 0)
      const top = fetches
        .slice(0, 3)
        .map((row) => `${row.resource}:${row.route} ${row.count}`)
        .join(" · ")
      setMeta("api", `api ${hourly}/h${top ? ` · ${top}` : ""}${api.partial ? " · partial" : ""}`)
    }
    if (!currentRefresh()) return false
    return refreshed
    } finally {
      if (shouldClearActiveRefresh(refreshActiveKey, refreshActiveGeneration, key, generation))
        refreshActiveKey = undefined
    }
  }

  /** Automatic recovery refresh: skips when the identical refresh is already
   * pending, so slow repository discovery cannot be wedged by overlapping
   * polls. Session changes and explicit targeted refreshes call refresh()
   * directly and supersede via the generation guard. */
  const requestAutoRefresh = (trigger: TraceTrigger = "poll", cadence: TraceCadence = "normal"): void => {
    if (!windowVisible()) return
    const current = session()
    if (!current) return
    if (!shouldRunAutoRefresh(refreshActiveKey, refreshKeyFor(current.id, current.directory))) return
    void refresh({ trigger, cadence })
  }

  // Session (or its directory) changed: re-read everything.
  const onSessionKeyChanged = (): void => {
    // Entities persist across sessions (they are repo-keyed): reseed from the
    // durable cache rather than clearing.
    setEntities(cached())
    setRuns(cachedRuns())
    setChains([])
    // Created-PR memory is keyed by session identity + directory, so arriving
    // here needs no clearing: navigating back restores that session's set.
    // Verdicts belong to the session that produced them; never carry over.
    setVerdicts(undefined)
    setSessionReady(false)
    branchRunsBranch = undefined
    resumePendingBranch = undefined
    resumeInFlightBranch = undefined
    branchLoaded = false
    void refresh({ full: true })
  }

  // Messages changed re-hydrates after a short debounce, so streaming text settles.
  // Toggle/provider/model changes re-judge through the same path: the effect tracks
  // them, so a settled switch schedules exactly one judgment.
  let timer: TaskHandle | undefined
  const messageEffect = async (): Promise<void> => {
    const found = (await ensureExtracted()).refs
    const isFresh = fresh()
    const hadTimer = timer !== undefined
    cancelLater(timer)
    timer = undefined
    if (hadTimer && resumePendingBranch !== undefined) resumePendingBranch = undefined
    if (isFresh) {
      refreshGeneration++
      resumePendingBranch = undefined
      resumeInFlightBranch = undefined
      rechain()
      return
    }
    if (found.length === 0) return
    // Guard before admission, reservations and resume flags: a hidden window
    // leaves its pending transcript work for the one visibility catch-up.
    if (!windowVisible()) return
    const active = session()
    if (!active) return
    // Bootstrap without the sidebar: the pill gate needs meta.sessionID from
    // refresh(). If the session changed without createKeyed firing (cold
    // start, key collapse), start the refresh here (coalesced when pending).
    if (active.id !== meta.sessionID) {
      requestAutoRefresh("message")
      return
    }
    if (!meta.repo) return
    if (found.length > 0 && isFreshBaseSession(meta.branch, 0) && branchRunsBranch !== meta.branch && resumePendingBranch !== meta.branch && resumeInFlightBranch !== meta.branch) {
      const generationAtSchedule = refreshGeneration
      resumePendingBranch = meta.branch
      timer = later(() => {
        timer = undefined
        if (!windowVisible()) {
          resumePendingBranch = undefined
          return
        }
        if (generationAtSchedule !== refreshGeneration) {
          resumePendingBranch = undefined
          return
        }
        if (isFreshBaseSession(meta.branch, refs().length)) {
          resumePendingBranch = undefined
          return
        }
        if (branchRunsBranch === meta.branch) {
          resumePendingBranch = undefined
          return
        }
        resumePendingBranch = undefined
        resumeInFlightBranch = meta.branch
        requestAutoRefresh("message")
      }, HYDRATE_DEBOUNCE_MS)
      return
    }
    const generationAtSchedule = refreshGeneration
    timer = later(async () => {
      timer = undefined
      if (!windowVisible()) return
      if (generationAtSchedule !== refreshGeneration) return
      if (isFreshBaseSession(meta.branch, refs().length)) return
      const current = session()
      if (!current) return
      // Same shared epoch: a debounce that fires later wins over an older refresh.
      const epoch = ++judgeEpoch
      const base = refs()
      const bucketsAtCapture = buckets()
      const extractedAtCapture = extracted()
      await ensureCreateScan()
      // The scan yielded: a session switch, hidden window, generation bump,
      // a newer transcript fetch, or a decision-model settings toggle makes
      // this admission stale — bail and let the newer pipeline run instead
      // of burning its op token on captured refs.
      if (!windowVisible() || generationAtSchedule !== refreshGeneration) return
      if (session()?.id !== current.id || buckets() !== bucketsAtCapture || extracted() !== extractedAtCapture) return
      const creation = creationRequests(base)
      const admission = admitHydration({
        requested: [...base, ...creation],
        recovery: [],
        creation,
        full: false,
        gen: generationAtSchedule,
        sessionRepo: meta.repo ?? undefined,
      })
      const { sendList, batches, plan, ledger, opId, armedRuns } = admission
      const isDebounceCurrent = (): boolean =>
        generationAtSchedule === refreshGeneration && sessionAttemptCurrent(current, session()) && !isFreshBaseSession(meta.branch, refs().length)
      // Skip the network request when nothing is admitted, but still judge
      // and rechain below: provider/model/settings changes flow through this
      // effect and must not be dropped with frozen discovery.
      if (sendList.length === 0) {
        void judgeFound(current.id, current.directory, refs(), epoch).then(() => {
          if (!isDebounceCurrent() || opId !== lastSentOp) return
          rechain()
        })
        return
      }
      let results
      try {
        results = await Promise.all(batches.map((refs) => rpcCall<"hydrate">("hydrate", { directory: current.directory, refs, trace: traceFor("hydrate", "message") })))
      } catch {
        releaseReservations(ledger, opId)
        return
      }
      const completed = settleHydration({
        admission,
        results,
        sessionRepo: meta.repo ?? undefined,
        isCurrent: isDebounceCurrent,
        latestOp: lastSentOp,
        onStale: () => undefined,
      })
      if (!completed) return
      noteObservedMergeTransitions(completed.entities, false)
      merge(completed.entities)
      setMeta("unresolved", completed.unresolved.length + plan.awaitingRetry)
      // Same policy as refresh: judge before chaining, so the message
      // path never bypasses model filtering.
      await judgeFound(current.id, current.directory, refs(), epoch)
      // Re-verify after the async judgment (operation token included): a newer
      // hydrate operation may have completed while judging. Publish this
      // operation's evidence only now, immediately before accepted rechaining,
      // so a failed judgment can never leave an incomplete operation marked fresh.
      if (!isDebounceCurrent() || opId !== lastSentOp) return
      publishFreshSafety(opId, freshKeysFor(completed.entities), armedRuns)
      rechain()
      // Accepted merge observations from message hydration enter the same
      // admission as refresh discoveries (pending-record gated inside;
      // unverified transitions stay stashed for the verified refresh).
      if (meta.repo) {
        const observedRepo = meta.repo
        for (const entity of completed.entities)
          if (entity.kind === "pr" && entity.state === "merged") void admitObservedCleanup(entity, current, observedRepo)
      }
    }, HYDRATE_DEBOUNCE_MS)
  }

  // CI state changes upstream: poll while this session has anything to show.
  // Branch moves off base must also leave the fresh state without restart.
  // The extra arms below let a cold start self-heal without the sidebar:
  // a gate mismatch (refresh never started for this session), a missing repo
  // after a failed refresh, or candidates with no chains yet all retry.
  let pollTimer: TaskHandle | undefined
  let pollDisposed = false
  /** Coming back into view refreshes once so state catches up immediately. */
  App.VisibilityChanged.Connect((visible) => {
    windowVisibleState = visible
    if (visible) requestAutoRefresh("visibility")
  })
  // Self-rescheduling: each tick re-arms in `.finally` from the current state,
  // so a rejected vcs.get cannot kill polling and cadence tracks run status.
  // The disposed guard stops an in-flight tick from re-arming after cleanup.
  /** An ACTIONABLE pending-cleanup record for the current session/checkout
   * is itself a reason to poll (fast cadence): with no arm, refs, or chains
   * left (the usual state on returning to the origin session after an async
   * merge landed), only the record re-drives the cleanup. Spent, declined,
   * or backed-off records don't drive fast refreshes — they'd otherwise
   * poll hot for the whole retention window. */
  const hasPendingCleanup = (current: { id: string; directory: string }): boolean =>
    stores.pendingCleanups.Get().entries.some((entry) =>
      entry.sessionID === current.id && entry.at >= Date.now() - retentionMs())

  /** Fast-cadence predicate, stricter than poll-or-not. Fresh admissions
   * still require the loaded meta coordinates to match the merged PR (the
   * same cleanupActionAvailable check admission uses) and the exact
   * session/checkout; mid-flight resumes (relocated, removed, FF-only, or
   * holding an unreconciled dispatched step) are actionable by session +
   * due `retryAt` alone, at the verified base directory. */
  const hasActionablePendingCleanup = (current: { id: string; directory: string }): boolean => {
    const now = Date.now()
    return stores.pendingCleanups.Get().entries.some((entry) => {
      if (entry.sessionID !== current.id || entry.at < now - retentionMs()) return false
      if (entry.outcome === "failed" || entry.outcome === "declined") return false
      if (entry.outcome === "unconfirmed" && entry.dispatchedStep === undefined) return false
      const resumed = isResumedCleanupRecord(entry)
      if (!resumed && entry.directory !== current.directory) return false
      if ((entry.outcome === "ff-retry" || entry.ffOnly === true) && stores.settings.Get().fastForwardBase !== true) return false
      if (entry.outcome !== "ff-retry" && !entry.ffOnly && stores.settings.Get().deleteBranch !== true) return false
      const entity = entityLists().pulls.find((candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo))
      if (!resumed) {
        if (!entity || entity.state !== "merged") return false
        if (current.id !== meta.sessionID || meta.repo === null) return false
        if (!cleanupActionAvailable({ pull: entity, session: { repo: meta.repo, branch: meta.branch, headSha: meta.headSha }, inFlight: false }).available) return false
        if (autoCleanupDeclined(entity)) return false
      } else if (entity && entry.ffOnly !== true && autoCleanupDeclined(entity)) return false
      return autoCleanupRetryDue(entry.retryAt, now)
    })
  }

  const schedulePollAt = (ms: number): void => {
    if (pollDisposed) return
    pollTimer = later(() => {
      if (pollDisposed) return
      if (!windowVisible()) {
        schedulePollAt(POLL_NORMAL_MS)
        return
      }
      // Retry an unacknowledged gate policy on the timer, independent of
      // hydration success or a settings change.
      if (publishedPolicy === "") publishArmPolicy()
      const current = session()
      if (current) {
        const cadence: TraceCadence = ms <= POLL_FAST_MS ? "fast" : "normal"
        const poll = (): void => requestAutoRefresh("poll", cadence)
        void client.vcsBranch(current.directory)
          .then((branch) => {
            if (current.id !== meta.sessionID) poll()
            else if (meta.repo === null) poll()
            else if (meta.error !== null) poll()
            else if (branch !== meta.branch && (meta.branch !== "" || branchLoaded)) poll()
            else if (chains().length > 0) poll()
            else if (refs().length > 0) poll()
            else if (hasPendingCleanup(current)) poll()
            else if (hasUnverifiedTransition(current)) poll()
          })
          .catch(() => {
            if (current.id !== meta.sessionID) poll()
            else if (chains().length > 0) poll()
            else if (refs().length > 0) poll()
            else if (hasPendingCleanup(current)) poll()
            else if (hasUnverifiedTransition(current)) poll()
          })
          // A failed refresh leaves chains intact, so gate the fast cadence on a
          // clean last refresh: an errored forge backs off to the normal tick.
          // A pending cleanup for this checkout polls at fast cadence: the
          // user expects the dialog/cleanup promptly after the merge lands,
          // not up to a normal-cadence poll later.
          .finally(() => schedulePollAt(meta.error !== null ? POLL_NORMAL_MS : hasActionablePendingCleanup(current) ? POLL_FAST_MS : pollInterval(chains().flatMap((chain) => chain.runs))))
      } else {
        schedulePollAt(POLL_NORMAL_MS)
      }
    }, ms)
  }
  schedulePollAt(POLL_NORMAL_MS)
  onCleanup(() => {
    pollDisposed = true
    cancelLater(pollTimer)
    cancelLater(timer)
  })

  // ── Component 1: pills above the composer ────────────────────────────────
  // One eligibility policy, one memo, three consumers (`show`, `menu`,
  // `debugLine`) — the same values everywhere, with no per-consumer filter for
  // the footer's census to drift away from (the failure mode the old
  // `live()`-counts-vs-`pillChains()`-pick split already produced). State-driven
  // via `pillEligible`: the session's own work pills — live branch/SHA match,
  // the sticky created set (including branch-linked `push && pr create`
  // compounds), or a deliberate same-repo mention (user/command/prose tiers;
  // output-tier never recruits) — plus the explicit pin override (merge-when-
  // ready arming never recruits a pill on its own). Cross-repo mentions stay
  // in the sidebar; settled history never pills.

  const waitForAllStatusChecks = () => stores.settings.Get().waitForAllStatusChecks !== false
  const requireApproval = () => stores.settings.Get().requireApproval === true
  const requireResolvedThreads = () => stores.settings.Get().requireResolvedThreads === true
  /** How many one-pill-per-pick slots the composer row holds: pinned first,
   * then `pillDisplay` order. Anything beyond the cap stays in the sidebar,
   * the debug census, and the last slot's overflow row. */
  const MAX_PILLS = 5
  /** The single eligibility context behind pills, pins, and hydration
   * protection alike: deliberate same-repo mention evidence plus the live
   * session coordinates. Refresh computes the same context so hydration can
   * protect exactly the chains the pill filter would keep. */
  const eligibilityContext = () => {
    const mentioned = mentionEvidence(filteredRefs(), entities, verdictsForSession())
    return {
      sessionBranch: meta.branch || undefined,
      sessionRepo: meta.repo || undefined,
      sessionHeadSha: meta.headSha || undefined,
      created: createdKeys(),
      mentioned,
    }
  }
  /** Concrete safety refs for this refresh: every identity the freshness gate
   * may require, synthesized explicitly because marking identities protected
   * never sends anything. Armed PRs and their same-repo/current-head runs,
   * recovery targets, creation links, the explicit target, and pinned plus
   * pill-eligible members (including beyond-cap overflow). */
  const safetyRefsFor = (input: {
    recovery: readonly { repo: RepoRef; number: number }[]
    creation: readonly TieredRef[]
    target?: { repo: RepoRef; number: number }
  }): TieredRef[] =>
    safetyRefs({
      chains: chains(),
      eligibleKeys: new Set(pillState().eligible.map((chain) => chain.key)),
      pinnedKey: pinnedChain(chains(), stores.pinned.Get())?.key,
      armed: stores.armed.Get().entries,
      recovery: input.recovery,
      creation: input.creation,
      target: input.target,
      // Pending-cleanup records for THIS session/checkout keep their merged
      // PR in the batch: the automatic cleanup's retrigger after a
      // busy-origin abort at async-merge landing time (see SafetyInput).
      // Records outlive the server arm (cleared when the merge lands) and
      // window reloads; historical merged rows have none and never ride.
      cleanupTargets: session() === undefined ? [] : stores.pendingCleanups.Get().entries
        .filter((entry) => entry.sessionID === session()!.id && (entry.directory === session()!.directory || isResumedCleanupRecord(entry)) && entry.at >= Date.now() - retentionMs())
        .map((entry) => ({ repo: entry.repo, number: entry.number })),
    })
  /** Repos whose output-tier run refs ride the live lane (armed PR repos). */
  const armedHydrationRepos = (): Set<string> =>
    new Set(stores.armed.Get().entries.map((entry) => repoKey(entry.repo)))
  /** Current-head run keys the freshness gate must require for each armed PR. */
  const armedRunRequirements = (): Map<string, ArmedRunRequirement> => {
    const out = new Map<string, ArmedRunRequirement>()
    for (const entry of stores.armed.Get().entries) {
      const key = mergeKey(entry.repo, entry.number)
      for (const chain of chains()) {
        const pull = chain.prs.find(
          (candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo),
        )
        if (!pull) continue
        const runs = new Map<string, TieredRef>()
        for (const run of chain.runs) {
          if (repoKey(run.repo) !== repoKey(pull.repo) || run.headSha !== pull.headSha) continue
          runs.set(freshKeyFor(run.repo, "run", run.id), { repo: run.repo, number: run.id, kind: "run", tier: "user" })
        }
        // Carry requirements already recorded for this head, even if the run
        // has since dropped out of the chain.
        const known = requiredArmedRuns.get(key)
        if (known && known.headSha === pull.headSha)
          for (const [runKey, ref] of known.runs) runs.set(runKey, ref)
        out.set(key, { headSha: pull.headSha, runs })
      }
    }
    return out
  }
  /**
   * One hydrate admission, shared by refresh and the message debounce so the
   * two pipelines can never diverge on partition, budget, chunking, or
   * reservation semantics. Assigns the operation token, plans discovery
   * against the session ledger, and chunks the send list within this
   * operation. Callers own the RPC invocation, the completion check, and
   * post-completion work — only `settleHydration` may consume a plan.
   */
  const admitHydration = (input: {
    requested: readonly TieredRef[]
    recovery: readonly { repo: RepoRef; number: number }[]
    creation: readonly TieredRef[]
    target?: { repo: RepoRef; number: number }
    full: boolean
    gen: number
    sessionRepo: RepoRef | undefined
  }): {
    sendList: TieredRef[]
    batches: TieredRef[][]
    plan: DiscoveryPlan
    ledger: DiscoveryLedger
    opId: number
    invalid: number
    armedRuns: Map<string, ArmedRunRequirement>
  } => {
    const safety = safetyRefsFor({ recovery: input.recovery, creation: input.creation, target: input.target })
    const armedRuns = armedRunRequirements()
    // Re-request runs still required by an armed PR even after they vanished
    // from the rebuilt chain; otherwise a failed read would end the requirement.
    const safetyKey = (ref: TieredRef): string => `${ref.kind ?? ""}:${ref.repo ? repoKey(ref.repo) : ""}#${ref.number}`
    const safetyKeys = new Set(safety.map(safetyKey))
    for (const requirement of armedRuns.values())
      for (const ref of requirement.runs.values())
        if (!safetyKeys.has(safetyKey(ref))) {
          safetyKeys.add(safetyKey(ref))
          safety.push(ref)
        }
    const valid = input.requested.filter((ref) => Number.isSafeInteger(ref.number) && ref.number > 0)
    const invalid = input.requested.length - valid.length
    // Kind-aware coverage dedup: transcript refs whose payload a safety ref
    // already carries ride along inside it (see excludeCoveredRefs).
    const { kept: uncovered } = excludeCoveredRefs(valid, safety, input.sessionRepo)
    const { live, discovery } = partitionRefs(uncovered, input.sessionRepo, armedHydrationRepos())
    const ledger = discoveryLedger()
    const opId = ++hydrateOp
    lastSentOp = opId
    const discoveryBudget = Math.max(0, WIRE_REF_CAP - safety.length - live.length)
    const plan = planDiscovery(discovery, input.sessionRepo, ledger, input.gen, Date.now(), input.full, discoveryBudget, opId)
    const sendList = [...safety, ...live, ...plan.admit]
    const batches: TieredRef[][] = []
    for (let i = 0; i < sendList.length; i += WIRE_REF_CAP) batches.push(sendList.slice(i, i + WIRE_REF_CAP))
    return { sendList, batches, plan, ledger, opId, invalid, armedRuns }
  }
  /**
   * Shared completion: currency-guarded commit of one operation's results.
   * Stale completions release their reservations and merge nothing; RPC
   * failures release via the caller's catch (same op token — idempotent).
   * Returns the merged entity/unresolved sets for the caller to publish,
   * diagnose, and rechain from, or undefined when superseded.
   */
  const settleHydration = (input: {
    admission: { ledger: DiscoveryLedger; opId: number; plan: DiscoveryPlan }
    results: readonly { entities: readonly Entity[]; unresolved: readonly { number: number; repo?: RepoRef }[] }[]
    sessionRepo: RepoRef | undefined
    isCurrent: () => boolean
    /** Latest sent operation at settle time: only the newest sent op may commit. */
    latestOp: number
    onStale: () => void
  }): { entities: Entity[]; unresolved: { number: number; repo?: RepoRef }[] } | undefined => {
    // Op recency first: a superseded operation releases its own reservations
    // and merges nothing, even when the shared generation/session checks
    // would still pass (two debounce fires can share one generation).
    if (!shouldSettle(input.admission.opId, input.latestOp, input.isCurrent())) {
      releaseReservations(input.admission.ledger, input.admission.opId)
      input.onStale()
      return undefined
    }
    const entities: Entity[] = []
    const unresolved: { number: number; repo?: RepoRef }[] = []
    for (const result of input.results) {
      entities.push(...result.entities)
      unresolved.push(...result.unresolved)
    }
    commitDiscovery(input.admission.ledger, input.admission.plan.admit, unresolved, input.sessionRepo, Date.now())
    return { entities, unresolved }
  }
  const computePillState = () => {
    if (fresh()) return { eligible: [] as Chain[], pickable: [] as Chain[], picked: undefined as { chain: Chain; reason: PillReason; considered: number } | undefined, picks: [] as { chain: Chain; reason: PillReason }[], provenance: new Map<string, string[]>() as Map<string, string[]> }
    // Deliberate same-repo mention evidence for the pills: user/command/prose
    // survivors mapped to hydrated PRs (output-tier never enters; explicit
    // PR-kind drops excluded in the helper). Shared with the pill filter —
    // the footer reads the same provenance map, never a second filter.
    const eligibilityCtx = eligibilityContext()
    const eligible = chains().filter((chain) => pillEligible(chain, eligibilityCtx))
    const provenance = new Map(chains().map((chain) => [chain.key, eligibilityProvenances(chain, eligibilityCtx)] as const))
    // Dismissed chains leave the pool before ranking/capping (the pinned
    // entry bypasses via `pillDisplay`); `eligible` stays full for the census.
    const pickable = pickableChains(eligible, dismissedKeys())
    const normal = pillPick(pickable, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())
    // Single-pin override: pull identity (or chain key) bypasses eligibility.
    // Expiry is disappearance: a pinned chain that's gone unpins on next rechain.
    const pinned = pinnedChain(chains(), stores.pinned.Get())
    const picks = pillDisplay(pickable, pinned, waitForAllStatusChecks(), MAX_PILLS, requireApproval(), requireResolvedThreads())
    if (pinned) {
      return { eligible, pickable, picked: { chain: pinned, reason: "pinned" as const, considered: pickable.length + 1 }, picks, provenance }
    }
    return { eligible, pickable, picked: normal, picks, provenance }
  }
  let pillStateCache:
    | {
        chains: readonly Chain[]
        entities: Record<string, Entity>
        extracted: ExtractedValue
        created: ReadonlyMap<string, ReadonlySet<string>>
        dismissed: ReadonlyMap<string, ReadonlySet<string>>
        pinnedVersion: number
        settingsVersion: number
        judged: Map<string, boolean> | undefined
        branch: string
        headSha: string | null
        repoKey: string
        value: ReturnType<typeof computePillState>
      }
    | undefined
  const pillState = createMemo((): ReturnType<typeof computePillState> => {
    const key = {
      chains: chains(),
      entities,
      extracted: extracted(),
      created: createdBySession(),
      dismissed: dismissedBySession(),
      pinnedVersion: stores.pinned.Version(),
      settingsVersion: stores.settings.Version(),
      judged: verdictsForSession(),
      branch: meta.branch,
      headSha: meta.headSha,
      repoKey: meta.repo ? repoKey(meta.repo) : "",
    }
    if (
      pillStateCache &&
      pillStateCache.chains === key.chains &&
      pillStateCache.entities === key.entities &&
      pillStateCache.extracted === key.extracted &&
      pillStateCache.created === key.created &&
      pillStateCache.dismissed === key.dismissed &&
      pillStateCache.pinnedVersion === key.pinnedVersion &&
      pillStateCache.settingsVersion === key.settingsVersion &&
      pillStateCache.judged === key.judged &&
      pillStateCache.branch === key.branch &&
      pillStateCache.headSha === key.headSha &&
      pillStateCache.repoKey === key.repoKey
    )
      return pillStateCache.value
    const value = computePillState()
    pillStateCache = { ...key, value }
    return value
  })

  const isPinned = (chain: Chain): boolean => {
    const pin = stores.pinned.Get()
    // Membership, not lead identity: the pill resolves the same way, so the
    // pin can never disagree with it after a lead change.
    if (pin.number !== undefined && pin.repo) return pinnedChain([chain], pin) !== undefined
    if (pin.key !== undefined) return chain.key === pin.key
    return false
  }
  const togglePin = (chain: Chain): void => {
    if (isPinned(chain)) {
      // Unpinning removes the pill: the chain stays in the sidebar, and only
      // pinning re-adds it (pin clears the dismissal below).
      const key = createdKeyFor()
      setDismissedBySession((previous) => {
        const updated = new Set(previous.get(key) ?? [])
        updated.add(chain.key)
        return new Map(previous).set(key, updated)
      })
      updateStore(stores.pinned, (draft) => {
        const current = draft as Pin
        delete current.repo
        delete current.number
        delete current.kind
        delete current.key
        delete current.owner
      })
      return
    }
    const next = pinForChain(chain)
    const owner = session()?.id
    // Pinning re-adds a hidden pill: an explicit pin beats a dismissal.
    if (dismissedKeys().has(chain.key)) {
      const key = createdKeyFor()
      setDismissedBySession((previous) => {
        const updated = new Set(previous.get(key) ?? [])
        updated.delete(chain.key)
        return new Map(previous).set(key, updated)
      })
    }
    updateStore(stores.pinned, (draft) => {
      const current = draft as Pin
      if (next.repo) current.repo = next.repo
      else delete current.repo
      if (next.number !== undefined) current.number = next.number
      else delete current.number
      if (next.kind !== undefined) current.kind = next.kind
      else delete current.kind
      if (next.key !== undefined) current.key = next.key
      else delete current.key
      if (owner !== undefined) current.owner = owner
      else delete current.owner
    })
  }
  // Each pill's merge-when-ready toggle binds to its own chain's first open
  // PR. Reactive per chain — the popover updates while it's open.
  const menuLeadFor = (chain: Chain): { chain: Chain; pull: PullEntity } | undefined =>
    chain.prs.filter((pull) => pull.state === "open").map((pull) => ({ chain, pull }))[0]

  /** Removes a merged pick from the composer row without opening its popover:
   * unpins a pinned chain (which also dismisses it); otherwise records a
   * dismissal. The chain stays in the sidebar either way — only the pill goes. */
  const removeMergedPick = (chain: Chain): void => {
    if (isPinned(chain)) {
      togglePin(chain)
      return
    }
    const key = createdKeyFor()
    setDismissedBySession((previous) => {
      if ((previous.get(key) ?? EMPTY_CREATED).has(chain.key)) return previous
      const updated = new Set(previous.get(key) ?? [])
      updated.add(chain.key)
      return new Map(previous).set(key, updated)
    })
  }

  /** Whether a PR is armed for Muninn-driven merge-when-ready — ours, or already
   * armed on the forge's side (shown the same; cancel handles both). */
  const isArmed = (pull: PullEntity): boolean =>
    stores.armed.Get().entries.some(
      (entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number,
    ) || !!pull.autoMerge

  /** Appends an evidence entry to the activity ledger, newest first, capped. */
  const record = (
    pull: PullEntity,
    kind: "merged" | "branch-deleted" | "branch-delete-failed" | "cleanup-failed" | "merge-failed" | "merge-enqueued",
    via: "manual" | "when-ready",
    method?: "merge" | "squash" | "rebase",
    detail?: string,
  ): void => {
    updateStore(stores.activity, (draft) => {
      draft.entries.unshift({
        at: Date.now(),
        repo: pull.repo,
        number: pull.number,
        kind,
        via,
        ...(method ? { method } : {}),
        ...(detail ? { detail } : {}),
      })
      if (draft.entries.length > 200) draft.entries.length = 200
    })
    // Pending-cleanup discharge is explicit at the deletion sites (with
    // the originating session+directory in hand), not here: the live
    // session at record time may be a different session the user switched
    // to while cleanup was in flight.
  }

  type MergeOutcome = "merged" | "failed" | "head-changed" | "in-flight" | "in-flight-owned" | "already-handled" | "enqueued" | "attempt-gone" | "transport" | "quota"

  /** Provider refusals are RETURNED as `{merged:false, message:"GitHub ..."}`;
   * transport failures (plugin reload → unregistered RPC, network abort) THROW.
   * Keep the two separate: a transport failure is not a merge failure. */
  const fireMergeOnce = async (
    pull: PullEntity,
    method: "merge" | "squash" | "rebase",
    via: "manual" | "when-ready",
    confirmedStack: readonly number[],
    attemptId: string,
    resumeOnly: boolean,
    choices: {
      deleteBranch: boolean
      fastForward: boolean
      policyRev: number
      waitForAllStatusChecks: boolean
      requireApproval: boolean
      requireResolvedThreads: boolean
    },
    // The session/checkout/repo captured once by fireMerge at confirmation:
    // dispatch and cleanup stay pinned to it even if the user switches
    // sessions mid-flight or refresh transiently clears meta.repo.
    origin: { sessionID: string; directory: string; repo: RepoRef | null | undefined },
    // Automatic resume rechecks of this same attempt stay quiet: only the
    // first dispatch tells the user the merge is still in progress.
    suppressInFlightToast = false,
  ): Promise<MergeOutcome> => {
    if (!origin.sessionID) return "transport"
    const deleteBranch = choices.deleteBranch
    let result: { merged: boolean; message?: string; headChanged?: boolean; inFlight?: boolean; alreadyHandled?: boolean; enqueued?: boolean; pending?: boolean; uuid?: string; attempted?: boolean; external?: boolean; method?: "merge" | "squash" | "rebase"; via?: "manual" | "armed"; attemptId?: string; stackConsentRequired?: boolean; outcomeUnknown?: boolean; attemptGone?: boolean; policyChanged?: boolean; unavailable?: { reason: string; retryAfter: number } } | undefined
    try {
      result = await rpcCall<"merge">("merge", {
        directory: origin.directory,
        number: pull.number,
        method,
        expectedHeadSha: pull.headSha,
        confirmedStack: [...confirmedStack],
        attemptId,
        resumeOnly,
        // Bind fresh submissions to the policy revision captured at
        // confirmation (choices), never a live re-read: the server refuses
        // unless its committed gates still match these exactly, including
        // on transport retries of this same confirmation.
        policyRev: choices.policyRev,
        waitForAllStatusChecks: choices.waitForAllStatusChecks,
        requireApproval: choices.requireApproval,
        requireResolvedThreads: choices.requireResolvedThreads,
      })
    } catch (error) {
      console.warn("[muninn] merge RPC transport failure", error)
      return "transport"
    }
    if (!result) return "transport"
    // Track this window's own confirmed attempt while it is pending on the
    // forge, so a later click can resume claiming it. Only a response
    // confirming this same attempt still pending records it; a response
    // without attempt metadata (e.g. a submit-stage cooldown) neither
    // records nor clears — transient failures keep the pending claim.
    const pendingKey = mergeKey(pull.repo, pull.number)
    if (result.attemptId === attemptId && (result.pending === true || result.inFlight === true)) {
      pendingMergeAttempts.set(pendingKey, {
        attemptId,
        sessionID: origin.sessionID,
        directory: origin.directory,
        headSha: pull.headSha,
        method,
        deleteBranch: choices.deleteBranch,
        fastForward: choices.fastForward,
        policyRev: choices.policyRev,
        waitForAllStatusChecks: choices.waitForAllStatusChecks,
        requireApproval: choices.requireApproval,
        requireResolvedThreads: choices.requireResolvedThreads,
      })
    } else if (result.attemptId === attemptId) {
      pendingMergeAttempts.delete(pendingKey)
    }
    if (!result.merged) {
      if (result.attemptGone) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} merge no longer retained`, description: result.message, variant: "default" })
        return "attempt-gone"
      }
      if (result.unavailable) {
        // Temporary forge unavailability: never a merge failure, never an arm
        // removal. The server scheduler schedules the recovery retry.
        if (via === "manual")
          toast({
            title: `PR #${pull.number} merge unavailable`,
            description: result.attempted
              ? "The merge was submitted, but the forge quota was exhausted while checking its result. After the quota resets, resume checking from the pull request to check its result."
              : "The forge quota is exhausted; the merge was not attempted. Try merging again after the quota resets.",
            variant: "default",
          })
        return "quota"
      }
      if (result.policyChanged) {
        // Local policy drift, not a forge failure: acknowledge the server's
        // committed revision (read-only reconcile) so the next attempt
        // binds to it, and never record a merge-failed entry for it.
        if (via === "manual")
          toast({ title: `PR #${pull.number} not merged`, description: result.message ?? "Gate settings changed; retry merging.", variant: "error" })
        await reconcilePolicy()
        return "failed"
      }
      if (result.inFlight || result.pending) {
        // Bare pending (accepted, not yet polled — the submit-only manual
        // path returns this) is the same non-terminal state as in-flight:
        // owned only when this response carries our attemptId. On the very
        // first dispatch that reply means *just submitted by this click*,
        // so acknowledge it as such instead of claiming it was already
        // in progress.
        const justSubmitted = result.pending === true && result.inFlight !== true && result.attemptId === attemptId && !resumeOnly
        if (via === "manual" && !suppressInFlightToast)
          toast(justSubmitted
            ? { title: `PR #${pull.number} merge submitted`, description: result.message ?? "GitHub is processing this pull request; Muninn will keep checking.", variant: "default" as const }
            : { title: `PR #${pull.number} merge already in progress`, description: result.message ?? "GitHub is merging this pull request in the background; Muninn will keep checking.", variant: "default" as const })
        // Owned only when THIS response confirms it (attemptId carried):
        // a metadata-free coordinator-busy reply is not ours to resume,
        // even if an earlier response stored a claim for this attempt.
        return result.attemptId === attemptId ? "in-flight-owned" : "in-flight"
      }
      if (result.alreadyHandled) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} was already merged`, variant: "default" })
        return "already-handled"
      }
      if (result.headChanged) {
        toast({
          title: `PR #${pull.number} head changed`,
          description: via === "when-ready"
            ? "Refreshing the latest head; Muninn will retry only after its checks and reviews are ready."
            : "Refreshing the latest PR state. Review readiness and retry the merge against the new head.",
          variant: "default",
        })
        return "head-changed"
      }
      if (result.enqueued) {
        // In the forge's merge queue, not merged yet: no local cleanup runs,
        // the queue owns the outcome now. An external request is observed
        // only — never recorded as Muninn's own action. A decline recorded
        // at confirmation time stands: when the queue lands the merge, the
        // refresh loop's automatic cleanup must not override it.
        if (!deleteBranch) declineAutoCleanup(pull, { id: origin.sessionID, directory: origin.directory })
        if (!result.external) record(pull, "merge-enqueued", via, method, result.message)
        if (via === "manual")
          toast({
            title: result.external ? `PR #${pull.number} already in the merge queue` : `PR #${pull.number} added to the merge queue`,
            description: result.message ?? "GitHub will merge it once the queue processes it.",
            variant: "success",
          })
        return "enqueued"
      }
      if (result.outcomeUnknown) {
        // The forge lost the status record without confirming an outcome:
        // unknown is not a failure, so nothing is recorded against the PR.
        if (via === "manual")
          toast({ title: `PR #${pull.number} merge outcome unknown`, description: result.message, variant: "default" })
        return "failed"
      }
      if (result.external) {
        // Someone else's pending merge request failed: observed, but not
        // Muninn's attempt — no merge-failed ledger entry.
        if (via === "manual")
          toast({ title: `PR #${pull.number}'s pending merge request failed`, description: result.message, variant: "default" })
        return "failed"
      }
      record(pull, "merge-failed", via, method, result.message)
      toast({ title: `PR #${pull.number} merge failed`, description: result.message, variant: "error" })
      return "failed"
    }
    // Claimable only by the confirmed attempt that submitted it: a resumed
    // request from any other attempt (another click, session, or an armed
    // dispatch) is observed as already-handled, never audited or cleaned
    // up here.
    if (result.attemptId !== attemptId || (result.via && result.via !== "manual") || (result.method && result.method !== method)) {
      if (via === "manual")
        toast({ title: `PR #${pull.number} was already merged`, variant: "default" })
      return "already-handled"
    }
    mergedAwaitingRefresh.set(mergeKey(pull.repo, pull.number), Date.now())
    record(pull, "merged", via, method)
    let description = `${method} into ${pull.baseBranch}`
    const fastForward = shouldFastForwardBase(choices.fastForward, result.merged)
    // One runner for both shapes: delete-branch cleanup (with post-move
    // fast-forward inside it) and the standalone FF-only path when branch
    // cleanup is off. This caller owns the merged toast + ledger, so the
    // runner reports nothing itself (report: false); its summary still
    // drives the branch-deleted/failed ledger entries exactly.
    if (deleteBranch || fastForward) {
      const kind = await checkoutKind(origin.directory)
      const attempt = attemptHonoringDispatched(pull, { id: origin.sessionID, directory: origin.directory }, {
        trigger: "manual-merge",
        checkout: kind === "canonical" ? "canonical" : "linked",
        deleteBranch,
        fastForward,
        ...(deleteBranch ? {} : { ffOnly: true }),
      })
      const summary = await runCleanupAttempt(attempt, pull, { id: origin.sessionID, directory: origin.directory }, {
        report: false, originRepo: origin.repo,
      })
      description += ` · ${summary.toast.description}`
      if (summary.ledger?.kind === "branch-deleted") record(pull, "branch-deleted", via, method, summary.ledger.detail)
      else if (summary.ledger?.kind === "branch-delete-failed") record(pull, "branch-delete-failed", via, method, summary.ledger.detail)
    }
    toast({ title: `PR #${pull.number} merged`, description, variant: "success" })
    return "merged"
  }

  /** A plugin reload briefly unregisters the merge RPC. A transport failure is
   * not a merge failure: manual clicks retry in-process with bounded backoff
   * and only surface an availability notice if all attempts fail; armed merges
   * return immediately and are re-driven by the next poll, which rechecks
   * consent and readiness. Neither records merge-failed nor disarms an arm.
   * Provider refusals resolve normally and never enter the transport retry
   * loop (a stale-head response can still start a fresh armed attempt against
   * the updated head). The server's process-local coordinateMerge dedupes a
   * retry racing a success committed before the connection died. A manual
   * merge still pending when the server poll budget expires resumes
   * checking automatically — bounded, owned-response only, and only while
   * the originating session stays current — so a merged outcome claims
   * its cleanup in the same flow in the common case; past the bound, a
   * session switch, or a lost claim it remains resumable by hand only
   * while the stored attempt survives. */
  const MERGE_TRANSPORT_BACKOFF_MS = [1_000, 2_000, 4_000]
  const fireMerge = async (
    pull: PullEntity,
    method: "merge" | "squash" | "rebase",
    via: "manual" | "when-ready",
    confirmedStack: readonly number[],
    attemptId: string,
    resumeOnly: boolean,
    choices: {
      deleteBranch: boolean
      fastForward: boolean
      policyRev: number
      waitForAllStatusChecks: boolean
      requireApproval: boolean
      requireResolvedThreads: boolean
    },
    originSession: { id: string; directory: string },
  ): Promise<MergeOutcome> => {
    const attemptSession = originSession
    const sessionCurrent = (): boolean => sessionAttemptCurrent(attemptSession, session())
    // Coalesce same-window clicks for this PR: a second flow here would race
    // the first one's local cleanup (the server coordinator dedupes the
    // merge itself, not the GUI-side tree/branch removal).
    const loopKey = mergeKey(pull.repo, pull.number)
    if (mergeInFlight.has(loopKey)) {
      // The click already confirmed its dialog; acknowledge it so the
      // coalesced flow doesn't look silently dropped.
      if (via === "manual") toast({ title: `PR #${pull.number} merge is already being checked in this window`, variant: "default" })
      return "in-flight"
    }
    mergeInFlight.add(loopKey)
    try {
      // Capture the origin repo for the flow: refresh can transiently
      // clear meta.repo between retries, and cleanup must not lose its
      // same-repo gate after the pending claim is cleared. A missing
      // snapshot is refilled from meta on later iterations once refresh
      // recovers it — never frozen for the whole loop.
      const origin: { sessionID: string; directory: string; repo: RepoRef | null } = { sessionID: originSession.id, directory: originSession.directory, repo: meta.repo ?? null }
      let transportAttempt = 0
      let autoResumeWaits = 0
      let resume = resumeOnly
      let suppressInFlightToast = false
      for (;;) {
        if (!origin.repo) origin.repo = meta.repo ?? null
        const outcome = await fireMergeOnce(pull, method, via, confirmedStack, attemptId, resume, choices, origin, suppressInFlightToast)
        if (outcome === "transport") {
          // Armed merges must not outlive consent: a disarm or gate change during a
          // backoff would not be seen. Leave the arm intact and let the next poll's
          // publishArmPolicy recheck it. Manual clicks have no such long-lived intent.
          if (via === "when-ready") return outcome
          const backoff = MERGE_TRANSPORT_BACKOFF_MS[transportAttempt++]
          if (backoff === undefined || !sessionCurrent()) return outcome
          await new Promise<void>((resolve) => later(resolve, backoff + Math.floor(Math.random() * backoff / 4)))
          if (!sessionCurrent()) return outcome
          continue
        }
        if (outcome === "in-flight-owned") {
          // The server poll budget expired while this attempt is still merging
          // on the forge (stack merges take minutes): resume checking the same
          // request automatically, so a merged outcome claims its local
          // cleanup in this same flow instead of depending on a second click.
          // Only a response owned by this attempt in THIS reply resumes — a
          // metadata-free coordinator-busy reply returns immediately. Past
          // the wait bound (or after a session switch) the stored pending
          // attempt stays resumable by hand while it survives.
          if (via !== "manual" || !shouldAutoResumeMerge({ sessionCurrent: sessionCurrent(), waitsUsed: autoResumeWaits })) {
            // Bound exit (session still current) tells the user once that
            // automatic checking stopped; a session-switch exit stays quiet.
            if (via === "manual" && sessionCurrent() && autoResumeWaits >= MAX_AUTO_RESUME_WAITS)
              toast({ title: `PR #${pull.number} still merging on GitHub`, description: "Automatic checking stopped. Use Resume checking on the pull request to continue.", variant: "default" })
            return "in-flight"
          }
          autoResumeWaits++
          resume = true
          suppressInFlightToast = true
          await new Promise<void>((resolve) => later(resolve, 1_000 + Math.floor(Math.random() * 250)))
          if (!sessionCurrent()) return "in-flight"
          continue
        }
        // A claim lost mid-loop (server restart emptied the retained
        // request) must not fall through to a fresh confirmation dialog
        // long after the click: the retention-loss toast already explained
        // it, so just refresh. First-dispatch attempt-gone is unchanged.
        if (outcome === "attempt-gone" && autoResumeWaits > 0) return "in-flight"
        return outcome
      }
    } finally {
      mergeInFlight.delete(loopKey)
    }
  }

  /** Merges a pull request now: confirms in the app's dialog (naming exactly what
   * happens), then fires the provider merge guarded by the PR's head SHA. */
  const mergePull = async (pull: PullEntity): Promise<void> => {
    const finish = (outcome: MergeOutcome): void => {
      if (outcome === "transport") {
        toast({
          title: `PR #${pull.number} merge unavailable`,
          description: "Muninn couldn't confirm the merge outcome while its forge connection was reloading. Check the PR before retrying.",
          variant: "default",
        })
        return
      }
      void refresh({ full: true })
    }
    // Resume first: a still-pending attempt this window confirmed earlier
    // (same session, checkout, and head) can only be claimable by
    // re-presenting its attemptId with its preserved method and cleanup
    // choices. Resume-only dispatch never submits a new merge; if the
    // retained request is gone, fall through to a fresh confirmation.
    const pendingKey = mergeKey(pull.repo, pull.number)
    const stored = pendingMergeAttempts.get(pendingKey)
    const sessionBeforeResume = session()
    const resumable = stored && sessionBeforeResume && stored.sessionID === sessionBeforeResume.id && stored.directory === sessionBeforeResume.directory && stored.headSha === pull.headSha
      ? stored
      : undefined
    if (stored && !resumable) pendingMergeAttempts.delete(pendingKey)
    const sessionChangedAbort = (): void => {
      toast({
        title: `PR #${pull.number} merge not dispatched`,
        description: "The session changed while confirming. Review the pull request and try again.",
        variant: "default",
      })
    }
    if (resumable && sessionBeforeResume) {
      const resumeMethodName = `${resumable.method[0]!.toUpperCase()}${resumable.method.slice(1)}`
      const resume = await Dialog.ConfirmAsync({
        title: `Resume checking PR #${pull.number}?`,
        body: `A merge you confirmed earlier (${resumeMethodName}) is still being checked on GitHub${resumable.deleteBranch ? ", with the local cleanup from that confirmation" : ""}. Resuming only checks that request's result — it does not submit a new merge.`,
        confirmLabel: "Resume checking",
      })
      if (!resume) return
      if (!sessionAttemptCurrent(sessionBeforeResume, session())) {
        sessionChangedAbort()
        return
      }
      const outcome = await fireMerge(pull, resumable.method, "manual", [], resumable.attemptId, true, {
        deleteBranch: resumable.deleteBranch,
        fastForward: resumable.fastForward,
        policyRev: resumable.policyRev,
        waitForAllStatusChecks: resumable.waitForAllStatusChecks,
        requireApproval: resumable.requireApproval,
        requireResolvedThreads: resumable.requireResolvedThreads,
      }, sessionBeforeResume)
      if (outcome !== "attempt-gone") {
        finish(outcome)
        return
      }
      pendingMergeAttempts.delete(pendingKey)
    }
    // Never submit against a gate-policy revision whose write outcome is
    // unresolved or whose committed content differs from the settings on
    // screen (the arming path's confirmation rule, applied to manual
    // merges too): the server binds submissions to the acknowledged
    // revision and refuses weaker committed gates.
    const dialogPolicy = armPolicy()
    if (publishedPolicy === "" || publishedPolicy !== JSON.stringify(dialogPolicy) || policyWrite || policyRetry) {
      publishArmPolicy()
      toast({ title: `PR #${pull.number} not merged`, description: "Gate settings are not yet confirmed; retry once they settle.", variant: "error" })
      return
    }
    const method = stores.settings.Get().mergeMethod
    const deleteBranch = stores.settings.Get().deleteBranch
    const fastForward = stores.settings.Get().fastForwardBase
    const reviewNotice = pendingReviewNotice(pull, requireApproval())
    const kind = await checkoutKind(session()?.directory ?? "")
    const methodName = `${method[0]!.toUpperCase()}${method.slice(1)}`
    const cleanupClause = !deleteBranch
      ? ""
      : kind === "canonical"
        ? `, switches to ${pull.baseBranch}${fastForward ? ", fast-forwards it when safe," : ""} and deletes the local branch ${pull.headBranch}`
        : ` and deletes the clean local tree and branch ${pull.headBranch}`
    const ffClause = fastForward && (!deleteBranch || kind !== "canonical")
      ? ` and fast-forwards the local ${pull.baseBranch} when safe`
      : ""
    // A stack merge includes every open PR below this one atomically, so
    // the confirmation must name that scope and carry it as consent. The
    // server rechecks it authoritatively at dispatch and fails closed
    // without it; a failed scope read only loses the disclosure here.
    const current = session()
    const scope = current
      ? await rpcCall<"stackScope">("stackScope", { directory: current.directory, number: pull.number }).catch(() => ({ numbers: [] as number[] }))
      : { numbers: [] as number[] }
    const stackClause = scope.numbers.length
      ? ` This also merges ${scope.numbers.map((entry) => `#${entry}`).join(", ")} below it in the stack, atomically.`
      : ""
    const ok = await Dialog.ConfirmAsync({
      title: reviewNotice ? `Merge PR #${pull.number} without approval?` : `Merge PR #${pull.number}?`,
      body: `${methodName}-merges "${pull.title}" into ${pull.baseBranch}${cleanupClause}${ffClause}.${stackClause}${reviewNotice ? ` ${reviewNotice[0]!.toUpperCase()}${reviewNotice.slice(1)} — merge anyway?` : ""}`,
      confirmLabel: "Merge",
      destructive: true,
    })
    if (!ok) return
    if (!current || !sessionAttemptCurrent(current, session())) {
      sessionChangedAbort()
      return
    }
    if (JSON.stringify(armPolicy()) !== JSON.stringify(dialogPolicy)) {
      toast({ title: `PR #${pull.number} not merged`, description: "Gate settings changed while confirming; review and merge again.", variant: "error" })
      return
    }
    // Declining cleanup in this dialog is a durable decline: however the
    // merge lands (queued, resumed after reload, on the forge), the
    // refresh loop's automatic cleanup must not override it.
    if (!deleteBranch) declineAutoCleanup(pull, { id: current.id, directory: current.directory })
    // One identity for this confirmation: transport retries below reuse
    // it, any later click gets a fresh one and can only observe.
    const outcome = await fireMerge(pull, method, "manual", scope.numbers, sys.RandomId(), false, {
      deleteBranch,
      fastForward: fastForward ?? false,
      // The policy captured at confirmation: every dispatch of this attempt
      // (transport retries included) binds to it, never to live settings.
      policyRev: publishedRev,
      waitForAllStatusChecks: dialogPolicy.waitForAllStatusChecks,
      requireApproval: dialogPolicy.requireApproval,
      requireResolvedThreads: dialogPolicy.requireResolvedThreads,
    }, current)
    finish(outcome)
  }

  /**
   * Post-merge local cleanup for session-owned merged PRs, two ways:
   * explicitly, from the merged pill/history row (`cleanupPull` below,
   * confirm-gated per action), and automatically from the refresh loop
   * under the standing delete-branch setting (`autoCleanupMerged`) for
   * merges that landed on the forge or through the repo-scoped armed
   * executor — neither of which has a checkout to clean or a dialog to
   * confirm in. Both paths re-verify the checkout, occupancy, and head
   * inside the cleanup flows before acting.
   */
  // Reservation is two-phase: a synchronous spelling guard before the first
  // await (identical clicks cannot both pass), then a claim on the resolved
  // physical checkout with no await between check and add. Both release in
  // nested finally blocks on every exit.
  const cleanupPending = new Set<string>()
  const cleanupInFlight = new Set<string>()
  const canCleanup = (pull: PullEntity): boolean => cleanupActionAvailable({
    pull,
    session: { repo: meta.repo ?? undefined, branch: meta.branch, headSha: meta.headSha },
    inFlight: false,
  }).available
  /** Records an automatic cleanup outcome (blocked, awaiting confirmation,
   * or a setup failure) unless it already is the latest cleanup outcome for
   * the PR, so retries of a retryable block do not flood the bounded ledger
   * or re-toast every poll. Returns whether this call recorded it. */
  const recordCleanupOutcomeOnce = (pull: PullEntity, detail: string): boolean => {
    if (cleanupOutcomeRecorded(stores.activity.Get().entries, pull.repo, pull.number, "cleanup-failed", detail)) return false
    record(pull, "cleanup-failed", "manual", undefined, detail)
    return true
  }
  /** Durable declines: a cleanup the user refused at a confirmation must
   * never be performed later by the refresh loop, however the merge lands. */
  const autoCleanupDeclined = (pull: PullEntity): boolean =>
    stores.declinedCleanups.Get().entries.some((entry) =>
      entry.number === pull.number && entry.headSha === pull.headSha && repoKey(entry.repo) === repoKey(pull.repo))
  const declineAutoCleanup = (pull: PullEntity, origin: { id: string; directory: string }): void => {
    updateStore(stores.declinedCleanups, (draft) => {
      const known = draft.entries.some((entry) =>
        entry.number === pull.number && entry.headSha === pull.headSha && repoKey(entry.repo) === repoKey(pull.repo))
      if (known) return
      // Unbounded: evicting a decline would silently re-enable automatic
      // cleanup for that PR — a decline must outlive the attempt ledger.
      draft.entries.push({ repo: pull.repo, number: pull.number, headSha: pull.headSha })
    })
    // A decline also discharges the originating checkout's pending record.
    dropPendingCleanup(pull, origin)
  }
  /** Persists one attempt's settled fields onto its pending-cleanup record
   * from the typed checkpoint (local-cleanup.ts): every checkpoint key is
   * assigned when present and deleted when absent, so no field can linger
   * present-but-undefined or stale from a previous attempt. The record's
   * `at` retention stamp is deliberately untouched here. */
  const writePendingCleanupState = (pull: PullEntity, originSession: { id: string; directory: string }, state: CleanupAttempt): void => {
    const checkpoint = pendingCleanupCheckpoint(state)
    updateStore(stores.pendingCleanups, (draft) => {
      const entry = draft.entries.find((candidate) =>
        candidate.sessionID === originSession.id && candidate.directory === originSession.directory &&
        candidate.number === pull.number && repoKey(candidate.repo) === repoKey(pull.repo))
      if (!entry) return
      const target = entry as unknown as Record<string, unknown>
      for (const key of PENDING_CLEANUP_CHECKPOINT_KEYS) {
        if (key in checkpoint) target[key] = checkpoint[key]
        else delete target[key]
      }
      if (state.confirmationAccepted) delete target.confirmationRequired
    })
  }

  const freshCleanupAttempt = (pull: PullEntity, originSession: { id: string; directory: string }, opts: {
    trigger: CleanupTrigger
    checkout: CleanupCheckoutKind
    deleteBranch: boolean
    fastForward: boolean
    confirmationRequired?: boolean
    ffOnly?: boolean
  }): CleanupAttempt => ({
    repo: pull.repo,
    number: pull.number,
    headSha: pull.headSha,
    headBranch: pull.headBranch,
    baseBranch: pull.baseBranch,
    sessionID: originSession.id,
    directory: originSession.directory,
    checkout: opts.checkout,
    trigger: opts.trigger,
    step: "list-leftovers",
    ...(opts.confirmationRequired ? { confirmationRequired: true } : {}),
    ...(opts.ffOnly ? { ffOnly: true } : {}),
    deleteBranch: opts.deleteBranch,
    fastForward: opts.fastForward,
  })

  /** Fresh attempt that honors an existing `dispatchedStep` marker: an
   * explicit/manual entry point never overwrites a mid-flight attempt with
   * a fresh one — the runner reconciles the marker from live evidence
   * first, with any recorded consent deliberately not restored. */
  const attemptHonoringDispatched = (pull: PullEntity, originSession: { id: string; directory: string }, opts: {
    trigger: CleanupTrigger
    checkout: CleanupCheckoutKind
    deleteBranch: boolean
    fastForward: boolean
    confirmationRequired?: boolean
    ffOnly?: boolean
  }): CleanupAttempt => {
    const entry = pendingEntryForSession(pull, originSession.id) ?? pendingFor(pull, originSession)
    if (entry?.dispatchedStep === undefined) return freshCleanupAttempt(pull, originSession, opts)
    const resumed = attemptFromPendingRecord(
      entry,
      { repo: pull.repo, number: pull.number, headSha: pull.headSha, headBranch: pull.headBranch, baseBranch: pull.baseBranch },
      { deleteBranch: opts.deleteBranch, fastForward: opts.fastForward, checkout: opts.checkout },
    )
    return { ...resumed, trigger: opts.trigger }
  }

  /** Wake-up reconstruction adapter: the pure record->attempt mapping
   * lives in local-cleanup.ts (`attemptFromPendingRecord`); this binds the
   * store entry and the live pull identity. */
  const attemptFromPending = (
    pull: PullEntity,
    originSession: { id: string; directory: string },
    entry: PendingCleanupEntry,
    opts: { deleteBranch: boolean; fastForward: boolean; checkout: CleanupCheckoutKind },
  ): CleanupAttempt => {
    void originSession
    return attemptFromPendingRecord(
      entry,
      { repo: pull.repo, number: pull.number, headSha: pull.headSha, headBranch: pull.headBranch, baseBranch: pull.baseBranch },
      opts,
    )
  }

  /**
   * The one admission point for observed merges: every accepted merge
   * observation (refresh, message hydration, armed landing — all routed
   * through the persisted pending record) enters the same runner. Fresh
   * admissions verify checkout identity and require the live branch/head
   * coordinates; mid-flight resumes (relocated, removed, FF-only, or an
   * unreconciled dispatched step) wake separately at the verified base
   * directory, gated only by session identity and persisted due state —
   * never by the old directory or PR branch/head. Polling only discovers
   * landings; admission never requires the origin to be idle — the first
   * warning fires immediately, and idle is enforced at dispatch.
   * Synchronous claim checks before the first await coalesce overlapping
   * refreshes and concurrent explicit/manual flows.
   */
  const admitObservedCleanup = async (
    pull: PullEntity,
    originSession: { id: string; directory: string },
    repo: RepoRef,
  ): Promise<void> => {
    const claim = mergeKey(pull.repo, pull.number)
    if (mergeInFlight.has(claim)) return
    if (session()?.id !== originSession.id) return
    const exact = pendingFor(pull, originSession)
    const pending = exact ?? pendingEntryForSession(pull, originSession.id)
    if (!pending) return
    const resumed = isResumedCleanupRecord(pending)
    const ffRetry = pending.outcome === "ff-retry" || pending.ffOnly === true
    const decision = cleanupWakeDecision({
      pendingPresent: true,
      isResume: resumed,
      declined: autoCleanupDeclined(pull),
      outcome: pending.outcome,
      dispatchedStep: pending.dispatchedStep,
      retryDue: autoCleanupRetryDue(pending.retryAt, Date.now()),
      available: cleanupActionAvailable({ pull, session: { repo, branch: meta.branch, headSha: meta.headSha }, inFlight: false }).available,
      ffRetry,
      ffOnly: pending.ffOnly === true,
      fastForwardEnabled: stores.settings.Get().fastForwardBase === true,
      deleteEnabled: stores.settings.Get().deleteBranch === true,
    })
    if (!decision.admit) return
    if (!resumed && !sessionAttemptCurrent(originSession, session())) return
    const runnerOrigin = { id: pending.sessionID, directory: pending.directory }
    mergeInFlight.add(claim)
    cleanupPending.add(runnerOrigin.directory)
    try {
      const classified = resumed ? undefined : await checkoutKindClassified(runnerOrigin.directory)
      if (classified === "unavailable") {
        const attempt = attemptFromPending(pull, runnerOrigin, pending, {
          deleteBranch: stores.settings.Get().deleteBranch === true,
          fastForward: stores.settings.Get().fastForwardBase === true,
          checkout: pending.checkout ?? "linked",
        })
        writePendingCleanupState(pull, runnerOrigin, { ...attempt, retryAt: Date.now() + AUTO_CLEANUP_RETRY_MS, outcome: "deferred" })
        recordCleanupOutcomeOnce(pull, "local checkout classification could not be verified; left it intact")
        return
      }
      const attempt = attemptFromPending(pull, runnerOrigin, pending, {
        deleteBranch: stores.settings.Get().deleteBranch === true,
        fastForward: stores.settings.Get().fastForwardBase === true,
        checkout: pending.checkout ?? (classified === "canonical" ? "canonical" : "linked"),
      })
      await runCleanupAttempt(attempt, pull, runnerOrigin, { report: true, recordVia: "manual", callerPendingClaim: true, originRepo: resumed ? pull.repo : repo })
    } finally {
      mergeInFlight.delete(claim)
      cleanupPending.delete(runnerOrigin.directory)
    }
  }

  const cleanupPull = async (pull: PullEntity): Promise<void> => {
    const current = session()
    const directory = current?.directory
    const repo = meta.repo
    if (!current || !directory || !repo) {
      toast({ title: `PR #${pull.number} cleanup unavailable`, description: "No session checkout to clean up.", variant: "default" })
      return
    }
    if (cleanupPending.has(directory) || cleanupInFlight.has(directory)) {
      toast({ title: `PR #${pull.number} cleanup already in progress`, description: "Wait for it to finish.", variant: "default" })
      return
    }
    // Recheck eligibility in the handler: the rendered button may be stale.
    const eligible = cleanupActionAvailable({
      pull,
      session: { repo, branch: meta.branch, headSha: meta.headSha },
      inFlight: false,
    })
    if (!eligible.available) {
      toast({ title: `PR #${pull.number} cleanup unavailable`, description: eligible.reason ?? "Local checkout left intact.", variant: "default" })
      return
    }
    cleanupPending.add(directory)
    try {
      // Bind consent to the physical checkout, not its spelling: an alias can
      // resolve to a different tree of the same kind.
      const physical = (await resolvePhysical([directory])).get(directory) ?? null
      if (!physical) {
        toast({ title: `PR #${pull.number} cleanup skipped`, description: "Local checkout could not be resolved; left it intact.", variant: "default" })
        return
      }
      const claimGit = await gitWorktreeOf(directory)
      const claimRootPhysical = claimGit.root !== null
        ? (await resolvePhysical([claimGit.root])).get(claimGit.root) ?? null
        : null
      if (claimGit.root === null || claimRootPhysical === null) {
        toast({ title: `PR #${pull.number} cleanup skipped`, description: "Local checkout could not be verified; left it intact.", variant: "default" })
        return
      }
      const claimKey = claimRootPhysical
      if (cleanupInFlight.has(claimKey)) {
        toast({ title: `PR #${pull.number} cleanup already in progress`, description: "Wait for it to finish.", variant: "default" })
        return
      }
      cleanupInFlight.add(claimKey)
      try {
        // Plan the confirmation from the checkout kind: a canonical checkout
        // switches to the base branch (fast-forwarding when enabled); any other
        // tree moves the session out and removes the linked worktree. Both
        // delete the local branch.
        const kind = await checkoutKind(directory)
        const fastForward = stores.settings.Get().fastForwardBase === true
        const plan = kind === "canonical"
          ? `switch this checkout to ${pull.baseBranch}${fastForward ? ", fast-forward it when safe," : ""} and delete the local branch ${pull.headBranch}`
          : `move this session out of the local tree, remove the linked worktree when present, and delete the local branch ${pull.headBranch} (shared by linked worktrees of this local repository)`
        const ok = await Dialog.ConfirmAsync({
          title: `Clean up local ${pull.headBranch}?`,
          body: `PR #${pull.number} is merged. Muninn will verify the checkout again, then ${plan}.`,
          confirmLabel: "Clean up",
          destructive: true,
        })
        // Cancelling is a decline: the next refresh poll must not perform
        // the very action the user just refused.
        if (!ok) { declineAutoCleanup(pull, { id: current.id, directory }); return }
        // Revalidate everything the consent was bound to: session, spelling,
        // physical identity, and repository. Branch and head are left to the
        // final git gate, which is the only thing that can verify them.
        // Repository identity comes from a fresh read of the confirmed
        // checkout, never the periodically reset meta snapshot.
        const live = session()
        const liveRepo = await rpcCall<"repo">("repo", { directory: physical }).catch(() => undefined)
        const rechecked = cleanupActionFresh({
          confirmed: { sessionID: current.id, directory, physical, repo },
          current: {
            sessionID: live?.id,
            directory: live?.directory,
            physical: (await resolvePhysical([live?.directory ?? ""])).get(live?.directory ?? "") ?? null,
            repo: liveRepo?.repo,
          },
        })
        if (!rechecked.fresh) {
          toast({ title: `PR #${pull.number} cleanup skipped`, description: rechecked.message ?? "Checkout changed; left it intact.", variant: "default" })
          return
        }
        if (await checkoutKind(directory) !== kind) {
          toast({ title: `PR #${pull.number} cleanup skipped`, description: "Checkout layout changed; left it intact.", variant: "default" })
          return
        }
        // Strict cleanliness and live identity are enforced by the runner's
        // gates at each dispatch boundary, not here: this driver only gates
        // staleness before acting. The physical reservation above is already
        // held by this caller, so the runner does not re-acquire it.
        const attempt = attemptHonoringDispatched(pull, { id: current.id, directory }, {
          trigger: "explicit-action",
          checkout: kind === "canonical" ? "canonical" : "linked",
          deleteBranch: true,
          fastForward,
        })
        await runCleanupAttempt(attempt, pull, { id: current.id, directory }, {
          report: true, recordVia: "manual", physicalPreclaimed: true, preclaimedRoot: claimKey, callerPendingClaim: true, originRepo: repo,
        })
      } finally {
        cleanupInFlight.delete(claimKey)
      }
    } catch (error) {
      // Pre-confirm reads and the confirm dialog itself can reject (transport
      // loss, torn-down host): never let that escape the click handler.
      toast({ title: `PR #${pull.number} local cleanup did not complete`, description: `Local checkout could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}`, variant: "default" })
    } finally {
      cleanupPending.delete(directory)
    }
  }

  /** Arms or disarms merge-when-ready. Arming is local — Muninn watches the chain
   * and fires the merge itself when checks and reviews are green; the forge's own
   * auto-merge is never used. Arming confirms once; that consent carries. */
  const armPull = async (pull: PullEntity, enable: boolean): Promise<void> => {
    if (enable) {
      // Capture the checkout about to be displayed BEFORE confirmation:
      // the pending-cleanup record written on arm success must bind
      // exactly what was shown to the session/checkout that confirmed
      // it — a session switch while the arm RPC is pending must not
      // attach the record to a different session.
      const armSession = session()
      const armBranch = meta.branch
      const armHeadSha = meta.headSha
      const dialogPolicy = armPolicy()
      const method = dialogPolicy.mergeMethod
      const reviewNotice = pendingReviewNotice(pull, dialogPolicy.requireApproval)
      // The server executor is repo-scoped: it cannot safely pick a local
      // checkout, so the merge itself never cleans up locally. The window's
      // refresh loop does instead under the delete-branch setting (the
      // same safety checks as a manual merge); otherwise the merged
      // pill/history row's Clean up action remains available.
      const sentences = [`Muninn watches "${pull.title}" and merges into ${pull.baseBranch} with ${method} once checks pass and merge requirements are satisfied.`]
      sentences.push(stores.settings.Get().deleteBranch
        ? "After the merge, Muninn deletes the clean local tree and branch automatically; if the tree has leftover files, Muninn asks you first, then permanently deletes them."
        : "After the merge, clean up the local branch from the history panel.")
      if (reviewNotice) sentences.push(`${reviewNotice[0]!.toUpperCase()}${reviewNotice.slice(1)} — Muninn will wait for an approval before merging.`)
      sentences.push("You can cancel any time.")
      const ok = await Dialog.ConfirmAsync({
        title: `Merge PR #${pull.number} when ready?`,
        body: sentences.join(" "),
        confirmLabel: "Merge when ready",
      })
      if (!ok) return
      if (JSON.stringify(armPolicy()) !== JSON.stringify(dialogPolicy)) {
        toast({ title: `PR #${pull.number} not armed`, description: "Gate settings changed while confirming; review and arm again.", variant: "error" })
        return
      }
      const current = session()
      // Never arm against a revision whose write outcome is unresolved or
      // whose committed content differs from the settings just confirmed.
      const desired = armPolicy()
      const confirmed = publishedPolicy !== "" && publishedPolicy === JSON.stringify(desired) && !policyWrite && !policyRetry
      if (!confirmed) {
        publishArmPolicy()
        toast({ title: `PR #${pull.number} not armed`, description: "Gate settings are not yet confirmed; retry once they settle.", variant: "error" })
        return
      }
      const result: {
        armed: boolean
        armID?: string
        message?: string
        ambiguous?: boolean
      } = current
        ? await rpcCall<"arm">("arm", {
            directory: current.directory,
            repo: pull.repo,
            number: pull.number,
            method,
            policyRev: publishedRev,
          }).catch((): { armed: boolean; armID?: string; message?: string; ambiguous?: boolean } => ({
            armed: false,
            ambiguous: true,
          }))
        : { armed: false, ambiguous: true }
      if (!result.armed) {
        if (result.ambiguous) {
          toast({
            title: `PR #${pull.number} arm unconfirmed`,
            description: "Could not confirm whether this PR was armed; check its current state before retrying.",
            variant: "error",
          })
          // The arm may have committed server-side despite the lost reply:
          // refresh to the authoritative arm list (which also reconciles
          // pending grants) instead of leaving projections to chance.
          void refresh({ full: true })
          return
        }
        // An explicit rejection: read-only reconciliation acknowledges the
        // server's policy and blocks writes if it differs from local settings.
        await reconcilePolicy()
        toast({
          title: `PR #${pull.number} could not be armed`,
          description: result.message ?? "Gate settings are unconfirmed; retry once they settle.",
          variant: "error",
        })
        return
      }
      // Arm replies do not update the publisher's acknowledgement: a delayed
      // reply must never replace a newer confirmed policy.
      const newArmID = result.armID ?? sys.RandomId()
      let armStillCurrent = false
      if (client) {
        // Project from the authoritative arms read, then trust this reply
        // only if the server's current arm for the PR is still ours. The
        // local projection alone proves nothing either way: it may still
        // show the predecessor this arm just replaced (insert-only entry
        // would then wrongly reject a good grant), or be empty after a
        // newer arm already landed and cleared (insert-then-self-check
        // would wrongly accept a dead one). A failed read confirms
        // nothing; the record below is still preserved prompt-only, and
        // the refresh reconciles authoritatively.
        const authoritative = await rpcCall<"arms">("arms", {}).catch(() => undefined)
        if (authoritative && !authoritative.unavailable) {
          const projected = deriveArmedState({
            current: stores.armed.Get().entries,
            serverArms: authoritative.entries,
            landedArms: authoritative.landed,
            pullStates: new Map(entityLists().pulls.map((entry) => [pullStateKey(entry.repo, entry.number), entry.state] as const)),
            unavailable: false,
          })
          updateStore(stores.armed, (draft) => {
            draft.entries = projected
          })
          reconcilePendingArmGrants(authoritative.landed)
          // A fast merge may already have landed and cleared this arm
          // before the read: a matching landed tombstone qualifies the
          // reply just as a live arm does, or the captured checkout's
          // cleanup record would never be written at all.
          armStillCurrent = authoritative.entries.find((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number)?.armID === newArmID ||
            authoritative.landed.find((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number)?.armID === newArmID
        }
      }
      // The arm confirmation covers automatic merge + clean-tree cleanup:
      // record the pending cleanup against the session/checkout captured
      // at confirmation, only if that session is still current (a switch
      // during the RPC must not attach the record elsewhere) and the PR
      // owned that checkout when shown. The binding follows the arm to
      // its final merged head (PR-level), bounded by record retention.
      // Without a record the arm still works; a later observed transition
      // records cleanup the same way. Leftover deletion always prompts.
      const stillCurrent = armSession !== undefined && session()?.id === armSession.id && session()?.directory === armSession.directory
      // The record is preserved on every acknowledged arm success (session
      // still current, PR owned the captured checkout): authoritative
      // evidence is not required to remember that cleanup is owed. If
      // this read failed or a newer arm already superseded ours, the
      // record binding is simply replaced on the next verified write.
      // Only the superseded-binding refresh is gated on authoritative
      // confirmation, so a delayed reply cannot replace a newer arm's
      // binding.
      if (stillCurrent && armBranch !== "" && armBranch === pull.headBranch && armHeadSha !== null && armHeadSha === pull.headSha) {
        if (armStillCurrent) dropSupersededArmGrants(pull, newArmID)
        // Unverified acknowledgements (authoritative read failed or showed
        // a newer arm) are insert-only for this checkout: they preserve a
        // fallback record but never overwrite a newer same-checkout grant.
        notePendingCleanup(pull, { origin: armSession, armID: newArmID, insertOnly: !armStillCurrent })
      }
      void refresh({ full: true })
      return
    }
    // Disarm: server-authoritative and idempotent. The pure outcome
    // decision drives the projection exactly: `removed`/`not-found` clear
    // only the matching armID and withdraw its grant; `already-landed`
    // clears the matching armID but keeps the landed cleanup grant (and
    // never reports the arm still active); `submitted` and transport
    // failures keep the projection and grants untouched.
    const disarmSession = session()
    const armID = stores.armed.Get().entries.find(
      (entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number,
    )?.armID
    if (disarmSession && armID) {
      const reply = await rpcCall<"disarm">("disarm", { directory: disarmSession.directory, repo: pull.repo, number: pull.number, armID })
        .catch(() => undefined)
      const decision = disarmOutcomeDecision({ status: reply?.status, transportError: reply === undefined, armID, number: pull.number })
      toast(decision.toast)
      if (decision.clearArmID === undefined) return
      const clearedArmID = decision.clearArmID
      updateStore(stores.armed, (draft) => {
        draft.entries = draft.entries.filter((entry) =>
          !(repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number && entry.armID === clearedArmID))
      })
      if (!decision.keepLandedGrant) {
        // Disarming withdraws the merge-when-ready cleanup consent with
        // the arm: the grant tied to that armID in ANY session. This
        // session's own record is dropped only on a genuine `removed`
        // (dropSessionGrant): a stale `not-found` reply must never erase
        // a replacement arm's same-session cleanup grant.
        dropPendingCleanupForArm(pull, clearedArmID)
        if (decision.dropSessionGrant) dropPendingCleanup(pull, disarmSession)
      }
    } else {
      removeArmsForPR(pull.repo, pull.number)
      if (armID !== undefined) dropPendingCleanupForArm(pull, armID)
      if (disarmSession) dropPendingCleanup(pull, disarmSession)
    }
    const current = session()
    if (pull.autoMerge && current)
      await rpcCall<"autoMerge">("autoMerge", { directory: current.directory, number: pull.number, enable: false, method: pull.autoMerge })
        .catch((error: unknown) => console.error("[muninn] forge disarm failed", error))
    void refresh({ full: true })
  }

  /** Armed writes and required-run discovery are owned by the server. The GUI
   * only publishes gate policy and never fires a merge. */
  type ArmPolicyInput = {
    waitForAllStatusChecks: boolean
    requireApproval: boolean
    requireResolvedThreads: boolean
    mergeMethod: "merge" | "squash" | "rebase"
  }
  const armPolicy = (): ArmPolicyInput => ({
    waitForAllStatusChecks: waitForAllStatusChecks(),
    requireApproval: requireApproval(),
    requireResolvedThreads: requireResolvedThreads(),
    mergeMethod: stores.settings.Get().mergeMethod,
  })
  let publishedPolicy = ""
  let publishedRev = 0
  let desiredPolicy: ArmPolicyInput | undefined
  let policyWrite: Promise<void> | undefined
  /** Incremented whenever a publisher write starts; reconcile reads that
   * straddle a write are discarded so a delayed read can never overwrite a
   * newer acknowledgement. */
  let policyWriteSeq = 0
  let policyRetry: TaskHandle | undefined
  let policyAttempts = 0
  let policyDisposed = false
  let policyBlocked = false
  let reconcileTimer: TaskHandle | undefined
  let reconcileAttempts = 0
  const scheduleReconcile = (): void => {
    if (reconcileTimer || policyDisposed) return
    const delay = [1_000, 2_000, 4_000][Math.min(reconcileAttempts, 2)]!
    reconcileAttempts++
    reconcileTimer = later(() => {
      reconcileTimer = undefined
      void reconcilePolicy()
    }, delay)
  }
  /** Read-only reconciliation: acknowledge the server's committed policy and
   * block local writes until an actual settings edit. A failed read retries
   * the read, never replays a stale local snapshot. */
  const reconcilePolicy = async (): Promise<void> => {
    if (policyDisposed) return
    // Never read around an active publisher attempt (write or its retry
    // backoff): the publisher owns resolution on every exit path (success
    // acknowledges, conflict schedules its own reconcile, transient
    // failure schedules its retry), so bail without scheduling — a read
    // landing in the retry gap would mistake the pre-edit policy for a
    // remote change and block the pending retry.
    if (policyWrite || policyRetry) return
    const writeSeqAtStart = policyWriteSeq
    const server = await rpcCall<"gatePolicy">("gatePolicy", {}).catch(() => undefined)
    if (policyDisposed) return
    // A write that started during the read owns the outcome; discard this
    // read instead of acknowledging a possibly pre-write snapshot.
    if (policyWriteSeq !== writeSeqAtStart) return
    if (!server) {
      scheduleReconcile()
      return
    }
    reconcileAttempts = 0
    publishedRev = server.rev
    publishedPolicy = JSON.stringify({
      waitForAllStatusChecks: server.waitForAllStatusChecks,
      requireApproval: server.requireApproval,
      requireResolvedThreads: server.requireResolvedThreads,
      mergeMethod: server.mergeMethod,
    })
    if (JSON.stringify(armPolicy()) !== publishedPolicy) {
      // This ends the failure streak; a later unblocked streak starts at 1s.
      policyAttempts = 0
      policyBlocked = true
      toast({
        title: "Gate settings changed elsewhere",
        description: "Review the settings to publish your version; nothing was overwritten.",
        variant: "default",
      })
      return
    }
    policyBlocked = false
    policyAttempts = 0
  }
  const schedulePolicyRetry = (): void => {
    if (policyRetry) cancelLater(policyRetry)
    const delay = [1_000, 2_000, 4_000][Math.min(policyAttempts, 2)]!
    policyAttempts++
    policyRetry = later(() => {
      policyRetry = undefined
      publishArmPolicy()
    }, delay)
  }
  const publishArmPolicy = (force = false) => {
    if (policyDisposed || policyBlocked) return
    const policy = armPolicy()
    if (policyRetry) {
      cancelLater(policyRetry)
      policyRetry = undefined
    }
    if (!force && JSON.stringify(policy) === publishedPolicy && !policyWrite) return
    desiredPolicy = policy
    if (policyWrite) return
    policyWriteSeq++
    // A deferred reconcile from before this write must not fire mid-attempt.
    if (reconcileTimer) {
      cancelLater(reconcileTimer)
      reconcileTimer = undefined
    }
    policyWrite = (async () => {
      for (;;) {
        const next = desiredPolicy
        if (!next || policyDisposed) return
        desiredPolicy = undefined
        try {
          const result = await rpcCall<"setArmPolicy">("setArmPolicy", { ...next, expectedRev: publishedRev })
          if (policyDisposed) return
          if (result.error) {
            // Storage was unreadable, not a policy divergence: retry the same
            // write against the same expected revision with bounded backoff.
            publishedPolicy = ""
            schedulePolicyRetry()
            return
          }
          if (result.conflict) {
            // A genuinely newer policy wins. Block writes until it is known.
            publishedRev = result.rev
            publishedPolicy = ""
            policyAttempts = 0
            policyBlocked = true
            scheduleReconcile()
            return
          }
          publishedPolicy = JSON.stringify(next)
          publishedRev = result.rev
          policyAttempts = 0
        } catch {
          if (policyDisposed) return
          // Unknown outcome: the write may have committed with a lost reply.
          // Retry the latest desired value with bounded backoff, regardless
          // of hydration or another settings change.
          publishedPolicy = ""
          // One toast per failure streak; the footer carries the persistent
          // unconfirmed marker while retries continue.
          if (policyAttempts === 0)
            toast({
              title: "Gate settings not confirmed",
              description: "Muninn will retry; existing arms use the last confirmed server policy.",
              variant: "default",
            })
          schedulePolicyRetry()
          return
        }
      }
    })().finally(() => { policyWrite = undefined })
  }
  onCleanup(() => {
    policyDisposed = true
    if (policyRetry) cancelLater(policyRetry)
    if (reconcileTimer) cancelLater(reconcileTimer)
  })
  // Gate settings are published as soon as they change, independent of
  // hydration success or a superseded refresh.
  const armPolicyEffect = (): void => {
    void JSON.stringify(armPolicy())
    policyBlocked = false
    publishArmPolicy()
  }

  // Diagnostics footer: the pills' full decision state, plus which builds are loaded.
  const debugLine = () => {
    const current = session()
    const gate = current?.id === meta.sessionID ? "✓" : "✗"
    const { eligible, pickable, picked, picks, provenance } = pillState()
    // Every capsule in display order, then the lead's why: which rule won and
    // out of how many candidates, and how the chain chose its lead PR. Read
    // from the same memo the capsules use — eligibility and picks are never
    // recomputed per consumer. Lead selection is the shared `pillLeadOf`
    // policy, so the footer can never name a different PR than the capsule.
    const lead = picked ? pillLeadOf(picked.chain, picked.reason) : undefined
    const pill = picks.length === 0
      ? eligible.length === 0
        ? "off: nothing eligible"
        : pickable.length === 0
          ? "off: all dismissed"
          : "off: no eligible chains"
      : picks
          .map(({ chain, reason }) => {
            const chainLead = pillLeadOf(chain, reason)
            const chainRun = chainLead ? undefined : latestRun(chain.runs)
            if (chainLead) return `#${chainLead.number} ${chainLead.title.slice(0, 36)}${chainLead.state === "merged" ? " · merged" : ""}`
            if (chainRun) return `run #${chainRun.id}`
            return "off"
          })
          .join(" | ")
    // Pipeline census: refs by provenance tier, how many hit the entity store,
    // how big the store is. A PR that reaches hydration but not the pill — or a
    // tool-discovery that wrongly became a candidate — gets caught here.
    const refList = refs()
    const tiers = { user: 0, command: 0, prose: 0, output: 0 }
    let hits = 0
    for (const ref of refList) {
      tiers[ref.tier]++
      const base = ref.repo ? repoKey(ref.repo) : undefined
      const found = ref.kind
        ? entities[refKey(ref)] !== undefined
        : base !== undefined &&
          ["issue", "pr", "run"].some((kind) => entities[`${base}#${kind}${ref.number}`] !== undefined)
      if (found) hits++
    }
    const pick = !picked
      ? "pick: none"
      : `pick: ${picked.reason}${picked.considered > 1 ? ` of ${picked.considered}` : ""} · lead ${
          picked.chain.prs[0] ? (picked.chain.prs[0].headBranch === meta.branch ? "branch match" : "newest") : "—"
        }`
    // Per-dot eligibility provenance from the same memo the capsules use:
    // every applicable rule joined (`branch+mention`), with the explicit
    // pin override listed first when it applies (`pinned+created`).
    const via = picks.length === 0 ? "" : ` · via ${picks
      .map(({ chain, reason }) => {
        const lead = pillLeadOf(chain, reason)
        const rules = provenance.get(chain.key) ?? []
        const shown = isPinned(chain) ? ["pinned", ...rules] : rules.length > 0 ? rules : ["none"]
        return `#${lead?.number ?? "?"}:${shown.join("+")}`
      })
      .join(", ")}`
    const error = meta.error ? ` · err ${meta.error.slice(0, 200)}` : ""
    const pullEvidence = pillPullDiagnostics(lead)
    return `mn gui ${__MN_BUILD__}${meta.debug ? ` · ${meta.debug}` : " · srv ?"} · gate ${gate} ${current?.id ?? "?"} · chains ${chains().length} · eligible ${eligible.length} · pill: ${pill} · ${pick}${via}${pullEvidence ? ` · ${pullEvidence}` : ""} · refs ${refList.length} (user ${tiers.user} cmd ${tiers.command} prose ${tiers.prose} out ${tiers.output}) → hits ${hits}/${Object.keys(entities).length} ents${error}${meta.stats ? ` · ${meta.stats}` : ""}${meta.api ? ` · ${meta.api}` : ""}${policyWrite ? " · policy pending" : publishedPolicy === "" ? " · policy unconfirmed" : ""}${slowSpots.length ? ` · slow ${slowSpots.map((spot) => (spot.ms > 0 ? `${spot.label} ${spot.ms}ms` : spot.label)).join(", ")}` : ""}`
  }

  /** The braille spinner frames for the pill's pending-merge indicator. The host
   * re-runs the pill's `show` reactively, so ticking this signal animates the
   * capsule label live while an armed PR waits. */
  const SPIN_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
  let spinFrame = 0
  const spin = (): number => spinFrame
  const spinChanged = ctx.CreateSignal()
  task.spawn(async () => {
    while (!disposed) {
      await task.wait(0.14)
      if (disposed) break
      // Firing spinChanged re-runs every pill show() (the host redraws the
      // half on any signal); only spend that while an armed PR is actually
      // animating, never as an idle 7fps tax on every surface.
      const armedVisible = pillState().picks.some((entry) => {
        const lead = pillLeadOf(entry.chain, entry.reason)
        return lead?.state === "open" && isArmed(lead)
      })
      if (!armedVisible) continue
      spinFrame = (spinFrame + 1) % SPIN_FRAMES.length
      spinChanged.Fire()
    }
  })


  const runGlyphIcon = (status: RunStatus): string => {
    if (status === "succeeded") return "mn-check"
    if (status === "failed") return "mn-cross"
    if (status === "cancelled") return "mn-cancelled"
    return "mn-queued"
  }

  const copyLink = (url: string): void => {
    sys.CopyText(url)
  }

  /** Every Muninn toast carries a Copy action (title + description as plain
   * text): host toasts are not text-selectable, so failure details — the
   * usual reason to copy a toast — were otherwise unrecoverable once the
   * toast timed out. */
  const toast = (options: ToastSpec): ToastHandle =>
    Toast.Show({
      ...options,
      actions: [
        ...(options.actions ?? []),
        { label: "Copy", run: () => sys.CopyText(`${options.title}${options.description ? `\n${options.description}` : ""}`) },
      ],
    })

  // Short-TTL cache: one cleanup attempt probes occupancy many times
  // (entry idle, guard boundaries, occupant checks), and listing every
  // project paginated takes seconds each time — that latency alone could
  // stall an attempt past poll boundaries. 5s staleness is harmless for
  // idle/occupancy decisions; the mutation guard's wait loop re-reads
  // through this cache too.
  type ListedSession = { id: string; directory: string; parentID: string | undefined; outcome: "failed" | "interrupted" | "succeeded" | undefined; time: { busy: number | undefined; idle: number | undefined; archived: number | undefined } }
  let sessionsCache: { at: number; data: ListedSession[] } | undefined
  const sessionsAtWorktree = async (directory: string, opts?: { fresh?: boolean }): Promise<ListedSession[]> => {
    // Cache serves prompt/discovery reads; mutation-authorizing checks pass
    // fresh (a ≤5s-old snapshot can both permit a dispatch into a newly
    // busy/occupied tree and block one after relocation — see call sites).
    if (!opts?.fresh && sessionsCache && Date.now() - sessionsCache.at < 5_000) return sessionsCache.data
    const projects = await client.projectList()
    const lists = await Promise.all(projects.map(async (project) => {
      const first = await client.sessionPage(project.id)
      const sessions = [...first.data]
      const seen = new Set<string>()
      let cursor = first.next
      while (cursor) {
        if (seen.has(cursor)) throw new Error("session list pagination repeated a cursor")
        seen.add(cursor)
        const page = await client.sessionPage(project.id, cursor)
        sessions.push(...page.data)
        cursor = page.next
      }
      return sessions.map((item) => ({
        id: item.id,
        directory: item.directory,
        parentID: item.parentID,
        outcome: item.outcome,
        time: { busy: item.time.busy, idle: item.time.idle, archived: item.time.archived },
      }))
    }))
    const flat = lists.flat()
    sessionsCache = { at: Date.now(), data: flat }
    return flat
  }

  /** Physical-path resolution for identity comparisons: symlinked session
   * locations and registration spellings resolve server-side so occupancy and
   * locate gates compare the same physical directories git and the host act
   * on. Null means unclassifiable and stays distinct from every real path —
   * callers fail closed on it instead of silently treating it as absent. */
  const resolvePhysical = async (paths: readonly string[]): Promise<Map<string, string | null>> => {
    const unique = [...new Set(paths)]
    if (unique.length === 0) return new Map()
    const resolved = await rpcCall<"resolvePaths">("resolvePaths", { directories: unique })
    return new Map(unique.map((path, index) => [path, resolved.paths[index] ?? null]))
  }
  /** Sessions at physical locations. A session whose location cannot be
   * classified (null) counts as an occupant of the gated root: an
   * outside-looking raw spelling never proves an unresolved session is
   * outside the tree, and unknown vetoes removal (finished-child handling
   * in the occupancy helper still applies). */
  const physicalSessions = async (
    sessions: Awaited<ReturnType<typeof sessionsAtWorktree>>,
    rootPhysical: string,
  ) => {
    const resolved = await resolvePhysical(sessions.map((item) => item.directory))
    return sessions.map((item) => ({ ...item, directory: resolved.get(item.directory) ?? rootPhysical }))
  }
  /** Listed projects with physically resolved canonicals and trees, for
   * locate comparisons against a physical root. A failed tree list — or a
   * tree path that cannot be classified — stays undefined (unknown
   * registration), never empty: unresolved never proves unregistered. */
  const cleanupProjects = async () => {
    const listed = await Promise.all((await client.projectList()).map(async (project) => ({
      id: project.id,
      canonical: project.canonical,
      trees: await client.worktreeList(project.id).catch(() => undefined),
    })))
    // The old SDK's routed session carried its project's canonical worktree;
    // the host Session carries only the project id, so resolve the spelling
    // from the project list by that id.
    const routedProjectID = Sessions.Routed()?.projectId
    const sessionCanonical = routedProjectID ? listed.find((project) => project.id === routedProjectID)?.canonical : undefined
    const resolved = await resolvePhysical([
      ...listed.flatMap((project) => [project.canonical, ...(project.trees ?? [])]),
      ...(sessionCanonical ? [sessionCanonical] : []),
    ])
    const physical = (path: string): string => resolved.get(path) ?? path
    // The host's own canonical spelling, keyed by the owning project so a
    // shared physical canonical never pairs one project's ID with another's
    // spelling. Only the host-defined read (vcs.get) uses it: the move
    // targets the verified physical checkout, Git RPCs keep the physical
    // path (a symlink spelling is mutable and could be retargeted between
    // checks and operation), and checkoutKind compares physical paths.
    const canonicalSpelling = new Map(listed.map((project) => [project.id, project.canonical] as const))
    return {
      projects: listed.map((project) => ({
        id: project.id,
        canonical: physical(project.canonical),
        trees: project.trees === undefined || project.trees.some((tree) => resolved.get(tree) === null) ? undefined : project.trees.map(physical),
      })),
      sessionCanonical: sessionCanonical && resolved.get(sessionCanonical) ? physical(sessionCanonical) : undefined,
      canonicalSpelling,
    }
  }

  /** Git identity of a checkout directory via the server RPC (git-dir vs
   * git-common-dir), with the verified worktree root. Authoritative over
   * host listings for routing: a verified main worktree is canonical even
   * when a sibling project's tree list claims it, and a verified linked
   * worktree is never canonical. Any failed read is "unavailable" (fail
   * closed, no listing fallback) with no root. Never throws. */
  const gitWorktreeOf = async (directory: string): Promise<{ kind: GitWorktreeKind; root: string | null }> => {
    try {
      const info = await rpcCall<"localWorktreeInfo">("localWorktreeInfo", { directory })
      if (!info.root || info.unavailable === true || info.mainWorktree === undefined) return { kind: "unavailable", root: null }
      return { kind: info.mainWorktree ? "main" : "linked", root: info.root }
    } catch {
      return { kind: "unavailable", root: null }
    }
  }

  /** Checkout classification for the automatic caller, which retries on
   * "unavailable" instead of routing a misread checkout. Decided directly
   * from Git identity: routing must not depend on host project/tree
   * listings succeeding (listings are consulted only inside the selected
   * flow, for ownership/registration). Never throws. */
  const checkoutKindClassified = async (directory: string): Promise<CheckoutKind | "unavailable"> => {
    const { kind } = await gitWorktreeOf(directory)
    return kind === "main" ? "canonical" : kind === "linked" ? "worktree" : "unavailable"
  }

  /** Whether the session directory is a linked worktree, a project canonical
   * checkout, or outside managed checkouts. Never throws: unknowns route to
   * the worktree cleanup path, which reports its own errors. Routing is by
   * Git identity (see gitWorktreeOf); an unavailable Git read maps to
   * "unmanaged" here (fail-closed gates in the flows report it),
   * matching the automatic path's retry posture. */
  const checkoutKind = async (directory: string): Promise<CheckoutKind> => {
    const { kind } = await gitWorktreeOf(directory)
    return kind === "main" ? "canonical" : kind === "linked" ? "worktree" : "unmanaged"
  }

  /** Occupancy refusal text naming the blocking sessions when the decision
   * carries them, so the toast/record identifies whom to archive or close.
   * The missing-origin refusal carries no IDs and stays distinct. */
  const occupancyRefusalMessage = (decision: { message?: string; otherSessionIDs?: string[] }, fallback: string): string =>
    decision.otherSessionIDs?.length
      ? `${decision.message ?? fallback} (other sessions: ${decision.otherSessionIDs.join(", ")})`
      : (decision.message ?? fallback)

  /**
   * The one thin cleanup effect runner serving every entry point (confirmed
   * manual merges, resumed merges, explicit Clean up, and accepted merge
   * observations). It loops: gather fresh facts -> `nextCleanupAction` ->
   * persist step (`dispatchedStep` only immediately before the mutating RPC) ->
   * execute the single effect -> `advanceCleanupAttempt` -> persist.
   * Settlement is assembled once by `summarizeCleanupOutcome`. The
   * per-physical-root reservation (`cleanupInFlight`) is held for the run
   * and always released on settle or defer.
   */
  const runCleanupAttempt = async (
    attemptIn: CleanupAttempt,
    pull: PullEntity,
    originSession: { id: string; directory: string },
    opts: {
      report: boolean
      recordVia?: "manual" | "when-ready"
      recordMethod?: "merge" | "squash" | "rebase"
      physicalPreclaimed?: boolean
      /** The root key the caller already holds in `cleanupInFlight`
       * (explicit-action path), so target-root checks recognize it. */
      preclaimedRoot?: string
      callerPendingClaim?: boolean
      originRepo?: RepoRef | null
    },
  ): Promise<CleanupSummary> => {
    let state: CleanupAttempt = { ...attemptIn, sessionID: originSession.id, directory: originSession.directory }
    let listedCache: { entries: LeftoverEntry[]; message?: string; tooMany?: boolean } | undefined
    let lastFacts: CleanupFacts = { now: Date.now() }
    let ffMessage: string | undefined
    let promptAbortedRetryable = false

    const finalFactsFrom = (current: CleanupAttempt, extras?: { failureMessage?: string; retryable?: boolean }): CleanupFinalFacts => ({
      number: pull.number,
      headBranch: pull.headBranch,
      baseBranch: pull.baseBranch,
      checkout: current.checkout,
      trigger: current.trigger,
      deleted: current.branchDeleted === true,
      attempted: current.branchDeleteAttempted === true,
      moved: current.moved === true,
      removed: current.removed === true,
      ffOutcome: current.ffOutcome,
      ffMessage,
      ffOnlyCompletion: current.ffOnly === true,
      leftoversDeletedPaths: current.leftoversDeletedPaths ?? [],
      leftoversChanged: current.leftoversChanged,
      leftoverRemaining: current.leftoverRemaining,
      removalHolding: current.removalHolding,
      failureMessage: extras?.failureMessage ?? current.failureMessage ?? lastFacts.blocker ??
        (listedCache?.message !== undefined ? `leftover files could not be verified: ${listedCache.message}` : undefined),
      declined: current.declined,
      durableDecline: current.durableDecline,
      busySuppressed: (current.promptBusySuppressedFor !== undefined && lastFacts.originKnownBusy === true) ||
        (current.trigger === "observed-merge" && lastFacts.originKnownBusy === true && current.moved !== true && current.branchDeleteAttempted !== true && (current.leftoversDeletedPaths?.length ?? 0) === 0),
      unconfirmed: current.outcome === "unconfirmed",
      retryable: extras?.retryable ?? (lastFacts.blockerRetryable === true || promptAbortedRetryable),
    })

    const spellingKey = originSession.directory
    const addedPending = opts.callerPendingClaim !== true && !cleanupPending.has(spellingKey)
    if (!opts.callerPendingClaim) cleanupPending.add(spellingKey)
    let physical: string | undefined
    let acquiredPhysical = false
    const heldRoots = new Set<string>()
    if (opts.physicalPreclaimed !== true) {
      // Resumed relocated attempts claim the pinned base directory (the
      // origin spelling may no longer exist); fresh attempts claim origin.
      const claimDirectory = (state.moved === true || state.removed === true || state.ffOnly === true) && state.baseDirectory !== undefined
        ? state.baseDirectory
        : spellingKey
      // Claim the verified physical Git worktree ROOT: two sessions in
      // different subdirectories of one worktree must contend on one key.
      // Fail closed when that root cannot be resolved — never fall back
      // to a subdirectory key another session could bypass.
      const claimGit = await gitWorktreeOf(claimDirectory)
      if (claimGit.root === null) {
        if (addedPending) cleanupPending.delete(spellingKey)
        return summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "local checkout could not be verified; left it intact", retryable: true }), Date.now())
      }
      physical = (await resolvePhysical([claimGit.root])).get(claimGit.root) ?? undefined
      if (!physical || cleanupInFlight.has(physical)) {
        if (addedPending) cleanupPending.delete(spellingKey)
        return summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "cleanup already in progress; wait for it to finish", retryable: true }), Date.now())
      }
      cleanupInFlight.add(physical)
      heldRoots.add(physical)
      acquiredPhysical = true
    }
    /** Requires the held reservation to cover a mutation target's verified
     * physical root (acquiring that root's claim when this run's claim is
     * for an earlier phase root, e.g. FF/delete-branch at the base).
     * Fails closed: unresolvable root or a root another run holds. */
    const ensureClaimFor = async (targetDirectory: string | undefined): Promise<boolean> => {
      if (targetDirectory === undefined) return false
      const targetGit = await gitWorktreeOf(targetDirectory)
      if (targetGit.root === null) return false
      const targetRoot = (await resolvePhysical([targetGit.root])).get(targetGit.root) ?? null
      if (targetRoot === null) return false
      if (heldRoots.has(targetRoot) || targetRoot === opts.preclaimedRoot) return true
      if (cleanupInFlight.has(targetRoot)) return false
      cleanupInFlight.add(targetRoot)
      heldRoots.add(targetRoot)
      return true
    }

    const consentLiveNow = (current: CleanupAttempt): boolean => {
      // FF-only retries (including wakes of manual FF-only attempts, whose
      // persisted trigger reconstructs as observed-merge) gate on the
      // fast-forward setting and a live pending record alone — never on
      // delete-branch consent or a durable cleanup decline.
      if (current.ffOnly === true) {
        if (stores.settings.Get().fastForwardBase !== true) return false
        if (!pendingEntryForSession(pull, originSession.id)) return false
        return session()?.id === originSession.id
      }
      if (current.trigger !== "observed-merge") return true
      if (!pendingFor(pull, originSession)) return false
      if (stores.settings.Get().deleteBranch !== true) return false
      if (autoCleanupDeclined(pull)) return false
      return current.moved === true ? session()?.id === originSession.id : sessionAttemptCurrent(originSession, session())
    }

    /** Synchronous final recheck (session identity + live consent) taken
     * immediately before each destructive RPC, after the last awaited read:
     * nothing it checks can expire across an await. */
    const dispatchGuard = (guardState: CleanupAttempt): string | undefined => {
      if (!cleanupSessionMatches(guardState.sessionID, session()?.id)) return "active session changed during cleanup; left it intact"
      if (!guardState.moved && guardState.ffOnly !== true && !sessionAttemptCurrent(originSession, session())) return "session moved during cleanup; left it intact"
      if (guardState.trigger === "observed-merge" && !consentLiveNow(guardState)) return "cleanup consent or session state changed; left it intact"
      return undefined
    }

    interface CleanupEnv {
      root?: string
      rootPhysical?: string
      verifiedRoot?: string
      baseDirectory?: string
      canonicalHost?: string
      locatedID?: string
      locatedRegistered?: boolean
    }

    const gather = async (current: CleanupAttempt): Promise<{ facts: CleanupFacts; env: CleanupEnv }> => {
      const env: CleanupEnv = {}
      const facts: CleanupFacts = {
        now: Date.now(),
        checkout: current.checkout,
        merged: pull.state === "merged",
        sameRepo: opts.originRepo === null ? false : opts.originRepo !== undefined ? repoKey(opts.originRepo) === repoKey(pull.repo) : true,
        sessionCurrent: current.moved === true || current.ffOnly === true ? session()?.id === current.sessionID : sessionAttemptCurrent(originSession, session()),
        consentLive: consentLiveNow(current),
      }
      if (facts.sameRepo === false) {
        facts.blocker = cleanupDecision({ enabled: true, merged: true, sameRepo: false, managedWorktree: false, branchMatches: false, headMatches: false, clean: false }).message
        facts.blockerTerminal = true
        return { facts, env }
      }
      const originGone = current.removed === true
      if (originGone) facts.originGone = true
      // FF-only retries run against the verified, pinned base directory:
      // the old checkout is never re-probed (the session may have moved on,
      // the old tree may be gone) and no old-directory identity is required.
      const ffOnlyPinned = current.ffOnly === true && current.baseDirectory !== undefined
      let gitKind: GitWorktreeKind = "unavailable"
      let gitRoot: string | null = null
      if (!originGone && !ffOnlyPinned) {
        const git = await gitWorktreeOf(originSession.directory)
        gitKind = git.kind
        gitRoot = git.root
        if (git.kind === "unavailable") {
          facts.blocker = "local checkout could not be verified; left it intact"
          facts.blockerRetryable = current.trigger === "observed-merge"
          facts.blockerTerminal = current.trigger !== "observed-merge"
          return { facts, env }
        }
        const kind: CleanupCheckoutKind = git.kind === "main" ? "canonical" : "linked"
        facts.checkout = kind
        if (kind !== current.checkout) {
          facts.blocker = "local checkout changed during cleanup; left it intact"
          facts.blockerTerminal = true
          return { facts, env }
        }
      }
      const root = gitRoot ?? current.rootDirectory
      if (root !== undefined) env.root = root
      const rootPhysical = root !== undefined ? (await resolvePhysical([root])).get(root) ?? current.physicalRoot : current.physicalRoot
      if (rootPhysical !== undefined) env.rootPhysical = rootPhysical

      if (current.checkout === "canonical") {
        env.verifiedRoot = rootPhysical ?? root ?? current.baseDirectory
        facts.identityVerified = gitKind === "main" || (ffOnlyPinned && env.verifiedRoot !== undefined)
        env.baseDirectory = env.verifiedRoot
      } else if (ffOnlyPinned) {
        env.baseDirectory = current.baseDirectory
        facts.identityVerified = current.baseDirectory !== undefined
        facts.linkageVerified = current.baseDirectory !== undefined
        facts.baseReady = true
        if (current.baseDirectory === undefined) {
          facts.blocker = "base checkout could not be verified; left it intact"
          facts.blockerRetryable = true
        }
      } else if (!current.removed) {
        const { projects, sessionCanonical, canonicalSpelling } = await cleanupProjects()
        const located = rootPhysical !== undefined ? locateCleanupProject(projects, rootPhysical, sessionCanonical, gitKind) : undefined
        if (!located || "unknownRegistration" in located) {
          facts.blocker = "local checkout could not be identified; left it intact"
          facts.blockerTerminal = true
          return { facts, env }
        }
        env.baseDirectory = located.canonical
        env.canonicalHost = canonicalSpelling.get(located.id)
        env.locatedID = located.id
        env.locatedRegistered = located.registered
        const linkedInfo = root !== undefined
          ? await rpcCall<"localWorktreeInfo">("localWorktreeInfo", { directory: root, canonicalDirectory: located.canonical }).catch(() => null)
          : null
        facts.identityVerified = linkedInfo !== null && linkedInfo.root === root
        facts.linkageVerified = linkedInfo !== null && linkedInfo.linked && linkedInfo.root === root && linkedInfo.identityVerified === true
        if (!current.moved && current.deleteBranch) {
          const baseClean = await rpcCall<"checkClean">("checkClean", { directory: located.canonical }).catch(() => undefined)
          const baseBranch = baseClean?.branch !== undefined
            ? baseClean.branch
            : (await client.vcsBranch(env.canonicalHost ?? located.canonical).catch(() => undefined)) || undefined
          const baseDecision = baseCheckoutDecision({
            differentTree: located.canonical !== rootPhysical,
            onBaseBranch: baseBranch === undefined ? undefined : baseBranch === pull.baseBranch,
            clean: cleanFromCheck(baseClean),
            cleanMessage: baseClean?.message,
          })
          facts.baseReady = baseDecision.move
          if (!baseDecision.move && baseDecision.message !== undefined) {
            facts.blocker = baseDecision.message
            facts.blockerRetryable = gitKind === "unavailable" || baseDecision.retryable === true
            facts.blockerTerminal = !facts.blockerRetryable
          }
        } else {
          facts.baseReady = true
        }
      } else {
        // Origin tree removed: verify and use the pinned base checkout.
        env.baseDirectory = current.baseDirectory
        facts.linkageVerified = true
        facts.baseReady = true
        const baseInfo = current.baseDirectory !== undefined
          ? await rpcCall<"localWorktreeInfo">("localWorktreeInfo", { directory: current.baseDirectory }).catch(() => null)
          : null
        facts.identityVerified = baseInfo !== null && baseInfo.root !== null && baseInfo.unavailable !== true && baseInfo.mainWorktree === true
        if (!facts.identityVerified) {
          facts.blocker = "base checkout could not be verified; left it intact"
          facts.blockerRetryable = true
        }
      }
      facts.baseDirectory = env.baseDirectory ?? current.baseDirectory ?? null
      if (env.baseDirectory === undefined && current.baseDirectory !== undefined) env.baseDirectory = current.baseDirectory

      // Branch/head/cleanliness evidence for the current phase. Canonical
      // checks verify the PR branch only before the switch (afterwards the
      // checkout is on the base and the switch RPC's pin already verified
      // the source); a removed tree has nothing left to check.
      if (current.deleteBranch && current.ffOnly !== true && !(current.checkout === "canonical" && current.moved) && !current.removed) {
        const checkRoot = current.checkout === "canonical" ? env.verifiedRoot : env.root
        if (checkRoot !== undefined) {
          const tracked = await rpcCall<"checkLocalWorktree">("checkLocalWorktree", { directory: checkRoot, branch: pull.headBranch, expectedHeadSha: pull.headSha, trackedOnly: true }).catch(() => undefined)
          facts.branchMatches = facts.headMatches = facts.cleanTracked = tracked?.eligible === true
          const strict = await rpcCall<"checkLocalWorktree">("checkLocalWorktree", {
            directory: checkRoot, branch: pull.headBranch, expectedHeadSha: pull.headSha,
            trackedOnly: false, ...(current.checkout === "linked" ? { includeIgnored: true } : {}),
          }).catch(() => undefined)
          facts.cleanStrict = strict?.eligible === true
          if (tracked?.eligible !== true) {
            facts.blocker = tracked?.message ?? "local checkout is not ready; left it intact"
            facts.blockerTerminal = current.trigger === "observed-merge" ? tracked !== undefined : true
            facts.blockerRetryable = current.trigger === "observed-merge" && tracked === undefined
          }
        }
      } else {
        facts.branchMatches = true
        facts.headMatches = true
        facts.cleanTracked = true
        facts.cleanStrict = true
      }

      // Occupancy/idleness reads happen ONLY at dispatch-boundary and
      // repeat-suppression decisions — never before the first leftover
      // listing or the first warning, so a slow/failed session scan can
      // never delay the initial prompt. The clean-tree list decision and
      // every destructive step need positive evidence
      // (`occupancyVerified`); the prompt path does not.
      const needsOccupancy = occupancyReadNeeded({
        step: current.step,
        checkout: current.checkout,
        listedPresent: listedCache !== undefined,
        listedCount: listedCache?.entries.length ?? 0,
        confirmationPending: current.confirmationRequired === true && !current.confirmationAccepted,
        busySuppressionPending: current.promptBusySuppressedFor !== undefined,
      })
      const occupancyRoot = current.checkout === "canonical" ? env.verifiedRoot : rootPhysical
      if (needsOccupancy && occupancyRoot !== undefined && !current.removed) {
        const rawSessions = await sessionsAtWorktree(occupancyRoot, { fresh: true }).catch(() => undefined)
        if (rawSessions !== undefined && rootPhysical !== undefined) {
          const occupants = await physicalSessions(rawSessions, rootPhysical)
          Object.assign(facts, occupancyFacts({ sessions: occupants, originSessionID: current.sessionID, rootPhysical, originMoved: current.moved === true }))
        } else {
          facts.occupancyVerified = false
        }
      } else if (needsOccupancy) {
        facts.occupancyVerified = false
      }

      // Post-move authoritative location (linked): the session must
      // verifiably sit at the base checkout it was moved to.
      if (current.checkout === "linked" && current.moved && env.baseDirectory !== undefined) {
        const liveDir = await client.sessionDirectory(current.sessionID).catch(() => undefined)
        const livePhysical = liveDir !== undefined ? (await resolvePhysical([liveDir])).get(liveDir) ?? null : null
        facts.sessionAtBase = livePhysical !== null && livePhysical === env.baseDirectory
          ? true
          : livePhysical !== null ? false : null
      }
      if (current.checkout === "canonical" && current.moved && env.verifiedRoot !== undefined) {
        const base = await client.vcsBranch(env.verifiedRoot).catch(() => undefined)
        facts.baseReady = base === pull.baseBranch
        facts.sessionAtBase = facts.baseReady
      }

      // Leftover listing: the runner's list-effect cache, or a fresh
      // post-move listing for late arrivals ahead of FF/removal.
      if (listedCache !== undefined) {
        facts.leftovers = listedCache.entries
        facts.leftoversListed = true
        facts.leftoversError = listedCache.message
        facts.leftoversTooMany = listedCache.tooMany
        facts.manifestKey = leftoverManifestKey(listedCache.entries)
      } else if (current.checkout === "linked" && current.moved && !current.removed && env.root !== undefined &&
        (current.step === "fast-forward-base" || current.step === "remove-worktree" || current.step === "delete-branch")) {
        const listed = await rpcCall<"listLocalLeftovers">("listLocalLeftovers", { directory: env.root }).catch(() => undefined)
        listedCache = listed ?? { entries: [], message: "leftover files could not be verified" }
        facts.leftovers = listedCache.entries
        facts.leftoversListed = true
        facts.leftoversError = listedCache.message
        facts.leftoversTooMany = listedCache.tooMany
        facts.manifestKey = leftoverManifestKey(listedCache.entries)
      }
      return { facts, env }
    }

    const originIdleAt = async (rootPhysical: string | undefined): Promise<boolean | undefined> => {
      if (rootPhysical === undefined) return undefined
      const sessions = await sessionsAtWorktree(rootPhysical, { fresh: true }).catch(() => undefined)
      const entry = sessions?.find((candidate) => candidate.id === originSession.id)
      if (!entry || entry.time.idle === undefined) return undefined
      return entry.time.busy === undefined || entry.time.busy <= entry.time.idle
    }

    const waitForOriginIdle = async (rootPhysical: string | undefined): Promise<"idle" | "busy" | "unknown"> => {
      const deadline = Date.now() + 60_000
      for (;;) {
        const idle = await originIdleAt(rootPhysical)
        if (idle === true) return "idle"
        if (idle === undefined) return "unknown"
        if (Date.now() >= deadline) return "busy"
        await new Promise((resolve) => later(resolve, 2_000))
      }
    }

    const executePrompt = async (current: CleanupAttempt, facts: CleanupFacts, env: CleanupEnv, forcedKind?: CleanupPromptKind): Promise<CleanupEffectResult> => {
      const kind: CleanupPromptKind = forcedKind ?? ((facts.leftovers?.length ?? 0) > 0 ? "leftovers" :
        current.confirmationRequired && !current.confirmationAccepted ? "confirmation" : "occupancy")
      if (kind === "leftovers") {
        const entries = facts.leftovers ?? []
        const manifestKey = facts.manifestKey ?? leftoverManifestKey(entries)
        if (!cleanupSessionMatches(current.sessionID, session()?.id))
          return { promptOutcome: "aborted", promptKind: kind, message: "active session changed during cleanup; left it intact" }
        if (!current.moved && session()?.directory !== current.directory)
          return { promptOutcome: "aborted", promptKind: kind, message: "session moved during cleanup; left it intact" }
        if (current.trigger === "observed-merge" && !consentLiveNow(current))
          return { promptOutcome: "aborted", promptKind: kind, message: "cleanup consent or session state changed; left it intact" }
        const otherWarning = (facts.otherSessionIDs ?? []).length
          ? " Another session also uses this worktree; removing it will leave that session without this directory."
          : ""
        const ok = await Dialog.ConfirmAsync({
          title: `Dirty worktree for PR #${pull.number}`,
          body: `PR #${pull.number} is merged, but the worktree is dirty — it still contains these untracked or ignored paths: ${formatLeftoverEntries(entries, MAX_CONFIRMABLE_LEFTOVER_PATHS)}.${otherWarning} Delete permanently removes every listed path, files and folders alike. Then the worktree is removed and the local branch ${pull.headBranch} deleted. Tracked files are never touched. Deletion cannot be undone.`,
          confirmLabel: "Delete",
          destructive: true,
        })
        if (!ok)
          return {
            promptOutcome: "declined", promptKind: kind,
            message: `leftover files were kept because deletion was ${current.trigger === "observed-merge" ? "not confirmed" : "declined"}, so the local branch was not deleted: ${formatLeftoverEntries(entries, 8)}`,
            sessionStillCurrent: cleanupSessionMatches(current.sessionID, session()?.id) && (current.moved || session()?.directory === current.directory),
          }
        // Accepted: dispatch re-verifies idleness fresh. An observed-merge
        // acceptance waits boundedly for the busy origin; a timeout is a
        // busy-suppressed deferral (zero mutations), never a deletion.
        const idle = await originIdleAt(env.rootPhysical)
        if (idle === false) {
          if (current.trigger !== "observed-merge") return { promptOutcome: "busy-timeout", promptKind: kind, manifestKey }
          const waited = await waitForOriginIdle(env.rootPhysical)
          if (waited === "busy") return { promptOutcome: "busy-timeout", promptKind: kind, manifestKey }
          if (waited === "unknown") return { promptOutcome: "aborted", promptKind: kind, message: "origin session state could not be verified; left it intact" }
        } else if (idle === undefined) {
          return { promptOutcome: "aborted", promptKind: kind, message: "origin session state could not be verified; left it intact" }
        }
        return {
          promptOutcome: "accepted", promptKind: kind, manifestKey,
          otherSessionIDs: facts.otherSessionIDs,
        }
      }
      if (kind === "confirmation") {
        const ok = await Dialog.ConfirmAsync({
          title: `Clean up merged PR #${pull.number}?`,
          body: current.checkout === "canonical"
            ? `This checkout (${originSession.directory}) is on the merged PR's branch at its merged head, but Muninn has no cleanup record from when it merged — for example, it merged across a plugin upgrade. Clean it up now? This checkout switches to ${pull.baseBranch} and the local branch ${pull.headBranch} is deleted.`
            : `This checkout (${originSession.directory}) is on the merged PR's branch at its merged head, but Muninn has no cleanup record from when it merged — for example, it merged across a plugin upgrade. Clean it up now? This session moves to the base checkout, the worktree is removed, and the local branch ${pull.headBranch} is deleted.`,
          confirmLabel: "Clean up",
          destructive: true,
        })
        if (!ok) return { promptOutcome: "declined", promptKind: kind, message: "cleanup was not confirmed, so the local branch was not deleted" }
        return { promptOutcome: "accepted", promptKind: kind }
      }
      const ok = await Dialog.ConfirmAsync({
        title: `Remove worktree for PR #${pull.number}?`,
        body: `Another idle session also uses this worktree. Remove the worktree and delete the local branch ${pull.headBranch} anyway? That session will lose this directory.`,
        confirmLabel: "Remove worktree and clean up",
        destructive: true,
      })
      if (!ok)
        return {
          promptOutcome: "declined", promptKind: kind,
          message: `worktree removal was ${current.trigger === "observed-merge" ? "not confirmed" : "declined"}, so the local branch was not deleted`,
          sessionStillCurrent: cleanupSessionMatches(current.sessionID, session()?.id),
        }
      return { promptOutcome: "accepted", promptKind: kind, otherSessionIDs: facts.otherSessionIDs }
    }

    const executeEffect = async (action: CleanupEffect, current: CleanupAttempt, facts: CleanupFacts, env: CleanupEnv, markDispatched: () => void): Promise<CleanupEffectResult> => {
      switch (action.kind) {
        case "list-leftovers": {
          if (env.root === undefined) return { ok: false, message: "local tree root could not be resolved" }
          const listed = await rpcCall<"listLocalLeftovers">("listLocalLeftovers", { directory: env.root })
          listedCache = listed
          return { ok: listed.message === undefined && listed.tooMany !== true, message: listed.message }
        }
        case "prompt-user":
          return executePrompt(current, facts, env, action.promptKind)
        case "delete-leftovers": {
          if (env.root === undefined || env.baseDirectory === undefined) return { ok: false, message: "local checkout could not be identified; left it intact" }
          let relisted: { entries: LeftoverEntry[]; message?: string; tooMany?: boolean }
          try {
            relisted = await rpcCall<"listLocalLeftovers">("listLocalLeftovers", { directory: env.root })
          } catch (error) {
            return { ok: false, message: `leftover files could not be rechecked after confirmation, so the local branch was not deleted: ${error instanceof Error ? error.message : String(error)}` }
          }
          if (relisted.message !== undefined || relisted.tooMany === true)
            return { ok: false, message: `leftover files could not be rechecked after confirmation, so the local branch was not deleted: ${relisted.message ?? "too many leftover paths"}` }
          const confirmed = facts.leftovers ?? []
          if (!leftoverEntriesEqual(relisted.entries, confirmed)) {
            listedCache = relisted
            return { ok: false, relist: true, message: "leftover files changed while confirming; re-listing" }
          }
          listedCache = relisted
          if (current.trigger === "observed-merge" && !consentLiveNow(current))
            return { ok: false, message: "cleanup consent or session state changed; left it intact" }
          if (!current.moved && !sessionAttemptCurrent(originSession, session()))
            return { ok: false, message: "session moved during cleanup; left it intact" }
          if (current.moved && session()?.id !== current.sessionID)
            return { ok: false, message: "active session changed during cleanup; left it intact" }
          if (env.rootPhysical !== undefined) {
            let occupants: Awaited<ReturnType<typeof physicalSessions>>
            try {
              occupants = await physicalSessions(await sessionsAtWorktree(env.rootPhysical, { fresh: true }), env.rootPhysical)
            } catch (error) {
              return { ok: false, message: `worktree occupants could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}` }
            }
            const decision = leftoverCleanupOccupancyDecision(occupants, current.sessionID, env.rootPhysical, current.moved === true)
            if (!decision.safe) return { ok: false, message: occupancyRefusalMessage(decision, "another session is active in the worktree; left it intact") }
            const coveredNow = decision.otherSessionIDs.every((id) => (current.consentedOccupants ?? []).includes(id))
            if (!coveredNow) return { ok: false, message: "worktree occupants changed while confirming, so the local branch was not deleted; retry cleanup" }
            if (current.moved && originSessionInTree(occupants, current.sessionID, env.rootPhysical))
              return { ok: false, message: "active session moved back into the worktree; left it intact" }
          }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, message: guardBlock }
          markDispatched()
          const deleted = await rpcCall<"deleteLocalLeftovers">("deleteLocalLeftovers", {
            directory: env.root, canonicalDirectory: env.baseDirectory, branch: pull.headBranch, expectedHeadSha: pull.headSha,
            entries: confirmed.map((entry) => ({ path: entry.path, manifest: entry.manifest ?? "" })),
          })
          if (!deleted.deleted)
            return { ok: false, message: deleted.message ?? "leftover files could not be fully deleted", deletedPaths: deleted.deletedPaths, leftoverRemaining: deleted.remaining }
          return { ok: true, deletedPaths: deleted.deletedPaths, leftoverRemaining: deleted.remaining }
        }
        case "move-session": {
          const destination = env.baseDirectory?.trim()
          if (destination === undefined || destination === "" || env.baseDirectory === undefined) return { ok: false, terminal: true, message: "base checkout could not be verified; left it intact" }
          // The host trims its move target: the trimmed spelling must still
          // resolve to the exact approved physical base, or the move could
          // land in a sibling clone.
          let destinationPhysical: string | null
          try {
            destinationPhysical = (await resolvePhysical([destination])).get(destination) ?? null
          } catch (error) {
            return { ok: false, terminal: true, message: `base checkout spelling could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}` }
          }
          if (destinationPhysical !== env.baseDirectory) return { ok: false, terminal: true, message: "base checkout spelling does not resolve to the approved checkout; left it intact" }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, message: guardBlock }
          markDispatched()
          await client.sessionMove(current.sessionID, destination)
          for (let i = 0; i < 20; i++) {
            const landed = await client.sessionDirectory(current.sessionID).catch(() => undefined)
            if (landed !== undefined && ((await resolvePhysical([landed])).get(landed) ?? null) === env.baseDirectory) return { ok: true }
            if (i < 19) await new Promise((resolve) => later(resolve, 100))
          }
          return { ok: false, dispatched: true, message: "session move is pending or unconfirmed; cleanup stopped" }
        }
        case "switch-base": {
          if (env.verifiedRoot === undefined) return { ok: false, message: "local checkout could not be resolved; left it intact" }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, message: guardBlock }
          markDispatched()
          const switched = await rpcCall<"checkoutBase">("checkoutBase", {
            directory: env.verifiedRoot, baseBranch: pull.baseBranch,
            expectedBranch: pull.headBranch, expectedHeadSha: pull.headSha,
            ...(current.trigger !== "manual-merge" ? { noOverwriteIgnored: true } : {}),
          })
          if (switched.unconfirmed === true)
            return { ok: false, unconfirmed: true, message: switched.message ?? `local checkout switch to ${pull.baseBranch} could not be confirmed; cleanup stopped` }
          if (!switched.switched && (switched.message !== undefined || switched.previous !== pull.baseBranch))
            return { ok: false, message: switched.message ?? `could not switch to ${pull.baseBranch}; checkout left intact` }
          return { ok: true }
        }
        case "fast-forward-base": {
          const ffDirectory = current.checkout === "canonical" ? env.verifiedRoot : env.baseDirectory
          if (ffDirectory === undefined) return { ok: false, ffOutcome: "refused", message: "could not identify the local base checkout" }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, ffOutcome: "refused", message: guardBlock }
          markDispatched()
          const reply = await safeFastForward(rpcCall<"fastForwardBase">("fastForwardBase", {
            directory: ffDirectory, repo: pull.repo, baseBranch: pull.baseBranch,
            ...(current.checkout === "linked" && !current.removed && env.root !== undefined ? { worktreeDirectory: env.root } : {}),
            ...(current.trigger !== "manual-merge" ? { noOverwriteIgnored: true } : {}),
          }))
          if (reply.transport === true) return { transport: true, message: reply.message }
          return {
            ok: reply.outcome === "fast-forwarded" || reply.outcome === "already-current",
            ffOutcome: reply.outcome, message: reply.message,
          }
        }
        case "remove-worktree": {
          if (env.root === undefined || env.baseDirectory === undefined) return { ok: false, message: "local tree could not be identified; left it intact" }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, message: guardBlock }
          markDispatched()
          const removal = await rpcCall<"removeLocalWorktree">("removeLocalWorktree", { directory: env.root, canonicalDirectory: env.baseDirectory, branch: pull.headBranch, expectedHeadSha: pull.headSha })
          if (!removal.removed) return { ok: false, holding: removal.holding, message: removal.message ?? "worktree could not be removed" }
          if (env.locatedRegistered === true && env.locatedID !== undefined)
            await client.worktreeRefresh(env.locatedID).catch((error: unknown) => {
              console.warn("[muninn] worktree registry refresh failed; the removed tree's row may linger", error)
            })
          return { ok: true, holding: removal.holding, message: removal.message }
        }
        case "delete-branch": {
          const directory = current.checkout === "linked" ? env.baseDirectory : env.verifiedRoot
          if (directory === undefined) return { ok: false, message: "local branch could not be safely deleted" }
          const guardBlock = dispatchGuard(current)
          if (guardBlock !== undefined) return { ok: false, message: guardBlock }
          markDispatched()
          const result = await rpcCall<"deleteLocalBranch">("deleteLocalBranch", {
            directory, branch: pull.headBranch, expectedHeadSha: pull.headSha, force: true,
            skipHooks: stores.settings.Get().skipHooksOnBranchDelete !== false,
          })
          if (result.deleted) return { ok: true }
          return {
            ok: false,
            message: current.checkout === "linked"
              ? treeRemovedBranchUnconfirmedMessage(result.message ?? "branch could not be safely deleted", current.moved === true)
              : (result.message ?? "local branch could not be safely deleted"),
          }
        }
        case "settle":
          return { ok: true }
      }
    }

    /** Live-state reconciliation for a destructive reply lost mid-flight:
     * a step is `applied` only on positive, operation-specific completion
     * evidence (paths gone, session verifiably at base / on base branch,
     * worktree unregistered with no holding sibling, branch ref gone).
     * Everything else — including an unchanged snapshot, which cannot
     * prove the original call finished — stays `unknown` with the marker
     * retained. The call itself is never replayed onSpec. */
    const reconcileDispatched = async (current: CleanupAttempt): Promise<"applied" | "unknown"> => {
      switch (current.dispatchedStep) {
        case "delete-leftovers":
          // No read-only evidence can prove this deletion completed: the
          // server stages files before purging and can restore them on
          // failure, so a tree listing can straddle a rollback. Keep the
          // marker unknown — never advance past a possibly-rolled-back purge.
          return "unknown"
        case "move-session": {
          const liveDir = await client.sessionDirectory(current.sessionID).catch(() => undefined)
          if (liveDir === undefined || current.baseDirectory === undefined) return "unknown"
          const livePhysical = (await resolvePhysical([liveDir])).get(liveDir) ?? null
          if (livePhysical === current.baseDirectory) return "applied"
          // Still at origin (or anywhere else) does not prove the move
          // finished or failed — the host call may still be landing.
          return "unknown"
        }
        case "switch-base": {
          const directory = current.rootDirectory ?? originSession.directory
          const branch = await client.vcsBranch(directory).catch(() => undefined)
          if (branch === pull.baseBranch) return "applied"
          return "unknown"
        }
        case "remove-worktree": {
          const directory = current.rootDirectory ?? originSession.directory
          const info = await rpcCall<"localWorktreeInfo">("localWorktreeInfo", { directory, canonicalDirectory: current.baseDirectory }).catch(() => null)
          if (!info || info.unavailable === true) return "unknown"
          if (info.root !== null) return "unknown"
          // Missing pathname alone is not completion (the tree may be
          // mid-rename in a holding folder): require the worktree
          // unregistered in git with no holding sibling remaining.
          return info.registered === false && info.holding === false ? "applied" : "unknown"
        }
        case "fast-forward-base":
          // No read-only evidence can prove THIS fast-forward landed (a
          // changed HEAD could come from anywhere; an unchanged HEAD does
          // not prove the in-flight merge finished). Keep the marker
          // unknown — never redispatch on a snapshot, never probe with
          // the mutating RPC.
          return "unknown"
        case "delete-branch": {
          const directory = current.checkout === "linked" ? current.baseDirectory : (current.rootDirectory ?? originSession.directory)
          if (directory === undefined) return "unknown"
          const check = await rpcCall<"checkLocalWorktree">("checkLocalWorktree", { directory, branch: pull.headBranch, expectedHeadSha: pull.headSha, trackedOnly: true }).catch(() => null)
          if (!check) return "unknown"
          // Ref existence, independent of the checked-out branch (the base
          // checkout is correctly on the base branch by now).
          if (check.branchExists === false) return "applied"
          return "unknown"
        }
        default:
          return "unknown"
      }
    }

    try {
      notePendingCleanup(pull, { origin: originSession, insertOnly: true })
      if (state.dispatchedStep !== undefined) {
        state = reconcileCleanupAttempt(state, await reconcileDispatched(state))
        if (state.outcome === "unconfirmed") {
          const summary = summarizeCleanupOutcome(finalFactsFrom(state), Date.now())
          writePendingCleanupState(pull, originSession, { ...state, retryAt: summary.retryAt })
          if (opts.report) {
            let recorded = true
            if (summary.ledger?.kind === "cleanup-failed") recorded = recordCleanupOutcomeOnce(pull, summary.ledger.detail)
            else if (summary.ledger?.kind === "branch-delete-failed") {
              // Background unconfirmed reconciliations repeat this same
              // settlement on every wake: dedupe against the latest ledger
              // outcome so neither the entry nor the toast repeats
              // (explicit-action still always toasts via the helper).
              recorded = !cleanupOutcomeRecorded(stores.activity.Get().entries, pull.repo, pull.number, "branch-delete-failed", summary.ledger.detail)
              if (recorded) record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail)
            } else if (summary.ledger !== undefined) record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail)
            if (session()?.id === originSession.id && shouldShowCleanupToast({
              trigger: state.trigger, outcome: summary.outcome, ledgerKind: summary.ledger?.kind, recorded,
            }))
              toast(summary.toast)
            if (state.moved === true) void refresh({ full: true })
          }
          return summary
        }
      }
      writePendingCleanupState(pull, originSession, state)
      let summary: CleanupSummary | undefined
      for (let iteration = 0; iteration < 40; iteration++) {
        const gathered = await gather(state)
        lastFacts = gathered.facts
        const action = nextCleanupAction(state, gathered.facts)
        if (action.kind === "settle") {
          summary = summarizeCleanupOutcome(finalFactsFrom(state), Date.now())
          break
        }
        state = {
          ...state, step: action.kind,
          ...(gathered.env.baseDirectory !== undefined ? { baseDirectory: gathered.env.baseDirectory } : {}),
          ...(gathered.env.root !== undefined ? { rootDirectory: gathered.env.root } : {}),
          ...(gathered.env.rootPhysical !== undefined ? { physicalRoot: gathered.env.rootPhysical } : {}),
        }
        const destructive = action.kind === "delete-leftovers" || action.kind === "move-session" || action.kind === "switch-base" ||
          action.kind === "fast-forward-base" || action.kind === "remove-worktree" || action.kind === "delete-branch"
        if (destructive) {
          const targetDirectory =
            action.kind === "switch-base" ? gathered.env.verifiedRoot :
            action.kind === "fast-forward-base"
              ? state.checkout === "canonical" ? gathered.env.verifiedRoot : gathered.env.baseDirectory :
            action.kind === "delete-branch"
              ? state.checkout === "linked" ? gathered.env.baseDirectory : gathered.env.verifiedRoot :
            gathered.env.root
          if (!(await ensureClaimFor(targetDirectory))) {
            summary = summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "local checkout reservation could not be acquired; left it intact", retryable: true }), Date.now())
            break
          }
        }
        writePendingCleanupState(pull, originSession, state)
        // `dispatchedStep` is persisted ONLY immediately before the
        // mutating RPC itself (after every preflight read and dispatch
        // guard inside executeEffect): a reload during preflight leaves
        // the step pending but unmarked, so wake re-decides safely
        // instead of reconciling a call that was never sent.
        const markDispatched = (): void => {
          state = { ...state, dispatchedStep: action.kind }
          writePendingCleanupState(pull, originSession, state)
        }
        let result: CleanupEffectResult
        try {
          result = await executeEffect(action, state, gathered.facts, gathered.env, markDispatched)
        } catch (error) {
          result = { transport: true, message: error instanceof Error ? error.message : String(error) }
        }
        if (action.kind === "fast-forward-base" && result.message !== undefined) ffMessage = result.message
        if (result.promptOutcome === "aborted") promptAbortedRetryable = true
        state = advanceCleanupAttempt(state, action, result)
        // A confirmed deletion, relocation, or fast-forward invalidates the
        // cached listing: the next gather re-lists so post-relocation
        // decisions (late files) never act on a pre-move snapshot.
        if (result.relist === true || (action.kind === "delete-leftovers" && result.ok === true) ||
          action.kind === "move-session" || action.kind === "switch-base" || action.kind === "fast-forward-base")
          listedCache = undefined
        writePendingCleanupState(pull, originSession, state)
      }
      summary ??= summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "cleanup did not settle; left it intact", retryable: true }), Date.now())
      if (state.durableDecline === true) {
        declineAutoCleanup(pull, originSession)
      } else if (summary.outcome === "ff-retry") {
        writePendingCleanupState(pull, originSession, { ...state, step: "fast-forward-base", ffOnly: true, outcome: "ff-retry", retryAt: summary.retryAt })
      } else if (summary.clearPending) {
        dropPendingCleanup(pull, originSession)
      } else {
        writePendingCleanupState(pull, originSession, {
          ...state,
          step: deferredPendingStep(state.step, summary.outcome),
          outcome: summary.outcome, retryAt: summary.retryAt,
          // An ambiguous destructive reply keeps its dispatchedStep marker
          // (state carries it through advance) so the next wake reconciles
          // from live evidence instead of replaying blind.
          dispatchedStep: state.dispatchedStep,
        })
      }
      if (opts.report) {
        let recorded = true
        if (summary.ledger !== undefined) {
          if (summary.ledger.kind === "cleanup-failed") recorded = recordCleanupOutcomeOnce(pull, summary.ledger.detail)
          else record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail)
        }
        if (session()?.id === originSession.id && shouldShowCleanupToast({
          trigger: state.trigger, outcome: summary.outcome, ledgerKind: summary.ledger?.kind, recorded,
        }))
          toast(summary.toast)
        if (state.branchDeleted === true || state.moved === true) void refresh({ full: true })
      }
      return summary
    } finally {
      for (const heldRoot of heldRoots) cleanupInFlight.delete(heldRoot)
      void acquiredPhysical
      if (addedPending) cleanupPending.delete(spellingKey)
    }
  }


  // ── Component 1: one pill per pick above the composer ──────────────────────
  // One eligibility policy, one memo, two consumers (`show`, `menu`) plus the
  // `debugLine` census — the same values everywhere. State-driven via
  // `pillEligible`: only the session's own work pills — live branch/SHA
  // match plus the sticky created set, so sequential multi-PR sessions keep
  // every created PR (still shown after merging). Mentions of other branches'
  // work stay in the sidebar; settled history never pills.
  //

  /** Displayed picks: dismissal-filtered (pinned entries always survive). */
  const visiblePicks = (): readonly { chain: Chain; reason: PillReason }[] =>
    applyDismissal(pillState().picks, dismissedKeys())
  const pillSlotView = (index: number) => {
    // Pinned chains bypass eligibility and dismissal, so the gate is the
    // visible picks alone: an empty eligible list with a pin must still show
    // the pill. Menu pills never show merged picks — those render through the
    // action-only contribution below, so a merged chain can never open a
    // dropdown.
    const entry = visiblePicks()[index]
    if (!entry) return undefined
    if (pillLeadOf(entry.chain, entry.reason)?.state === "merged") return undefined
    const pull = pillLeadOf(entry.chain, entry.reason)
    const armed = pull?.state === "open" ? isArmed(pull) : false
    return pillViewForPick(entry, {
      waitForAllStatusChecks: waitForAllStatusChecks(),
      requireApproval: requireApproval(),
      requireResolvedThreads: requireResolvedThreads(),
      armed,
      spinFrame: SPIN_FRAMES[spin() % SPIN_FRAMES.length] ?? "",
      t: (key) => t(key),
    })
  }
  /** Final action-pill view for a visible slot: the shared merged-action view plus the all-merged overflow suffix and the host-routed run. The single computation behind both the contribution and the pin marker's expected title (markMergedPins reads this, never a divergent copy), so appending the suffix can never desync the hover pin. The visible label is untouched, so the capsule width holds. */
  const mergedActionViewFor = (index: number): (PillView & { run: () => void }) | undefined => {
    const picks = visiblePicks()
    const entry = picks[index]
    if (!entry || pillLeadOf(entry.chain, entry.reason)?.state !== "merged") return undefined
    const view = mergedActionView(entry, (key) => t(key), waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())
    if (!view) return undefined
    // Overflow's visible row lives on the last menu pill; with zero menu pills
    // (every pick merged) the count survives only here, in the accessible name
    // of the last capsule. Explicitly accepted product tradeoff: no popover
    // host exists by construction, and the unpin run must not also open history.
    const overflow = pillSlotOverflow()
    const title =
      index === picks.length - 1 && lastMenuIndex(picks) === -1 && overflow > 0
        ? `${view.title} · ${overflowLabel(overflow)}`
        : view.title
    return { ...view, title, run: () => removeMergedPick(entry.chain) }
  }
  /** Action-only view for merged picks: no dropdown chevron, the title names
   * the click action (unpin vs dismiss), and `run` removes the pill. The host
   * routes the click to this contribution's `run`, so no capture-phase
   * interception — and no wrong-pill risk — is needed. */
  const mergedPillSlotView = (index: number) => mergedActionViewFor(index)

  /** Filtered-pool chains absent from the displayed picks (an ineligible pin consuming a slot shrinks the displayed-eligible count by one; dismissed chains never inflate it). */
  const pillSlotOverflow = (): number => overflowCount(pillState().pickable, pillState().picks)

  // ── Render: pill popover rows ─────────────────────────────────────────────
  // The old Solid popover is rebuilt with declarative nodes. Row actions hang
  // off the title text (not the row container) so nested buttons never race
  // the row's own click — the contract has no stopPropagation.
  const popoverHandlers = (close: () => void): HistoryHandlers => ({
    onOpen: (url) => {
      close()
      open(url)
    },
    onMerge: mergePull,
    canResume: (pull) => resumableAttemptFor(pull) !== undefined,
    onArm: armPull,
    onCleanup: cleanupPull,
    canCleanup: (pull) => canCleanup(pull),
    isArmed,
    isPinned: (chain) => isPinned(chain),
    onPin: togglePin,
    copyText: (text) => sys.CopyText(text),
    activityEntries: () => stores.activity.Get().entries,
    waitForAllStatusChecks,
    requireApproval,
    requireResolvedThreads,
  })

  const pillChainRows = (chain: Chain, close: () => void): UiNode[] => {
    const handlers = popoverHandlers(close)
    const gates = {
      wait: waitForAllStatusChecks(),
      approval: requireApproval(),
      threads: requireResolvedThreads(),
    }
    const rows: UiNode[] = []
    for (const pull of chain.prs) {
      const glyph = mergeGlyphDisplay(mergeDisplayState(chain, pull, gates.wait, gates.approval, gates.threads))
      const conflicted = prConflicted(pull)
      const children: UiNode[] = [
        ui.box({ help: t(conflicted ? "state.pr-conflict" : `state.${pull.state}`) }, [
          ui.icon(pull.state === "merged" ? "mn-merged" : conflicted ? "mn-pull-conflict" : "mn-pull", {
            color: conflicted ? "status-danger" : pull.state === "merged" ? "#8250df" : "status-success",
          }),
        ]),
        ui.box({
          help: `merge: ${glyph.state}${pull.reviewState ? ` · reviews: ${pull.reviewState}` : ""}${isArmed(pull) ? " · Muninn is watching" : ""}`,
        }, [ui.icon(glyph.cross ? "mn-cross" : glyph.state === "unknown" ? "mn-unknown" : "mn-merge", { color: glyph.cross ? "status-danger" : "status-warning" })]),
        ui.text(`#${pull.number}`, { size: 11, color: "text-weak", mono: true }),
        ui.text(pull.title, {
          minW: 0,
          size: 12,
          color: "text-base",
          truncate: true,
          grow: 1,
          cursor: "pointer",
          onPress: () => {
            close()
            open(pull.url)
          },
        }),
      ]
      const button = mergeButton(chain, pull, handlers, gates)
      if (button) children.push(button)
      children.push(
        ui.box(
          { onPress: () => copyLink(pull.url), cursor: "pointer", label: "Copy PR link", help: "Copy PR link", pad: 4, radius: 6, hover: "surface-hover" },
          [ui.icon("mn-copy", { size: 16, color: "text-weak" })],
        ),
      )
      rows.push(ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-pr-${pull.number}` }, children))
    }
    for (const issue of chain.issues) {
      rows.push(
        ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-issue-${issue.number}` }, [
          ui.box({ help: t(`state.${issue.state}`) }, [ui.icon("mn-issue", { color: issue.state === "closed" ? "text-interactive" : "status-success" })]),
          ui.text(`#${issue.number}`, { size: 11, color: "text-weak", mono: true }),
          ui.text(issue.title, {
            minW: 0,
            size: 12,
            color: "text-base",
            truncate: true,
            grow: 1,
            cursor: "pointer",
            onPress: () => {
              close()
              open(issue.url)
            },
          }),
          ui.box(
            { onPress: () => copyLink(issue.url), cursor: "pointer", label: "Copy issue link", help: "Copy issue link", pad: 4, radius: 6, hover: "surface-hover" },
            [ui.icon("mn-copy", { size: 16, color: "text-weak" })],
          ),
        ]),
      )
    }
    for (const run of chain.runs.slice(0, 3)) {
      const relatedPull = pullForRun(run, chain.prs)
      rows.push(
        ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-run-${run.id}` }, [
          ui.box({ help: t(`state.${run.status}`) }, [run.status === "running" ? ui.loader({}) : ui.icon(runGlyphIcon(run.status), { color: "text-weak" })]),
          ui.text(`#${run.id}`, { size: 11, color: "text-weak", mono: true }),
          ui.text(relatedPull ? `${run.name} · PR #${relatedPull.number}` : run.name, {
            minW: 0,
            size: 12,
            color: "text-base",
            truncate: true,
            grow: 1,
            cursor: "pointer",
            help: relatedPull ? `${run.name} · associated with PR #${relatedPull.number}` : run.name,
            onPress: () => {
              close()
              open(run.url)
            },
          }),
          ui.box(
            { onPress: () => copyLink(run.url), cursor: "pointer", label: "Copy run link", help: "Copy run link", pad: 4, radius: 6, hover: "surface-hover" },
            [ui.icon("mn-copy", { size: 16, color: "text-weak" })],
          ),
        ]),
      )
    }
    if (chain.runs.length > 3) {
      rows.push(
        ui.text(`+${chain.runs.length - 3} runs in the sidebar`, {
          size: 11,
          color: "text-weaker",
          px: 8,
          py: 4,
          cursor: "pointer",
          key: "pop-more",
          onPress: () => {
            close()
            Layout.OpenPanel("history")
          },
        }),
      )
    }
    return rows
  }

  /** One chain's popover: rows plus merge controls. Deviation from the Solid
   * version: the popover follows the slot's current pick instead of closing
   * on reorder — the contract gives no open/close lifecycle to snapshot
   * against, and rendering the live pick is never wrong-chain. */
  const slotMenu = (index: number, close: () => void): UiNode | null => {
    const entry = visiblePicks()[index]
    if (!entry || pillLeadOf(entry.chain, entry.reason)?.state === "merged") return null
    const chain = entry.chain
    const lead = menuLeadFor(chain)
    const foot: UiNode[] = []
    if (lead) {
      const armed = isArmed(lead.pull)
      const toggleTitle = armed
        ? `Merging when ready (${lead.pull.autoMerge ? "also on the forge" : "watched locally"}); ${mergeReady(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads()) ? "merging on the next check (within ~30s)" : `waiting: ${mergeWhy(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())}`} — click to stop`
        : mergeReady(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())
          ? "green now — Muninn merges on its next check (within ~30s)"
          : `Muninn merges once checks pass and merge requirements are satisfied — now blocked: ${mergeWhy(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())}`
      foot.push(
        ui.col({ gap: 7, pt: 8, px: 8, pb: 4, border: "border-weak", borderWidth: 1, key: "pop-foot" }, [
          ui.row({ align: "center", gap: 8, key: "pop-foot-line" }, [
            ui.checkbox({
              checked: armed,
              text: "merge when ready",
              help: toggleTitle,
              onChange: (event: UiEvent) => void armPull(lead.pull, event.checked === true),
            }),
            ui.spacer({}),
            // Custom control (not ui.select): the host select left-aligns
            // its value with no textAlign API, stranding the label at the
            // box's left edge; this opens a host menu instead and
            // end-aligns the current method against the chevron. The box
            // shrink-wraps its contents (no fixed width).
            ui.box(
              {
                key: "merge-method",
                onPress: () => {
                  const currentMethod = stores.settings.Get().mergeMethod
                  void Menu.OpenAsync({
                    anchorKey: "merge-method",
                    label: "Merge method",
                    align: "end",
                    items: [
                      { id: "squash", title: "squash", checked: currentMethod === "squash" },
                      { id: "merge", title: "merge commit", checked: currentMethod === "merge" },
                      { id: "rebase", title: "rebase", checked: currentMethod === "rebase" },
                    ],
                  }).then((picked) => {
                    if (picked === "squash" || picked === "merge" || picked === "rebase")
                      updateStore(stores.settings, (draft) => {
                        draft.mergeMethod = picked
                      })
                  })
                },
                cursor: "pointer",
                label: "Merge method",
                help: "Merge method",
                fill: "surface-2",
                radius: 6,
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.row({ align: "center", gap: 4, px: 8, py: 5, key: "merge-method-row" }, [
                  ui.text(
                    stores.settings.Get().mergeMethod === "merge"
                      ? "merge commit"
                      : stores.settings.Get().mergeMethod === "rebase"
                        ? "rebase"
                        : "squash",
                    { textAlign: "end", grow: 1, minW: 0, size: 12.5 },
                  ),
                  ui.icon("chevron-down", { size: 12, color: "text-weak" }),
                ]),
              ],
            ),
          ]),
          ui.checkbox({
            checked: stores.settings.Get().deleteBranch,
            text: "delete tree + branch",
            onChange: (event: UiEvent) =>
              updateStore(stores.settings, (draft) => {
                draft.deleteBranch = event.checked === true
              }),
          }),
          ui.checkbox({
            checked: stores.settings.Get().fastForwardBase === true,
            text: "fast-forward base branch",
            help: "Fetch and fast-forward only when the local base checkout is clean and can advance without a merge commit.",
            onChange: (event: UiEvent) =>
              updateStore(stores.settings, (draft) => {
                draft.fastForwardBase = event.checked === true
              }),
          }),
        ]),
      )
    }
    const hostsOverflow = lastMenuIndex(visiblePicks()) === index
    if (hostsOverflow && pillSlotOverflow() > 0) {
      foot.push(
        ui.text(overflowLabel(pillSlotOverflow()), {
          size: 11,
          color: "text-weaker",
          px: 8,
          py: 4,
          cursor: "pointer",
          key: "pop-overflow",
          onPress: () => {
            close()
            Layout.OpenPanel("history")
          },
        }),
      )
    }
    return ui.col({ gap: 2, w: "full", maxW: 340, clip: true, key: `slot-menu-${index}` }, [...pillChainRows(chain, close), ...foot])
  }

  // ── Contributions ─────────────────────────────────────────────────────────
  for (let slot = 0; slot < MAX_PILLS; slot++) {
    const index = slot
    ctx.AddComposerPill({
      id: `links-${index}`,
      order: 10 + index,
      show: (props) => (props.sessionId !== meta.sessionID ? undefined : pillSlotView(index)),
      renderMenu: (view, props) => slotMenu(index, () => PopoverClose()),
    })
    ctx.AddComposerPill({
      id: `links-${index}-merged`,
      order: 10 + index,
      show: (props) => {
        if (props.sessionId !== meta.sessionID) return undefined
        const view = mergedPillSlotView(index)
        return view ? { label: view.label, icon: view.icon, tone: view.tone, title: view.title } : undefined
      },
      run: () => mergedPillSlotView(index)?.run(),
    })
  }

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: t("tab.title"),
    icon: pillIcon(meta.provider),
    opened: (sessionId) => Layout.PanelState("history", sessionId) !== "closed",
    run: () => Layout.OpenPanel("history"),
  })

  const historyUI = {
    expandedRuns: new Set<string>(),
    collapsedChains: new Set<string>(),
    copied: null as string | null,
    notify: () => changed.Fire(),
  }

  const panelHandlers: HistoryHandlers = {
    onOpen: open,
    onMerge: mergePull,
    canResume: (pull) => resumableAttemptFor(pull) !== undefined,
    onArm: armPull,
    onCleanup: cleanupPull,
    canCleanup: (pull) => canCleanup(pull),
    isArmed,
    isPinned: (chain) => isPinned(chain),
    onPin: togglePin,
    copyText: (text) => sys.CopyText(text),
    activityEntries: () => stores.activity.Get().entries,
    waitForAllStatusChecks,
    requireApproval,
    requireResolvedThreads,
  }

  ctx.AddPanel({
    id: "history",
    title: t("tab.title"),
    description: "Session sources",
    icon: pillIcon(meta.provider),
    fallback: true,
    mobile: { title: t("tab.title"), order: 60, kind: "menu", icon: pillIcon(meta.provider) },
    render: (view, props) =>
      view.Memo(
        "history-panel",
        `${props.sessionId}:${changed.Version()}:${stores.cache.Version()}:${stores.branchRuns.Version()}:${stores.settings.Version()}:${stores.activity.Version()}:${stores.armed.Version()}:${stores.pinned.Version()}:${stores.pendingCleanups.Version()}:${stores.declinedCleanups.Version()}`,
        () =>
          timedSync("panel-render", () =>
            ui.col({ w: "full", h: "full", scrollY: true, px: 8, py: 6 }, [
            renderHistory({
              chains: chains(),
              repo: meta.repo,
              branch: meta.branch,
              authenticated: meta.authenticated,
              unresolved: meta.unresolved,
              error: meta.error,
              debug: stores.settings.Get().debugMode ? debugLine() : "",
              showDebug: stores.settings.Get().debugMode,
              sessionReady: sessionReady(),
              handlers: panelHandlers,
              uiState: historyUI,
              t,
            }),
            ]),
          ),
      ),
  })

  // ── Settings page ─────────────────────────────────────────────────────────
  const retentionEditor = ctx.CreateEditor(String(Math.max(1, Math.round(stores.settings.Get().retentionDays))))
  const customProviderEditor = ctx.CreateEditor((stores.settings.Get().candidateProviderID ?? "").trim())
  const modelEditor = ctx.CreateEditor(stores.settings.Get().candidateModel ?? "")

  let providersState: { loading: boolean; ids: string[]; ok: boolean } = { loading: true, ids: [], ok: true }
  let customForced = false
  // Settings-render version: bumped only by settings-local state (provider
  // discovery, model validation). The page memo keys on this plus the
  // settings store version and each editor's Version() — NOT the global
  // `changed` signal, which fires on every poll/transcript fetch and would
  // rebuild the tree multiple times a minute while the user types. Editor
  // versions are required: `ui.field` snapshots the editor into the host
  // input, and a memo that skips its rebuild never refreshes its text,
  // selection or focus (and drops the surface's Editor read).
  let settingsUiVersion = 0
  let committedModel = stores.settings.Get().candidateModel ?? ""
  let committedCustom = (stores.settings.Get().candidateProviderID ?? "").trim()
  let modelCommit: TaskHandle | undefined
  let customCommit: TaskHandle | undefined
  let retentionCommit: TaskHandle | undefined

  const providerLabel = (id: string): string =>
    id === CUSTOM_PROVIDER
      ? t("settings.candidateProviderID.__custom")
      : decisionProviderIds().includes(id)
        ? t(`settings.candidateProviderID.${id}`)
        : decisionProviderLabel(id)
  let pickerCache: { version: number; ids: string[]; value: ReturnType<typeof mergeProviderOptions> } | undefined
  const picker = (): ReturnType<typeof mergeProviderOptions> => {
    const version = stores.settings.Version()
    if (pickerCache && pickerCache.version === version && pickerCache.ids === providersState.ids) return pickerCache.value
    const value = mergeProviderOptions({
      catalogIds: decisionProviderIds(),
      discoveredIds: providersState.ids,
      stored: (stores.settings.Get().candidateProviderID ?? "").trim(),
      fallback: DEFAULT_DECISION_PROVIDER_ID,
      labels: providerLabel,
    })
    pickerCache = { version, ids: providersState.ids, value }
    return value
  }
  const selectedProviderID = (): string => {
    const merged = picker()
    return customForced ? CUSTOM_PROVIDER : merged.selectValue
  }
  const showCustomInput = (): boolean => customForced || picker().showCustomInput
  const validatedProviderID = (): string => (stores.settings.Get().candidateProviderID ?? "").trim() || DEFAULT_DECISION_PROVIDER_ID

  interface ModelCheck {
    status: "default" | "live" | "known" | "unverified" | "invalid" | "checking"
    message?: string
  }
  const blankNote = (providerID: string): ModelCheck => {
    const canonical = defaultModelForProvider(providerID)
    return canonical
      ? { status: "default", message: `Empty uses the provider default (${canonical}).` }
      : { status: "unverified", message: "No default for this provider — enter a model." }
  }
  const initialModelCheck = (): ModelCheck => {
    const committed = (stores.settings.Get().candidateModel ?? "").trim()
    if (!committed) return blankNote(validatedProviderID())
    const syntax = validateModelSyntax(committed)
    return syntax.ok ? { status: "checking" } : { status: "invalid", message: syntax.reason }
  }
  let modelCheckState: ModelCheck = initialModelCheck()
  let modelEpoch = 0
  const setModelCheck = (next: ModelCheck): void => {
    modelCheckState = next
    settingsUiVersion++
    changed.Fire()
  }
  let modelCheckKey = ""
  const runModelCheck = (): void => {
    const providerID = validatedProviderID()
    const committed = (stores.settings.Get().candidateModel ?? "").trim()
    const checkKey = `${providerID}|${committed}`
    if (checkKey === modelCheckKey) return
    modelCheckKey = checkKey
    if (!committed) {
      modelEpoch++
      setModelCheck(blankNote(providerID))
      return
    }
    const syntax = validateModelSyntax(committed)
    if (!syntax.ok) {
      modelEpoch++
      setModelCheck({ status: "invalid", message: syntax.reason })
      return
    }
    const epoch = ++modelEpoch
    setModelCheck({ status: "checking" })
    void rpcCall<"resolveModel">("resolveModel", { providerID, model: committed })
      .then((result) => {
        if (epoch !== modelEpoch) return
        setModelCheck({
          status: result.status,
          ...(result.message ? { message: result.message } : {}),
        })
      })
      .catch(() => {
        if (epoch !== modelEpoch) return
        setModelCheck({
          status: "unverified",
          message: "Validation unreachable; judging will try it and fall back to heuristic on failure.",
        })
      })
  }
  const modelStatusLine = (): string => {
    if (modelCheckState.status === "checking") return t("settings.candidateModel.checking")
    return modelCheckState.message ?? ""
  }

  // Debounced like the model field: committing per keystroke wrote the store
  // (and re-rendered the page) mid-type, and the sync below snapped the text
  // back to the clamped value under the caret — the field fought the user.
  retentionEditor.Changed.Connect((text) => {
    cancelLater(retentionCommit)
    retentionCommit = later(() => {
      retentionCommit = undefined
      const parsed = Number.parseInt(text, 10)
      if (Number.isFinite(parsed))
        updateStore(stores.settings, (draft) => {
          draft.retentionDays = Math.min(365, Math.max(1, parsed))
        })
    }, 500)
  })
  customProviderEditor.Changed.Connect((text) => {
    cancelLater(customCommit)
    customCommit = later(() => {
      customCommit = undefined
      const knownIds = picker()
        .options.filter((option) => option.value !== CUSTOM_PROVIDER)
        .map((option) => option.value)
      const applied = resolveCustomCommit(text, knownIds)
      committedCustom = applied.store ?? ""
      customForced = applied.forced
      updateStore(stores.settings, (draft) => {
        draft.candidateProviderID = applied.store
      })
    }, 500)
  })
  modelEditor.Changed.Connect((text) => {
    cancelLater(modelCommit)
    modelCommit = later(() => {
      modelCommit = undefined
      const value = text.trim()
      committedModel = value
      updateStore(stores.settings, (draft) => {
        draft.candidateModel = value || undefined
      })
    }, 500)
  })

  const syncSettingsEditors = (): void => {
    const currentModel = stores.settings.Get().candidateModel ?? ""
    if (currentModel !== committedModel) {
      committedModel = currentModel
      modelEditor.SetText(currentModel)
    }
    const currentProvider = (stores.settings.Get().candidateProviderID ?? "").trim()
    if (currentProvider !== committedCustom) {
      committedCustom = currentProvider
      customProviderEditor.SetText(currentProvider)
      cancelLater(customCommit)
      customCommit = undefined
      customForced = false
    }
    // Never overwrite the field while the user is typing in it. On blur,
    // flush a pending debounced commit first (a valid edit typed within the
    // debounce window must not be discarded); only empty/invalid input
    // reverts to the stored value.
    if (!retentionEditor.Focused()) {
      if (retentionCommit) {
        cancelLater(retentionCommit)
        retentionCommit = undefined
        const parsed = Number.parseInt(retentionEditor.Text(), 10)
        if (Number.isFinite(parsed))
          updateStore(stores.settings, (draft) => {
            draft.retentionDays = Math.min(365, Math.max(1, parsed))
          })
      }
      const daysText = String(Math.max(1, Math.round(stores.settings.Get().retentionDays)))
      if (retentionEditor.Text() !== daysText) retentionEditor.SetText(daysText)
    }
  }

  for (const editor of [retentionEditor, customProviderEditor, modelEditor]) {
    editor.FocusChanged.Connect((focused) => {
      if (!focused) syncSettingsEditors()
    })
  }
  onCleanup(() => {
    cancelLater(retentionCommit)
    cancelLater(customCommit)
    cancelLater(modelCommit)
    modelEpoch++
  })

  task.spawn(async () => {
    try {
      const ids = await client.decisionProviderIDs()
      providersState = { loading: false, ids, ok: true }
      settingsUiVersion++
    } catch {
      providersState = { loading: false, ids: [], ok: false }
      settingsUiVersion++
    }
    changed.Fire()
  })
  runModelCheck()

  const switchRow = (id: string, key: string, checked: boolean, apply: (checked: boolean) => void): UiNode =>
    ui.settingsRow(
      { key: id, id, title: t(key), description: t(`${key}.description`) },
      ui.switch({
        checked,
        label: t(key),
        onChange: (event: UiEvent) => apply(event.checked === true),
      }),
    )

  const settingsSection = (title: string, rows: UiNode[]): UiNode =>
    ui.col({ gap: 8, key: `section-${title}` }, [
      ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
      ui.settingsList({}, rows),
    ])

  ctx.AddSettingsPage({
    id: "settings",
    title: t("settings.title"),
    description: t("settings.description"),
    icon: "settings-gear",
    entries: [
      { id: "retention", page: "settings", title: t("settings.retention"), description: t("settings.retention.description"), keywords: "cache retention days history keep sidebar" },
      { id: "merge-method", page: "settings", title: t("settings.mergeMethod"), description: t("settings.mergeMethod.description"), keywords: "merge method squash rebase merge-commit how" },
      { id: "delete-branch", page: "settings", title: t("settings.deleteBranch"), description: t("settings.deleteBranch.description"), keywords: "merge delete branch tree worktree cleanup" },
      { id: "skip-hooks-on-branch-delete", page: "settings", title: t("settings.skipHooksOnBranchDelete"), description: t("settings.skipHooksOnBranchDelete.description"), keywords: "git hooks pre-push verify no-verify hk delete branch" },
      { id: "fast-forward-base", page: "settings", title: t("settings.fastForwardBase"), description: t("settings.fastForwardBase.description"), keywords: "merge fast-forward base checkout clean" },
      { id: "wait-for-all-status-checks", page: "settings", title: t("settings.waitForAllStatusChecks"), description: t("settings.waitForAllStatusChecks.description"), keywords: "merge checks status ci ready" },
      { id: "require-approval", page: "settings", title: t("settings.requireApproval"), description: t("settings.requireApproval.description"), keywords: "merge review approval approve changes requested comment reaction" },
      { id: "require-resolved-threads", page: "settings", title: t("settings.requireResolvedThreads"), description: t("settings.requireResolvedThreads.description"), keywords: "merge review unresolved threads conversations resolve outdated" },
      { id: "decision-models-enabled", page: "settings", title: t("settings.decisionModelsEnabled"), description: t("settings.decisionModelsEnabled.description"), keywords: "decision model judge filter candidate heuristic semantic" },
      { id: "candidate-provider-id", page: "settings", title: t("settings.candidateProviderID"), description: t("settings.candidateProviderID.description"), keywords: "decision model provider openai openrouter console google judge" },
      { id: "candidate-model", page: "settings", title: t("settings.candidateModel"), description: t("settings.candidateModel.description"), keywords: "decision model id pinned jev luna gemini validate" },
    ],
    render: (view) =>
      view.Memo(
        "muninn-settings",
        `${stores.settings.Version()}:${settingsUiVersion}:${customForced}:${retentionEditor.Version()}:${customProviderEditor.Version()}:${modelEditor.Version()}`,
        () => ui.col({ w: "full", maxW: 760, gap: 22, py: 6 }, [
          ui.col({ gap: 2, key: "settings-head" }, [
            ui.text(t("settings.title"), { size: 20, weight: "semibold", color: "text-strong" }),
            ui.text(t("settings.description"), { size: 12.5, color: "text-weak", wrap: true }),
          ]),
          settingsSection(t("settings.section.caching"), [
            ui.settingsRow(
              { key: "retention", id: "retention", title: t("settings.retention"), description: t("settings.retention.description") },
              ui.row({ align: "center", gap: 6, key: "retention-control" }, [
                ui.field({ key: "retention-days", editor: retentionEditor, label: t("settings.retention"), w: 84 }),
                ui.text(t("settings.retention.days"), { size: 11, color: "text-weaker" }),
              ]),
            ),
            switchRow("debug", "settings.debug", stores.settings.Get().debugMode, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.debugMode = checked
              }),
            ),
          ]),
          settingsSection(t("settings.section.merging"), [
            ui.settingsRow(
              { key: "merge-method", id: "merge-method", title: t("settings.mergeMethod"), description: t("settings.mergeMethod.description") },
              ui.select({
                label: t("settings.mergeMethod"),
                value: stores.settings.Get().mergeMethod,
                options: [
                  { value: "squash", label: "squash" },
                  { value: "merge", label: "merge commit" },
                  { value: "rebase", label: "rebase" },
                ],
                onChange: (event: UiEvent) => {
                  const value = event.value
                  if (value === "squash" || value === "merge" || value === "rebase")
                    updateStore(stores.settings, (draft) => {
                      draft.mergeMethod = value
                    })
                },
              }),
            ),
            switchRow("delete-branch", "settings.deleteBranch", stores.settings.Get().deleteBranch, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.deleteBranch = checked
              }),
            ),
            switchRow("skip-hooks-on-branch-delete", "settings.skipHooksOnBranchDelete", stores.settings.Get().skipHooksOnBranchDelete !== false, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.skipHooksOnBranchDelete = checked
              }),
            ),
            switchRow("fast-forward-base", "settings.fastForwardBase", stores.settings.Get().fastForwardBase === true, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.fastForwardBase = checked
              }),
            ),
            switchRow("wait-for-all-status-checks", "settings.waitForAllStatusChecks", stores.settings.Get().waitForAllStatusChecks !== false, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.waitForAllStatusChecks = checked
              }),
            ),
            switchRow("require-approval", "settings.requireApproval", stores.settings.Get().requireApproval === true, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.requireApproval = checked
              }),
            ),
            switchRow("require-resolved-threads", "settings.requireResolvedThreads", stores.settings.Get().requireResolvedThreads === true, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.requireResolvedThreads = checked
              }),
            ),
          ]),
          settingsSection(t("settings.section.decisionModels"), [
            switchRow("decision-models-enabled", "settings.decisionModelsEnabled", stores.settings.Get().decisionModelsEnabled === true, (checked) =>
              updateStore(stores.settings, (draft) => {
                draft.decisionModelsEnabled = checked
              }),
            ),
            ui.settingsRow(
              { key: "candidate-provider-id", id: "candidate-provider-id", title: t("settings.candidateProviderID"), description: t("settings.candidateProviderID.description") },
              ui.col({ align: "end", gap: 4 }, [
                ui.select({
                  label: t("settings.candidateProviderID"),
                  options: picker().options,
                  value: selectedProviderID(),
                  onChange: (event: UiEvent) => {
                    const value = event.value ?? ""
                    if (value === CUSTOM_PROVIDER) {
                      customForced = true
                      changed.Fire()
                      return
                    }
                    cancelLater(customCommit)
                    customCommit = undefined
                    const knownIds = picker()
                      .options.filter((option) => option.value !== CUSTOM_PROVIDER)
                      .map((option) => option.value)
                    const applied = resolveCustomCommit(value, knownIds)
                    committedCustom = applied.store ?? ""
                    customProviderEditor.SetText(applied.store ?? "")
                    customForced = applied.forced
                    updateStore(stores.settings, (draft) => {
                      draft.candidateProviderID = applied.store
                    })
                  },
                }),
                ...(providersState.loading ? [ui.text("Checking connected providers…", { size: 10.5, color: "text-weaker" })] : []),
                ...(!providersState.loading && !providersState.ok
                  ? [ui.text("Couldn't reach connected providers; showing known providers.", { size: 10.5, color: "status-warning" })]
                  : []),
                ...(showCustomInput()
                  ? [ui.field({ key: "candidate-provider-custom", editor: customProviderEditor, label: t("settings.candidateProviderID"), w: 220 })]
                  : []),
              ]),
            ),
            ui.settingsRow(
              { key: "candidate-model", id: "candidate-model", title: t("settings.candidateModel"), description: t("settings.candidateModel.description") },
              ui.col({ align: "end", gap: 4 }, [
                ui.field({
                  key: "candidate-model",
                  editor: modelEditor,
                  label: t("settings.candidateModel"),
                  placeholder: defaultModelForProvider(validatedProviderID()) ?? "",
                  invalid: modelCheckState.status === "invalid",
                  w: 260,
                }),
                ...(modelCheckState.status !== "default"
                  ? [
                      ui.text(modelStatusLine(), {
                        size: 10.5,
                        color: modelCheckState.status === "invalid" || modelCheckState.status === "unverified" ? "status-warning" : "text-weaker",
                        px: 4,
                      }),
                    ]
                  : []),
              ]),
            ),
          ]),
        ]),
      ),
  })

  // ── Wiring: session routing, transcript fetches, settings reactions ──────
  const Popover = ctx.GetService<{ Close(): void }>("Popover")
  const Menu = ctx.GetService<MenuService>("Menu")
  const PopoverClose = (): void => Popover.Close()

  const judgeScope = (): string => `${decisionModelsEnabled()}|${candidateProviderID()}|${candidateModel()}`
  let lastJudgeScope = judgeScope()
  let lastArmPolicyJson = JSON.stringify(armPolicy())
  stores.settings.Changed.Connect(() => {
    const scope = judgeScope()
    if (scope !== lastJudgeScope) {
      lastJudgeScope = scope
      setVerdicts(undefined)
      // Immediate rechain on heuristic refs (verdicts cleared) so the panel
      // reflects the switch now; messageEffect schedules the debounced
      // re-judgment behind it, mirroring the old reactive effect.
      void ensureExtracted()
        .then(() => ensureCreateScan())
        .then(() => {
          if (judgeScope() === scope) {
            rechain()
            changed.Fire()
          }
        })
        .catch((error: unknown) => console.warn("[muninn] settings rechain failed", error))
      void messageEffect().catch((error: unknown) => console.warn("[muninn] message pipeline failed", error))
    }
    const armJson = JSON.stringify(armPolicy())
    if (armJson !== lastArmPolicyJson) {
      lastArmPolicyJson = armJson
      armPolicyEffect()
    }
    syncSettingsEditors()
    runModelCheck()
    changed.Fire()
  })
  armPolicyEffect()

  let lastSessionKey = "\u0000"
  let lastMessagesVersion = -1
  let fetchInFlight = ""
  let fetchDebounceTimer: TaskHandle | undefined
  let fetchRetryTimer: TaskHandle | undefined
  let fetchRetry = initialFetchRetryState()
  let fetchEventDuringFlight = false
  type FetchOutcome = "ok" | "stale" | "failed"
  const fetchMessages = async (sessionID: string): Promise<FetchOutcome> => {
    if (fetchInFlight === sessionID) return "stale"
    fetchInFlight = sessionID
    try {
      const messages = await client.sessionMessages(sessionID)
      if (disposed) return "stale"
      if (session()?.id !== sessionID) return "stale"
      projectedFor = sessionID
      projectedMessages = messages.length > 0 ? messages : EMPTY_MESSAGES
      changed.Fire()
      void messageEffect().catch((error: unknown) => console.warn("[muninn] message pipeline failed", error))
      return "ok"
    } catch {
      // A failed transcript read leaves the previous projection (if any).
      // lastMessagesVersion only advances on success (below), so the retry
      // path re-attempts the same version instead of stranding it.
      return session()?.id === sessionID ? "failed" : "stale"
    } finally {
      if (fetchInFlight === sessionID) fetchInFlight = ""
    }
  }
  const maybeFetchMessages = (): void => {
    const current = Sessions.Routed()
    if (!current) return
    const version = current.messagesVersion ?? current.version ?? -1
    if (current.id === fetchInFlight) {
      fetchEventDuringFlight = true
      return
    }
    if (current.id === projectedFor && version !== -1 && version === lastMessagesVersion) return
    // Backoff gate (pure helper, table-tested): the exact version that just
    // failed obeys the retry timer/cap even under repeated session events;
    // a NEWER version (or a different session) is a fresh attempt.
    if (fetchBlocked(fetchRetry, current.id, version, fetchRetryTimer !== undefined)) return
    // Debounce: streaming turns bump messagesVersion constantly; one fetch
    // per quiet window re-reads the routed session when it fires.
    if (fetchDebounceTimer) return
    fetchDebounceTimer = later(() => {
      fetchDebounceTimer = undefined
      if (disposed) return
      const live = Sessions.Routed()
      if (!live) return
      const liveVersion = live.messagesVersion ?? live.version ?? -1
      if (live.id === projectedFor && liveVersion !== -1 && liveVersion === lastMessagesVersion) return
      void fetchMessages(live.id).then((outcome) => {
        if (disposed) return
        if (outcome === "stale") return
        if (outcome === "failed") {
          const recorded = recordFetchFailure(fetchRetry, live.id, liveVersion)
          fetchRetry = recorded.state
          if (!recorded.schedule) {
            maybeFetchMessages()
            return
          }
          // Bounded retry on its own timer. Cancel-before-assign: an
          // event-driven attempt may have failed while a retry was pending.
          cancelLater(fetchRetryTimer)
          fetchRetryTimer = later(() => {
            fetchRetryTimer = undefined
            if (!disposed) maybeFetchMessages()
          }, 5_000)
          // A version that advanced mid-flight takes the fresh path now
          // (the gate above suppresses the just-failed version itself).
          maybeFetchMessages()
          return
        }
        fetchRetry = initialFetchRetryState()
        cancelLater(fetchRetryTimer)
        fetchRetryTimer = undefined
        const routedNow = Sessions.Routed()
        if (routedNow?.id === live.id) lastMessagesVersion = liveVersion
        // Re-check only when the version actually moved (or an event arrived)
        // during the fetch — an unconditional re-check would re-page forever
        // when the host supplies no version at all.
        const nowVersion = routedNow?.id === live.id ? (routedNow.messagesVersion ?? routedNow.version ?? -1) : liveVersion
        const recheck = nowVersion !== liveVersion || fetchEventDuringFlight
        fetchEventDuringFlight = false
        if (recheck) maybeFetchMessages()
      })
    }, current.busy && current.id === projectedFor ? 2_000 : 300)
  }
  onCleanup(() => {
    cancelLater(fetchDebounceTimer)
    cancelLater(fetchRetryTimer)
  })
  const onRoutedChanged = (): void => {
    const key = createdKeyFor()
    if (key !== lastSessionKey) {
      lastSessionKey = key
      projectedFor = ""
      projectedMessages = EMPTY_MESSAGES
      lastMessagesVersion = -1
      fetchRetry = initialFetchRetryState()
      fetchEventDuringFlight = false
      cancelLater(fetchDebounceTimer)
      fetchDebounceTimer = undefined
      cancelLater(fetchRetryTimer)
      fetchRetryTimer = undefined
      onSessionKeyChanged()
    }
    changed.Fire()
    maybeFetchMessages()
  }
  Sessions.RoutedChanged.Connect(() => onRoutedChanged())
  Sessions.Changed.Connect(() => {
    maybeFetchMessages()
  })
  Server.OnEvent("session.").Connect(() => maybeFetchMessages())
  onRoutedChanged()
}

export default plugin.defineWindow(setup)
