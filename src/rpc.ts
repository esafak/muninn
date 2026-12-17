/**
 * The RPC between Muninn's server part and the desktop windows. Both sides
 * and any future provider plugin import this one contract — the only shared
 * runtime token in the package.
 */

import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

export const RepoRef = z.object({
  host: z.string(),
  owner: z.string(),
  repo: z.string(),
})

export const Ref = z.object({
  number: z.number().int().positive(),
  kind: z.enum(["issue", "pr", "run"]).optional(),
  repo: RepoRef.optional(),
})

/** Correlation carried by every RPC that may reach a forge. Provider code
 * reads it through AsyncLocalStorage; no provider import lives in the GUI. */
export const Trace = z.object({
  operation: z.string(),
  trigger: z.enum(["poll", "message", "visibility", "explicit", "recovery"]),
  cadence: z.enum(["normal", "fast", "single"]),
  windowId: z.string().optional(),
  sessionId: z.string().optional(),
})

export const Unavailable = z.object({
  unavailable: z.literal(true),
  reason: z.enum(["primary", "secondary"]),
  retryAfter: z.number(),
})

const TelemetryRow = z.object({
  kind: z.enum(["fetch", "cache-hit", "shared", "cooldown-skip", "quota"]),
  at: z.number(),
  provider: z.string(),
  resource: z.string(),
  method: z.string(),
  route: z.string(),
  outcome: z.enum(["ok", "not-found", "rate-limited", "error", "skipped"]),
  durationMs: z.number().optional(),
  status: z.number().optional(),
  reason: z.enum(["primary", "secondary"]).optional(),
  retryAfterSeconds: z.number().optional(),
  inFlight: z.number().optional(),
  limit: z.number().optional(),
  used: z.number().optional(),
  remaining: z.number().optional(),
  reset: z.number().optional(),
  credential: z.string().optional(),
  operation: z.string().optional(),
  trigger: z.string().optional(),
  cadence: z.string().optional(),
  windowId: z.string().optional(),
  sessionId: z.string().optional(),
})

export const TelemetrySnapshot = z.object({
  processId: z.number(),
  providerInstanceId: z.string(),
  startedAt: z.number(),
  now: z.number(),
  windowMinutes: z.number(),
  counters: z.array(z.object({
    provider: z.string(),
    resource: z.string(),
    method: z.string(),
    route: z.string(),
    operation: z.string(),
    credential: z.string(),
    trigger: z.string(),
    cadence: z.string(),
    kind: TelemetryRow.shape.kind,
    outcome: TelemetryRow.shape.outcome,
    count: z.number(),
  })),
  attribution: z.array(z.object({ windowId: z.string(), sessionId: z.string(), count: z.number() })),
  overflow: z.number(),
  detail: z.array(TelemetryRow),
  evicted: z.number(),
  coverage: z.number(),
  quota: z.array(z.object({
    provider: z.string(),
    resource: z.string(),
    credential: z.string().optional(),
    limit: z.number().optional(),
    used: z.number().optional(),
    remaining: z.number().optional(),
    reset: z.number().optional(),
    at: z.number(),
  })),
  partial: z.boolean(),
})

export const Check = z.object({
  name: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
})

export const StatusCheckSnapshot = z.object({
  headSha: z.string(),
  state: z.enum(["available", "unavailable", "unsupported"]),
  contexts: z.array(z.object({ name: z.string(), status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]) })),
  resolvedQueued: z.array(z.string()).optional(),
})

export const RunEntity = z.object({
  kind: z.literal("run"),
  provider: z.string(),
  repo: RepoRef,
  id: z.number(),
  name: z.string(),
  headBranch: z.string(),
  headSha: z.string(),
  series: z.object({ key: z.string(), sequence: z.number() }).optional(),
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  checks: z.array(Check),
  pullRequests: z.array(z.number()).default([]),
  url: z.string(),
  updatedAt: z.number(),
})

