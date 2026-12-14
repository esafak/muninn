import { Schema } from "effect"
import { Plugin, Store } from "@opencode/plugin/gui"
import { DEFAULT_DECISION_PROVIDER_ID } from "../providers/decision-catalog"

// The store decodes with Effect Schema while the RPC validates with zod — an SDK
// split (stores are Effect, Rpc is zod), so these shapes mirror src/rpc.ts. Keep
// them aligned.
const Repo = Schema.Struct({ host: Schema.String, owner: Schema.String, repo: Schema.String })
const RunStatus = Schema.Literals(["queued", "running", "succeeded", "failed", "cancelled"])
const StatusCheckSnapshot = Schema.Struct({
  headSha: Schema.String,
  state: Schema.Literals(["available", "unavailable", "unsupported"]),
  contexts: Schema.Array(Schema.Struct({ name: Schema.String, status: RunStatus })),
  resolvedQueued: Schema.optional(Schema.Array(Schema.String)),
})

/** Run shape shared by the entity union and the durable branch-run store. */
const Run = Schema.Struct({
  kind: Schema.Literal("run"),
  provider: Schema.optional(Schema.String),
  repo: Repo,
  id: Schema.Number,
  name: Schema.String,
  headBranch: Schema.String,
  headSha: Schema.String,
  series: Schema.optional(Schema.Struct({ key: Schema.String, sequence: Schema.Number })),
  status: RunStatus,
  checks: Schema.Array(Schema.Struct({ name: Schema.String, status: RunStatus })),
  pullRequests: Schema.Array(Schema.Number),
  url: Schema.String,
  updatedAt: Schema.Number,
})

const Entity = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("issue"),
    // Optional: entities hydrated by older server code predate provider stamping.
    provider: Schema.optional(Schema.String),
    repo: Repo,
    number: Schema.Number,
    title: Schema.String,
    state: Schema.Literals(["open", "closed"]),
    url: Schema.String,
    updatedAt: Schema.Number,
  }),
  Run,
  Schema.Struct({
    kind: Schema.Literal("pr"),
    provider: Schema.optional(Schema.String),
    repo: Repo,
    number: Schema.Number,
    title: Schema.String,
    state: Schema.Literals(["open", "draft", "merged", "closed"]),
    mergedAt: Schema.optional(Schema.Number),
    headBranch: Schema.String,
    baseBranch: Schema.String,
    closes: Schema.Array(Schema.Number),
    headSha: Schema.String,
    url: Schema.String,
    updatedAt: Schema.Number,
    // Optional: entries hydrated by older server code predate these.
    nodeId: Schema.optional(Schema.String),
    mergeState: Schema.optional(Schema.NullOr(Schema.Literals(["ready", "pending", "blocked", "conflict"]))),
    reviewState: Schema.optional(Schema.NullOr(Schema.Literals(["approved", "changes_requested", "pending"]))),
    reviewsIncomplete: Schema.optional(Schema.Boolean),
    unresolvedThreads: Schema.optional(Schema.Number),
    autoMerge: Schema.optional(Schema.NullOr(Schema.Literals(["merge", "squash", "rebase"]))),
    statusChecks: Schema.optional(StatusCheckSnapshot),
    reviewUrl: Schema.optional(Schema.String),
    associationOnly: Schema.optional(Schema.Boolean),
  }),
])

export const definition = Plugin.define({
  stores: {
    /**
     * Hydrated entity cache, keyed by `host/owner/repo#kind<number>`. Persisted
     * under `plugin.muninn.cache`, so reopening a session renders its
     * chains instantly; values were validated by the RPC boundary on the way in.
     */
    cache: Store.global(
      Schema.Struct({
        entries: Schema.Record(Schema.String, Entity),
        at: Schema.Record(Schema.String, Schema.Number),
      }),
      { entries: {}, at: {} },
    ),
    /**
     * Branch-run listings, keyed by `host/owner/repo#branch` (the branchRuns RPC
     * is branch-scoped). Persisted under `plugin.muninn.branchRuns` so a reopened
     * session renders its branch's runs before the live fetch. Same retention
     * lifecycle as the entity cache.
     */
    branchRuns: Store.global(
      Schema.Struct({
        entries: Schema.Record(Schema.String, Schema.Array(Run)),
        at: Schema.Record(Schema.String, Schema.Number),
      }),
      { entries: {}, at: {} },
    ),
    /** User preferences from the plugin's settings page. */
    settings: Store.global(
      Schema.Struct({
        retentionDays: Schema.Number,
        debugMode: Schema.Boolean,
        mergeMethod: Schema.Literals(["squash", "merge", "rebase"]),
        /** Clean up the local OpenCode worktree and branch after a successful
         * merge, including merges that landed outside Muninn's dialog (the
         * forge deletes the remote head branch itself; this governs the
         * local tree and branch). */
        deleteBranch: Schema.Boolean,
        /** Skip pre-push hooks (--no-verify) on the internal lease push that
         * deletes the local branch after a merge. On (default): hook tooling
         * (e.g. hk suites, or binaries unresolvable in the desktop server's
         * PATH) cannot block cleanup. Off: hooks run and may refuse. */
        skipHooksOnBranchDelete: Schema.optional(Schema.Boolean),
        /** Fast-forward the clean local base checkout after a successful merge. */
        fastForwardBase: Schema.optional(Schema.Boolean),
        waitForAllStatusChecks: Schema.optional(Schema.Boolean),
        /** Require an explicit approval review before Muninn merges or arms a
         * PR. Off (default): only requested changes block; comments and 👍
         * reactions count as pass. On: no approval on record blocks and waits. */
        requireApproval: Schema.optional(Schema.Boolean),
        /** Block merging while unresolved, non-outdated review threads remain.
         * Off (default): thread state is informational only. */
        requireResolvedThreads: Schema.optional(Schema.Boolean),
        /** Toggle for the one-shot decision-model judge after hydration.
         * Off keeps today's heuristic tier rules; on relaxes the listing guard
         * and judges survivors semantically. Failures fall back to heuristic.
         * Keys stay server-only. */
        decisionModelsEnabled: Schema.optional(Schema.Boolean),
        /** Which OpenCode provider judges relevance when the toggle is on.
         * A Model.Ref providerID (openai ChatGPT sub, openrouter, opencode
         * Console/Go, google) — auth is the user's connected account, the
         * plugin holds no keys. No legacy values: hard transition. */
        candidateProviderID: Schema.optional(Schema.String),
        /** Pinned model ID for the judge (per-provider default when blank). */
        candidateModel: Schema.optional(Schema.String),
      }),
      { retentionDays: 30, debugMode: true, mergeMethod: "squash", deleteBranch: true, skipHooksOnBranchDelete: true, fastForwardBase: false, waitForAllStatusChecks: true, requireApproval: false, requireResolvedThreads: false, decisionModelsEnabled: false, candidateProviderID: DEFAULT_DECISION_PROVIDER_ID },
    ),
    /** Pull requests Muninn is driving to merge ("merge when ready"): armed
     * locally, fired by Muninn's refresh cycle once checks and reviews are green. */
    armed: Store.global(
      Schema.Struct({
        entries: Schema.Array(
          Schema.Struct({
            repo: Repo,
            number: Schema.Number,
            method: Schema.Literals(["merge", "squash", "rebase"]),
            armID: Schema.optional(Schema.String),
          }),
        ),
      }),
      { entries: [] },
    ),
    /** Evidence of Muninn's own actions: merges fired, branch deletions, failures.
     * The chain cards render this as the audit line on merged PRs. */
    activity: Store.global(
      Schema.Struct({
        entries: Schema.Array(
          Schema.Struct({
            at: Schema.Number,
            repo: Repo,
            number: Schema.Number,
            kind: Schema.Literals(["merged", "branch-deleted", "branch-delete-failed", "cleanup-failed", "merge-failed", "merge-enqueued"]),
            method: Schema.optional(Schema.Literals(["merge", "squash", "rebase"])),
            via: Schema.Literals(["manual", "when-ready"]),
            detail: Schema.optional(Schema.String),
          }),
        ),
      }),
      { entries: [] },
    ),
    /** Sidebar pin leading the pills: single pinned PR (repo+number, survives
     * lead changes) or chain key for issue/run-only groups. Empty = unpinned.
     * `owner` is the session that pinned it: only that session may expire it,
     * so another session in the same repo can never erase a valid pin. */
    pinned: Store.global(
      Schema.Struct({
        repo: Schema.optional(Repo),
        number: Schema.optional(Schema.Number),
        kind: Schema.optional(Schema.Literals(["pr", "issue", "run"])),
        key: Schema.optional(Schema.String),
        owner: Schema.optional(Schema.String),
      }),
      {},
    ),
    /** Pull requests whose local cleanup the user declined at a confirmation
     * (merge dialog with delete-branch off, or a cancelled Clean up dialog),
     * keyed by PR and merged head. Durable and separate from the refresh
     * loop's bounded attempt ledger so a decline survives queued merges,
     * resumed attempts, and window reloads: automatic cleanup must never
     * override a decline, however the merge eventually lands. */
    declinedCleanups: Store.global(
      Schema.Struct({
        entries: Schema.Array(
          Schema.Struct({
            repo: Repo,
            number: Schema.Number,
            headSha: Schema.String,
          }),
        ),
      }),
      { entries: [] },
    ),
    /**
     * Merged PRs with a cleanup still owed to a specific session checkout.
     * An entry is created when Muninn arms merge-when-ready for a PR owned
     * by the current session, or when a refresh first observes the
     * session-owned PR transition to merged. Entries survive the server
     * arm being cleared at merge time and later window reloads, and they
     * alone keep a merged PR in the hydration safety batch: a merely
     * historical merged row on a reopened checkout is never promoted.
     * Dropped when the branch is deleted or the user declines cleanup;
     * bounded and retention-pruned on write. Leftover disposal is never
     * pre-authorized by a record: it always needs the Delete prompt.
     */
    pendingCleanups: Store.global(
      Schema.Struct({
        entries: Schema.Array(
          Schema.Struct({
            repo: Repo,
            number: Schema.Number,
            headSha: Schema.String,
            sessionID: Schema.String,
            directory: Schema.String,
            /** Server arm this record was created under (arm-time records
             * only): a replacement arm replaces it. Transition records
             * carry no armID. */
            armID: Schema.optional(Schema.String),
            /** Resume-created records (merge landed before this record
             * existed, e.g. across a plugin upgrade) carry no originating
             * consent: automatic cleanup must ask once before deleting
             * anything, even on a clean tree. Cleared on confirmation or
             * by a verified arm-time write. */
            confirmationRequired: Schema.optional(Schema.Boolean),
            confirmationAccepted: Schema.optional(Schema.Boolean),
            /** Unified cleanup-attempt step (local-cleanup.ts CleanupStep):
             * persisted across reloads together with `dispatchedStep`,
             * `baseDirectory`, and `retryAt` — never deletion consent.
             * All attempt fields are optional so pre-redesign records
             * decode unchanged (legacy decode is tested). */
            step: Schema.optional(Schema.Literals(["list-leftovers", "prompt-user", "delete-leftovers", "move-session", "switch-base", "fast-forward-base", "remove-worktree", "delete-branch", "settle"])),
            dispatchedStep: Schema.optional(Schema.Literals(["list-leftovers", "prompt-user", "delete-leftovers", "move-session", "switch-base", "fast-forward-base", "remove-worktree", "delete-branch", "settle"])),
            outcome: Schema.optional(Schema.Literals(["deleted", "failed", "deferred", "declined", "busy-suppressed", "ff-retry", "unconfirmed"])),
            checkout: Schema.optional(Schema.Literals(["linked", "canonical"])),
            trigger: Schema.optional(Schema.Literals(["manual-merge", "explicit-action", "observed-merge"])),
            baseDirectory: Schema.optional(Schema.String),
            rootDirectory: Schema.optional(Schema.String),
            physicalRoot: Schema.optional(Schema.String),
            retryAt: Schema.optional(Schema.Number),
            moved: Schema.optional(Schema.Boolean),
            removed: Schema.optional(Schema.Boolean),
            branchDeleted: Schema.optional(Schema.Boolean),
            branchDeleteAttempted: Schema.optional(Schema.Boolean),
            ffOnly: Schema.optional(Schema.Boolean),
            ffOutcome: Schema.optional(Schema.Literals(["fast-forwarded", "already-current", "retryable", "refused", "unknown"])),
            promptKind: Schema.optional(Schema.Literals(["leftovers", "occupancy", "confirmation"])),
            consentedManifestKey: Schema.optional(Schema.String),
            consentedOccupants: Schema.optional(Schema.Array(Schema.String)),
            promptBusySuppressedFor: Schema.optional(Schema.String),
            leftoversDeletedPaths: Schema.optional(Schema.Array(Schema.String)),
            leftoverRemaining: Schema.optional(Schema.String),
            removalHolding: Schema.optional(Schema.String),
            leftoversChanged: Schema.optional(Schema.Boolean),
            durableDecline: Schema.optional(Schema.Boolean),
            failureMessage: Schema.optional(Schema.String),
            at: Schema.Number,
          }),
        ),
      }),
      { entries: [] },
    ),
  },
  i18n: {
    en: {
      "tab.title": "Muninn",
      "command.apiTelemetry": "Copy API telemetry",
      "pill.title": "Session sources",
      "pill.linked": "linked",
      "empty.title": "No linked sources yet.",
      "empty.body": "Mention a pull request, issue, or run — like `PR 123` — and it shows up here with live status.",
      "repo.reading": "Reading the session's repository…",
      "repo.none": "No git remote found in this workspace.",
      "auth.note": "Public repositories only. Connect your forge in Settings › Integrations for private repos and higher rate limits.",
      "auth.unresolved.one": "{{count}} reference couldn't be read — check it exists in this repo. Private repos need a forge connection or `gh auth login`.",
      "auth.unresolved.other": "{{count}} references couldn't be read — check they exist in this repo. Private repos need a forge connection or `gh auth login`.",
      "panel.error": "Couldn't reach the forge ({{message}}). Fix credentials or connection, then switch sessions to retry.",
      "panel.error.copy": "Copy error details",
      "panel.error.copied": "Copied",
      "settings.title": "Muninn",
      "settings.description": "How source references are extracted, refreshed and remembered in your sessions.",
      "settings.section.caching": "Caching",
      "settings.retention": "History retention duration",
      "settings.retention.description": "Pull requests, issues and runs stay in the sidebar and pills for this long.",
      "settings.retention.days": "days",
      "settings.debug": "Debug mode",
      "settings.debug.description": "Show the diagnostics footer (build SHAs, pill state, hydration stats) at the bottom of the panel.",
      "settings.waitForAllStatusChecks": "Wait for all status checks",
      "settings.waitForAllStatusChecks.description": "Wait for all check-runs and commit status contexts on the current pull request head. Neutral and skipped check-runs count as complete.",
      "settings.requireApproval": "Require explicit approval",
      "settings.requireApproval.description": "On: an explicit approval review is required before merging; comments and 👍 reactions don't count. Off: only requested changes block a merge.",
      "settings.requireResolvedThreads": "Require resolved review threads",
      "settings.requireResolvedThreads.description": "On: unresolved, non-outdated review threads block merging until they are resolved. Outdated threads don't count.",
      "settings.mergeMethod": "Merge method",
      "settings.mergeMethod.description": "How Muninn merges: squash, merge commit, or rebase.",
      "settings.deleteBranch": "Delete branch after merge",
      "settings.deleteBranch.description": "Delete the clean local tree and branch after a successful merge, including merges that landed outside Muninn's dialog.",
      "settings.skipHooksOnBranchDelete": "Skip git hooks on branch deletion",
      "settings.skipHooksOnBranchDelete.description": "Muninn deletes the local branch with an internal lease push to this repo. On (default): that push passes --no-verify, so pre-push hooks (hk test suites, or tooling unresolvable in the desktop server's PATH) can't block cleanup. Off: hooks run on that push and can refuse the deletion.",
      "settings.fastForwardBase": "Fast-forward clean base",
      "settings.fastForwardBase.description": "Fast-forward the clean local base checkout after a successful merge, when safe.",
      "settings.section.decisionModels": "Decision models",
      "settings.decisionModelsEnabled": "Decision models",
      "settings.decisionModelsEnabled.description": "Off keeps heuristic rules.",
      "settings.candidateProviderID": "Decision provider",
      "settings.candidateProviderID.description": "Which connected OpenCode provider judges relevance when decision models are on.",
      "settings.candidateProviderID.opencode": "Console",
      "settings.candidateProviderID.openrouter": "OpenRouter",
      "settings.candidateProviderID.openai": "OpenAI",
      "settings.candidateProviderID.google": "Google",
      "settings.candidateProviderID.__custom": "Custom…",
      "settings.candidateModel": "Decision model",
      "settings.candidateModel.description": "Pinned model ID (e.g. jev-1.13, gemini-decision-1). Empty uses the provider default.",
      "settings.candidateModel.checking": "Checking model…",
      "chain.pin": "Pin to pill",
      "chain.unpin": "Unpin from pill",
      "pill.pinned": "pinned",
      "pill.dismiss": "Dismiss pill",
      "settings.section.merging": "Merging",
      "state.open": "open",
      "state.pr-conflict": "Pull request has merge conflicts",
      "state.draft": "draft",
      "state.merged": "merged",
      "state.closed": "closed",
      "state.queued": "queued",
      "state.running": "running",
      "state.succeeded": "succeeded",
      "state.failed": "failed",
      "state.cancelled": "cancelled",
      "footer.closes": "Closes",
      "footer.updated": "updated",
      "footer.branch": "on",
    },
  },
})