export const IssueEntity = z.object({
  kind: z.literal("issue"),
  provider: z.string(),
  repo: RepoRef,
  number: z.number(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  url: z.string(),
  updatedAt: z.number(),
})

export const PullEntity = z.object({
  kind: z.literal("pr"),
  provider: z.string(),
  repo: RepoRef,
  number: z.number(),
  title: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
  mergedAt: z.number().optional(),
  headBranch: z.string(),
  baseBranch: z.string(),
  closes: z.array(z.number()),
  headSha: z.string(),
  url: z.string(),
  updatedAt: z.number(),
  // Optional: entries hydrated by older server code predate these.
  nodeId: z.string().optional(),
  mergeState: z.enum(["ready", "pending", "blocked", "conflict"]).nullish(),
  reviewState: z.enum(["approved", "changes_requested", "pending"]).nullish(),
  reviewsIncomplete: z.boolean().optional(),
  unresolvedThreads: z.number().optional(),
  autoMerge: z.enum(["merge", "squash", "rebase"]).nullish(),
  statusChecks: StatusCheckSnapshot.optional(),
  reviewUrl: z.string().optional(),
  /** Association-only rows from a branch listing carry no detail evidence. */
  associationOnly: z.boolean().optional(),
})

export const Entity = z.discriminatedUnion("kind", [IssueEntity, PullEntity, RunEntity])

/**
 * Hydration is best-effort by design: references that resolve to nothing (a `#123`
 * that is prose, a run of another repository) are simply absent from the output.
 */
export const Muninn = Rpc.define({
  id: "muninn",
  methods: {
    /** Resolves the session directory's forge repository, from `git remote`. */
    repo: {
      input: z.object({ directory: z.string(), trace: Trace.optional() }),
      output: z.object({
        provider: z.string().nullable(),
        repo: RepoRef.nullable(),
        /** Whether a write/read credential is available (authenticated requests, private repos). */
        authenticated: z.boolean(),
        /** Local HEAD SHA of the session directory, when it is a git checkout. */
        headSha: z.string().nullable(),
        /** The repo's merge policy; null when the provider is unknown or unsupported. */
        merge: z
          .object({
            methods: z.array(z.enum(["merge", "squash", "rebase"])),
            default: z.enum(["merge", "squash", "rebase"]),
            deleteBranchByDefault: z.boolean(),
          })
          .nullable(),
      }),
    },
    /** Hydrates references into live entities; everything not hydrated is reported unresolved. */
    hydrate: {
      input: z.object({ directory: z.string(), refs: z.array(Ref).max(64), trace: Trace.optional() }),
      output: z.object({
        entities: z.array(Entity),
        unresolved: z.array(z.object({ number: z.number(), repo: RepoRef, kind: z.string().optional() })),
        /** First provider error (bad token, rate limit, transport). Diagnostic only. */
        error: z.string().optional(),
        unavailable: Unavailable.optional(),
      }),
    },
    /** Recent CI runs of one branch: the standalone cards of the history panel. */
    branchRuns: {
      input: z.object({ directory: z.string(), branch: z.string(), trace: Trace.optional() }),
      output: z.object({ runs: z.array(RunEntity), prs: z.array(PullEntity), unavailable: Unavailable.optional() }),
    },
    /** Build identity of the loaded server part, for the GUI's debug footer. */
    debug: {
      input: z.object({}),
      output: z.object({ server: z.string(), directory: z.string() }),
    },
    /** Read-only provider-neutral call telemetry for quota attribution. */
    telemetry: {
      input: z.object({ summary: z.boolean().optional() }),
      output: TelemetrySnapshot,
    },
    /** Merge a pull request. `expectedHeadSha` guards against stale renders.
     * `confirmedStack` is the exact list of PR numbers below this one the
     * caller confirmed, after being shown the scope, may merge atomically
     * with it. */
    merge: {
      input: z.object({
        directory: z.string(),
        number: z.number(),
        method: z.enum(["merge", "squash", "rebase"]),
        expectedHeadSha: z.string(),
        confirmedStack: z.array(z.number()).optional(),
        attemptId: z.string().optional(),
        resumeOnly: z.boolean().optional(),
        /** Acknowledged gate-policy revision and content the caller confirmed
         * under. A fresh submission is refused unless the committed policy
         * still matches exactly — a pending or failed settings write must
         * never let a merge through under weaker gates than the user saw. */
        policyRev: z.number().optional(),
        waitForAllStatusChecks: z.boolean().optional(),
        requireApproval: z.boolean().optional(),
        requireResolvedThreads: z.boolean().optional(),
        trace: Trace.optional(),
      }),
      output: z.object({
        merged: z.boolean(),
        message: z.string().optional(),
        headChanged: z.boolean().optional(),
        inFlight: z.boolean().optional(),
        alreadyHandled: z.boolean().optional(),
        enqueued: z.boolean().optional(),
        pending: z.boolean().optional(),
        uuid: z.string().optional(),
        attempted: z.boolean().optional(),
        external: z.boolean().optional(),
        method: z.enum(["merge", "squash", "rebase"]).optional(),
        via: z.enum(["manual", "armed"]).optional(),
        attemptId: z.string().optional(),
        stackConsentRequired: z.boolean().optional(),
        outcomeUnknown: z.boolean().optional(),
        attemptGone: z.boolean().optional(),
        /** The server refused a fresh submit because the committed gate
         * policy no longer matches the confirmed revision/content. Local
         * to the policy publisher — never a forge merge failure. */
        policyChanged: z.boolean().optional(),
        unavailable: Unavailable.optional(),
      }),
    },
    /** The open PRs below this one that merging it would include atomically
     * (its provider stack), bottom first; empty when it stands alone. */
    stackScope: {
      input: z.object({ directory: z.string(), number: z.number() }),
      output: z.object({ numbers: z.array(z.number()) }),
    },
    /** Check the exact local tree and head before a worktree can be removed. trackedOnly gives the canonical caller tracked-only cleanliness (branch/head-SHA validation unchanged); the removal caller omits it and keeps the strict all-files check. includeIgnored additionally fails closed on ignored files, for the manual-tree removal caller whose plain `worktree remove` would silently delete them — gating before the session move, with the removal RPC re-checking. */
    checkLocalWorktree: {
      input: z.object({ directory: z.string(), branch: z.string(), expectedHeadSha: z.string(), trackedOnly: z.boolean().optional(), includeIgnored: z.boolean().optional() }),
      output: z.object({ eligible: z.boolean(), message: z.string().optional(), /** Ref-existence evidence independent of the checked-out branch (exit-1 probe); omitted when inconclusive. */
        branchExists: z.boolean().optional() }),
    },
    /** Delete a local PR branch after a clean OpenCode worktree has been removed. force uses an atomic expected-SHA push-lease instead of -d, for a forge-confirmed merge whose squash/rebase tip is not a local ancestor; the lease rejects a concurrently advanced tip and refuses a checked-out branch, and head-SHA identity still applies first. */
    deleteLocalBranch: {
      input: z.object({ directory: z.string(), branch: z.string(), expectedHeadSha: z.string(), force: z.boolean().optional(), skipHooks: z.boolean().optional() }),
      output: z.object({ deleted: z.boolean(), message: z.string().optional() }),
    },
    /** List the topmost untracked and ignored paths still present in a local worktree, with expanded file counts for directory entries. These are the paths a cleanup confirmation names before anything is deleted; tracked changes are never listed here. */
    listLocalLeftovers: {
      input: z.object({ directory: z.string() }),
      output: z.object({ entries: z.array(z.object({ path: z.string(), kind: z.enum(["untracked", "ignored"]), files: z.number(), embeddedRepo: z.boolean().optional(), manifest: z.string().optional() })), message: z.string().optional(), tooMany: z.boolean().optional() }),
    },
    /** Permanently delete confirmed untracked/ignored leftover paths from a local worktree, files and folder trees alike (each path staged into a private folder, identity-revalidated against the original collection, removed only as verified entries). The directory must be the exact root of the worktree linked to `canonicalDirectory`. The server re-verifies per path, immediately before that path's disposal: the exact PR branch at the expected head SHA, tracked cleanliness (tracked changes are never touched), the path's filesystem-plan manifest still equals the confirmed hash, each path is relative without traversal or `.git`, resolves inside the worktree without crossing a symlink segment, contains no tracked files and no embedded/bare repository, and is currently untracked or ignored, with no filesystem-mount crossing. Only ever dispatched after the user explicitly confirms Delete in the cleanup dialog — never unattended. Partial outcomes report deleted/remaining paths explicitly (for an incomplete folder tree, `deletedPaths` carries its first removed paths as a bounded sample and the message carries the `(+N more)` count), and optional fields are omitted (never present-but-undefined) so the reply always encodes as JSON. */
    deleteLocalLeftovers: {
      input: z.object({ directory: z.string(), canonicalDirectory: z.string(), branch: z.string(), expectedHeadSha: z.string(), entries: z.array(z.object({ path: z.string(), manifest: z.string() })).max(32768) }),
      output: z.object({ deleted: z.boolean(), remaining: z.string().optional(), deletedPaths: z.array(z.string()).optional(), message: z.string().optional() }),
    },
    /** Resolve directories to their physical paths (symlinks resolved server-side, dangling-symlink targets followed with a bounded hop count). A missing leaf resolves through its nearest existing ancestor so deleted subdirectories still classify; null for symlink loops, paths requiring lexical `..` guessing (filesystem order matters), or where no ancestor resolves. Occupancy and registration comparisons run on physical paths so an aliased session location cannot hide inside — or outside — the gated root. Unresolved entries fail closed in the caller, never silently equal or absent. */
    resolvePaths: {
      input: z.object({ directories: z.array(z.string()).max(8192) }),
      output: z.object({ paths: z.array(z.string().nullable()) }),
    },
    /** Resolve a directory's exact git worktree root, and — when a canonical directory is given — whether the tree is linked to that checkout: shared git-common-dir, listed by `git worktree list`, and not the canonical checkout's own root under any spelling. Paths are compared byte-exact (only the LF terminator is stripped; `-z` porcelain is never trimmed or quoted), so a root is verified before occupancy/registration gates run against it and before any session move. `linked` is false when no canonical directory was given. For linked trees, `identityVerified` additionally binds the tree's `.git` pointer and the admin entry's backlink to each other (resolved relative to their containing files, covering `--relative-paths` worktrees), so callers can fail before side effects. `unavailable` marks failed git/metadata reads: neither `linked: false` nor `identityVerified: false` is then a proven mismatch. */
    localWorktreeInfo: {
      input: z.object({ directory: z.string(), canonicalDirectory: z.string().optional() }),
      output: z.object({ root: z.string().nullable(), linked: z.boolean(), identityVerified: z.boolean().optional(), unavailable: z.boolean().optional(), mainWorktree: z.boolean().optional(), /** Removal-completion evidence when the root is proven missing: still registered in git worktree list / a holding folder remains. */
        registered: z.boolean().optional(), holding: z.boolean().optional() }),
    },
    /** Remove a linked git worktree after its session moved out, permanently purging the tree. The server re-verifies: the directory is the exact worktree root (removal never widens to a root the caller did not gate), shared git-common-dir with the canonical checkout whose own root is neither this tree nor nested inside it, listed worktree membership, the expected branch at the expected head SHA, and strict cleanliness including ignored files. It then renames the tree into an owner-only holding folder as a transactional snapshot, re-verifies cleanliness inside the held tree (late arrivals roll back), unregisters the worktree by moving only its admin entry, and purges the held copy identity-bound and bottom-up. `holding` is returned only when a rollback or the purge itself fails and files remain held. */
    removeLocalWorktree: {
      input: z.object({ directory: z.string(), canonicalDirectory: z.string(), branch: z.string(), expectedHeadSha: z.string() }),
      output: z.object({ removed: z.boolean(), holding: z.string().optional(), message: z.string().optional() }),
    },
    /** Switch a clean canonical checkout to its base branch after a merge. `noOverwriteIgnored` aborts instead of clobbering colliding ignored files; manual callers omit it. `unconfirmed` marks a dispatched switch whose landing could not be verified — the checkout may already be on the base branch. */
    checkoutBase: {
      input: z.object({ directory: z.string(), baseBranch: z.string(), noOverwriteIgnored: z.boolean().optional(), expectedBranch: z.string().optional(), expectedHeadSha: z.string().optional() }),
      output: z.object({ switched: z.boolean(), previous: z.string().optional(), message: z.string().optional(), unconfirmed: z.boolean().optional() }),
    },
    /** Tracked-only cleanliness of a canonical checkout for the worktree-flow gate. Untracked files never count; failure is fail-closed (clean false). */
    checkClean: {
      input: z.object({ directory: z.string() }),
      output: z.object({ clean: z.boolean(), branch: z.string().nullable().optional(), message: z.string().optional() }),
    },
    /** Fast-forward a clean local base checkout to its forge's base branch. When `worktreeDirectory` is given, the server first verifies it shares the base checkout's git-common-dir, so a same-remote clone's canonical is never updated for another clone's tree. `noOverwriteIgnored` aborts the merge instead of clobbering colliding ignored files; manual callers omit it. */
    fastForwardBase: {
      input: z.object({ directory: z.string(), repo: RepoRef, baseBranch: z.string(), worktreeDirectory: z.string().optional(), noOverwriteIgnored: z.boolean().optional() }),
      output: z.object({
        fastForwarded: z.boolean(),
        /** Typed outcome so callers never parse toast text: the base moved,
         * was already current, was refused on evidence, hit a transient
         * failure worth retrying at the verified base, or is unconfirmed. */
        outcome: z.enum(["fast-forwarded", "already-current", "retryable", "refused", "unknown"]),
        message: z.string().optional(),
      }),
    },
    /** One-shot decision-model judge over enriched candidates. Heuristic survivors
     * in, per-ref keep/drop verdicts out. Failures fall back to keep-all. */
    judge: {
      input: z.object({
        directory: z.string(),
        // Model.Ref: any OpenCode provider that serves decision models
        // (openai ChatGPT sub, openrouter, opencode Console/Go, google).
        // Auth is the user's connected account — the plugin holds no keys.
        providerID: z.string().min(1),
        model: z.string().optional(),
        candidates: z.array(
          z.object({
            number: z.number().int().positive(),
            kind: z.enum(["issue", "pr", "run"]).optional(),
            repo: RepoRef.optional(),
            tier: z.enum(["user", "command", "prose", "output"]),
            snippet: z.string(),
            command: z.string().optional(),
            title: z.string().optional(),
            state: z.string().optional(),
          }),
        ).max(64),
      }),
      output: z.object({
        verdicts: z.array(
          z.object({
            key: z.string(),
            keep: z.boolean(),
            reason: z.string().optional(),
            confidence: z.number().optional(),
          }),
        ),
      }),
    },
    /** Validates a candidate model ID against a decision backend's live list.
     * Empty resolves to the provider default. Statuses inform the settings
     * footer only: saving and judging never block on validation, and judging
     * fails open to heuristic keep-all. */
    resolveModel: {
      input: z.object({
        // Model.Ref provider; see judge above.
        providerID: z.string().min(1),
        model: z.string().optional(),
      }),
      output: z.object({
        status: z.enum(["default", "live", "known", "unverified", "invalid"]),
        /** The ID to send: trimmed input, catalog build, or provider default. */
        canonical: z.string().optional(),
        /** Live context length, when the backend reports one. */
        contextLength: z.number().optional(),
        /** Human-readable note for the settings footer. */
        message: z.string().optional(),
      }),
    },
    /** Arms (enable) or disarms auto-merge: merge when checks pass and required reviews approve. */
    autoMerge: {
      input: z.object({
        directory: z.string(),
        number: z.number(),
        enable: z.boolean(),
        method: z.enum(["merge", "squash", "rebase"]),
      }),
      output: z.object({ armed: z.boolean(), message: z.string().optional(), unavailable: Unavailable.optional() }),
    },
    /** Server-authoritative arm consent. The GUI store is only a projection. */
    arm: {
      input: z.object({
        directory: z.string(),
        repo: RepoRef,
        number: z.number(),
        method: z.enum(["merge", "squash", "rebase"]),
        policyRev: z.number(),
      }),
      output: z.object({
        armed: z.boolean(),
        armID: z.string().optional(),
        policyRev: z.number().optional(),
        policy: z.object({
          waitForAllStatusChecks: z.boolean(),
          requireApproval: z.boolean(),
          requireResolvedThreads: z.boolean(),
          mergeMethod: z.enum(["merge", "squash", "rebase"]),
        }).optional(),
        message: z.string().optional(),
      }),
    },
    disarm: {
      input: z.object({ directory: z.string(), repo: RepoRef, number: z.number(), armID: z.string() }),
      output: z.object({ status: z.enum(["removed", "already-landed", "submitted", "not-found"]) }),
    },
    arms: {
      input: z.object({}),
      output: z.object({
        entries: z.array(z.object({
          repo: RepoRef,
          number: z.number(),
          method: z.enum(["merge", "squash", "rebase"]),
          armID: z.string(),
        })),
        /** Arms whose own completed merge landed (excluding queue admission), latest per
         * PR, retention-bounded server-side: the durable evidence of which
         * arm landed the merge after the arm itself was cleared. */
        landed: z.array(z.object({
          repo: RepoRef,
          number: z.number(),
          armID: z.string(),
          at: z.number(),
        })),
        /** True when the arm/landed storage could not be read: entries and
         * landed are empty placeholders, NOT proof that no arm exists.
         * Callers must treat the whole read as unavailable (no projection
         * sync, no grant reconciliation, no resume) rather than as an
         * authoritative empty list. */
        unavailable: z.boolean().optional(),
      }),
    },
    gatePolicy: {
      input: z.object({}),
      output: z.object({
        waitForAllStatusChecks: z.boolean(),
        requireApproval: z.boolean(),
        requireResolvedThreads: z.boolean(),
        mergeMethod: z.enum(["merge", "squash", "rebase"]),
        rev: z.number(),
      }),
    },
    setArmPolicy: {
      input: z.object({
        waitForAllStatusChecks: z.boolean(),
        requireApproval: z.boolean(),
        requireResolvedThreads: z.boolean(),
        mergeMethod: z.enum(["merge", "squash", "rebase"]),
        /** The revision this window last acknowledged; a stale write is rejected. */
        expectedRev: z.number(),
      }),
      output: z.object({ stored: z.boolean(), rev: z.number(), conflict: z.boolean(), error: z.boolean().optional() }),
    },
  },
  events: {},
})
export type MuninnRpc = typeof Muninn

/** The handler map `ctx.rpc.register(Muninn, …)` expects, derived from the
 * method schemas above so the server boundary can wrap handlers (reply
 * hygiene) without losing their per-method input/output typing. */
export type MuninnHandlers = {
  readonly [K in keyof (typeof Muninn)["methods"]]: (
    input: Rpc.Output<(typeof Muninn)["methods"][K]["input"]>,
  ) => Promise<Rpc.HandlerOutput<(typeof Muninn)["methods"][K]["output"]>>
}
