var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// src/gui-psy/window.ts
var exports_window = {};
__export(exports_window, {
  default: () => window_default,
  setup: () => setup
});


// src/local-cleanup.ts
var cleanupSessionMatches = (origin, current) => origin === current;
var containsPath = (parent, child) => {
  const normalized = parent.replace(/[\\/]+$/, "");
  const prefix = normalized ? `${normalized}/` : "/";
  return child === normalized || child.startsWith(prefix) || normalized !== "" && child.startsWith(`${normalized}\\`);
};
var worktreeOccupancyDecision = (sessions, originSessionID, directory, originMoved) => {
  const occupants = sessions.filter((session) => {
    if (!containsPath(directory, session.directory))
      return false;
    const archivedIdle = session.id !== originSessionID && session.time?.archived !== undefined && session.time.idle !== undefined && (session.time.busy === undefined || session.time.busy <= session.time.idle);
    if (archivedIdle)
      return false;
    const finishedChild = session.id !== originSessionID && session.parentID !== undefined && session.outcome !== undefined && session.time?.busy !== undefined && session.time.idle !== undefined && session.time.busy <= session.time.idle;
    return !finishedChild;
  });
  const otherSessionIDs = occupants.filter((session) => session.id !== originSessionID).map((session) => session.id).sort();
  if (originMoved) {
    if (occupants.every((session) => session.id === originSessionID))
      return { safe: true };
    return { safe: false, message: "another session still uses the old worktree; left it intact", otherSessionIDs };
  }
  if (occupants.length === 1 && occupants[0].id === originSessionID && occupants[0].time?.archived === undefined)
    return { safe: true };
  if (otherSessionIDs.length)
    return { safe: false, message: "another session uses the worktree; left it intact", otherSessionIDs };
  return { safe: false, message: "origin session is not confirmed as the sole worktree user; left it intact" };
};
var AUTO_CLEANUP_RETRY_MS = 5 * 60000;
var autoCleanupRetryDue = (retryAt, now) => retryAt === undefined || retryAt <= now;
var latestCleanupOutcome = (entries, repo, number) => {
  let latest;
  for (const entry of entries) {
    if (entry.number !== number)
      continue;
    if (entry.kind !== "branch-deleted" && entry.kind !== "branch-delete-failed" && entry.kind !== "cleanup-failed")
      continue;
    if (entry.repo.host !== repo.host || entry.repo.owner !== repo.owner || entry.repo.repo !== repo.repo)
      continue;
    if (!latest || entry.at > latest.at)
      latest = entry;
  }
  return latest;
};
var PENDING_RESUME_WINDOW_MS = 24 * 60 * 60000;
var shouldResumePendingCleanup = (args) => args.pullMerged && args.liveMatch && args.serverArmPresent === false && (args.landedPresent || args.priorArmed && args.cacheStamp !== undefined && args.cacheStamp >= args.now - PENDING_RESUME_WINDOW_MS);
var pendingCleanupFields = (existing, write) => {
  if (!existing)
    return { armID: write.armID };
  if (write.insertOnly)
    return { armID: existing.armID };
  if (write.armID !== undefined)
    return { armID: write.armID };
  return { armID: existing.armID };
};
var cleanupOutcomeRecorded = (entries, repo, number, kind, detail) => {
  const latest = latestCleanupOutcome(entries, repo, number);
  return latest?.kind === kind && latest?.detail === detail;
};
var MAX_AUTO_RESUME_WAITS = 20;
var shouldAutoResumeMerge = (checks) => checks.sessionCurrent && checks.waitsUsed < MAX_AUTO_RESUME_WAITS;
var baseCheckoutDecision = (checks) => {
  if (!checks.differentTree)
    return { move: false, message: "worktree is the canonical checkout; left it intact" };
  if (checks.onBaseBranch === undefined)
    return { move: false, retryable: true, message: "canonical checkout branch could not be verified; worktree left intact" };
  if (!checks.onBaseBranch)
    return { move: false, message: "canonical checkout is not on the PR base branch; worktree left intact" };
  if (!checks.clean)
    return { move: false, message: checks.cleanMessage ?? "canonical checkout has changes; worktree left intact" };
  return { move: true };
};
var cleanFromCheck = (check) => check?.clean === true;
var shouldFastForwardBase = (enabled, merged) => enabled && merged;
var isSameRepo = (a, b) => a.host.toLowerCase() === b.host.toLowerCase() && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
var fastForwardOutcomeOf = (reply) => {
  if (reply.outcome !== undefined)
    return reply.outcome;
  if (reply.fastForwarded)
    return "fast-forwarded";
  return reply.message === "local base is already up to date" ? "already-current" : "unknown";
};
var safeFastForward = (operation) => operation.then((result) => ({ fastForwarded: result.fastForwarded, outcome: fastForwardOutcomeOf(result), ...result.message !== undefined ? { message: result.message } : {} })).catch((error) => ({
  fastForwarded: false,
  outcome: "unknown",
  transport: true,
  message: `local fast-forward failed: ${error instanceof Error ? error.message : String(error)}`
}));
var locateCleanupProject = (projects, directory, sessionCanonical, gitKind) => {
  if (gitKind === "main") {
    const canonicalOwner = projects.find((project) => project.canonical === directory);
    return canonicalOwner ? { id: canonicalOwner.id, canonical: canonicalOwner.canonical, registered: false } : undefined;
  }
  if (gitKind === "unavailable")
    return { unknownRegistration: true };
  const registered = projects.find((project) => project.canonical !== directory && project.trees?.includes(directory));
  if (registered)
    return { id: registered.id, canonical: registered.canonical, registered: true };
  const canonicalOwner = projects.find((project) => project.canonical === directory);
  if (canonicalOwner)
    return { id: canonicalOwner.id, canonical: canonicalOwner.canonical, registered: false };
  if (projects.some((project) => project.trees === undefined))
    return { unknownRegistration: true };
  const own = sessionCanonical ? projects.find((project) => project.canonical === sessionCanonical) : undefined;
  return own ? { id: own.id, canonical: own.canonical, registered: false } : undefined;
};
var cleanupDecision = (checks) => {
  if (!checks.enabled)
    return { remove: false, message: "local cleanup is disabled" };
  if (!checks.merged)
    return { remove: false, message: "PR was not merged; local worktree left intact" };
  if (!checks.sameRepo)
    return { remove: false, message: "PR belongs to another repository; local worktree left intact" };
  if (!checks.managedWorktree)
    return { remove: false, message: "session is not in a registered OpenCode worktree; left it intact" };
  if (!checks.branchMatches)
    return { remove: false, message: "local worktree is not on the PR branch; left it intact" };
  if (!checks.headMatches)
    return { remove: false, message: "local branch differs from the merged PR head; left it intact" };
  if (!checks.clean)
    return { remove: false, message: "local worktree has changes; left it intact" };
  return { remove: true };
};
var cleanupActionAvailable = (args) => {
  if (args.pull.state !== "merged")
    return { available: false, reason: "only merged pull requests can be cleaned up" };
  if (args.inFlight)
    return { available: false, reason: "cleanup already in progress" };
  const sessionRepo = args.session?.repo;
  if (!sessionRepo || !isSameRepo(sessionRepo, args.pull.repo))
    return { available: false, reason: "pull request belongs to another repository" };
  const branchMatches = args.session?.branch !== undefined && args.session.branch !== "" && args.session.branch === args.pull.headBranch;
  const headMatches = args.session?.headSha !== undefined && args.session.headSha !== null && args.session.headSha === args.pull.headSha;
  if (!branchMatches || !headMatches)
    return { available: false, reason: "checkout is not on the pull request branch at the merged head" };
  return { available: true };
};
var cleanupActionFresh = (args) => {
  if (args.current.sessionID !== args.confirmed.sessionID)
    return { fresh: false, message: "active session changed; local checkout left intact" };
  if (args.current.directory !== args.confirmed.directory)
    return { fresh: false, message: "session moved directories; local checkout left intact" };
  if (args.current.physical !== args.confirmed.physical)
    return { fresh: false, message: "local checkout identity changed; left it intact" };
  if (!args.current.repo || !isSameRepo(args.current.repo, args.confirmed.repo))
    return { fresh: false, message: "session repository changed; local checkout left intact" };
  return { fresh: true };
};
var MAX_CONFIRMABLE_LEFTOVER_PATHS = 50;
var leftoverEntriesEqual = (a, b) => {
  if (a.length !== b.length)
    return false;
  const byPath = new Map(a.map((entry) => [entry.path, entry]));
  return b.every((entry) => {
    const other = byPath.get(entry.path);
    return other?.kind === entry.kind && other.files === entry.files && (other.embeddedRepo ?? false) === (entry.embeddedRepo ?? false) && (other.manifest ?? "") === (entry.manifest ?? "");
  });
};
var formatLeftoverEntries = (entries, limit = 12) => {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const shown = sorted.slice(0, Math.max(0, limit)).map((entry) => `${entry.path} (${entry.kind}${entry.files > 1 ? `, ${entry.files} files` : ""}${entry.embeddedRepo ? ", embedded repository" : ""})`);
  const remaining = sorted.length - shown.length;
  return remaining > 0 ? [...shown, `and ${remaining} more path${remaining === 1 ? "" : "s"}`].join("; ") : shown.join("; ");
};
var leftoverCleanupOccupancyDecision = (sessions, originSessionID, directory, originMoved) => {
  const finishedChild = (session) => session.id !== originSessionID && session.parentID !== undefined && session.outcome !== undefined && session.time?.busy !== undefined && session.time.idle !== undefined && session.time.busy <= session.time.idle;
  const idle = (session) => session.time?.idle !== undefined && (session.time.busy === undefined || session.time.busy <= session.time.idle);
  const archivedIdle = (session) => session.id !== originSessionID && session.time?.archived !== undefined && idle(session);
  const occupants = sessions.filter((session) => containsPath(directory, session.directory) && !archivedIdle(session) && !finishedChild(session) && !(originMoved && session.id === originSessionID));
  const otherSessionIDs = occupants.filter((session) => session.id !== originSessionID).map((session) => session.id).sort();
  const otherSessions = otherSessionIDs.length > 0;
  if (occupants.some((session) => !idle(session)))
    return { safe: false, message: "another session is active in the worktree; left it intact", otherSessions, otherSessionIDs };
  if (!originMoved && !occupants.some((session) => session.id === originSessionID && session.time?.archived === undefined))
    return { safe: false, message: "origin session is not confirmed in the worktree; left it intact", otherSessions, otherSessionIDs };
  return { safe: true, otherSessions, otherSessionIDs };
};
var originSessionInTree = (sessions, originSessionID, directory) => sessions.some((session) => session.id === originSessionID && containsPath(directory, session.directory));
var cleanupResultMessage = (treeRemoved, branchDeleted, detail, sessionMoved = false) => {
  const moved = sessionMoved ? "session switched to the base checkout; " : "";
  if (treeRemoved && branchDeleted)
    return `${moved}local tree and branch deleted`;
  if (treeRemoved)
    return `${moved}worktree removed; local branch kept${detail ? `: ${detail}` : ""}`;
  if (sessionMoved)
    return `${moved}old worktree left intact${detail ? `: ${detail}` : ""}`;
  return detail ?? "local cleanup was skipped; tree and branch left intact";
};
var treeRemovedBranchUnconfirmedMessage = (detail, sessionMoved = false) => `${sessionMoved ? "session switched to the base checkout; " : ""}worktree removed: ${detail}`;
var disarmOutcomeDecision = (args) => {
  const { armID, number } = args;
  if (args.transportError || args.status === undefined)
    return {
      keepLandedGrant: false,
      dropSessionGrant: false,
      toast: {
        title: `PR #${number} could not be disarmed`,
        description: "Could not confirm cancellation — arm status unverified. The arm projection was kept.",
        variant: "error"
      }
    };
  if (args.status === "removed")
    return {
      clearArmID: armID,
      keepLandedGrant: false,
      dropSessionGrant: true,
      toast: { title: `PR #${number} disarmed`, description: "Muninn will no longer merge this pull request automatically.", variant: "default" }
    };
  if (args.status === "already-landed")
    return {
      clearArmID: armID,
      keepLandedGrant: true,
      dropSessionGrant: false,
      toast: { title: `PR #${number} already merged`, description: "The merge already landed, so there was nothing to cancel. The local cleanup grant is kept.", variant: "default" }
    };
  if (args.status === "submitted")
    return {
      keepLandedGrant: false,
      dropSessionGrant: false,
      toast: { title: `PR #${number} merge already submitted`, description: "This pull request's merge was already submitted and cannot be cancelled.", variant: "default" }
    };
  return {
    clearArmID: armID,
    keepLandedGrant: false,
    dropSessionGrant: false,
    toast: { title: `PR #${number} not armed`, description: "No active arm was found on the server; the stale local projection was cleared.", variant: "default" }
  };
};
var pullStateKey = (repo, number) => `${repo.host}/${repo.owner}/${repo.repo}#${number}`;
var deriveArmedState = (args) => {
  if (args.unavailable)
    return [...args.current];
  const landedKeys = new Set(args.landedArms.map((entry) => `${pullStateKey(entry.repo, entry.number)}@${entry.armID}`));
  return args.serverArms.filter((entry) => !(args.pullStates.get(pullStateKey(entry.repo, entry.number)) === "merged" && entry.armID !== undefined && landedKeys.has(`${pullStateKey(entry.repo, entry.number)}@${entry.armID}`))).map((entry) => ({ ...entry }));
};
var leftoverManifestKey = (entries) => entries.map((entry) => `${entry.path}@${entry.manifest ?? ""}`).join(",");
var DESTRUCTIVE_STEPS = new Set(["delete-leftovers", "move-session", "switch-base", "fast-forward-base", "remove-worktree", "delete-branch"]);
var nextCleanupAction = (state, facts) => {
  const settle = { kind: "settle" };
  if (state.outcome === "unconfirmed" || state.outcome === "failed" || state.outcome === "declined")
    return settle;
  if (state.declined === true)
    return settle;
  if (state.dispatchedStep !== undefined && facts.reconciled === undefined)
    return settle;
  if (facts.blocker !== undefined)
    return settle;
  if (state.trigger === "observed-merge" && facts.consentLive === false)
    return settle;
  if (state.trigger === "observed-merge" && facts.declined === true)
    return settle;
  if (!state.deleteBranch && !state.fastForward)
    return settle;
  const manifestKey = facts.manifestKey ?? (facts.leftovers !== undefined ? leftoverManifestKey(facts.leftovers) : undefined);
  const otherIDs = facts.otherSessionIDs ?? [];
  const covered = otherIDs.every((id) => (state.consentedOccupants ?? []).includes(id));
  const branchOk = facts.branchMatches === true && facts.headMatches === true;
  const cleanOk = state.trigger === "manual-merge" ? facts.cleanTracked === true : facts.cleanStrict === true;
  const identityOk = facts.identityVerified === true && facts.sessionCurrent === true;
  const preMoveGatesOk = identityOk && branchOk && facts.cleanTracked === true && facts.baseReady === true;
  const promptKindOf = () => facts.promptKind ?? state.promptKind ?? ((facts.leftovers?.length ?? 0) > 0 ? "leftovers" : state.confirmationRequired && !state.confirmationAccepted ? "confirmation" : "occupancy");
  const removalDecision = () => {
    if (state.checkout !== "linked" || !state.moved || state.removed === true)
      return settle;
    if (facts.sessionInOldTree === true || facts.sessionAtBase !== true)
      return settle;
    if (facts.leftoversListed === true && (facts.leftovers?.length ?? 0) > 0)
      return { kind: "prompt-user" };
    if (facts.occupancyVerified !== true || facts.otherBusy === true || !covered)
      return settle;
    if (!branchOk || facts.cleanStrict !== true)
      return settle;
    return { kind: "remove-worktree" };
  };
  const deleteBranchDecision = () => {
    if (!state.deleteBranch)
      return settle;
    if (!state.moved)
      return settle;
    if (state.checkout === "linked" && state.removed !== true)
      return settle;
    if (facts.originGone === true)
      return facts.baseDirectory ? { kind: "delete-branch" } : settle;
    if (facts.occupancyVerified !== true)
      return settle;
    return { kind: "delete-branch" };
  };
  if (state.moved && state.checkout === "linked" && !state.removed) {
    if (facts.sessionInOldTree === true || facts.sessionAtBase !== true)
      return settle;
    if (facts.leftoversListed === true && state.step !== "list-leftovers" && state.step !== "prompt-user" && state.step !== "delete-leftovers") {
      if (facts.leftoversError !== undefined || facts.leftoversTooMany === true || (facts.leftovers ?? []).some((entry) => entry.embeddedRepo))
        return settle;
      const late = facts.leftovers ?? [];
      if (late.length > 0) {
        if (state.promptBusySuppressedFor !== undefined && state.promptBusySuppressedFor === manifestKey && facts.originKnownBusy === true)
          return settle;
        return { kind: "prompt-user" };
      }
    }
  }
  switch (state.step) {
    case "list-leftovers": {
      if (!state.deleteBranch)
        return { kind: "fast-forward-base" };
      if (state.checkout === "canonical") {
        if (state.confirmationRequired && !state.confirmationAccepted)
          return { kind: "prompt-user" };
        if (!identityOk || !branchOk || !cleanOk)
          return settle;
        if (facts.occupancyVerified !== true)
          return settle;
        if ((facts.otherSessionIDs?.length ?? 0) > 0 || facts.otherBusy === true)
          return settle;
        if (state.trigger === "observed-merge" && facts.originIdle !== true)
          return settle;
        return { kind: "switch-base" };
      }
      if (facts.leftoversListed !== true)
        return { kind: "list-leftovers" };
      if (facts.leftoversError !== undefined || facts.leftoversTooMany === true || (facts.leftovers ?? []).some((entry) => entry.embeddedRepo))
        return settle;
      if (!preMoveGatesOk || facts.linkageVerified !== true)
        return settle;
      const leftovers = facts.leftovers ?? [];
      if (leftovers.length > 0) {
        if (state.promptBusySuppressedFor !== undefined && state.promptBusySuppressedFor === manifestKey && facts.originKnownBusy === true)
          return settle;
        return { kind: state.consentedManifestKey !== undefined && state.consentedManifestKey === manifestKey ? "delete-leftovers" : "prompt-user" };
      }
      if (state.confirmationRequired && !state.confirmationAccepted)
        return { kind: "prompt-user" };
      if (facts.otherBusy === true)
        return settle;
      if (otherIDs.length > 0 && !covered)
        return { kind: "prompt-user" };
      const manualListedClean = state.trigger === "manual-merge" && facts.cleanTracked === true && (facts.leftovers?.length ?? 0) === 0;
      if (facts.cleanStrict !== true && !manualListedClean)
        return settle;
      if (facts.occupancyVerified !== true)
        return settle;
      if (state.trigger === "observed-merge" && facts.originIdle !== true)
        return settle;
      if (state.moved === true)
        return state.ffOutcome === undefined && state.fastForward ? { kind: "fast-forward-base" } : removalDecision();
      return { kind: "move-session" };
    }
    case "prompt-user": {
      if (facts.promptOutcome === "declined" || facts.promptOutcome === "busy-timeout" || facts.promptOutcome === "aborted")
        return settle;
      if (facts.promptOutcome !== "accepted")
        return { kind: "prompt-user" };
      const kind = promptKindOf();
      if (kind === "leftovers") {
        if (state.checkout === "canonical")
          return settle;
        if (facts.originIdle === false)
          return settle;
        return { kind: "delete-leftovers" };
      }
      if (kind === "occupancy") {
        if (facts.otherBusy === true)
          return settle;
        return { kind: state.checkout === "linked" ? "move-session" : "switch-base" };
      }
      if ((facts.leftovers?.length ?? 0) > 0 && state.checkout === "linked")
        return { kind: "prompt-user" };
      if (!identityOk || !branchOk)
        return settle;
      return { kind: state.checkout === "linked" ? "move-session" : "switch-base" };
    }
    case "delete-leftovers": {
      if (state.checkout === "canonical")
        return settle;
      if (facts.leftoversListed === true && manifestKey !== undefined && state.consentedManifestKey !== manifestKey)
        return { kind: "list-leftovers" };
      if (facts.occupancyVerified !== true || facts.originIdle !== true || facts.otherBusy === true)
        return settle;
      if (!covered)
        return { kind: "prompt-user", promptKind: "occupancy" };
      if (!preMoveGatesOk || facts.linkageVerified !== true)
        return settle;
      return { kind: "delete-leftovers" };
    }
    case "move-session": {
      if (state.checkout !== "linked")
        return settle;
      const manualListedClean = state.trigger === "manual-merge" && facts.cleanTracked === true && facts.leftoversListed === true && (facts.leftovers?.length ?? 0) === 0;
      if (!preMoveGatesOk || facts.linkageVerified !== true || facts.cleanStrict !== true && !manualListedClean)
        return settle;
      if (facts.occupancyVerified !== true || facts.otherBusy === true || !covered)
        return settle;
      if (state.trigger === "observed-merge" && facts.originIdle !== true)
        return settle;
      return { kind: "move-session" };
    }
    case "switch-base": {
      if (state.checkout !== "canonical")
        return settle;
      if (!identityOk || !branchOk || !cleanOk)
        return settle;
      if (facts.occupancyVerified !== true)
        return settle;
      if ((facts.otherSessionIDs?.length ?? 0) > 0 || facts.otherBusy === true)
        return settle;
      if (state.trigger === "observed-merge" && facts.originIdle !== true)
        return settle;
      return { kind: "switch-base" };
    }
    case "fast-forward-base": {
      if (!state.fastForward)
        return state.checkout === "linked" ? removalDecision() : deleteBranchDecision();
      if (state.moved && state.checkout === "linked" && facts.sessionInOldTree === true)
        return settle;
      if (facts.occupancyVerified !== true && facts.originGone !== true)
        return settle;
      return { kind: "fast-forward-base" };
    }
    case "remove-worktree":
      return removalDecision();
    case "delete-branch":
      return deleteBranchDecision();
    case "settle":
      return settle;
  }
};
var advanceCleanupAttempt = (state, action, result) => {
  const cleared = { ...state, dispatchedStep: undefined };
  if (result.transport === true && DESTRUCTIVE_STEPS.has(action.kind))
    return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message ?? state.failureMessage };
  switch (action.kind) {
    case "list-leftovers":
      return { ...cleared, step: "list-leftovers" };
    case "prompt-user": {
      const kind = result.promptKind ?? state.promptKind;
      if (result.promptOutcome === "accepted") {
        if (kind === "leftovers")
          return {
            ...cleared,
            promptKind: "leftovers",
            step: "delete-leftovers",
            consentedManifestKey: result.manifestKey,
            consentedOccupants: result.otherSessionIDs ?? state.consentedOccupants,
            promptBusySuppressedFor: undefined,
            failureMessage: undefined
          };
        if (kind === "occupancy")
          return {
            ...cleared,
            promptKind: "occupancy",
            consentedOccupants: result.otherSessionIDs ?? state.consentedOccupants,
            step: state.consentedManifestKey !== undefined && state.checkout === "linked" ? "delete-leftovers" : state.moved === true ? state.checkout === "linked" ? "remove-worktree" : "delete-branch" : state.checkout === "linked" ? "move-session" : "switch-base",
            failureMessage: undefined
          };
        return { ...cleared, promptKind: "confirmation", confirmationRequired: false, confirmationAccepted: true, step: state.checkout === "linked" ? "move-session" : "switch-base", failureMessage: undefined };
      }
      if (result.promptOutcome === "declined") {
        const durable = result.sessionStillCurrent !== false && (state.trigger !== "observed-merge" || kind === "confirmation");
        return { ...cleared, promptKind: kind, declined: true, durableDecline: durable, step: "settle", failureMessage: result.message };
      }
      if (result.promptOutcome === "busy-timeout")
        return { ...cleared, promptKind: kind, promptBusySuppressedFor: result.manifestKey ?? state.promptBusySuppressedFor, step: "list-leftovers", failureMessage: undefined };
      return { ...cleared, promptKind: kind, step: "settle", failureMessage: result.message };
    }
    case "delete-leftovers": {
      if (result.relist === true)
        return { ...cleared, step: "list-leftovers", consentedManifestKey: undefined, failureMessage: undefined };
      const mutated = (result.deletedPaths?.length ?? 0) > 0 || result.mutationUnknown === true || result.leftoverRemaining !== undefined;
      const base = {
        ...cleared,
        leftoversDeletedPaths: [...state.leftoversDeletedPaths ?? [], ...result.deletedPaths ?? []],
        ...result.leftoverRemaining !== undefined ? { leftoverRemaining: result.leftoverRemaining } : {},
        ...state.leftoversChanged === true || mutated ? { leftoversChanged: true } : {}
      };
      if (result.ok === true) {
        const nextStep = !state.moved ? "move-session" : state.ffOutcome === undefined ? "fast-forward-base" : "remove-worktree";
        return { ...base, step: nextStep, failureMessage: undefined };
      }
      return { ...base, step: "settle", failureMessage: result.message, ...mutated ? { terminal: true } : {} };
    }
    case "move-session":
      if (result.ok === true)
        return { ...cleared, moved: true, step: "fast-forward-base", failureMessage: undefined };
      if (result.dispatched === true)
        return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message };
      return { ...cleared, step: "settle", terminal: true, failureMessage: result.message };
    case "switch-base":
      if (result.ok === true)
        return { ...cleared, moved: true, step: "fast-forward-base", failureMessage: undefined };
      if (result.unconfirmed === true)
        return { ...state, step: "settle", outcome: "unconfirmed", failureMessage: result.message };
      return { ...cleared, step: "settle", ...result.terminal === true ? { terminal: true } : {}, failureMessage: result.message };
    case "fast-forward-base": {
      if (result.ffOutcome === "unknown") {
        const unknownBase = { ...cleared, ffAttempted: true, ffOutcome: "unknown", failureMessage: result.message };
        if (state.ffOnly === true || !state.deleteBranch)
          return { ...unknownBase, step: "settle" };
        return { ...unknownBase, step: state.checkout === "linked" ? "remove-worktree" : "delete-branch" };
      }
      const base = {
        ...cleared,
        ffAttempted: true,
        ...result.ffOutcome !== undefined ? { ffOutcome: result.ffOutcome } : {},
        failureMessage: undefined
      };
      if (state.ffOnly === true)
        return result.ffOutcome === "retryable" ? { ...base, step: "settle" } : { ...base, step: "settle" };
      if (!state.fastForward)
        return base;
      return {
        ...base,
        step: !state.deleteBranch ? "settle" : state.checkout === "linked" ? "remove-worktree" : "delete-branch"
      };
    }
    case "remove-worktree": {
      const base = { ...cleared, ...result.holding !== undefined ? { removalHolding: result.holding } : {} };
      return result.ok === true ? { ...base, removed: true, step: "delete-branch", failureMessage: undefined } : { ...base, step: "settle", failureMessage: result.message };
    }
    case "delete-branch": {
      const base = { ...cleared, branchDeleteAttempted: true };
      if (result.ok !== true)
        return { ...base, step: "settle", failureMessage: result.message };
      return { ...base, branchDeleted: true, step: "settle", failureMessage: undefined };
    }
    case "settle":
      return cleared;
  }
};
var reconcileCleanupAttempt = (state, reconciled) => {
  const dispatched = state.dispatchedStep;
  if (dispatched === undefined)
    return state;
  const base = { ...state, dispatchedStep: undefined, outcome: undefined };
  if (reconciled === "unknown")
    return { ...state, step: "settle", outcome: "unconfirmed" };
  if (reconciled === "not-applied")
    return { ...base, step: dispatched };
  switch (dispatched) {
    case "delete-leftovers":
      return { ...base, leftoversChanged: true, step: "move-session" };
    case "move-session":
    case "switch-base":
      return { ...base, moved: true, step: "fast-forward-base" };
    case "fast-forward-base":
      return { ...base, ffAttempted: true, ffOutcome: "fast-forwarded", step: !state.deleteBranch ? "settle" : state.checkout === "linked" ? "remove-worktree" : "delete-branch" };
    case "remove-worktree":
      return { ...base, removed: true, step: "delete-branch" };
    case "delete-branch":
      return state.ffOutcome === "retryable" ? { ...base, branchDeleted: true, step: "settle", outcome: "ff-retry" } : { ...base, branchDeleted: true, step: "settle" };
    default:
      return { ...base, step: dispatched };
  }
};
var nextRetrySchedule = (outcome, now) => {
  if (outcome === "busy-suppressed")
    return { schedule: "immediate-on-idle", retryAt: now };
  if (outcome === "deferred" || outcome === "ff-retry" || outcome === "unconfirmed")
    return { schedule: "backoff", retryAt: now + AUTO_CLEANUP_RETRY_MS };
  return { schedule: "none" };
};
var shouldShowCleanupToast = (args) => {
  if (args.outcome === "busy-suppressed" && args.trigger === "observed-merge")
    return false;
  if (args.trigger === "explicit-action")
    return true;
  if (args.trigger === "observed-merge" && args.outcome === "unconfirmed" && (args.ledgerKind === undefined || !args.recorded))
    return false;
  return args.ledgerKind !== "cleanup-failed" || args.recorded;
};
var summarizeCleanupOutcome = (facts, now) => {
  const outcome = facts.unconfirmed === true ? "unconfirmed" : facts.busySuppressed === true ? "busy-suppressed" : facts.declined === true && facts.durableDecline === true ? "declined" : facts.ffOnlyCompletion === true && (facts.ffOutcome === "fast-forwarded" || facts.ffOutcome === "already-current") ? "deleted" : (facts.deleted || facts.ffOnlyCompletion === true) && facts.ffOutcome === "retryable" ? "ff-retry" : facts.deleted ? "deleted" : facts.declined === true ? "deferred" : facts.retryable === true ? "deferred" : "failed";
  const { schedule, retryAt } = nextRetrySchedule(outcome, now);
  const recoveryPaths = [...new Set([facts.leftoverRemaining, facts.removalHolding].filter((path) => path !== undefined))];
  const ffNote = facts.ffOutcome === "fast-forwarded" ? "local base fast-forwarded" : facts.ffOutcome === "already-current" ? "local base already up to date" : facts.ffOutcome === "retryable" ? "local base fast-forward will retry" : facts.ffOutcome === "unknown" ? "local base fast-forward outcome unconfirmed" : facts.ffOutcome === "refused" ? facts.ffMessage ?? "local base unchanged" : undefined;
  let description;
  if (facts.ffOnlyCompletion === true) {
    description = facts.failureMessage ?? ffNote ?? "local base unchanged";
  } else if (facts.deleted) {
    const head = facts.checkout === "linked" ? cleanupResultMessage(facts.removed, true, undefined, facts.moved) : `${facts.moved ? `switched to ${facts.baseBranch}` : `already on ${facts.baseBranch}`}; local branch ${facts.headBranch} deleted`;
    const notes = [head];
    if (facts.leftoversDeletedPaths.length > 0)
      notes.push(`deleted leftover files: ${facts.leftoversDeletedPaths.join(", ")}`);
    if (ffNote !== undefined)
      notes.push(ffNote);
    if (recoveryPaths.length > 0)
      notes.push(`recovery: files held at ${recoveryPaths.join(", ")}`);
    description = notes.join(" · ");
  } else {
    description = facts.failureMessage ?? (facts.unconfirmed === true ? "local cleanup outcome could not be confirmed; cleanup was not retried" : cleanupResultMessage(facts.removed, false, undefined, facts.moved));
    if (recoveryPaths.length > 0 && !recoveryPaths.every((path) => description.includes(path)))
      description = `${description} · recovery: files held at ${recoveryPaths.join(", ")}`;
  }
  const toast = facts.ffOnlyCompletion === true && (facts.ffOutcome === "fast-forwarded" || facts.ffOutcome === "already-current") ? { title: `PR #${facts.number} local base`, description, variant: "success" } : facts.deleted && facts.ffOnlyCompletion !== true ? { title: `PR #${facts.number} cleaned up`, description, variant: "success" } : { title: `PR #${facts.number} local cleanup did not complete`, description, variant: "default" };
  const ledger = facts.ffOnlyCompletion === true ? undefined : facts.deleted ? { kind: "branch-deleted", detail: description } : facts.attempted || facts.leftoversChanged === true || recoveryPaths.length > 0 ? { kind: "branch-delete-failed", detail: description } : facts.trigger === "observed-merge" && facts.failureMessage !== undefined ? { kind: "cleanup-failed", detail: description } : undefined;
  return {
    outcome,
    schedule,
    ...retryAt !== undefined ? { retryAt } : {},
    clearPending: outcome === "deleted" || outcome === "declined",
    toast,
    ...ledger !== undefined ? { ledger } : {}
  };
};
var occupancyFacts = (args) => {
  const idleOf = (session) => session.time?.idle !== undefined && (session.time.busy === undefined || session.time.busy <= session.time.idle);
  const originEntry = args.sessions.find((session) => session.id === args.originSessionID);
  const originIdle = originEntry !== undefined && originEntry.time?.idle !== undefined ? idleOf(originEntry) : undefined;
  const decision = leftoverCleanupOccupancyDecision(args.sessions, args.originSessionID, args.rootPhysical, args.originMoved);
  const occupantsSafe = worktreeOccupancyDecision(args.sessions, args.originSessionID, args.rootPhysical, args.originMoved).safe;
  return {
    occupancyVerified: true,
    originIdle,
    originKnownBusy: originEntry?.time?.busy !== undefined && originIdle === false,
    otherSessionIDs: decision.otherSessionIDs,
    otherBusy: decision.otherSessionIDs.some((id) => {
      const occupant = args.sessions.find((session) => session.id === id);
      return occupant !== undefined && !idleOf(occupant);
    }),
    occupantsSafe,
    sessionInOldTree: originSessionInTree(args.sessions, args.originSessionID, args.rootPhysical)
  };
};
var PENDING_CLEANUP_CHECKPOINT_KEYS = [
  "step",
  "dispatchedStep",
  "outcome",
  "checkout",
  "trigger",
  "baseDirectory",
  "rootDirectory",
  "physicalRoot",
  "retryAt",
  "moved",
  "removed",
  "branchDeleted",
  "branchDeleteAttempted",
  "ffOnly",
  "ffOutcome",
  "promptKind",
  "consentedManifestKey",
  "consentedOccupants",
  "promptBusySuppressedFor",
  "leftoversDeletedPaths",
  "leftoverRemaining",
  "removalHolding",
  "leftoversChanged",
  "durableDecline",
  "failureMessage",
  "confirmationAccepted"
];
var pendingCleanupCheckpoint = (state) => ({
  step: state.step,
  ...state.dispatchedStep !== undefined ? { dispatchedStep: state.dispatchedStep } : {},
  ...state.outcome !== undefined ? { outcome: state.outcome } : {},
  checkout: state.checkout,
  trigger: state.trigger,
  ...state.baseDirectory !== undefined ? { baseDirectory: state.baseDirectory } : {},
  ...state.rootDirectory !== undefined ? { rootDirectory: state.rootDirectory } : {},
  ...state.physicalRoot !== undefined ? { physicalRoot: state.physicalRoot } : {},
  ...state.retryAt !== undefined ? { retryAt: state.retryAt } : {},
  ...state.moved !== undefined ? { moved: state.moved } : {},
  ...state.removed !== undefined ? { removed: state.removed } : {},
  ...state.branchDeleted !== undefined ? { branchDeleted: state.branchDeleted } : {},
  ...state.branchDeleteAttempted !== undefined ? { branchDeleteAttempted: state.branchDeleteAttempted } : {},
  ...state.ffOnly !== undefined ? { ffOnly: state.ffOnly } : {},
  ...state.ffOutcome !== undefined ? { ffOutcome: state.ffOutcome } : {},
  ...state.promptKind !== undefined ? { promptKind: state.promptKind } : {},
  ...state.consentedManifestKey !== undefined ? { consentedManifestKey: state.consentedManifestKey } : {},
  ...state.consentedOccupants !== undefined ? { consentedOccupants: [...state.consentedOccupants] } : {},
  ...state.promptBusySuppressedFor !== undefined ? { promptBusySuppressedFor: state.promptBusySuppressedFor } : {},
  ...state.leftoversDeletedPaths !== undefined ? { leftoversDeletedPaths: [...state.leftoversDeletedPaths] } : {},
  ...state.leftoverRemaining !== undefined ? { leftoverRemaining: state.leftoverRemaining } : {},
  ...state.removalHolding !== undefined ? { removalHolding: state.removalHolding } : {},
  ...state.leftoversChanged !== undefined ? { leftoversChanged: state.leftoversChanged } : {},
  ...state.durableDecline !== undefined ? { durableDecline: state.durableDecline } : {},
  ...state.failureMessage !== undefined ? { failureMessage: state.failureMessage } : {},
  ...state.confirmationAccepted !== undefined ? { confirmationAccepted: state.confirmationAccepted } : {}
});
var isResumedCleanupRecord = (record) => record.moved === true || record.removed === true || record.branchDeleted === true || record.ffOnly === true || record.dispatchedStep !== undefined || record.step === "fast-forward-base" || record.step === "remove-worktree" || record.step === "delete-branch";
var attemptFromPendingRecord = (record, identity, opts) => {
  const ffRetry = record.outcome === "ff-retry" || record.ffOnly === true || record.step === "fast-forward-base" && record.branchDeleted === true;
  const step = record.dispatchedStep !== undefined ? record.dispatchedStep : ffRetry ? "fast-forward-base" : record.branchDeleted === true ? "settle" : record.removed === true ? "delete-branch" : record.moved === true ? record.step === "remove-worktree" || record.step === "delete-branch" ? record.step : "fast-forward-base" : "list-leftovers";
  return {
    repo: identity.repo,
    number: identity.number,
    headSha: identity.headSha,
    headBranch: identity.headBranch,
    baseBranch: identity.baseBranch,
    sessionID: record.sessionID,
    directory: record.directory,
    rootDirectory: record.rootDirectory,
    physicalRoot: record.physicalRoot,
    baseDirectory: record.baseDirectory,
    checkout: record.checkout ?? opts.checkout,
    trigger: "observed-merge",
    step,
    dispatchedStep: record.dispatchedStep,
    confirmationRequired: record.confirmationRequired,
    deleteBranch: ffRetry ? false : opts.deleteBranch,
    fastForward: opts.fastForward,
    retryAt: record.retryAt,
    ...ffRetry ? { ffOnly: true, outcome: "ff-retry" } : {},
    ...record.outcome === "unconfirmed" && record.dispatchedStep !== undefined ? { outcome: "unconfirmed" } : {},
    moved: record.moved,
    removed: record.removed,
    branchDeleted: record.branchDeleted,
    branchDeleteAttempted: record.branchDeleteAttempted,
    ffOutcome: record.ffOutcome,
    leftoversDeletedPaths: record.leftoversDeletedPaths,
    leftoverRemaining: record.leftoverRemaining,
    removalHolding: record.removalHolding,
    leftoversChanged: record.leftoversChanged,
    promptBusySuppressedFor: record.promptBusySuppressedFor,
    failureMessage: record.failureMessage
  };
};
var cleanupWakeDecision = (input) => {
  if (!input.pendingPresent)
    return { admit: false };
  if (input.declined && !input.ffOnly)
    return { admit: false };
  if (input.outcome === "failed" || input.outcome === "declined")
    return { admit: false };
  if (input.outcome === "unconfirmed" && input.dispatchedStep === undefined)
    return { admit: false };
  if (!input.retryDue)
    return { admit: false };
  if (input.ffOnly && !input.fastForwardEnabled)
    return { admit: false };
  if (!input.ffRetry && !input.ffOnly && !input.deleteEnabled)
    return { admit: false };
  if (!input.isResume && !input.available)
    return { admit: false };
  return { admit: true };
};
var occupancyReadNeeded = (args) => {
  switch (args.step) {
    case "delete-leftovers":
    case "move-session":
    case "switch-base":
    case "remove-worktree":
    case "delete-branch":
    case "fast-forward-base":
      return true;
    case "prompt-user":
    case "settle":
      return false;
    case "list-leftovers": {
      if (args.checkout === "canonical")
        return !args.confirmationPending;
      if (!args.listedPresent)
        return false;
      if (args.listedCount > 0)
        return args.busySuppressionPending;
      return !args.confirmationPending;
    }
  }
};
var deferredPendingStep = (step, outcome) => (outcome === "busy-suppressed" || outcome === "deferred") && step !== "remove-worktree" && step !== "delete-branch" && step !== "fast-forward-base" ? "list-leftovers" : step;

// src/model.ts
var repoKey = (repo) => `${repo.host}/${repo.owner}/${repo.repo}`;
var pullsForRun = (run, pulls) => {
  const runRepoKey = repoKey(run.repo);
  const sameRepoPulls = pulls.filter((pull) => repoKey(pull.repo) === runRepoKey);
  if (run.pullRequests.length > 0)
    return sameRepoPulls.filter((pull) => run.pullRequests.includes(pull.number));
  const bySha = sameRepoPulls.filter((pull) => pull.headSha === run.headSha);
  if (bySha.length > 0)
    return bySha;
  const byBranch = sameRepoPulls.filter((pull) => pull.headBranch === run.headBranch);
  return byBranch.length === 1 ? byBranch : [];
};
var pullForRun = (run, pulls) => pullsForRun(run, pulls)[0];
var refKey = (ref) => `${ref.repo ? `${ref.repo.host}/${ref.repo.owner}/${ref.repo.repo}` : "@"}#${ref.kind ?? ""}${ref.number}`;
var entityKey = (entity) => `${repoKey(entity.repo)}#${entity.kind}${entity.kind === "run" ? entity.id : entity.number}`;
var prConflicted = (pull) => pull.state === "open" && pull.mergeState === "conflict";
var latestRuns = (runs) => {
  const independent = [];
  const grouped = new Map;
  for (const run of runs) {
    if (!run.series?.key || !Number.isFinite(run.series.sequence)) {
      independent.push(run);
      continue;
    }
    const key = `${repoKey(run.repo)}
${run.headSha}
${run.series.key}`;
    const previous = grouped.get(key);
    if (!previous || run.series.sequence > previous.sequence) {
      grouped.set(key, { sequence: run.series.sequence, runs: [run] });
      continue;
    }
    if (run.series.sequence === previous.sequence)
      previous.runs.push(run);
  }
  const byIdentity = (a, b) => repoKey(a.repo).localeCompare(repoKey(b.repo)) || a.headSha.localeCompare(b.headSha) || a.id - b.id;
  return [
    ...independent.toSorted(byIdentity),
    ...[...grouped.entries()].toSorted(([a], [b]) => a.localeCompare(b)).flatMap(([, group]) => group.runs.toSorted(byIdentity))
  ];
};
var latestRun = (runs) => latestRuns(runs)[0];
var currentRunsForPull = (chain, pull) => latestRuns(chain.runs.filter((run) => run.headSha === pull.headSha && repoKey(run.repo) === repoKey(pull.repo)));
var mergeReadyEvidence = (pull, runs, waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  if (!pull || pull.state !== "open")
    return false;
  if (pull.reviewsIncomplete)
    return false;
  if (requireApproval && pull.reviewState !== "approved")
    return false;
  if (requireResolvedThreads && pull.unresolvedThreads !== 0)
    return false;
  const currentRuns = latestRuns(runs.filter((run) => run.headSha === pull.headSha && repoKey(run.repo) === repoKey(pull.repo)));
  const snapshot = pull.statusChecks;
  const checksGreen = snapshot !== undefined && snapshot.state === "available" && snapshot.headSha === pull.headSha && snapshot.contexts.length > 0 && snapshot.contexts.every((context) => context.status === "succeeded");
  if (currentRuns.some((run) => run.status === "failed" || run.status === "cancelled"))
    return false;
  if (currentRuns.some((run) => run.status === "queued" || run.status === "running") && !checksGreen)
    return false;
  if (waitForAllStatusChecks) {
    if (!snapshot || snapshot.headSha !== pull.headSha || snapshot.state === "unavailable")
      return false;
    if (snapshot.state === "available" && !snapshot.contexts.every((context) => context.status === "succeeded"))
      return false;
  }
  if (pull.reviewState === "changes_requested" || pull.mergeState === "conflict" || pull.mergeState === "blocked")
    return false;
  if (pull.mergeState === "pending" && !checksGreen)
    return false;
  if (currentRuns.length === 0 && pull.mergeState !== "ready" && !checksGreen)
    return false;
  return true;
};
var mergeReady = (chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => mergeReadyEvidence(pull, chain.runs, waitForAllStatusChecks, requireApproval, requireResolvedThreads);
var mergeWhy = (chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  const currentRuns = pull ? currentRunsForPull(chain, pull) : [];
  const failed = currentRuns.find((run) => run.status === "failed");
  if (failed)
    return `checks failed (run #${failed.id})`;
  const cancelled = currentRuns.find((run) => run.status === "cancelled");
  if (cancelled)
    return `checks cancelled (run #${cancelled.id})`;
  const resolved = pull?.statusChecks?.resolvedQueued ?? [];
  const snapshot = pull?.statusChecks;
  const greenSnapshot = snapshot !== undefined && snapshot.state === "available" && snapshot.headSha === pull?.headSha && snapshot.contexts.length > 0 && snapshot.contexts.every((context) => context.status === "succeeded");
  const bypass = resolved.length > 0 && greenSnapshot;
  if (!bypass && currentRuns.some((run) => run.status === "queued" || run.status === "running"))
    return "checks still running";
  if (waitForAllStatusChecks && pull) {
    if (!snapshot || snapshot.headSha !== pull.headSha || snapshot.state === "unavailable")
      return "status checks unavailable";
    if (snapshot.state === "available") {
      if (snapshot.contexts.some((context) => context.status === "failed"))
        return "status checks failed";
      if (snapshot.contexts.some((context) => context.status === "queued" || context.status === "running"))
        return "status checks still running";
      if (snapshot.contexts.some((context) => context.status === "cancelled"))
        return "status checks did not succeed";
    }
  }
  if (pull?.reviewState === "changes_requested")
    return "changes requested";
  if (pull?.mergeState === "conflict")
    return "merge conflicts with the base branch";
  if (pull?.mergeState === "blocked")
    return "blocked by branch rules or a missing review";
  if (!pull || pull.state !== "open")
    return "pull request is not open";
  if (pull.reviewsIncomplete)
    return "review history unavailable";
  if (requireApproval && pull.reviewState !== "approved")
    return "an explicit approval is required (none on record)";
  if (requireResolvedThreads && pull.unresolvedThreads !== 0) {
    if (pull.unresolvedThreads === undefined)
      return "review thread state unavailable";
    return `${pull.unresolvedThreads} unresolved review thread${pull.unresolvedThreads === 1 ? "" : "s"}`;
  }
  if (currentRuns.length === 0 && pull?.mergeState !== "ready")
    return "no checks on record for the current head";
  if (bypass)
    return `stale queued check resolved: ${resolved.join(", ")}`;
  return "not ready";
};
var mergeHardBlockWhy = (chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  if (!pull || pull.state !== "open")
    return;
  if (mergeReady(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads))
    return;
  const currentRuns = currentRunsForPull(chain, pull);
  const failed = currentRuns.find((run) => run.status === "failed");
  if (failed)
    return `checks failed (run #${failed.id})`;
  const cancelled = currentRuns.find((run) => run.status === "cancelled");
  if (cancelled)
    return `checks cancelled (run #${cancelled.id})`;
  if (waitForAllStatusChecks && pull.statusChecks?.state === "available" && pull.statusChecks.headSha === pull.headSha) {
    if (pull.statusChecks.contexts.some((context) => context.status === "failed"))
      return "status checks failed";
    if (pull.statusChecks.contexts.some((context) => context.status === "cancelled"))
      return "status checks did not succeed";
  }
  if (pull.reviewState === "changes_requested")
    return "changes requested";
  if (pull.mergeState === "conflict")
    return "merge conflicts with the base branch";
  if (pull.mergeState === "blocked")
    return "blocked by branch rules or a missing review";
  return;
};
var mergeFailed = (chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => mergeHardBlockWhy(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads) !== undefined;
var mergeDisplayState = (chain, pull = chain.prs[0], waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  if (!pull)
    return "unknown";
  if (pull.state === "merged")
    return "merged";
  if (pull.state !== "open")
    return pull.mergeState ?? "unknown";
  if (mergeHardBlockWhy(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads) !== undefined)
    return "blocked";
  if (mergeReady(chain, pull, waitForAllStatusChecks, requireApproval, requireResolvedThreads))
    return "ready";
  return "pending";
};
var pendingReviewNotice = (pull, requireApproval = false) => requireApproval && pull.reviewState !== "approved" && pull.reviewState !== "changes_requested" ? "an explicit approval is required (none on record)" : undefined;
var pillEligible = (chain, ctx = {}) => eligibilityProvenances(chain, ctx).length > 0;
var eligibilityProvenances = (chain, ctx = {}) => {
  const out = [];
  if (ctx.sessionRepo !== undefined && ctx.sessionBranch !== undefined && chain.prs.some((pull) => pull.state !== "closed" && repoKey(pull.repo) === repoKey(ctx.sessionRepo) && pull.headBranch === ctx.sessionBranch))
    out.push("branch");
  if (ctx.sessionRepo !== undefined && ctx.sessionHeadSha !== undefined && chain.prs.some((pull) => pull.state !== "closed" && repoKey(pull.repo) === repoKey(ctx.sessionRepo) && pull.headSha === ctx.sessionHeadSha))
    out.push("sha");
  if (ctx.created !== undefined && chain.prs.some((pull) => pull.state !== "closed" && ctx.created.has(entityKey(pull))))
    out.push("created");
  if (ctx.mentioned !== undefined && ctx.sessionRepo !== undefined && chain.prs.some((pull) => (pull.state === "open" || pull.state === "draft" || pull.state === "merged") && repoKey(pull.repo) === repoKey(ctx.sessionRepo) && ctx.mentioned.has(entityKey(pull))))
    out.push("mention");
  return out;
};
var isFreshBaseSession = (sessionBranch, deliberateRefCount, baseNames = ["main", "master"]) => deliberateRefCount === 0 && baseNames.includes(sessionBranch);
var pinForChain = (chain) => {
  const open = chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ?? chain.prs[0];
  if (open)
    return { repo: open.repo, number: open.number };
  const issue = chain.issues[0];
  if (issue)
    return { repo: issue.repo, number: issue.number, kind: "issue" };
  const run = chain.runs[0];
  if (run)
    return { repo: run.repo, number: run.id, kind: "run" };
  return { key: chain.key };
};
var pinnedChain = (chains, pin) => {
  if (pin.number !== undefined && pin.repo) {
    const kind = pin.kind ?? "pr";
    return chains.find((chain) => {
      if (kind === "pr")
        return chain.prs.some((pull) => pull.number === pin.number && repoKey(pull.repo) === repoKey(pin.repo));
      if (kind === "issue")
        return chain.issues.some((issue) => issue.number === pin.number && repoKey(issue.repo) === repoKey(pin.repo));
      return chain.runs.some((run) => run.id === pin.number && repoKey(run.repo) === repoKey(pin.repo));
    });
  }
  if (pin.key !== undefined)
    return chains.find((chain) => chain.key === pin.key);
  return;
};
var pillPick = (chains, waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  const byNewest = (a, b) => b.updatedAt - a.updatedAt;
  const prChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "open" || pull.state === "draft")).toSorted(byNewest);
  const danger = prChains.find((chain) => chainTone(chain, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger");
  if (danger)
    return { chain: danger, reason: "danger", considered: prChains.length };
  if (prChains[0])
    return { chain: prChains[0], reason: "newest", considered: prChains.length };
  const attention = chains.filter((chain) => chain.prs.length === 0 && latestRuns(chain.runs).some((run) => run.status === "queued" || run.status === "running" || run.status === "failed")).toSorted(byNewest);
  if (attention[0])
    return { chain: attention[0], reason: "runs-only", considered: attention.length };
  const mergedChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "merged")).toSorted(byNewest);
  if (mergedChains[0])
    return { chain: mergedChains[0], reason: "merged", considered: mergedChains.length };
  const runChains = chains.filter((chain) => chain.runs.length > 0).toSorted(byNewest);
  if (runChains[0])
    return { chain: runChains[0], reason: "runs-only", considered: runChains.length };
  return;
};
var pillPicks = (chains, waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  const byNewest = (a, b) => b.updatedAt - a.updatedAt;
  const seen = new Set;
  const out = [];
  const push = (chain, reason) => {
    if (seen.has(chain.key))
      return;
    seen.add(chain.key);
    out.push({ chain, reason });
  };
  const prChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "open" || pull.state === "draft")).toSorted(byNewest);
  for (const chain of prChains.toSorted((a, b) => {
    const dangerA = chainTone(a, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? 0 : 1;
    const dangerB = chainTone(b, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? 0 : 1;
    return dangerA - dangerB || b.updatedAt - a.updatedAt;
  }))
    push(chain, chainTone(chain, waitForAllStatusChecks, requireApproval, requireResolvedThreads) === "danger" ? "danger" : "newest");
  const attention = chains.filter((chain) => chain.prs.length === 0 && latestRuns(chain.runs).some((run) => run.status === "queued" || run.status === "running" || run.status === "failed")).toSorted(byNewest);
  for (const chain of attention)
    push(chain, "runs-only");
  const mergedChains = chains.filter((chain) => chain.prs.some((pull) => pull.state === "merged")).toSorted(byNewest);
  for (const chain of mergedChains)
    push(chain, "merged");
  const runChains = chains.filter((chain) => chain.runs.length > 0).toSorted(byNewest);
  for (const chain of runChains)
    push(chain, "runs-only");
  return out;
};
var pillDisplay = (eligible, pinned, waitForAllStatusChecks = true, max = 5, requireApproval = false, requireResolvedThreads = false) => {
  if (!pinned)
    return pillPicks(eligible, waitForAllStatusChecks, requireApproval, requireResolvedThreads).slice(0, max);
  const ordered = pillPicks(eligible, waitForAllStatusChecks, requireApproval, requireResolvedThreads).filter((entry) => entry.chain.key !== pinned.key);
  return [{ chain: pinned, reason: "pinned" }, ...ordered].slice(0, max);
};
var pillLeadOf = (chain, reason) => chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ?? (reason === "merged" || reason === "pinned" ? chain.prs.find((pull) => pull.state === "merged") ?? chain.prs[0] : undefined);
var rememberCreated = (previous, key, owned, cap = 20) => {
  if (owned.length === 0)
    return previous;
  const current = previous.get(key);
  let changed = current === undefined;
  const updated = new Set(current ?? []);
  for (const item of owned)
    if (!updated.has(item)) {
      updated.add(item);
      changed = true;
    }
  if (!changed)
    return previous;
  const next = new Map(previous);
  next.set(key, updated);
  while (next.size > cap) {
    const victim = [...next.keys()].find((candidate) => candidate !== key);
    if (victim === undefined)
      break;
    next.delete(victim);
  }
  return next;
};
var sessionAttemptCurrent = (attempt, current) => !!attempt && !!current && attempt.id === current.id && attempt.directory === current.directory;
var chainTone = (chain, waitForAllStatusChecks = true, requireApproval = false, requireResolvedThreads = false) => {
  const lead = chain.prs.find((pull) => pull.state === "open" || pull.state === "draft") ?? chain.prs[0];
  const relevantRuns = lead ? currentRunsForPull(chain, lead) : chain.prs.length === 0 ? latestRuns(chain.runs) : [];
  if (relevantRuns.some((run) => run.status === "failed"))
    return "danger";
  if (lead?.mergeState === "conflict" || lead?.reviewState === "changes_requested")
    return "danger";
  if (lead?.state === "open" && lead.mergeState === "blocked")
    return "danger";
  if (lead?.state === "open" && mergeReady(chain, lead, waitForAllStatusChecks, requireApproval, requireResolvedThreads))
    return "success";
  if (relevantRuns.some((run) => run.status === "running" || run.status === "queued"))
    return "warning";
  if (lead?.state === "open" && lead.mergeState === "pending")
    return "warning";
  if (lead?.state === "merged")
    return "success";
  if (chain.prs.length === 0 && relevantRuns.some((run) => run.status === "succeeded"))
    return "success";
  if (lead?.state === "open" || lead?.state === "draft")
    return "warning";
  return;
};
var samePrHead = (previous, next) => repoKey(previous.repo) === repoKey(next.repo) && previous.number === next.number && previous.headSha === next.headSha && next.state === "open";
var carriedEvidenceFields = (previous, next) => ({
  threads: next.unresolvedThreads === undefined && previous.unresolvedThreads !== undefined,
  reviews: next.reviewsIncomplete === true && previous.reviewsIncomplete !== true && (next.reviewState === null || next.reviewState === undefined),
  checks: next.statusChecks?.state === "unavailable" && previous.statusChecks?.state === "available"
});
var evidenceWasCarried = (previous, next) => {
  if (!previous || !samePrHead(previous, next))
    return false;
  const carried = carriedEvidenceFields(previous, next);
  return carried.threads || carried.reviews || carried.checks;
};
var preservePrEvidence = (previous, next) => {
  if (!previous || !samePrHead(previous, next))
    return next;
  const carried = carriedEvidenceFields(previous, next);
  if (!carried.threads && !carried.reviews && !carried.checks)
    return next;
  const preserved = {
    ...next,
    ...carried.threads ? { unresolvedThreads: previous.unresolvedThreads } : {},
    ...carried.checks ? { statusChecks: previous.statusChecks } : {}
  };
  if (!carried.reviews)
    return preserved;
  delete preserved.reviewsIncomplete;
  return { ...preserved, reviewState: previous.reviewState ?? null };
};

// src/associate.ts
var byNewest = (a, b) => b.updatedAt - a.updatedAt;
var sameRepo = (a, b) => a.repo.host === b.repo.host && a.repo.owner === b.repo.owner && a.repo.repo === b.repo.repo;
var associate = (entities, branchRuns = [], sessionBranch) => {
  const snapshots = new Map;
  for (const entity of [...entities, ...branchRuns]) {
    const existing = snapshots.get(entityKey(entity));
    if (!existing || existing.updatedAt <= entity.updatedAt)
      snapshots.set(entityKey(entity), entity);
  }
  const uniqueEntities = [...snapshots.values()];
  const pulls = uniqueEntities.filter((entity) => entity.kind === "pr");
  const issues = uniqueEntities.filter((entity) => entity.kind === "issue");
  const allRuns = uniqueEntities.filter((entity) => entity.kind === "run");
  const groups = [];
  for (const pull of pulls.toSorted(byNewest)) {
    const shared = groups.find((group) => sameRepo(group.prs[0], pull) && pull.closes.some((number) => group.issueNumbers.has(number)));
    if (shared) {
      shared.prs.push(pull);
      pull.closes.forEach((number) => shared.issueNumbers.add(number));
    } else {
      groups.push({ prs: [pull], issueNumbers: new Set(pull.closes), runs: [], issues: [] });
    }
  }
  const takenRuns = new Set;
  for (const group of groups) {
    for (const pr of group.prs) {
      const owned = allRuns.filter((run) => {
        return pullsForRun(run, pulls).some((associatedPull) => associatedPull.number === pr.number && sameRepo(associatedPull, pr));
      });
      owned.forEach((run) => takenRuns.add(`${repoKey(run.repo)}#run${run.id}`));
      for (const run of owned)
        if (!group.runs.some((candidate) => candidate.id === run.id && sameRepo(candidate, run)))
          group.runs.push(run);
    }
    for (const issue of issues) {
      if (sameRepo(issue, group.prs[0]) && group.issueNumbers.has(issue.number))
        group.issues.push(issue);
    }
    group.runs.sort(byNewest);
  }
  const chains = groups.map((group) => {
    const lead = group.prs.find((pr) => sessionBranch !== undefined && pr.headBranch === sessionBranch) ?? group.prs[0];
    const updatedAt = Math.max(...group.prs.map((pr) => pr.updatedAt), ...group.issues.map((issue) => issue.updatedAt), ...group.runs.map((run) => run.updatedAt));
    return {
      key: `${repoKey(lead.repo)}#pr${lead.number}`,
      prs: group.prs.toSorted((a, b) => a === lead ? -1 : b === lead ? 1 : byNewest(a, b)),
      issues: group.issues.toSorted(byNewest),
      runs: group.runs,
      updatedAt
    };
  });
  for (const issue of issues) {
    if (chains.some((chain) => chain.issues.some((chained) => chained.number === issue.number && sameRepo(chained, issue))))
      continue;
    chains.push({ key: `${repoKey(issue.repo)}#issue${issue.number}`, prs: [], issues: [issue], runs: [], updatedAt: issue.updatedAt });
  }
  const standaloneRuns = new Map;
  for (const run of allRuns) {
    if (takenRuns.has(`${repoKey(run.repo)}#run${run.id}`))
      continue;
    const series = run.series;
    const key = series?.key && Number.isFinite(series.sequence) ? JSON.stringify(["run-series", repoKey(run.repo), run.headSha, series.key]) : `${repoKey(run.repo)}#run${run.id}`;
    const group = standaloneRuns.get(key);
    if (group)
      group.push(run);
    else
      standaloneRuns.set(key, [run]);
  }
  for (const [key, runs] of standaloneRuns) {
    const updatedAt = Math.max(...runs.map((run) => run.updatedAt));
    chains.push({ key, prs: [], issues: [], runs: runs.toSorted(byNewest), updatedAt });
  }
  return chains.toSorted(byNewest);
};

// src/extract.ts
var stripCode = (text) => text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ").replace(/`[^`\n]*`/g, " ");
var stripFencePass = (text, marker) => {
  const parts = [];
  let i = 0;
  for (;; ) {
    const open = text.indexOf(marker, i);
    if (open === -1) {
      parts.push(text.slice(i));
      break;
    }
    const close = text.indexOf(marker, open + marker.length);
    if (close === -1) {
      parts.push(text.slice(i));
      break;
    }
    parts.push(text.slice(i, open) + " ");
    i = close + marker.length;
  }
  return parts.join("");
};
var stripInlineLine = (line) => {
  const parts = [];
  let i = 0;
  for (;; ) {
    const open = line.indexOf("`", i);
    if (open === -1) {
      parts.push(line.slice(i));
      break;
    }
    const close = line.indexOf("`", open + 1);
    if (close === -1) {
      parts.push(line.slice(i));
      break;
    }
    parts.push(line.slice(i, open) + " ");
    i = close + 1;
  }
  return parts.join("");
};
var stripCodeChunked = (text) => stripFencePass(stripFencePass(text, "```"), "~~~").split(`
`).map(stripInlineLine).join(`
`);
var stripQuoted = (text) => {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (const char of text) {
    if (inSingle) {
      if (char === "'")
        inSingle = false;
      continue;
    }
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"')
        inDouble = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      out += char;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      continue;
    }
    out += char;
  }
  return out;
};
var splitTopLevel = (command) => {
  const clauses = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const push = (sep) => {
    clauses.push({ text: current, sep });
    current = "";
  };
  for (let i = 0;i < command.length; i++) {
    const char = command[i];
    if (inSingle) {
      current += char;
      if (char === "'")
        inSingle = false;
      continue;
    }
    if (inDouble) {
      current += char;
      if (escaped)
        escaped = false;
      else if (char === "\\")
        escaped = true;
      else if (char === '"')
        inDouble = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      current += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      current += char;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      current += char;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      current += char;
      continue;
    }
    const next = command[i + 1];
    if (char === "&" && next === "&" || char === "|" && next === "|") {
      push(char === "&" ? "&&" : "||");
      i++;
      continue;
    }
    if (char === ";" || char === "|" || char === `
`) {
      push(char);
      continue;
    }
    current += char;
  }
  clauses.push({ text: current, sep: null });
  return clauses;
};
var splitTokens = (segment) => {
  const tokens = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const flush = () => {
    if (current.length > 0)
      tokens.push(current);
    current = "";
  };
  for (const char of segment) {
    if (inSingle) {
      current += char;
      if (char === "'")
        inSingle = false;
      continue;
    }
    if (inDouble) {
      current += char;
      if (escaped)
        escaped = false;
      else if (char === "\\")
        escaped = true;
      else if (char === '"')
        inDouble = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      current += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      current += char;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      current += char;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      current += char;
      continue;
    }
    if (char === " " || char === "\t" || char === `
`) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return tokens;
};
var unquoteToken = (value) => {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
    return value.slice(1, -1);
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'"))
    return value.slice(1, -1);
  if (value.startsWith('"') || value.startsWith("'"))
    return;
  return value;
};
var parseRepoFlag = (value, host) => {
  const scoped = /^(?:https?:\/\/([^/]+)\/)?([\w.-]+)\/([\w.-]+)\/?$/.exec(value);
  if (scoped)
    return { host: scoped[1] ?? host, owner: scoped[2], repo: scoped[3] };
  const bareHost = /^([\w.-]*\.[\w.-]+)\/([\w.-]+)\/([\w.-]+)\/?$/.exec(value);
  if (bareHost)
    return { host: bareHost[1], owner: bareHost[2], repo: bareHost[3] };
  return;
};
var VALUE_OPTIONS = new Set([
  "--body",
  "-b",
  "--body-file",
  "-F",
  "--title",
  "-T",
  "--json",
  "--jq",
  "--template",
  "-t",
  "--base",
  "-B",
  "--head",
  "-H",
  "--limit",
  "-L"
]);
var kindWordPattern = /\b(pull request|pr|issue|check run|run)(?:[^\S\n]+#?(\d+)\b|(?:[^\S\n]*:|\*{1,2}:)[^\S\n]+\*\*#(\d+)\*\*)/gi;
var bareHashPattern = /(?<![/\w&])#(\d+)\b/g;
var ordinalHashPatterns = [
  /\b(?:feedback|finding|comment|step|item|option|point|thing)(?:[^\S\n]*:[^\S\n]*|[^\S\n]+)\*{0,2}(#\d+)\b/gi,
  /:[^\S\n]+\*\*(#\d+)\*\*/g
];
var kindWordMap = {
  "pull request": "pr",
  pr: "pr",
  issue: "issue",
  "check run": "run",
  run: "run"
};
var originRank = { kindword: 0, url: 1, shorthand: 2, bare: 3 };
var mergeDetailed = (found, ref) => {
  const key = `${ref.repo ? `${ref.repo.host}/${ref.repo.owner}/${ref.repo.repo}` : "@"}#${ref.number}`;
  const existing = found.get(key);
  if (!existing) {
    found.set(key, ref);
    return;
  }
  found.set(key, {
    number: ref.number,
    kind: existing.kind ?? ref.kind,
    repo: existing.repo ?? ref.repo,
    origin: originRank[ref.origin] < originRank[existing.origin] ? ref.origin : existing.origin
  });
};
var collectScan = (source, repo, lexicons = []) => {
  const explicit = [];
  const kindword = [];
  const bare = [];
  let patternIndex = 0;
  for (const lexicon of lexicons) {
    for (const pattern of lexicon.urls) {
      for (const match of source.matchAll(pattern.re)) {
        const number = Number(match[pattern.numberGroup ?? 3]);
        explicit.push({
          ref: { kind: pattern.kind, number, repo: { host: lexicon.host, owner: match[1], repo: match[2] }, origin: "url" },
          pattern: patternIndex
        });
      }
      patternIndex++;
    }
    if (lexicon.shorthand) {
      for (const match of source.matchAll(lexicon.shorthand.re))
        explicit.push({
          ref: { number: Number(match[3]), repo: { host: lexicon.host, owner: match[1], repo: match[2] }, origin: "shorthand" },
          pattern: patternIndex
        });
      patternIndex++;
    }
  }
  if (repo) {
    const ordinalHashPositions = new Set;
    for (const pattern of ordinalHashPatterns)
      for (const match of source.matchAll(pattern)) {
        if (match.index !== undefined && match[1])
          ordinalHashPositions.add(match.index + match[0].lastIndexOf(match[1]));
      }
    for (const match of source.matchAll(kindWordPattern)) {
      const number = Number(match[2] ?? match[3]);
      kindword.push({
        kind: kindWordMap[match[1].toLowerCase()],
        number,
        repo,
        origin: "kindword"
      });
    }
    for (const match of source.matchAll(bareHashPattern))
      bare.push({ ref: { number: Number(match[1]), repo, origin: "bare" }, ordinal: ordinalHashPositions.has(match.index) });
  }
  return { explicit, kindword, bare };
};
var finishScan = (pieces) => {
  const found = new Map;
  const explicitNumbers = new Set;
  const explicitEntries = [];
  pieces.forEach((piece, pieceIndex) => {
    piece.explicit.forEach((entry, seq) => explicitEntries.push({ ref: entry.ref, pattern: entry.pattern, piece: pieceIndex, seq }));
  });
  explicitEntries.sort((a, b) => a.pattern - b.pattern || a.piece - b.piece || a.seq - b.seq);
  for (const { ref } of explicitEntries) {
    explicitNumbers.add(ref.number);
    mergeDetailed(found, ref);
  }
  for (const piece of pieces)
    for (const ref of piece.kindword) {
      if (explicitNumbers.has(ref.number)) {
        for (const [key, existing] of found) {
          if (existing.number === ref.number && originRank.kindword < originRank[existing.origin])
            found.set(key, { ...existing, origin: "kindword" });
        }
        continue;
      }
      mergeDetailed(found, ref);
    }
  for (const piece of pieces)
    for (const { ref, ordinal } of piece.bare) {
      if (explicitNumbers.has(ref.number) || ordinal)
        continue;
      mergeDetailed(found, ref);
    }
  return [...found.values()];
};
var scanDetailed = (text, repo, lexicons = []) => finishScan([collectScan(stripCode(text), repo, lexicons)]);
var scanCommandRefs = (text, repo, lexicons = []) => {
  const found = new Map;
  const add = (ref) => mergeDetailed(found, ref);
  for (const lexicon of lexicons) {
    const patterns = lexicon.commands ?? [];
    if (patterns.length === 0)
      continue;
    for (const { text: clause } of splitTopLevel(text)) {
      if (!/\S/.test(clause))
        continue;
      const invocation = patterns.find((pattern) => pattern.invocation.test(stripQuoted(clause)));
      if (!invocation)
        continue;
      const tokens = splitTokens(clause);
      let repoValue;
      let flagBad = false;
      const kept = [];
      for (let i = 0;i < tokens.length; i++) {
        const plain = unquoteToken(tokens[i]) ?? tokens[i];
        if (plain === "--repo" || plain === "-R") {
          const value = tokens[i + 1];
          if (value === undefined) {
            flagBad = true;
            break;
          }
          const unquoted = unquoteToken(value);
          if (unquoted === undefined || unquoted.startsWith("-")) {
            flagBad = true;
            break;
          }
          repoValue = unquoted;
          i++;
          continue;
        }
        if (plain.startsWith("--repo=")) {
          const value = plain.slice("--repo=".length);
          if (value.length === 0) {
            flagBad = true;
            break;
          }
          repoValue = value;
          continue;
        }
        if (plain.startsWith("-R") && plain.length > 2 && !plain.startsWith("--")) {
          let value = plain.slice(2);
          if (value.startsWith("="))
            value = value.slice(1);
          if (value.length === 0) {
            flagBad = true;
            break;
          }
          repoValue = value;
          continue;
        }
        if (VALUE_OPTIONS.has(plain)) {
          i++;
          continue;
        }
        kept.push(tokens[i]);
      }
      if (flagBad)
        continue;
      let resolved;
      if (repoValue !== undefined) {
        resolved = parseRepoFlag(repoValue, lexicon.host);
        if (!resolved)
          continue;
      } else {
        if (!repo)
          continue;
        resolved = repo;
      }
      const numbers = new Set;
      const keptIdx = [];
      const unknownFlagIdx = [];
      for (let i = 0;i < kept.length; i++) {
        const raw = kept[i];
        const plain = unquoteToken(raw) ?? raw;
        if (plain.startsWith("--") && plain.length > 2 && !/^-?\d+$/.test(plain)) {
          unknownFlagIdx.push(i);
          continue;
        }
        const bare = /^#?(\d+)$/.exec(raw);
        if (bare) {
          numbers.add(Number(bare[1]));
          keptIdx.push(i);
        }
      }
      if (unknownFlagIdx.some((u) => keptIdx.some((k) => k > u)))
        continue;
      if (numbers.size !== 1)
        continue;
      const number = [...numbers][0];
      if (!Number.isSafeInteger(number) || number <= 0)
        continue;
      add({ kind: invocation.kind, number, repo: resolved, origin: "kindword" });
    }
  }
  return [...found.values()];
};
var scanCommandDetailed = (text, repo, lexicons = []) => {
  const merged = new Map;
  const put = (ref) => mergeDetailed(merged, ref);
  for (const ref of scanDetailed(text, repo, lexicons))
    put(ref);
  for (const ref of scanCommandRefs(text, repo, lexicons))
    put(ref);
  return [...merged.values()];
};
var RUN_LISTING_LIMIT = 6;
var listedRunKeys = (refs) => {
  const runRefs = refs.filter((ref) => ref.kind === "run");
  if (runRefs.length < RUN_LISTING_LIMIT)
    return new Set;
  return new Set(runRefs.filter((ref) => ref.origin !== "kindword").map((ref) => refKey(ref)));
};
var messageBucketsAsync = async (messages, yieldNow = async () => {}) => {
  const buckets = { user: [], commands: [], prose: [], outputs: [] };
  let sinceYield = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object")
      continue;
    const m = message;
    if (m.type === "user" && typeof m.text === "string") {
      buckets.user.push(m.text);
    } else if (m.type === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== "object")
          continue;
        const p = part;
        if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
          buckets.prose.push(p.text);
          continue;
        }
        if (p.type !== "tool")
          continue;
        const state = p.state;
        if (!state || state.status !== "completed")
          continue;
        let command;
        if (state.input && typeof state.input === "object") {
          const raw = state.input.command;
          if (typeof raw === "string") {
            buckets.commands.push(raw);
            command = raw;
          }
        }
        const texts = [];
        if (Array.isArray(state.content)) {
          for (const block of state.content)
            if (block && typeof block === "object" && block.type === "text") {
              const text = block.text;
              if (typeof text === "string")
                texts.push(text);
            }
        }
        if (texts.length > 0)
          buckets.outputs.push({ ...command ? { command } : {}, texts });
      }
    }
    if (++sinceYield >= 64) {
      sinceYield = 0;
      await yieldNow();
    }
  }
  return buckets;
};
var LISTING_THRESHOLD = 3;
var WIRE_REF_CAP = 64;
var tierOrder = { user: 0, command: 1, prose: 2, output: 3 };
var wireRefs = (refs, cap = WIRE_REF_CAP) => {
  const valid = refs.filter((ref) => Number.isSafeInteger(ref.number) && ref.number > 0);
  const dropped = refs.length - valid.length;
  if (valid.length <= cap)
    return { refs: valid, dropped, capped: false };
  const ranked = [...valid].sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier]);
  return { refs: ranked.slice(0, cap), dropped, capped: true };
};

// src/gui/hydration-policy.ts
var discoveryKey = (repo, number) => `${repoKey(repo)}#${number}`;
var ledgerKeyFor = (ref, sessionRepo) => {
  const repo = ref.repo ?? sessionRepo;
  if (!repo)
    return;
  return discoveryKey(repo, ref.number);
};
var POLL_NORMAL_MS = 30000;
var POLL_FAST_MS = 5000;
var POLL_FAST_MAX_AGE_MS = 10 * 60000;
var pollInterval = (runs, now = Date.now()) => runs.some((run) => (run.status === "queued" || run.status === "running") && now - run.updatedAt < POLL_FAST_MAX_AGE_MS) ? POLL_FAST_MS : POLL_NORMAL_MS;
var DISCOVERY_RETRY_MS = 5 * 60000;
var DISCOVERY_ABSENT_PRUNE_GENS = 3;
var quotaUnavailableMessage = (unavailable, subject, now = Date.now()) => {
  const waitSeconds = Math.max(0, Math.ceil((unavailable.retryAfter - now) / 1000));
  const wait = waitSeconds === 0 ? "shortly" : waitSeconds < 90 ? `in ${waitSeconds}s` : waitSeconds < 3600 ? `in ~${Math.ceil(waitSeconds / 60)}m` : `in ~${Math.ceil(waitSeconds / 3600)}h`;
  if (unavailable.reason === "secondary")
    return `Forge secondary rate limit; ${subject} will resume ${wait}.`;
  return `Forge quota exhausted (primary); ${subject} will resume ${wait === "shortly" ? "after the reset" : wait}.`;
};
var createDiscoveryLedger = () => ({ seen: new Map });
var validNumber = (number) => Number.isSafeInteger(number) && number > 0;
var planDiscovery = (refs, sessionRepo, ledger, gen, nowMs, full, budget = Number.POSITIVE_INFINITY, opId = gen) => {
  let invalid = 0;
  let deferred = 0;
  let frozen = 0;
  let awaitingRetry = 0;
  let pruned = 0;
  const admit = [];
  const present = new Set;
  const candidates = [];
  for (const ref of refs) {
    if (!validNumber(ref.number)) {
      invalid++;
      continue;
    }
    const key = ledgerKeyFor(ref, sessionRepo);
    if (key === undefined) {
      admit.push(ref);
      continue;
    }
    present.add(key);
    const known = ledger.seen.get(key);
    if (!known) {
      if (candidates.length >= budget) {
        ledger.seen.set(key, { lastSeenGen: gen });
        deferred++;
        continue;
      }
      ledger.seen.set(key, { lastSeenGen: gen, reservedOp: opId });
      candidates.push({ ref, key });
      continue;
    }
    known.lastSeenGen = gen;
    if (known.reservedOp !== undefined) {
      const candidate = known.reservedOp === opId ? candidates.find((entry) => entry.key === key) : undefined;
      if (candidate) {
        candidate.ref = ref;
        continue;
      }
      deferred++;
      if (known.retryDueAt !== undefined && known.retryDueAt > nowMs)
        awaitingRetry++;
      continue;
    }
    if (full || known.retryDueAt === undefined || known.retryDueAt <= nowMs) {
      if (!full && known.hydratedAt !== undefined && known.retryDueAt === undefined) {
        frozen++;
        continue;
      }
      if (candidates.length >= budget) {
        deferred++;
        continue;
      }
      known.reservedOp = opId;
      candidates.push({ ref, key });
    } else {
      deferred++;
      awaitingRetry++;
    }
  }
  for (const candidate of candidates)
    admit.push(candidate.ref);
  for (const [key, entry] of ledger.seen)
    if (!present.has(key) && gen - entry.lastSeenGen > DISCOVERY_ABSENT_PRUNE_GENS) {
      ledger.seen.delete(key);
      pruned++;
    }
  return { admit, deferred, frozen, awaitingRetry, pruned, invalid };
};
var releaseReservations = (ledger, opId) => {
  for (const entry of ledger.seen.values())
    if (entry.reservedOp === opId)
      delete entry.reservedOp;
};
var unresolvedKey = (ref, sessionRepo) => {
  const repo = ref.repo ?? sessionRepo;
  if (!repo)
    return;
  return discoveryKey(repo, ref.number);
};
var commitDiscovery = (ledger, admitted, unresolved, sessionRepo, nowMs) => {
  const missed = new Set;
  for (const ref of unresolved) {
    const key = unresolvedKey(ref, sessionRepo);
    if (key !== undefined)
      missed.add(key);
  }
  for (const ref of admitted) {
    const key = ledgerKeyFor(ref, sessionRepo);
    if (key === undefined)
      continue;
    const entry = ledger.seen.get(key);
    if (!entry)
      continue;
    delete entry.reservedOp;
    if (missed.has(key))
      entry.retryDueAt = nowMs + DISCOVERY_RETRY_MS;
    else {
      entry.hydratedAt = nowMs;
      delete entry.retryDueAt;
    }
  }
};
var excludeCoveredRefs = (requested, safety, sessionRepo) => {
  const covered = new Map;
  for (const ref of safety) {
    const key = ledgerKeyFor(ref, sessionRepo);
    if (key === undefined)
      continue;
    let kinds = covered.get(key);
    if (!kinds) {
      kinds = new Set;
      covered.set(key, kinds);
    }
    kinds.add(ref.kind);
  }
  const kept = [];
  let coveredCount = 0;
  for (const ref of requested) {
    const key = ledgerKeyFor(ref, sessionRepo);
    const kinds = key === undefined ? undefined : covered.get(key);
    if (kinds === undefined) {
      kept.push(ref);
      continue;
    }
    if (kinds.has(ref.kind) || ref.kind === undefined && (kinds.has("pr") || kinds.has("issue"))) {
      coveredCount++;
      continue;
    }
    kept.push(ref);
  }
  return { kept, covered: coveredCount };
};
var partitionRefs = (refs, sessionRepo, armedRepos) => {
  const live = [];
  const discovery = [];
  for (const ref of refs) {
    if (ref.tier !== "output") {
      live.push(ref);
      continue;
    }
    const key = ledgerKeyFor(ref, sessionRepo);
    if (key === undefined) {
      live.push(ref);
      continue;
    }
    if ((ref.kind === "run" || ref.kind === undefined) && ref.repo && armedRepos.has(repoKey(ref.repo))) {
      live.push(ref);
      continue;
    }
    discovery.push(ref);
  }
  return { live, discovery };
};
var freshKeyFor = (repo, kind, number) => `${kind}:${repoKey(repo)}#${number}`;
var freshKeysFor = (entities) => {
  const keys = new Set;
  for (const entity of entities) {
    if (entity.kind === "pr")
      keys.add(freshKeyFor(entity.repo, "pr", entity.number));
    else if (entity.kind === "run")
      keys.add(freshKeyFor(entity.repo, "run", entity.id));
  }
  return keys;
};
var safetyRefs = (input) => {
  const seen = new Set;
  const out = [];
  const push = (repo, number, kind) => {
    const key = `${repoKey(repo)}#${kind ?? ""}${number}`;
    if (seen.has(key))
      return;
    seen.add(key);
    out.push({ repo, number, kind: kind ?? undefined, tier: "user" });
  };
  for (const entry of input.armed)
    push(entry.repo, entry.number, "pr");
  for (const entry of input.recovery)
    push(entry.repo, entry.number, "pr");
  if (input.target)
    push(input.target.repo, input.target.number, "pr");
  for (const ref of input.creation) {
    if (!ref.repo)
      continue;
    const key = `${repoKey(ref.repo)}#${ref.kind ?? ""}${ref.number}`;
    if (seen.has(key))
      continue;
    seen.add(key);
    out.push(ref);
  }
  for (const target of input.cleanupTargets ?? [])
    push(target.repo, target.number, "pr");
  const members = (chain) => {
    for (const pull of chain.prs)
      if (pull.state !== "merged")
        push(pull.repo, pull.number, "pr");
    for (const issue of chain.issues)
      push(issue.repo, issue.number, "issue");
    for (const run of chain.runs)
      push(run.repo, run.id, "run");
  };
  if (input.pinnedKey !== undefined) {
    const pinned = input.chains.find((chain) => chain.key === input.pinnedKey);
    if (pinned)
      members(pinned);
  }
  for (const entry of input.armed) {
    for (const chain of input.chains) {
      const pull = chain.prs.find((candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo));
      if (!pull)
        continue;
      for (const run of chain.runs)
        if (repoKey(run.repo) === repoKey(pull.repo) && run.headSha === pull.headSha)
          push(run.repo, run.id, "run");
    }
  }
  for (const chain of input.chains) {
    if (!input.eligibleKeys.has(chain.key))
      continue;
    members(chain);
  }
  return out;
};
var isOperationCurrent = (sessionOk, gen, currentGen, opId, latestOp) => sessionOk && gen === currentGen && opId === latestOp;
var isRefreshCurrent = (sessionOk, gen, currentGen) => sessionOk && gen === currentGen;
var shouldSettle = (opId, latestOp, current) => opId === latestOp && current;

// src/candidates/constants.ts
var snippetWindow = (snippet, number, max = 800) => {
  if (snippet.length <= max)
    return snippet;
  const patterns = [new RegExp(`#${number}\\b`), new RegExp(`[A-Za-z][\\w-]*/${number}\\b`), new RegExp(`\\b${number}\\b`)];
  const index = patterns.map((pattern) => snippet.search(pattern)).find((found) => found >= 0) ?? -1;
  if (index < 0)
    return snippet.slice(0, max);
  const start = Math.min(Math.max(0, index - Math.floor(max / 2)), snippet.length - max);
  return snippet.slice(start, start + max);
};
var PERMISSIVE_LISTING_THRESHOLD = 10;

// src/candidates/heuristic.ts
var CHUNK_CHARS = 1024;
var splitPieces = (text) => {
  if (text.length <= CHUNK_CHARS)
    return [text];
  const pieces = [];
  let current = "";
  const flush = () => {
    if (current)
      pieces.push(current);
    current = "";
  };
  for (const line of text.split(`
`)) {
    if (line.length > CHUNK_CHARS) {
      flush();
      for (let at = 0;at < line.length; at += CHUNK_CHARS)
        pieces.push(line.slice(at, at + CHUNK_CHARS));
      continue;
    }
    if (current && current.length + line.length + 1 > CHUNK_CHARS)
      flush();
    current += (current ? `
` : "") + line;
  }
  flush();
  return pieces;
};
var heuristicExtractAsync = async (buckets, repo, lexicons = [], mode = "strict", yieldNow = async () => {}, onProgress) => {
  const listingThreshold = mode === "strict" ? LISTING_THRESHOLD : PERMISSIVE_LISTING_THRESHOLD;
  const tierRank = { user: 0, command: 1, prose: 2, output: 3 };
  const byKey = new Map;
  const put = (ref, tier) => {
    const key = refKey(ref);
    const existing = byKey.get(key);
    if (!existing || tierRank[tier] < tierRank[existing.tier]) {
      const { origin: _origin, ...rest } = ref;
      byKey.set(key, { ...rest, tier });
    }
  };
  let scannedChars = 0;
  let totalScanned = 0;
  const maybeYield = async (chars) => {
    scannedChars += chars;
    totalScanned += chars;
    onProgress?.(totalScanned);
    if (scannedChars >= CHUNK_CHARS) {
      scannedChars = 0;
      await yieldNow();
    }
  };
  const scanText = async (text, isCommand) => {
    if (isCommand) {
      if (text.length <= CHUNK_CHARS)
        return scanCommandDetailed(text, repo, lexicons);
      const collected = [];
      const commandRefs = [];
      for (const clause of splitTopLevel(text)) {
        const piece = clause.text.length <= CHUNK_CHARS ? clause.text : clause.text.slice(0, CHUNK_CHARS);
        commandRefs.push(...scanCommandRefs(piece, repo, lexicons));
        await maybeYield(clause.text.length);
      }
      for (const piece of splitPieces(stripCodeChunked(text))) {
        collected.push(collectScan(piece, repo, lexicons));
        await maybeYield(piece.length);
      }
      const merged = new Map;
      for (const ref of finishScan(collected))
        mergeDetailed(merged, ref);
      for (const ref of commandRefs)
        mergeDetailed(merged, ref);
      return [...merged.values()];
    }
    const source = stripCodeChunked(text);
    const collected = [];
    for (const piece of splitPieces(source)) {
      collected.push(collectScan(piece, repo, lexicons));
      await maybeYield(piece.length);
    }
    return finishScan(collected);
  };
  const addBlock = async (text, tier, isCommand = false) => {
    const detailed = await scanText(text, isCommand);
    const listed = listedRunKeys(detailed);
    for (const ref of detailed)
      if (!listed.has(refKey(ref)))
        put(ref, tier);
  };
  for (const text of buckets.user)
    await addBlock(text, "user");
  for (const text of buckets.commands)
    await addBlock(text, "command", true);
  for (const text of buckets.prose)
    await addBlock(text, "prose");
  for (const output of buckets.outputs)
    for (const text of output.texts) {
      const detailed = await scanText(text, false);
      const listed = listedRunKeys(detailed);
      const refs = detailed.filter((ref) => !listed.has(refKey(ref)));
      const perKind = new Map;
      for (const ref of refs) {
        const group = ref.kind ?? "bare";
        perKind.set(group, (perKind.get(group) ?? 0) + 1);
      }
      for (const ref of refs) {
        const group = ref.kind ?? "bare";
        if ((perKind.get(group) ?? 0) < listingThreshold)
          put(ref, "output");
      }
    }
  const refs = [...byKey.values()];
  const wanted = new Set(refs.map((ref) => refKey(ref)));
  const snippets = new Map;
  const consider = async (text, command, isCommand = false) => {
    if (snippets.size >= wanted.size)
      return;
    if (text.length <= CHUNK_CHARS) {
      const scanned = isCommand ? scanCommandDetailed(text, repo, lexicons) : scanDetailed(text, repo, lexicons);
      for (const ref of scanned) {
        const key = refKey(ref);
        if (wanted.has(key) && !snippets.has(key))
          snippets.set(key, { text, ...command ? { command } : {} });
      }
      await maybeYield(text.length);
      return;
    }
    for (const piece of splitPieces(stripCodeChunked(text))) {
      if (snippets.size >= wanted.size)
        return;
      const scanned = isCommand ? scanCommandDetailed(piece, repo, lexicons) : scanDetailed(piece, repo, lexicons);
      for (const ref of scanned) {
        const key = refKey(ref);
        if (wanted.has(key) && !snippets.has(key))
          snippets.set(key, { text: piece, ...command ? { command } : {} });
      }
      await maybeYield(piece.length);
    }
  };
  for (const text of buckets.user)
    await consider(text);
  for (const text of buckets.prose)
    await consider(text);
  for (const output of buckets.outputs)
    for (const text of output.texts)
      await consider(text, output.command);
  for (const text of buckets.commands)
    await consider(text, undefined, true);
  return { refs, snippets };
};

// src/candidates/filtering.ts
var bareSurvives = (judged, base, number, hydratedKinds) => {
  if (!judged)
    return true;
  if (hydratedKinds.length === 0)
    return judged.get(`${base}#${number}`) !== false;
  return hydratedKinds.some((kind) => {
    const k = `${base}#${kind}${number}`;
    return !judged.has(k) || judged.get(k) !== false;
  });
};
var bareKindKept = (judged, base, number, kind) => !judged || judged.get(`${base}#${kind}${number}`) !== false;

// src/providers/decision-catalog.ts
var catalog = {
  opencode: {
    defaultModel: "jev-1.13",
    knownModels: ["jev-1.13", "jev-1.13-free", "gpt-6-luna-decision", "gemini-decision-1"],
    authoritativeList: false
  },
  openrouter: {
    defaultModel: "typesafe/jev-1.14",
    knownModels: [
      "typesafe/jev-1.13",
      "typesafe/jev-1.14",
      "openai/gpt-6-luna-decisions",
      "google/gemini-decision-1",
      "cloudflare/clef",
      "cloudflare/clef-flash",
      "cloudflare/clef-omni",
      "cloudflare/clairic"
    ],
    authoritativeList: true
  },
  openai: {
    defaultModel: "gpt-6-luna-decision",
    knownModels: ["gpt-6-luna-decision"],
    authoritativeList: true
  },
  google: {
    defaultModel: "gemini-decision-1",
    knownModels: ["gemini-decision-1"],
    authoritativeList: false
  }
};
var DEFAULT_DECISION_PROVIDER_ID = "opencode";
var decisionProviderIds = () => Object.keys(catalog);
var defaultModelForProvider = (providerID) => catalog[providerID]?.defaultModel;
var decisionProviderLabel = (providerID) => {
  switch (providerID) {
    case "opencode":
      return "Console";
    case "openrouter":
      return "OpenRouter";
    case "openai":
      return "OpenAI";
    case "google":
      return "Google";
    default:
      return providerID;
  }
};

// src/gui/provider-options.ts
var CUSTOM_PROVIDER = "__custom";
var mergeProviderOptions = (args) => {
  const stored = args.stored.trim();
  const ids = [...new Set([...args.catalogIds, ...args.discoveredIds])];
  const options = [
    ...ids.map((id) => ({ value: id, label: args.labels(id) })),
    { value: CUSTOM_PROVIDER, label: args.labels(CUSTOM_PROVIDER) }
  ];
  const known = ids.includes(stored);
  return {
    options,
    selectValue: !stored ? args.fallback : known ? stored : CUSTOM_PROVIDER,
    showCustomInput: stored !== "" && !known
  };
};
var resolveCustomCommit = (raw, knownIds) => {
  const v = raw.trim();
  if (!v)
    return { store: undefined, forced: false };
  return knownIds.includes(v) ? { store: v, forced: false } : { store: v, forced: true };
};

// src/candidates/model-id.ts
var MODEL_ID_MAX_LENGTH = 128;
var BASE_PATTERN = /^(?:[A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9])$/;
var VARIANT_PATTERN = /^[A-Za-z0-9._-]+$/;
var validateModelSyntax = (model) => {
  const trimmed = model.trim();
  if (!trimmed)
    return { ok: false, reason: "empty: leave blank to use the provider default" };
  if (trimmed.length > MODEL_ID_MAX_LENGTH)
    return { ok: false, reason: `too long: ${trimmed.length} characters (max ${MODEL_ID_MAX_LENGTH})` };
  if (/\s/.test(trimmed))
    return { ok: false, reason: "must not contain spaces" };
  if (trimmed.includes("://"))
    return { ok: false, reason: "looks like a URL: enter the model ID, not an endpoint" };
  const colon = trimmed.indexOf(":");
  const head = colon === -1 ? trimmed : trimmed.slice(0, colon);
  const tail = colon === -1 ? "" : trimmed.slice(colon + 1);
  if (colon !== -1 && (trimmed.indexOf(":", colon + 1) !== -1 || !VARIANT_PATTERN.test(tail)))
    return { ok: false, reason: "at most one :variant suffix (e.g. model:free)" };
  if (head.includes("//"))
    return { ok: false, reason: "must not contain //" };
  if (!BASE_PATTERN.test(head))
    return { ok: false, reason: "use letters, numbers, dot, dash, underscore, slash (e.g. jev-1.13, typesafe/jev-1.13)" };
  return { ok: true };
};

// src/candidates/mention-evidence.ts
var mentionEvidence = (refs, entities, judged) => {
  const out = new Set;
  for (const ref of refs) {
    if (ref.tier === "output")
      continue;
    if (ref.kind === "pr" && ref.repo) {
      const base = repoKey(ref.repo);
      if (judged?.get(`${base}#pr${ref.number}`) === false)
        continue;
      const entity = entities[`${base}#pr${ref.number}`];
      if (entity?.kind === "pr")
        out.add(entityKey(entity));
      continue;
    }
    if (!ref.kind && ref.repo) {
      const base = repoKey(ref.repo);
      if (!bareKindKept(judged, base, ref.number, "pr"))
        continue;
      const entity = entities[`${base}#pr${ref.number}`];
      if (entity?.kind === "pr")
        out.add(entityKey(entity));
    }
  }
  return out;
};

// src/candidates/created.ts
var NON_CREATION_FLAGS = /(?:\s|^)(?:--help|-h|--dry-run)\b/;
var hasUnquotedSeparator = (command) => {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (const char of command) {
    if (inSingle) {
      if (char === "'")
        inSingle = false;
      continue;
    }
    if (inDouble) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"')
        inDouble = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'") {
      inSingle = true;
      continue;
    }
    if (char === '"') {
      inDouble = true;
      continue;
    }
    if (char === ";" || char === "|" || char === "&" || char === `
`)
      return true;
  }
  return false;
};
var PLAIN_URL_ONLY = /^https?:\/\/\S+\s*$/;
var prCreateRefsForOutput = (output, lexicons) => {
  if (!output.command)
    return [];
  if (NON_CREATION_FLAGS.test(output.command))
    return [];
  if (hasUnquotedSeparator(output.command))
    return [];
  const matching = lexicons.filter((lexicon) => lexicon.creationCommand?.test(output.command));
  if (matching.length === 0)
    return [];
  const nonEmpty = output.texts.map((text) => text.trim()).filter((text) => text.length > 0);
  if (nonEmpty.length !== 1 || !PLAIN_URL_ONLY.test(nonEmpty[0]))
    return [];
  const found = new Map;
  for (const lexicon of matching)
    for (const text of output.texts)
      for (const ref of scanDetailed(text, undefined, [lexicon])) {
        if (ref.kind !== "pr" || !ref.repo)
          continue;
        const key = `${ref.repo.host}/${ref.repo.owner}/${ref.repo.repo}#pr${ref.number}`;
        if (!found.has(key)) {
          const { origin: _origin, ...rest } = ref;
          found.set(key, rest);
        }
      }
  if (found.size !== 1)
    return [];
  return [...found.values()];
};
var refDedupeKey = (ref) => `${ref.repo?.host}/${ref.repo?.owner}/${ref.repo?.repo}#pr${ref.number}`;
var prCreateRefsAsync = async (buckets, lexicons = [], yieldNow = async () => {}) => {
  const out = [];
  const seen = new Set;
  let scanned = 0;
  for (const output of buckets.outputs) {
    for (const ref of prCreateRefsForOutput(output, lexicons)) {
      const key = refDedupeKey(ref);
      if (seen.has(key))
        continue;
      seen.add(key);
      out.push(ref);
    }
    scanned += (output.command?.length ?? 0) + output.texts.reduce((sum, text) => sum + text.length, 0);
    if (scanned >= 16384) {
      scanned = 0;
      await yieldNow();
    }
  }
  return out;
};
var readHeadBranch = (segment) => {
  const words = splitTokens(segment);
  for (let i = 0;i < words.length; i++) {
    const word = words[i];
    if (word === "--head" && i + 1 < words.length) {
      const value = words[i + 1];
      if (value.startsWith("-"))
        return;
      return unquoteToken(value);
    }
    if (word.startsWith("--head=")) {
      const value = word.slice("--head=".length);
      if (value.length === 0 || value.startsWith("-"))
        return;
      return unquoteToken(value);
    }
  }
  return;
};
var isTailPipe = (pipePartText) => {
  const tokens = splitTokens(pipePartText);
  return tokens.length === 1 && tokens[0] === "tail" || tokens.length === 2 && tokens[0] === "tail" && /^-\d+$/.test(tokens[1]);
};
var isPushGroup = (pipeParts) => {
  if (pipeParts.length === 0)
    return false;
  if (!/^\s*git\s+push\b/.test(stripQuoted(pipeParts[0])))
    return false;
  return pipeParts.slice(1).every((part) => isTailPipe(part));
};
var isCdGroup = (pipeParts) => pipeParts.length === 1 && /^\s*cd\b/.test(stripQuoted(pipeParts[0]));
var hasBareAmpersand = (command) => {
  for (const { text } of splitTopLevel(command)) {
    const stripped = stripQuoted(text).replace(/2?>&\d*/g, " ");
    if (stripped.includes("&"))
      return true;
  }
  return false;
};
var prCreateBranchLinksForOutput = (output, lexicons) => {
  if (!output.command)
    return [];
  if (NON_CREATION_FLAGS.test(output.command))
    return [];
  if (/`|\$\(/.test(stripQuoted(output.command)))
    return [];
  if (hasBareAmpersand(output.command))
    return [];
  const clauses = splitTopLevel(output.command);
  if (clauses.some((clause) => clause.sep === ";" || clause.sep === `
` || clause.sep === "||"))
    return [];
  const groups = [];
  {
    let pipe = [];
    for (const clause of clauses) {
      pipe.push(clause.text);
      if (clause.sep === "&&" || clause.sep === null) {
        groups.push(pipe);
        pipe = [];
      }
    }
  }
  const createMatches = (firstPart) => lexicons.some((lexicon) => lexicon.creationCommand?.test(stripQuoted(firstPart)) === true);
  const createIdx = groups.findIndex((group) => createMatches(group[0] ?? ""));
  if (createIdx === -1)
    return [];
  if (groups.findIndex((group, i) => i !== createIdx && createMatches(group[0] ?? "")) !== -1)
    return [];
  if (createIdx !== groups.length - 1)
    return [];
  const createParts = groups[createIdx];
  if (!createParts.slice(1).every((part) => isTailPipe(part)))
    return [];
  const before = groups.slice(0, createIdx);
  const prefixOk = before.length === 0 || before.some(isPushGroup) && before.every((group) => isPushGroup(group) || isCdGroup(group));
  if (!prefixOk)
    return [];
  const headBranch = readHeadBranch(createParts[0]);
  if (!headBranch)
    return [];
  const urls = new Map;
  for (const text of output.texts) {
    const trimmed = text.trim();
    if (trimmed.length === 0 || !PLAIN_URL_ONLY.test(trimmed))
      continue;
    for (const ref of scanDetailed(text, undefined, lexicons)) {
      if (ref.kind !== "pr" || !ref.repo)
        continue;
      const key = `${ref.repo.host}/${ref.repo.owner}/${ref.repo.repo}#pr${ref.number}`;
      if (!urls.has(key))
        urls.set(key, { repo: ref.repo, number: ref.number, headBranch });
    }
  }
  if (urls.size !== 1)
    return [];
  return [...urls.values()];
};
var prCreateBranchLinksAsync = async (buckets, lexicons = [], yieldNow = async () => {}) => {
  const out = [];
  const seen = new Set;
  let scanned = 0;
  for (const output of buckets.outputs) {
    for (const link of prCreateBranchLinksForOutput(output, lexicons)) {
      const key = `${link.repo.host}/${link.repo.owner}/${link.repo.repo}#pr${link.number}`;
      if (seen.has(key))
        continue;
      seen.add(key);
      out.push(link);
    }
    scanned += (output.command?.length ?? 0) + output.texts.reduce((sum, text) => sum + text.length, 0);
    if (scanned >= 16384) {
      scanned = 0;
      await yieldNow();
    }
  }
  return out;
};
var validateCreateLinks = (links, pulls) => {
  const keys = [];
  for (const link of links) {
    const pull = pulls.find((candidate) => candidate.number === link.number && repoKey(candidate.repo) === repoKey(link.repo) && candidate.headBranch === link.headBranch);
    if (!pull || pull.state === "closed")
      continue;
    const key = entityKey(pull);
    if (!keys.includes(key))
      keys.push(key);
  }
  return keys;
};

// src/providers/github/lexicon.ts
var OWNER = String.raw`[\w.-]+`;
var REPO = String.raw`[\w.-]+`;
var githubLexicon = {
  provider: "github",
  host: "github.com",
  urls: [
    {
      kind: "issue",
      re: new RegExp(String.raw`https://(?:www\.)?github\.com/(${OWNER})/(${REPO})/issues/(\d+)`, "gi")
    },
    {
      kind: "pr",
      re: new RegExp(String.raw`https://(?:www\.)?github\.com/(${OWNER})/(${REPO})/pull/(\d+)`, "gi")
    },
    {
      kind: "run",
      re: new RegExp(String.raw`https://(?:www\.)?github\.com/(${OWNER})/(${REPO})/actions/runs/(\d+)`, "gi")
    },
    {
      kind: "pr",
      re: new RegExp(String.raw`https://(?:www\.)?github\.com/(${OWNER})/(${REPO})/actions/runs/\d+(?:/[^\s?#]*)?\?[^#\s]*?pr=(\d+)`, "gi")
    }
  ],
  shorthand: { re: new RegExp(String.raw`(?<![\w@/])(${OWNER})/(${REPO})#(\d+)\b`, "g") },
  creationCommand: /^\s*(gh\s+)?pr\s+create\b/i,
  commands: [
    { kind: "pr", invocation: /^\s*gh\s+pr\s+(?:view|checks|comment|checkout|merge|edit|status)\b/i },
    { kind: "issue", invocation: /^\s*gh\s+issue\s+view\b/i },
    { kind: "run", invocation: /^\s*gh\s+run\s+view\b/i }
  ]
};

// src/gui-psy/marks.ts
var marks = { github: "mn-mark" };
var pillIcons = { github: "github" };
var lexicons = [githubLexicon];
var providerByHost = (host) => host ? lexicons.find((lexicon) => lexicon.host === host)?.provider : undefined;
var markIcon = (provider, host) => {
  const resolved = provider ?? providerByHost(host);
  return resolved && resolved in marks ? marks[resolved] : "mn-mark";
};
var pillIcon = (provider) => provider && (provider in pillIcons) ? pillIcons[provider] : "globe";

// src/gui/pill-status.ts
var mergeGlyphDisplay = (display) => ({
  state: display,
  cross: display === "blocked" || display === "conflict"
});
var pillStatusIcon = (state, mergeState, tone) => {
  if (state === "merged")
    return "branch";
  if (state === "closed")
    return "circle-xmark";
  if (state === "open" || state === "draft") {
    if (tone === "danger")
      return "circle-xmark";
    if (tone === "warning") {
      if (mergeState === "blocked" || mergeState === "conflict")
        return "circle-xmark";
      return "circle-exclamation";
    }
    if (mergeState === "ready")
      return "circle-check";
    if (mergeState === "pending")
      return "circle-exclamation";
    if (mergeState === "blocked" || mergeState === "conflict")
      return "circle-xmark";
    if (tone === "success")
      return "circle-check";
    return "circle-exclamation";
  }
  if (tone === "success")
    return "circle-check";
  if (tone === "danger")
    return "circle-xmark";
  return "circle-exclamation";
};
var pillStatusTone = (state, tone) => {
  if (state === "merged") {
    if (tone === "warning" || tone === "danger")
      return tone;
    return "success";
  }
  if (state === "closed")
    return "danger";
  return tone ?? "warning";
};

// src/gui/pill-view.ts
var SHORT_LEN = 24;
var short = (title) => title.length > SHORT_LEN ? `${title.slice(0, SHORT_LEN)}…` : title;
var pillViewForPick = (entry, opts) => {
  const lead = pillLeadOf(entry.chain, entry.reason);
  const run = latestRun(entry.chain.runs);
  const tone = pillStatusTone(lead?.state, chainTone(entry.chain, opts.waitForAllStatusChecks, opts.requireApproval, opts.requireResolvedThreads));
  const mergeStatus = lead?.state === "open" || lead?.state === "draft" ? lead.mergeState : undefined;
  const icon = pillStatusIcon(lead?.state, mergeStatus, tone);
  const pinnedSuffix = entry.reason === "pinned" ? ` · ${opts.t("pill.pinned")}` : "";
  const prefix = lead?.state === "open" && opts.armed ? `${opts.spinFrame} ` : "";
  const dropdown = opts.dropdown ?? true;
  if (lead) {
    if (lead.state === "merged" && !dropdown) {
      const action = opts.t(entry.reason === "pinned" ? "chain.unpin" : "pill.dismiss");
      return {
        icon,
        label: `${prefix}#${lead.number} · ${opts.t("state.merged")}`,
        tone,
        title: `#${lead.number} ${lead.title} · merged${lead.mergedAt === undefined ? "" : ` · ${new Date(lead.mergedAt).toLocaleString()}`} · ${action}`
      };
    }
    const label = lead.state === "merged" ? `${prefix}#${lead.number} · ${opts.t("state.merged")} ▾` : `${prefix}#${lead.number} ${short(lead.title)} ▾`;
    const title = lead.state === "merged" ? `#${lead.number} ${lead.title} · merged${lead.mergedAt === undefined ? "" : ` · ${new Date(lead.mergedAt).toLocaleString()}`}${pinnedSuffix}` : lead.state === "open" || lead.state === "draft" ? `#${lead.number} ${lead.title} · merge ${mergeStatus ?? "unknown"}${lead.reviewState ? ` · reviews ${lead.reviewState}` : ""}${pinnedSuffix}` : `#${lead.number} ${lead.title} · ${lead.state}${pinnedSuffix}`;
    return { icon, label, tone, title };
  }
  const issue = entry.chain.issues[0];
  if (issue) {
    return {
      icon,
      label: `#${issue.number} ${short(issue.title)} ▾`,
      tone,
      title: `#${issue.number} ${issue.title} · issue ${issue.state}${pinnedSuffix}`
    };
  }
  if (run) {
    return {
      icon,
      label: run.status === "succeeded" ? `run #${run.id} ▾` : `run #${run.id} · ${opts.t(`state.${run.status}`)} ▾`,
      tone,
      title: `run #${run.id} · ${run.status}${pinnedSuffix}`
    };
  }
  return;
};
var overflowLabel = (count) => `+${count} more in the sidebar`;
var lastMenuIndex = (picks) => {
  let last = -1;
  picks.forEach((entry, index) => {
    if (pillLeadOf(entry.chain, entry.reason)?.state !== "merged")
      last = index;
  });
  return last;
};
var mergedActionView = (entry, t, waitForAllStatusChecks, requireApproval = false, requireResolvedThreads = false) => pillViewForPick(entry, { waitForAllStatusChecks, requireApproval, requireResolvedThreads, armed: false, spinFrame: "", t, dropdown: false });
var pickableChains = (eligible, dismissed) => eligible.filter((chain) => !dismissed.has(chain.key));
var overflowCount = (eligible, picks) => eligible.filter((chain) => !picks.some((entry) => entry.chain.key === chain.key)).length;
var applyDismissal = (picks, dismissed) => picks.filter((entry) => entry.reason === "pinned" || !dismissed.has(entry.chain.key));

// src/gui/pill-diagnostics.ts
var shortSha = (sha) => sha ? sha.slice(0, 7) : "missing";
var pillPullDiagnostics = (pull) => {
  if (!pull)
    return;
  const checks = pull.statusChecks;
  const checkEvidence = checks ? `${checks.state}@${shortSha(checks.headSha)}` : "missing";
  const resolved = checks?.resolvedQueued?.length ? `+resolved(${checks.resolvedQueued.join(", ")})` : "";
  return `pr#${pull.number} state=${pull.state} merge=${pull.mergeState ?? "unknown"} head=${shortSha(pull.headSha)} checks=${checkEvidence}${resolved}`;
};

// src/gui/refresh-guard.ts
var refreshKeyFor = (id, directory) => `${id}
${directory}`;
var shouldRunAutoRefresh = (activeKey, currentKey) => activeKey !== currentKey;
var shouldClearActiveRefresh = (activeKey, activeGeneration, finishedKey, finishedGeneration) => activeKey === finishedKey && activeGeneration === finishedGeneration;

// src/gui/audit-title.ts
var time = (epoch) => {
  const quantized = Math.floor(epoch / 60000) * 60000;
  const date = new Date(quantized);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
var auditTitle = (entries, pull) => {
  const match = (kind) => entries.find((entry) => entry.kind === kind && entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo));
  const cleanup = latestCleanupOutcome(entries, pull.repo, pull.number);
  const cleanupSuffix = !cleanup ? "" : cleanup.kind === "branch-deleted" ? " · branch deleted" : cleanup.detail ? ` · local cleanup failed (${time(cleanup.at)}) — ${cleanup.detail}` : cleanup.kind === "branch-delete-failed" ? " · branch deletion failed" : ` · local cleanup failed (${time(cleanup.at)})`;
  const merged = match("merged");
  if (merged)
    return `${merged.method ?? "squash"} merged by Muninn (${time(merged.at)})${merged.via === "when-ready" ? " · when ready" : ""}${cleanupSuffix}`;
  if (pull.state !== "merged") {
    const enqueued = match("merge-enqueued");
    const failed = match("merge-failed");
    if (failed && (!enqueued || failed.at >= enqueued.at))
      return `merge failed (${time(failed.at)})${failed.detail ? ` — ${failed.detail}` : ""}`;
    if (enqueued)
      return `added to the merge queue by Muninn (${time(enqueued.at)})${enqueued.via === "when-ready" ? " · when ready" : ""}`;
    return;
  }
  return `merged on the forge — not by Muninn${cleanupSuffix}`;
};

// src/gui-psy/host.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");

// src/gui-psy/history.ts
var dayLabel = (epoch) => new Date(epoch).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
var sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
var MERGED_COLOR = "#8250df";
var kindColor = (state) => {
  if (state === "pr-merged" || state === "merged")
    return MERGED_COLOR;
  if (state === "pr-open" || state === "issue-open" || state === "open" || state === "succeeded")
    return "status-success";
  if (state === "pr-closed" || state === "issue-closed" || state === "closed" || state === "failed")
    return "status-danger";
  if (state === "pr-conflict")
    return "status-danger";
  if (state === "pr-draft" || state === "draft" || state === "queued" || state === "cancelled")
    return "text-weaker";
  if (state === "running")
    return "status-warning";
  return "icon-base";
};
var statusIcon = (status) => status === "succeeded" ? ui.icon("mn-check", { color: "status-success" }) : status === "failed" ? ui.icon("mn-cross", { color: "status-danger" }) : status === "cancelled" ? ui.icon("mn-cancelled", { color: "text-weaker" }) : status === "running" ? ui.loader({}) : ui.icon("mn-queued", { color: "status-warning" });
var pinButton = (pinned, title, onPin) => ui.iconButton({
  size: "small",
  icon: pinned ? "mn-pin-solid" : "mn-pin",
  label: title,
  help: title,
  color: pinned ? "text-interactive" : "text-weaker",
  pressed: pinned,
  onPress: () => onPin()
});
var mergeButton = (chain, pull, handlers, gates) => {
  const { wait, approval, threads } = gates;
  const readyLabel = "Merge now — method and delete-branch follow the pill menu's choices";
  if (handlers.canResume(pull)) {
    const resumeLabel = "Resume checking — a merge you confirmed is still being checked on GitHub";
    return ui.iconButton({
      size: "small",
      icon: "mn-queued",
      color: "status-warning",
      label: resumeLabel,
      help: resumeLabel,
      onPress: () => void handlers.onMerge(pull)
    });
  }
  if (pull.state === "open") {
    if (handlers.isArmed(pull)) {
      const forge = pull.autoMerge ? ` (also on the forge as ${pull.autoMerge})` : "";
      const state = mergeReady(chain, pull, wait, approval, threads) ? "ready — merging on the next check (within ~30s)" : `${mergeWhy(chain, pull, wait, approval, threads)} — will merge when green`;
      const watchedTitle = `Merging when ready${forge}: ${state}. Click to stop.`;
      return ui.box({ onPress: () => void handlers.onArm(pull, false), cursor: "pointer", label: watchedTitle, help: watchedTitle, px: 4, py: 2 }, [ui.loader({})]);
    }
    if (mergeReady(chain, pull, wait, approval, threads)) {
      return ui.iconButton({
        size: "small",
        icon: "mn-check",
        color: "status-success",
        label: readyLabel,
        help: readyLabel,
        onPress: () => void handlers.onMerge(pull)
      });
    }
    if (mergeFailed(chain, pull, wait, approval, threads)) {
      const failedTitle = `${mergeHardBlockWhy(chain, pull, wait, approval, threads) ?? mergeWhy(chain, pull, wait, approval, threads)} — fix this before it can merge`;
      const link = pull.reviewState === "changes_requested" && pull.reviewUrl ? { url: pull.reviewUrl, noun: "the review" } : { url: pull.url, noun: "the PR" };
      const failedLabel = `${failedTitle} · click to open ${link.noun}`;
      return ui.iconButton({
        size: "small",
        icon: pull.reviewState === "changes_requested" ? "mn-review-changes" : "mn-blocker",
        color: "status-danger",
        label: failedLabel,
        help: failedLabel,
        onPress: () => handlers.onOpen(link.url)
      });
    }
    const pendingLabel = `${mergeWhy(chain, pull, wait, approval, threads)} — click to merge when ready (auto-merge)`;
    return ui.iconButton({
      size: "small",
      icon: "mn-queued",
      color: "status-warning",
      label: pendingLabel,
      help: pendingLabel,
      onPress: () => void handlers.onArm(pull, true)
    });
  }
  if (pull.state === "merged" && handlers.canCleanup(pull)) {
    const cleanupLabel = `Clean up local branch ${pull.headBranch}`;
    return ui.iconButton({
      size: "small",
      icon: "mn-cross",
      color: "text-weak",
      label: cleanupLabel,
      help: `Clean up the local checkout and branch for merged PR #${pull.number}`,
      onPress: () => void handlers.onCleanup(pull)
    });
  }
  return null;
};
var copyId = (state, handlers, text, key) => {
  handlers.copyText(text);
  state.copied = key;
  state.notify();
  task.delay(0.9, () => {
    if (state.copied === key) {
      state.copied = null;
      state.notify();
    }
  });
};
var runRow = (run, chain, runIndex, props) => {
  const key = `${chain.key}#${run.id}`;
  const displayName = run.name || `run #${run.id}`;
  const fullTitle = run.name ? `${run.name} (run #${run.id})` : `run #${run.id}`;
  const expanded = props.uiState.expandedRuns.has(key);
  const nodes = [
    ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: 26, key: `run-${run.id}` }, [
      ui.icon(markIcon(run.provider), {
        color: "icon-weak",
        help: "Open run on the forge",
        cursor: "pointer",
        onPress: () => props.handlers.onOpen(run.url)
      }),
      ui.box({ help: props.t(`state.${run.status}`) }, [statusIcon(run.status)]),
      ui.text(displayName, {
        minW: 0,
        size: 13,
        lineHeight: 18,
        color: "text-weak",
        truncate: true,
        grow: 1,
        cursor: "pointer",
        help: `${fullTitle} — click to ${expanded ? "hide" : "show"} checks`,
        onPress: () => {
          if (expanded)
            props.uiState.expandedRuns.delete(key);
          else
            props.uiState.expandedRuns.add(key);
          props.uiState.notify();
        }
      }),
      ui.text(time(run.updatedAt), { size: 11, color: "text-weak", weight: "semibold", mono: true }),
      ...chain.prs.length === 0 && chain.issues.length === 0 && runIndex === 0 ? [pinButton(props.handlers.isPinned(chain), props.t(props.handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => props.handlers.onPin(chain))] : []
    ])
  ];
  if (expanded) {
    for (const check of run.checks) {
      nodes.push(ui.row({ align: "center", gap: 8, py: 2, pl: 52, pr: 10, key: `check-${check.name}` }, [
        ui.box({ help: props.t(`state.${check.status}`) }, [statusIcon(check.status)]),
        ui.text(check.name, { size: 12, color: "text-weak", truncate: true, grow: 1, help: check.name })
      ]));
    }
  }
  return nodes;
};
var renderHistory = (props) => {
  const { handlers, t } = props;
  const sections = [];
  sections.push(ui.row({ align: "center", gap: 6, pt: 2, px: 4, pb: 10, key: "head" }, [
    ui.icon(markIcon(undefined, props.repo?.host), { color: "icon-weak" }),
    ui.text(props.repo ? `${props.repo.owner}/${props.repo.repo}` : t("repo.reading"), {
      size: 13,
      color: "text-base",
      mono: true,
      truncate: true
    }),
    ...props.branch ? [
      ui.spacer({}),
      ui.box({ fill: "surface-1", radius: 5, px: 7, py: 2 }, [
        ui.text(props.branch, { size: 12.5, color: "text-weak", mono: true })
      ])
    ] : []
  ]));
  if (props.repo && !props.authenticated) {
    sections.push(ui.text(t("auth.note"), { size: 10.5, color: "text-weaker", px: 4, pb: 8, key: "auth" }));
    if (props.unresolved > 0) {
      sections.push(ui.text(t("auth.unresolved", { count: props.unresolved }), { size: 10.5, color: "status-warning", px: 4, pb: 8, key: "unresolved" }));
    }
  }
  if (props.error) {
    sections.push(ui.row({ align: "center", gap: 6, px: 4, pb: 8, key: "error" }, [
      ui.text(t("panel.error", { message: props.error }), { size: 10.5, color: "status-warning", grow: 1, wrap: true }),
      ui.button({
        text: props.uiState.copied === "error" ? t("panel.error.copied") : t("panel.error.copy"),
        size: "small",
        variant: "ghost",
        help: t("panel.error.copy"),
        onPress: () => copyId(props.uiState, handlers, props.error ?? "", "error")
      })
    ]));
  }
  if (props.chains.length === 0) {
    sections.push(props.repo ? ui.col({ gap: 2, px: 4, py: 4, key: "empty" }, [
      ui.text(t("empty.title"), { size: 11, color: "text-weak", weight: "semibold" }),
      ui.text(t("empty.body"), { size: 11, color: "text-weaker", wrap: true })
    ]) : ui.text(props.sessionReady ? t("repo.none") : t("repo.reading"), { size: 11, color: "text-weaker", px: 4, py: 4, key: "empty" }));
  }
  const gates = {
    wait: handlers.waitForAllStatusChecks(),
    approval: handlers.requireApproval(),
    threads: handlers.requireResolvedThreads()
  };
  const activityByPull = new Map;
  for (const entry of handlers.activityEntries()) {
    const key = `${repoKey(entry.repo)}#${entry.number}`;
    const list = activityByPull.get(key);
    if (list)
      list.push(entry);
    else
      activityByPull.set(key, [entry]);
  }
  props.chains.forEach((chain, index) => {
    if (index === 0 || !sameDay(props.chains[index - 1].updatedAt, chain.updatedAt)) {
      sections.push(ui.text(dayLabel(chain.updatedAt).toUpperCase(), {
        size: 10,
        color: "text-weaker",
        weight: "semibold",
        px: 4,
        pt: 10,
        pb: 6,
        key: `day-${chain.key}`
      }));
    }
    const tone = chainTone(chain, gates.wait, gates.approval, gates.threads);
    const rows = [];
    chain.prs.forEach((pull, prIndex) => {
      const lead = prIndex === 0;
      const collapsed = props.uiState.collapsedChains.has(chain.key);
      const audit = auditTitle(activityByPull.get(`${repoKey(pull.repo)}#${pull.number}`) ?? [], pull);
      const glyph = mergeGlyphDisplay(mergeDisplayState(chain, pull, gates.wait, gates.approval, gates.threads));
      const conflicted = prConflicted(pull);
      const kindState = conflicted ? "pr-conflict" : `pr-${pull.state}`;
      const showMergeState = pull.state === "open" || pull.state === "draft" || pull.state === "merged" || audit !== undefined;
      const mergeTitle = audit ?? `merge: ${glyph.state}${pull.reviewState ? ` · reviews: ${pull.reviewState}` : ""}${handlers.isArmed(pull) ? " · Muninn is watching" : ""}`;
      const mergeIcon = glyph.cross ? "mn-cross" : glyph.state === "unknown" ? "mn-unknown" : "mn-merge";
      const mergeColor = glyph.state === "merged" ? MERGED_COLOR : glyph.state === "ready" ? "status-success" : glyph.state === "blocked" || glyph.state === "conflict" ? "status-danger" : glyph.state === "pending" ? "status-warning" : handlers.isArmed(pull) ? "status-success" : "text-weaker";
      const copiedKey = `p${chain.key}${pull.number}`;
      const rowChildren = [
        ui.icon(markIcon(pull.provider), {
          color: "icon-weak",
          ...lead ? { help: "Open PR on the forge", cursor: "pointer", onPress: () => handlers.onOpen(pull.url) } : {}
        }),
        ui.box({ help: t(conflicted ? "state.pr-conflict" : `state.${pull.state}`) }, [
          ui.icon(pull.state === "merged" ? "mn-merged" : conflicted ? "mn-pull-conflict" : "mn-pull", { color: kindColor(kindState) })
        ])
      ];
      if (showMergeState) {
        rowChildren.push(ui.box({ help: mergeTitle }, [ui.icon(mergeIcon, { color: mergeColor })]));
      }
      rowChildren.push(ui.text(props.uiState.copied === copiedKey ? "✓" : `#${pull.number}`, {
        size: 12.5,
        color: props.uiState.copied === copiedKey ? "status-success" : "text-base",
        mono: true,
        weight: "semibold",
        cursor: "copy",
        help: "Click to copy PR URL",
        onPress: () => copyId(props.uiState, handlers, pull.url, copiedKey)
      }), ui.text(pull.title || `#${pull.number}`, {
        minW: 0,
        size: 13,
        lineHeight: 18,
        color: "text-weak",
        truncate: true,
        grow: 1,
        cursor: lead ? "pointer" : "default",
        help: lead ? collapsed ? "Show group runs" : "Hide group runs" : pull.title || `#${pull.number}`,
        onPress: () => {
          if (lead) {
            if (collapsed)
              props.uiState.collapsedChains.delete(chain.key);
            else
              props.uiState.collapsedChains.add(chain.key);
            props.uiState.notify();
          } else {
            handlers.onOpen(pull.url);
          }
        }
      }));
      const button = mergeButton(chain, pull, handlers, gates);
      if (button)
        rowChildren.push(button);
      if (lead) {
        rowChildren.push(pinButton(handlers.isPinned(chain), t(handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => handlers.onPin(chain)));
      }
      rows.push(ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: lead ? 12 : 26, radius: 7, hover: "surface-hover", key: `pr-${pull.number}` }, rowChildren));
    });
    chain.issues.forEach((issue, issueIndex) => {
      const copiedKey = `i${chain.key}${issue.number}`;
      const rowChildren = [
        ui.icon(markIcon(issue.provider), { color: "icon-weak" }),
        ui.box({ help: t(`state.${issue.state}`) }, [
          ui.icon("mn-issue", { color: kindColor(`issue-${issue.state}`) })
        ]),
        ui.text(props.uiState.copied === copiedKey ? "✓" : `#${issue.number}`, {
          size: 12.5,
          color: props.uiState.copied === copiedKey ? "status-success" : "text-base",
          mono: true,
          weight: "semibold",
          cursor: "copy",
          help: "Click to copy",
          onPress: () => copyId(props.uiState, handlers, `#${issue.number}`, copiedKey)
        }),
        ui.text(issue.title || `#${issue.number}`, {
          minW: 0,
          size: 13,
          lineHeight: 18,
          color: "text-weak",
          truncate: true,
          grow: 1,
          cursor: "pointer",
          help: issue.title || `#${issue.number}`,
          onPress: () => handlers.onOpen(issue.url)
        })
      ];
      if (chain.prs.length === 0 && issueIndex === 0) {
        rowChildren.push(pinButton(handlers.isPinned(chain), t(handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => handlers.onPin(chain)));
      }
      rows.push(ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: 26, radius: 7, hover: "surface-hover", key: `issue-${issue.number}` }, rowChildren));
    });
    if (!props.uiState.collapsedChains.has(chain.key)) {
      chain.runs.forEach((run, runIndex) => rows.push(...runRow(run, chain, runIndex, props)));
    }
    if (chain.prs.length > 0 && chain.issues.length > 0) {
      rows.push(ui.box({ px: 12, pt: 5, pb: 6, key: "closes" }, [
        ui.text(`Closes ${chain.issues.map((issue) => `#${issue.number}`).join(", ")}`, { size: 11.5, color: "text-weaker" })
      ]));
    }
    sections.push(ui.col({
      fill: "bg-weak",
      radius: 10,
      py: 2,
      mb: 8,
      border: tone === "danger" ? "status-danger" : "border-weak",
      borderWidth: 1,
      key: `chain-${chain.key}`
    }, rows));
  });
  if (props.showDebug) {
    sections.push(ui.box({
      px: 12,
      pt: 6,
      cursor: "pointer",
      help: "Click to copy diagnostics",
      border: "border-weak",
      borderWidth: 1,
      onPress: () => handlers.copyText(props.debug),
      key: "debug"
    }, [
      ui.col({ gap: 1 }, [
        ...props.debug.split(" · ").map((segment, i) => ui.text(segment, { size: 9.5, color: "text-weaker", mono: true, wrap: true, key: `dbg-${i}` })),
        ui.text("click to copy", { size: 9.5, color: "text-weaker", mono: true, key: "dbg-copy" })
      ])
    ]));
  }
  return ui.col({ w: "full", gap: 0 }, sections);
};

// src/gui-psy/client.ts
var rpcOutput = (json) => json !== null && typeof json === "object" && ("output" in json) ? json.output : json;
var sessionDirectoryOf = (json) => {
  if (json === null || typeof json !== "object")
    return;
  const body = json;
  const directory = body.data?.location?.directory ?? body.location?.directory;
  return typeof directory === "string" ? directory : undefined;
};
var createClient = (server) => {
  const query = (params) => {
    const parts = params.filter((entry) => entry[1] !== undefined).map(([key, value]) => `${key}=${server.EncodeUri(String(value))}`);
    return parts.length > 0 ? `?${parts.join("&")}` : "";
  };
  const get = async (path) => {
    const res = await server.RequestAsync("GET", path);
    if (!res.ok)
      throw new Error(res.error ?? `GET ${path} failed (${res.status})`);
    return res.json;
  };
  const post = async (path, body) => {
    const res = await server.RequestAsync("POST", path, body);
    if (!res.ok)
      throw new Error(res.error ?? `POST ${path} failed (${res.status})`);
  };
  return {
    rpc: async (method, input) => {
      const res = await server.RpcAsync("muninn", method, input);
      if (!res.ok)
        throw new Error(res.error ?? `Muninn RPC ${method} failed (${res.status})`);
      return rpcOutput(res.json);
    },
    projectList: () => get("/api/project"),
    sessionPage: async (projectID, cursor) => {
      const page = await get(`/api/session${query([
        ["project", projectID],
        ["limit", 100],
        ["cursor", cursor]
      ])}`);
      return {
        data: page.data.map((row) => ({
          id: row.id,
          directory: row.location?.directory ?? "",
          parentID: row.parentID,
          outcome: row.outcome,
          time: { busy: row.time?.busy, idle: row.time?.idle, archived: row.time?.archived }
        })),
        next: page.cursor?.next ?? undefined
      };
    },
    worktreeList: async (projectID) => {
      const trees = await get(`/api/worktree${query([["projectID", projectID]])}`);
      return trees.map((tree) => tree.directory);
    },
    vcsBranch: async (directory) => {
      const vcs = await get(`/api/vcs?location[directory]=${server.EncodeUri(directory)}`);
      return vcs.data?.branch?.current ?? "";
    },
    sessionMessages: async (sessionID) => {
      const all = [];
      const seen = new Set;
      let cursor;
      for (let page = 0;page < 200; page++) {
        const result = await get(`/api/session/${server.EncodeUri(sessionID)}/message${query([
          ["limit", 200],
          ["order", cursor === undefined ? "asc" : undefined],
          ["cursor", cursor]
        ])}`);
        all.push(...result.data);
        const next = result.cursor?.next ?? undefined;
        if (!next || seen.has(next))
          break;
        seen.add(next);
        cursor = next;
      }
      return all;
    },
    decisionProviderIDs: async () => {
      const out = await get(`/api/model${query([["types", "decision"]])}`);
      return [...new Set(out.data.map((model) => model.providerID))];
    },
    sessionDirectory: async (sessionID) => {
      const body = await get(`/api/session/${server.EncodeUri(sessionID)}`);
      return sessionDirectoryOf(body);
    },
    sessionMove: (sessionID, directory) => post(`/api/session/${server.EncodeUri(sessionID)}/move`, { directory }),
    worktreeRefresh: (projectID) => post("/api/worktree/refresh", { projectID })
  };
};

// src/gui-psy/fetch-retry.ts
var MAX_FETCH_RETRIES = 5;
var initialFetchRetryState = () => ({ count: 0, sessionID: "", version: -1 });
var recordFetchFailure = (state, sessionID, version) => {
  const base = state.sessionID === sessionID && state.version === version ? state.count : 0;
  const count = base + 1;
  return { state: { count, sessionID, version }, schedule: count <= MAX_FETCH_RETRIES };
};
var fetchBlocked = (state, sessionID, version, retryPending) => state.sessionID === sessionID && state.version === version && (retryPending || state.count > MAX_FETCH_RETRIES);

// src/gui-psy/stores.ts
var DEFAULT_SETTINGS = {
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
  candidateProviderID: DEFAULT_DECISION_PROVIDER_ID
};
var createStores = (store) => ({
  cache: store.Value("cache", { entries: {}, at: {} }),
  branchRuns: store.Value("branchRuns", { entries: {}, at: {} }),
  settings: store.Value("settings", { ...DEFAULT_SETTINGS }),
  armed: store.Value("armed", { entries: [] }),
  activity: store.Value("activity", { entries: [] }),
  pinned: store.Value("pinned", {}),
  declinedCleanups: store.Value("declinedCleanups", { entries: [] }),
  pendingCleanups: store.Value("pendingCleanups", { entries: [] })
});
var updateStore = (value, mutate) => {
  const draft = value.Get();
  mutate(draft);
  value.Set(draft);
};

// src/gui-psy/window.ts
var HYDRATE_DEBOUNCE_MS = 600;
var MERGE_CONFIRM_GRACE_MS = 60000;
var EMPTY_CREATED = new Set;
var setup = (ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const storeService = ctx.GetService("Store");
  const Toast = ctx.GetService("Toast");
  const Dialog = ctx.GetService("Dialog");
  const Layout = ctx.GetService("Layout");
  const sys = ctx.GetService("System");
  const I18n = ctx.GetService("I18n");
  const App = ctx.GetService("App");
  const stores = createStores(storeService);
  const client = createClient(Server);
  const rpcCall = (method, input) => client.rpc(method, input);
  const t = (key, args) => I18n.T(key, args);
  const changed = ctx.CreateSignal();
  const slowSpots = [];
  const diagnosticsStore = storeService.Value("diagnostics", {});
  let currentPhase;
  let lastPersistAt = 0;
  const persistDiagnostics = (force = false) => {
    const now = sys.Now();
    if (!force && now - lastPersistAt < 250)
      return;
    lastPersistAt = now;
    diagnosticsStore.Set({
      slow: slowSpots.filter((spot) => !spot.label.startsWith("died-in:") && spot.label !== "fetch-transcript" && spot.label !== "extract"),
      ...currentPhase ? { phase: currentPhase } : {}
    });
  };
  const setPhase = (label) => {
    if (currentPhase === label)
      return;
    const prefixChanged = currentPhase === undefined || currentPhase.split(":")[0] !== label.split(":")[0];
    currentPhase = label;
    persistDiagnostics(prefixChanged);
  };
  const clearPhase = (label) => {
    if (currentPhase === undefined || label !== undefined && currentPhase !== label && !currentPhase.startsWith(`${label}:`))
      return;
    currentPhase = undefined;
    persistDiagnostics(true);
  };
  const recordSlow = (label, startedAt) => {
    const ms = Math.round(sys.Now() - startedAt);
    if (ms <= 50)
      return;
    slowSpots.push({ label, ms });
    if (slowSpots.length > 3)
      slowSpots.shift();
    persistDiagnostics(true);
  };
  const timedSync = (label, run) => {
    const startedAt = sys.Now();
    const marked = currentPhase === undefined;
    if (marked)
      setPhase(label);
    try {
      return run();
    } finally {
      recordSlow(label, startedAt);
      if (marked)
        clearPhase(label);
    }
  };
  {
    const persisted = diagnosticsStore.Get();
    for (const spot of persisted.slow ?? [])
      if (!spot.label.startsWith("died-in:") && spot.label !== "fetch-transcript" && spot.label !== "extract")
        slowSpots.push(spot);
    if (persisted.phase)
      slowSpots.push({ label: `died-in:${persisted.phase}`, ms: 0 });
    while (slowSpots.length > 3)
      slowSpots.shift();
    persistDiagnostics(true);
  }
  let disposed = false;
  const disposers = [];
  const onCleanup = (dispose) => {
    disposers.push(dispose);
  };
  ctx.Disposing.Connect(() => {
    disposed = true;
    for (const dispose of disposers)
      dispose();
  });
  let windowVisibleState = true;
  const signal = (initial) => {
    let value = initial;
    return [
      () => value,
      (next) => {
        value = typeof next === "function" ? next(value) : next;
        changed.Fire();
      }
    ];
  };
  const createMemo = (read) => read;
  const later = (run, ms) => task.delay(ms / 1000, () => {
    run();
  });
  const cancelLater = (handle) => {
    handle?.cancel();
  };
  const EMPTY_MESSAGES = [];
  let projectedMessages = EMPTY_MESSAGES;
  let projectedFor = "";
  const windowId = sys.RandomId();
  const windowVisible = () => windowVisibleState;
  ctx.AddCommand({
    id: "api-telemetry",
    title: t("command.apiTelemetry"),
    run: async () => {
      const snapshot = await rpcCall("telemetry", {}).catch(() => {
        return;
      });
      if (!snapshot) {
        toast({ title: "API telemetry unavailable", description: "The server could not be reached.", variant: "error" });
        return;
      }
      sys.CopyText(JSON.stringify(snapshot, null, 2));
      toast({
        title: "API telemetry copied",
        description: `${snapshot.counters.reduce((sum, row) => sum + row.count, 0)} calls · ${snapshot.detail.length} rows · ${snapshot.partial ? "partial sample" : "complete"}`,
        variant: "success"
      });
    }
  });
  const traceFor = (operation, trigger, cadence = "single") => ({
    operation,
    trigger,
    cadence,
    windowId,
    ...session()?.id ? { sessionId: session().id } : {}
  });
  let meta = {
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
    stats: null
  };
  const setMeta = (arg, value) => {
    if (typeof arg === "string")
      meta = { ...meta, [arg]: value };
    else if (typeof arg === "function")
      meta = { ...meta, ...arg(meta) };
    else
      meta = { ...meta, ...arg };
    changed.Fire();
  };
  const DAY_MS = 24 * 60 * 60 * 1000;
  const retentionMs = () => Math.max(1, Math.round(stores.settings.Get().retentionDays)) * DAY_MS;
  const cached = () => {
    const cache = stores.cache.Get();
    const entries = cache.entries;
    const { at } = cache;
    const cutoff = Date.now() - retentionMs();
    const fresh = {};
    for (const [key, entity] of Object.entries(entries))
      if ((at[key] ?? Date.now()) > cutoff)
        fresh[key] = entity;
    return fresh;
  };
  let entities = cached();
  const setEntities = (next) => {
    entities = typeof next === "function" ? next(entities) : next;
    changed.Fire();
  };
  let entitiesListCache;
  const entityLists = () => {
    if (!entitiesListCache || entitiesListCache.entities !== entities) {
      const all = Object.values(entities);
      entitiesListCache = { entities, all, pulls: all.filter((entity) => entity.kind === "pr") };
    }
    return entitiesListCache;
  };
  const ordinary = (entity) => !(entity.kind === "pr" && entity.associationOnly === true);
  const merge = (hydrated) => {
    if (hydrated.length === 0) {
      const cache = stores.cache.Get();
      const cutoff = Date.now() - retentionMs();
      if (Object.values(cache.at).some((stamped) => stamped < cutoff))
        updateStore(stores.cache, (draft) => {
          for (const [key, stamped] of Object.entries(draft.at))
            if (stamped < cutoff) {
              delete draft.entries[key];
              delete draft.at[key];
            }
        });
      return;
    }
    const carried = (previous, entity) => entity.kind === "pr" && previous?.kind === "pr" ? preservePrEvidence(previous, entity) : entity;
    setEntities((previous) => {
      const next = { ...previous };
      for (const entity of hydrated) {
        if (!ordinary(entity) && next[entityKey(entity)] !== undefined)
          continue;
        next[entityKey(entity)] = carried(next[entityKey(entity)], entity);
      }
      return next;
    });
    updateStore(stores.cache, (draft) => {
      const cutoff = Date.now() - retentionMs();
      for (const [key, stamped] of Object.entries(draft.at))
        if (stamped < cutoff) {
          delete draft.entries[key];
          delete draft.at[key];
        }
      for (const entity of hydrated) {
        if (!ordinary(entity) && draft.entries[entityKey(entity)] !== undefined)
          continue;
        const previous = draft.entries[entityKey(entity)];
        draft.entries[entityKey(entity)] = carried(previous, entity);
        const wasCarried = entity.kind === "pr" && previous?.kind === "pr" && evidenceWasCarried(previous, entity);
        if (!wasCarried)
          draft.at[entityKey(entity)] = Date.now();
      }
    });
  };
  const notePendingCleanup = (pull, opts) => {
    const current = opts.origin ?? session();
    if (!current)
      return;
    updateStore(stores.pendingCleanups, (draft) => {
      const cutoff = Date.now() - retentionMs();
      const entries = draft.entries.filter((entry) => entry.at >= cutoff);
      const existing = entries.find((entry) => entry.sessionID === current.id && entry.directory === current.directory && entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo));
      if (existing) {
        if (!opts.insertOnly) {
          const fields = pendingCleanupFields(existing, opts);
          existing.headSha = pull.headSha;
          existing.at = Date.now();
          if (fields.armID !== undefined)
            existing.armID = fields.armID;
          if (opts.armID !== undefined)
            delete existing.confirmationRequired;
        }
      } else {
        entries.push({ repo: pull.repo, number: pull.number, headSha: pull.headSha, sessionID: current.id, directory: current.directory, ...opts.armID !== undefined ? { armID: opts.armID } : {}, ...opts.confirmationRequired ? { confirmationRequired: true } : {}, at: Date.now() });
      }
      draft.entries = entries.slice(-32);
    });
  };
  const dropPendingCleanup = (pull, origin) => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) => entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo) || entry.sessionID !== origin.id || entry.directory !== origin.directory);
    });
  };
  const dropPendingCleanupForArm = (pull, armID) => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) => entry.armID !== armID || entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo));
    });
  };
  const dropSupersededArmGrants = (pull, keepArmID) => {
    updateStore(stores.pendingCleanups, (draft) => {
      draft.entries = draft.entries.filter((entry) => entry.number !== pull.number || repoKey(entry.repo) !== repoKey(pull.repo) || entry.armID === undefined || entry.armID === keepArmID);
    });
  };
  let landedByKey = new Map;
  const reconcilePendingArmGrants = (landed) => {
    landedByKey = new Map(landed.map((entry) => [`${repoKey(entry.repo)}#${entry.number}`, entry.armID]));
  };
  const pendingFor = (pull, origin) => stores.pendingCleanups.Get().entries.find((entry) => entry.sessionID === origin.id && entry.directory === origin.directory && entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo) && entry.at >= Date.now() - retentionMs());
  const pendingEntryForSession = (pull, sessionID) => stores.pendingCleanups.Get().entries.find((entry) => entry.sessionID === sessionID && entry.number === pull.number && repoKey(entry.repo) === repoKey(pull.repo) && entry.at >= Date.now() - retentionMs());
  const unverifiedTransitions = new Set;
  const stashKeyFor = (current, key) => `${current.id}\x00${current.directory}\x00${key}`;
  const noteObservedMergeTransitions = (incoming, verified) => {
    const current = session();
    for (const entity of incoming) {
      if (entity.kind !== "pr" || entity.state !== "merged")
        continue;
      const previous = entities[entityKey(entity)];
      if (previous?.kind !== "pr" || previous.state !== "open" && previous.state !== "draft")
        continue;
      const liveMatch = meta.repo !== null && repoKey(entity.repo) === repoKey(meta.repo) && entity.headBranch === meta.branch && entity.headSha === meta.headSha;
      if (liveMatch) {
        if (current)
          unverifiedTransitions.delete(stashKeyFor(current, entityKey(entity)));
        notePendingCleanup(entity, {});
      } else if (!verified) {
        if (current) {
          unverifiedTransitions.add(stashKeyFor(current, entityKey(entity)));
          if (unverifiedTransitions.size > 64)
            unverifiedTransitions.delete(unverifiedTransitions.values().next().value);
        }
      } else if (current) {
        unverifiedTransitions.delete(stashKeyFor(current, entityKey(entity)));
      }
    }
  };
  const drainUnverifiedTransitions = (origin, repo, branch, headSha) => {
    if (unverifiedTransitions.size === 0 || !branch || !headSha)
      return;
    const prefix = stashKeyFor(origin, "");
    for (const composite of [...unverifiedTransitions]) {
      if (!composite.startsWith(prefix))
        continue;
      unverifiedTransitions.delete(composite);
      const entity = entities[composite.slice(prefix.length)];
      if (entity?.kind !== "pr" || entity.state !== "merged")
        continue;
      if (repoKey(entity.repo) !== repoKey(repo))
        continue;
      if (entity.headBranch !== branch || entity.headSha !== headSha)
        continue;
      notePendingCleanup(entity, { origin });
    }
  };
  const resumeStalePendingCleanups = (args) => {
    if (!args.branch || !args.headSha)
      return;
    const now = Date.now();
    let stamps;
    for (const entity of entityLists().all) {
      if (entity.kind !== "pr" || entity.state !== "merged")
        continue;
      if (repoKey(entity.repo) !== repoKey(args.repo))
        continue;
      if (entity.headBranch !== args.branch || entity.headSha !== args.headSha)
        continue;
      if (autoCleanupDeclined(entity))
        continue;
      if (pendingFor(entity, args.origin))
        continue;
      const key = `${repoKey(entity.repo)}#${entity.number}`;
      if (shouldResumePendingCleanup({
        priorArmed: args.priorArmedKeys.has(key),
        serverArmPresent: args.serverArmKeys?.has(key),
        landedPresent: landedByKey.has(key),
        pullMerged: true,
        liveMatch: true,
        cacheStamp: (stamps ??= stores.cache.Get().at)[entityKey(entity)],
        now
      }))
        notePendingCleanup(entity, { origin: args.origin, confirmationRequired: true });
    }
  };
  const hasUnverifiedTransition = (current) => {
    const prefix = stashKeyFor(current, "");
    for (const composite of unverifiedTransitions)
      if (composite.startsWith(prefix))
        return true;
    return false;
  };
  const branchRunsKey = (repo, branch) => `${repoKey(repo)}#${branch}`;
  const cachedRuns = () => {
    const branchRuns = stores.branchRuns.Get();
    const entries = branchRuns.entries;
    const { at } = branchRuns;
    const cutoff = Date.now() - retentionMs();
    const fresh = {};
    for (const [key, runs] of Object.entries(entries))
      if ((at[key] ?? Date.now()) > cutoff)
        fresh[key] = runs;
    return fresh;
  };
  const saveRuns = (repo, branch, runs) => {
    const key = branchRunsKey(repo, branch);
    updateStore(stores.branchRuns, (draft) => {
      const cutoff = Date.now() - retentionMs();
      for (const [stored, stamped] of Object.entries(draft.at))
        if (stamped < cutoff) {
          delete draft.entries[stored];
          delete draft.at[stored];
        }
      draft.entries[key] = runs.slice();
      draft.at[key] = Date.now();
    });
  };
  let runs = cachedRuns();
  const setRuns = (arg, value) => {
    runs = typeof arg === "string" ? { ...runs, [arg]: value ?? [] } : arg;
    changed.Fire();
  };
  const [chains, setChains] = signal([]);
  const [sessionReady, setSessionReady] = signal(false);
  const createdKeyFor = () => `${session()?.id ?? ""}
${session()?.directory ?? ""}`;
  const [createdBySession, setCreatedBySession] = signal(new Map);
  const createdKeys = () => createdBySession().get(createdKeyFor()) ?? EMPTY_CREATED;
  const [dismissedBySession, setDismissedBySession] = signal(new Map);
  const dismissedKeys = () => dismissedBySession().get(createdKeyFor()) ?? EMPTY_CREATED;
  const discoveryLedgers = new Map;
  const discoveryLedger = () => {
    const key = createdKeyFor();
    let ledger = discoveryLedgers.get(key);
    if (!ledger) {
      ledger = createDiscoveryLedger();
      discoveryLedgers.set(key, ledger);
      while (discoveryLedgers.size > 20) {
        const victim = [...discoveryLedgers.keys()].find((candidate) => candidate !== key);
        if (victim === undefined)
          break;
        discoveryLedgers.delete(victim);
      }
    }
    return ledger;
  };
  let hydrateOp = 0;
  let lastSentOp = 0;
  let freshSafety;
  let requiredArmedRuns = new Map;
  const publishFreshSafety = (op, keys, required) => {
    if (freshSafety !== undefined && op <= freshSafety.op)
      return;
    freshSafety = { op, sessionKey: createdKeyFor(), keys };
    for (const [prKey, entry] of required) {
      const existing = requiredArmedRuns.get(prKey);
      if (!existing || existing.headSha !== entry.headSha)
        requiredArmedRuns.set(prKey, { headSha: entry.headSha, runs: new Map(entry.runs) });
      else
        for (const [runKey, ref] of entry.runs)
          existing.runs.set(runKey, ref);
    }
    const armedKeys = new Set(stores.armed.Get().entries.map((entry) => mergeKey(entry.repo, entry.number)));
    for (const prKey of requiredArmedRuns.keys())
      if (!armedKeys.has(prKey))
        requiredArmedRuns.delete(prKey);
    trackMissingArmedRuns(required);
  };
  const missingRunTicks = new Map;
  const missingRunNotified = new Set;
  const trackMissingArmedRuns = (required) => {
    const evidence = freshSafety;
    if (!evidence)
      return;
    for (const arm of stores.armed.Get().entries) {
      const prKey = mergeKey(arm.repo, arm.number);
      const requirement = required.get(prKey);
      if (!requirement)
        continue;
      for (const runKey of requirement.runs.keys()) {
        const noticeKey = `${prKey}\x00${arm.armID ?? ""}\x00${requirement.headSha}\x00${runKey}`;
        if (evidence.keys.has(runKey)) {
          missingRunTicks.delete(noticeKey);
          missingRunNotified.delete(noticeKey);
          continue;
        }
        const ticks = (missingRunTicks.get(noticeKey) ?? 0) + 1;
        missingRunTicks.set(noticeKey, ticks);
        if (ticks >= 5 && !missingRunNotified.has(noticeKey)) {
          missingRunNotified.add(noticeKey);
          toast({
            title: `PR #${arm.number} merge-when-ready is waiting on a check`,
            description: "Muninn can't confirm a check on this head. Turn the toggle off and on to retry.",
            variant: "default"
          });
        }
      }
    }
  };
  const mergeInFlight = new Set;
  const serverBusyUntil = new Map;
  const mergedAwaitingRefresh = new Map;
  const mergeAwaiting = (key, now = Date.now()) => {
    const at = mergedAwaitingRefresh.get(key);
    if (at === undefined)
      return false;
    if (now - at >= MERGE_CONFIRM_GRACE_MS) {
      mergedAwaitingRefresh.delete(key);
      return false;
    }
    return true;
  };
  let refreshGeneration = 0;
  let refreshActiveKey;
  let refreshActiveGeneration = 0;
  let branchRunsBranch;
  let resumePendingBranch;
  let resumeInFlightBranch;
  let branchLoaded = false;
  const mergeKey = (repo, number) => `${repoKey(repo)}#${number}`;
  const pendingMergeAttempts = new Map;
  const sameArm = (candidate, original) => mergeKey(candidate.repo, candidate.number) === mergeKey(original.repo, original.number) && candidate.method === original.method && candidate.armID === original.armID;
  const clearMissingRunNotices = (prKey) => {
    for (const key of missingRunTicks.keys())
      if (key.startsWith(`${prKey}\x00`))
        missingRunTicks.delete(key);
    for (const key of missingRunNotified)
      if (key.startsWith(`${prKey}\x00`))
        missingRunNotified.delete(key);
  };
  const removeArm = (original) => {
    const prKey = mergeKey(original.repo, original.number);
    const current = stores.armed.Get().entries.find((entry) => mergeKey(entry.repo, entry.number) === prKey);
    if (!current || sameArm(current, original)) {
      requiredArmedRuns.delete(prKey);
      clearMissingRunNotices(prKey);
    }
    updateStore(stores.armed, (draft) => {
      draft.entries = draft.entries.filter((entry) => !sameArm(entry, original));
    });
  };
  const removeArmsForPR = (repo, number) => {
    clearMissingRunNotices(mergeKey(repo, number));
    requiredArmedRuns.delete(mergeKey(repo, number));
    updateStore(stores.armed, (draft) => {
      draft.entries = draft.entries.filter((entry) => mergeKey(entry.repo, entry.number) !== mergeKey(repo, number));
    });
  };
  const session = () => Sessions.Routed() ?? undefined;
  const resumableAttemptFor = (pull) => {
    const stored = pendingMergeAttempts.get(mergeKey(pull.repo, pull.number));
    const current = session();
    return stored && current && stored.sessionID === current.id && stored.directory === current.directory && stored.headSha === pull.headSha ? stored : undefined;
  };
  const messageList = () => {
    const current = session();
    return current && projectedFor === current.id ? projectedMessages : EMPTY_MESSAGES;
  };
  const EMPTY_BUCKETS = { user: [], commands: [], prose: [], outputs: [] };
  let bucketsCache;
  let bucketsInFlight;
  const buckets = createMemo(() => {
    const messages = messageList();
    return bucketsCache && bucketsCache.messages === messages ? bucketsCache.value : EMPTY_BUCKETS;
  });
  const ensureBuckets = async () => {
    const messages = messageList();
    if (bucketsCache && bucketsCache.messages === messages)
      return bucketsCache.value;
    if (bucketsInFlight && bucketsInFlight.messages === messages)
      return bucketsInFlight.promise;
    setPhase("buckets");
    const promise = messageBucketsAsync(messages, () => task.wait(0)).then((value) => {
      if (messageList() === messages)
        bucketsCache = { messages, value };
      return value;
    });
    bucketsInFlight = { messages, promise };
    try {
      return await promise;
    } finally {
      clearPhase("buckets");
      if (bucketsInFlight?.promise === promise)
        bucketsInFlight = undefined;
    }
  };
  const decisionModelsEnabled = () => stores.settings.Get().decisionModelsEnabled === true;
  const candidateProviderID = () => {
    const stored = stores.settings.Get().candidateProviderID;
    return stored?.trim() || DEFAULT_DECISION_PROVIDER_ID;
  };
  const candidateModel = () => stores.settings.Get().candidateModel;
  const EMPTY_EXTRACTED = { refs: [], snippets: new Map };
  let extractedCache;
  let extractedInFlight;
  const extractedKeyNow = () => {
    const repo = meta.repo ?? undefined;
    return { buckets: buckets(), repo, repoKey: repo ? repoKey(repo) : "", permissive: decisionModelsEnabled() };
  };
  const extracted = createMemo(() => {
    const current = extractedKeyNow();
    return extractedCache && extractedCache.buckets === current.buckets && extractedCache.repoKey === current.repoKey && extractedCache.permissive === current.permissive ? extractedCache.value : EMPTY_EXTRACTED;
  });
  const ensureExtracted = async () => {
    await ensureBuckets();
    const current = extractedKeyNow();
    if (extractedCache && extractedCache.buckets === current.buckets && extractedCache.repoKey === current.repoKey && extractedCache.permissive === current.permissive)
      return extractedCache.value;
    if (extractedInFlight && extractedInFlight.buckets === current.buckets && extractedInFlight.repoKey === current.repoKey && extractedInFlight.permissive === current.permissive)
      return extractedInFlight.promise;
    const promise = heuristicExtractAsync(current.buckets, current.repo, [githubLexicon], current.permissive ? "permissive" : "strict", () => task.wait(0), (scanned) => setPhase(`extract:${scanned}`)).then((value) => {
      const now = extractedKeyNow();
      if (now.buckets === current.buckets && now.repoKey === current.repoKey && now.permissive === current.permissive) {
        extractedCache = { buckets: current.buckets, repoKey: current.repoKey, permissive: current.permissive, value };
        if (!disposed)
          changed.Fire();
      }
      return value;
    });
    extractedInFlight = { buckets: current.buckets, repoKey: current.repoKey, permissive: current.permissive, promise };
    setPhase("extract");
    try {
      return await promise;
    } finally {
      clearPhase("extract");
      if (extractedInFlight?.promise === promise)
        extractedInFlight = undefined;
    }
  };
  const refs = () => extracted().refs;
  const snippets = () => extracted().snippets;
  const EMPTY_CREATE_SCAN = { links: [], refs: [] };
  let createScanCache;
  let createScanInFlight;
  const createScan = () => {
    const current = buckets();
    return createScanCache && createScanCache.buckets === current ? createScanCache : EMPTY_CREATE_SCAN;
  };
  const ensureCreateScan = async () => {
    const current = buckets();
    if (createScanCache && createScanCache.buckets === current)
      return createScanCache;
    if (createScanInFlight && createScanInFlight.buckets === current)
      return createScanInFlight.promise;
    const promise = (async () => {
      const links = await prCreateBranchLinksAsync(current, [githubLexicon], () => task.wait(0));
      const refs = await prCreateRefsAsync(current, [githubLexicon], () => task.wait(0));
      const value = { links, refs };
      if (buckets() === current)
        createScanCache = { buckets: current, ...value };
      return value;
    })();
    createScanInFlight = { buckets: current, promise };
    try {
      return await promise;
    } finally {
      if (createScanInFlight?.promise === promise)
        createScanInFlight = undefined;
    }
  };
  const creationRequests = (base) => {
    const have = new Set(base.map((ref) => refKey(ref)));
    const extra = [];
    for (const link of createScan().links) {
      const candidate = { repo: link.repo, number: link.number, kind: "pr", tier: "command" };
      const key = refKey(candidate);
      if (!have.has(key)) {
        have.add(key);
        extra.push(candidate);
      }
    }
    return extra;
  };
  const [verdicts, setVerdicts] = signal(undefined);
  let judgeEpoch = 0;
  const verdictsForSession = () => {
    const v = verdicts();
    const current = session();
    if (!v || !current || v.sessionID !== current.id || v.directory !== current.directory)
      return;
    if (!decisionModelsEnabled())
      return;
    if (v.providerID !== candidateProviderID())
      return;
    if ((v.model ?? undefined) !== (candidateModel() ?? undefined))
      return;
    return v.kept;
  };
  let filteredRefsCache;
  const filteredRefs = createMemo(() => {
    const currentExtracted = extracted();
    const judged = verdictsForSession();
    if (filteredRefsCache && filteredRefsCache.extracted === currentExtracted && filteredRefsCache.judged === judged && filteredRefsCache.entities === entities)
      return filteredRefsCache.value;
    const value = computeFilteredRefs(currentExtracted, judged);
    filteredRefsCache = { extracted: currentExtracted, judged, entities, value };
    return value;
  });
  const computeFilteredRefs = (currentExtracted, judged) => {
    if (!decisionModelsEnabled())
      return currentExtracted.refs;
    if (!judged)
      return currentExtracted.refs;
    return currentExtracted.refs.filter((ref) => {
      if (ref.kind)
        return judged.get(refKey(ref)) !== false;
      if (!ref.repo)
        return true;
      const base = repoKey(ref.repo);
      const hydrated = ["issue", "pr", "run"].filter((kind) => entities[`${base}#${kind}${ref.number}`] !== undefined);
      return bareSurvives(judged, base, ref.number, hydrated);
    });
  };
  const fresh = createMemo(() => isFreshBaseSession(meta.branch, refs().length));
  const rechainInner = () => {
    const repo = meta.repo;
    const judged = verdictsForSession();
    const sessionRuns = repo ? runs[branchRunsKey(repo, meta.branch)] ?? [] : [];
    const relevant = filteredRefs().flatMap((ref) => {
      if (ref.kind) {
        const entity = entities[refKey(ref)];
        return entity ? [entity] : [];
      }
      if (!ref.repo)
        return [];
      const base = repoKey(ref.repo);
      return ["issue", "pr", "run"].map((kind) => ({ kind, entity: entities[`${base}#${kind}${ref.number}`] })).filter((entry) => entry.entity !== undefined).filter(({ kind }) => bareKindKept(judged, base, ref.number, kind)).map(({ entity }) => entity);
    });
    const related = [];
    {
      const pin = stores.pinned.Get();
      const pinnedExtra = [];
      if (pin.number !== undefined && pin.repo) {
        const peer = entities[`${repoKey(pin.repo)}#${pin.kind ?? "pr"}${pin.number}`];
        if (peer && !relevant.includes(peer))
          pinnedExtra.push(peer);
      } else if (pin.key !== undefined) {
        const peer = entities[pin.key];
        if (peer && !relevant.includes(peer))
          pinnedExtra.push(peer);
      }
      relevant.push(...pinnedExtra);
    }
    const armedRunKeys = new Set([...requiredArmedRuns.values()].flatMap((entry) => [...entry.runs.keys()]));
    const knownArmedRuns = entityLists().all.filter((entity) => entity.kind === "run" && armedRunKeys.has(freshKeyFor(entity.repo, "run", entity.id)));
    const runsToLink = [
      ...relevant.filter((entity) => entity.kind === "run"),
      ...sessionRuns,
      ...knownArmedRuns
    ];
    const cachedPulls = entityLists().pulls;
    for (const entity of runsToLink) {
      for (const candidate of pullsForRun(entity, cachedPulls)) {
        if (!relevant.includes(candidate) && !related.includes(candidate))
          related.push(candidate);
      }
    }
    if (repo) {
      const links = createScan().links.filter((link) => repoKey(link.repo) === repoKey(repo));
      if (links.length > 0) {
        const prs = entityLists().pulls;
        for (const key of validateCreateLinks(links, prs)) {
          const pull = entities[key];
          if (pull && !relevant.includes(pull) && !related.includes(pull))
            related.push(pull);
        }
      }
    }
    if (isFreshBaseSession(meta.branch, refs().length)) {
      setChains([]);
      pillState();
      return;
    }
    const next = associate([...relevant, ...related, ...sessionRuns, ...knownArmedRuns], []);
    setChains(next);
    pillState();
    if (repo) {
      const owned = [];
      for (const chain of next)
        for (const pull of chain.prs) {
          if (pull.state === "closed")
            continue;
          if (repoKey(pull.repo) !== repoKey(repo))
            continue;
          if (meta.branch !== "" && pull.headBranch === meta.branch || meta.headSha !== null && pull.headSha === meta.headSha)
            owned.push(entityKey(pull));
        }
      const createdViaCli = createScan().refs.filter((ref) => ref.repo && repoKey(ref.repo) === repoKey(repo));
      if (createdViaCli.length > 0) {
        const createdViaCliKeys = new Set(createdViaCli.map((ref) => `${repoKey(ref.repo)}#pr${ref.number}`));
        for (const chain of next)
          for (const pull of chain.prs) {
            if (pull.state === "closed")
              continue;
            if (repoKey(pull.repo) !== repoKey(repo))
              continue;
            if (createdViaCliKeys.has(entityKey(pull)) && !owned.includes(entityKey(pull)))
              owned.push(entityKey(pull));
          }
      }
      const branchLinks = createScan().links.filter((link) => repoKey(link.repo) === repoKey(repo));
      if (branchLinks.length > 0) {
        const linkKeys = validateCreateLinks(branchLinks, next.flatMap((chain) => chain.prs));
        for (const key of linkKeys)
          if (!owned.includes(key))
            owned.push(key);
      }
      if (owned.length > 0)
        setCreatedBySession((previous) => rememberCreated(previous, createdKeyFor(), owned));
    }
    const pin = stores.pinned.Get();
    const currentId = session()?.id;
    const pinOwnedHere = (() => {
      if (pin.repo === undefined && pin.key === undefined)
        return false;
      if (!repo)
        return false;
      const sameRepo = pin.repo ? repoKey(pin.repo) === repoKey(repo) : pin.key.startsWith(`${repoKey(repo)}#`);
      if (!sameRepo)
        return false;
      return pin.owner === undefined || currentId !== undefined && pin.owner === currentId;
    })();
    if (pinOwnedHere && !pinnedChain(chains(), pin))
      updateStore(stores.pinned, (draft) => {
        delete draft.repo;
        delete draft.number;
        delete draft.kind;
        delete draft.key;
        delete draft.owner;
      });
  };
  const rechain = () => timedSync("rechain", rechainInner);
  const open = (url) => sys.OpenExternal(url);
  const stage = async (name, run) => {
    try {
      return await run();
    } catch (error) {
      console.warn(`[muninn] ${name} failed`, error);
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const judgeFound = async (sessionID, directory, foundRefs, epoch) => {
    if (!decisionModelsEnabled() || foundRefs.length === 0)
      return;
    const providerID = candidateProviderID();
    if (epoch !== judgeEpoch)
      return;
    const judgedModel = candidateModel();
    const fresh = () => {
      const live = session();
      return epoch === judgeEpoch && !!live && live.id === sessionID && live.directory === directory && decisionModelsEnabled() && candidateProviderID() === providerID && (candidateModel() ?? undefined) === (judgedModel ?? undefined);
    };
    const judgeBuildStartedAt = sys.Now();
    const marked = currentPhase === undefined;
    if (marked)
      setPhase("judge-build");
    try {
      const wire = wireRefs(foundRefs);
      const candidates = wire.refs.flatMap((ref) => {
        const snippet = snippets().get(refKey(ref));
        const base = { tier: ref.tier, snippet: snippet ? snippetWindow(snippet.text, ref.number) : "", ...snippet?.command ? { command: snippet.command } : {} };
        if (ref.kind) {
          const entity = entities[refKey(ref)];
          const title = entity === undefined ? undefined : entity.kind === "run" ? entity.name : entity.title;
          const state = entity === undefined ? undefined : entity.kind === "run" ? entity.status : entity.state;
          return [{
            number: ref.number,
            kind: ref.kind,
            ...ref.repo ? { repo: ref.repo } : {},
            ...base,
            ...title ? { title } : {},
            ...state ? { state } : {}
          }];
        }
        if (!ref.repo)
          return [{ number: ref.number, ...base }];
        const repoBase = repoKey(ref.repo);
        const hydrated = ["issue", "pr", "run"].map((kind) => ({ kind, entity: entities[`${repoBase}#${kind}${ref.number}`] })).filter((entry) => entry.entity !== undefined);
        if (hydrated.length === 0)
          return [{ number: ref.number, ...ref.repo ? { repo: ref.repo } : {}, ...base }];
        return hydrated.map(({ kind, entity }) => ({
          number: ref.number,
          kind,
          ...ref.repo ? { repo: ref.repo } : {},
          ...base,
          title: entity.kind === "run" ? entity.name : entity.title,
          state: entity.kind === "run" ? entity.status : entity.state
        }));
      }).slice(0, 64);
      recordSlow("judge-build", judgeBuildStartedAt);
      if (marked)
        clearPhase("judge-build");
      const judged = await rpcCall("judge", { directory, providerID, ...judgedModel ? { model: judgedModel } : {}, candidates }).catch(() => {
        return;
      });
      if (!fresh())
        return;
      if (judged)
        setVerdicts({ sessionID, directory, providerID, ...judgedModel ? { model: judgedModel } : {}, kept: new Map(judged.verdicts.map((v) => [v.key, v.keep])) });
      else
        setVerdicts(undefined);
    } catch {
      if (marked)
        clearPhase("judge-build");
      if (fresh())
        setVerdicts(undefined);
    }
  };
  const unresolvedLabel = (refs, repo) => {
    const labels = (refs ?? []).slice(0, 6).map((ref) => ref.repo && repo && (ref.repo.owner !== repo.owner || ref.repo.repo !== repo.repo) ? `${ref.repo.owner}/${ref.repo.repo}#${ref.number}` : `#${ref.number}`);
    const more = (refs?.length ?? 0) > 6 ? ` +${refs.length - 6}` : "";
    return `${labels.join(", ")}${more}`;
  };
  const refresh = async (input) => {
    const full = input?.full ?? false;
    const trigger = input?.trigger ?? "explicit";
    const cadence = input?.cadence ?? "single";
    const current = session();
    if (!current)
      return false;
    const generation = ++refreshGeneration;
    const key = refreshKeyFor(current.id, current.directory);
    refreshActiveKey = key;
    refreshActiveGeneration = generation;
    try {
      const epoch = ++judgeEpoch;
      const currentRefresh = () => isRefreshCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration);
      setSessionReady(true);
      branchLoaded = false;
      setMeta((previous) => ({ ...previous, sessionID: current.id, repo: null, provider: null, branch: "", headSha: null }));
      const refreshed = await (async () => {
        try {
          const info = await stage("repo", () => rpcCall("repo", { directory: current.directory, trace: traceFor("repo", trigger, cadence) }));
          if (!currentRefresh())
            return false;
          const repo = info.repo;
          setMeta({
            sessionID: current.id,
            repo: info.repo,
            provider: info.provider,
            authenticated: info.authenticated,
            branch: "",
            headSha: info.headSha
          });
          if (!repo) {
            setMeta("error", null);
            return false;
          }
          const priorArmedKeys = new Set(stores.armed.Get().entries.map((entry) => `${repoKey(entry.repo)}#${entry.number}`));
          const serverArms = await rpcCall("arms", {}).catch(() => {
            return;
          });
          if (serverArms && !serverArms.unavailable && currentRefresh()) {
            const projected = deriveArmedState({
              current: stores.armed.Get().entries,
              serverArms: serverArms.entries,
              landedArms: serverArms.landed,
              pullStates: new Map(entityLists().pulls.map((pull) => [pullStateKey(pull.repo, pull.number), pull.state])),
              unavailable: false
            });
            updateStore(stores.armed, (draft) => {
              draft.entries = projected;
            });
            reconcilePendingArmGrants(serverArms.landed);
          }
          const branch = await client.vcsBranch(current.directory).catch(() => {
            return;
          });
          if (!currentRefresh())
            return false;
          setMeta("branch", branch ?? "");
          branchLoaded = true;
          drainUnverifiedTransitions(current, repo, branch ?? "", info.headSha);
          resumeStalePendingCleanups({
            origin: current,
            repo,
            branch: branch ?? "",
            headSha: info.headSha,
            priorArmedKeys,
            serverArmKeys: serverArms && !serverArms.unavailable ? new Set(serverArms.entries.map((entry) => `${repoKey(entry.repo)}#${entry.number}`)) : undefined
          });
          const found = (await ensureExtracted()).refs;
          if (!currentRefresh())
            return false;
          await ensureCreateScan();
          if (!currentRefresh())
            return false;
          const recoveryTargets = [];
          const requestedBase = [
            ...found,
            ...recoveryTargets.map((entry) => ({
              repo: entry.repo,
              number: entry.number,
              kind: "pr",
              tier: "user"
            }))
          ];
          const creation = creationRequests(requestedBase);
          const requested = [...requestedBase, ...creation];
          const creationRefs = creation;
          const admission = admitHydration({
            requested,
            recovery: recoveryTargets,
            creation: creationRefs,
            full,
            gen: generation,
            sessionRepo: repo
          });
          const { sendList, batches, plan, ledger, opId, invalid: invalidDropped, armedRuns } = admission;
          const freshKeys = new Set;
          let hydrateError;
          let quotaError;
          const allEntities = [];
          const freshMergedPulls = [];
          const allUnresolved = [];
          if (sendList.length > 0) {
            let results;
            try {
              results = await stage("hydrate", () => Promise.all(batches.map((refs) => rpcCall("hydrate", { directory: current.directory, refs, trace: traceFor("hydrate", trigger, cadence) }))));
            } catch (error) {
              releaseReservations(ledger, opId);
              throw error;
            }
            for (const result of results) {
              if (result.unavailable)
                quotaError ??= quotaUnavailableMessage(result.unavailable, "hydration");
              hydrateError ??= result.error;
            }
            const completed = settleHydration({
              admission,
              results,
              sessionRepo: repo,
              isCurrent: currentRefresh,
              latestOp: lastSentOp,
              onStale: () => {
                resumeInFlightBranch = undefined;
              }
            });
            if (!completed)
              return false;
            allEntities.push(...completed.entities);
            allUnresolved.push(...completed.unresolved);
            for (const key of freshKeysFor(allEntities))
              freshKeys.add(key);
            for (const entity of completed.entities)
              if (entity.kind === "pr" && entity.state === "merged" && repoKey(entity.repo) === repoKey(repo))
                freshMergedPulls.push(entity);
            noteObservedMergeTransitions(allEntities, true);
            merge(allEntities);
          }
          {
            const totalUnresolved = allUnresolved.length + plan.awaitingRetry;
            setMeta("unresolved", totalUnresolved);
            const byKind = new Map;
            for (const entity of allEntities)
              byKind.set(entity.kind, (byKind.get(entity.kind) ?? 0) + 1);
            const breakdown = [...byKind].map(([kind, count]) => `${count} ${kind}`).join(", ") || "none";
            const batched = batches.length > 1 ? ` in ${batches.length} calls` : "";
            const unresolved = totalUnresolved > 0 ? ` · ${totalUnresolved} unresolved (${unresolvedLabel(allUnresolved, repo)})` : " · 0 unresolved";
            const deferred = plan.deferred > 0 ? ` · ${plan.deferred} deferred` : "";
            const frozen = plan.frozen > 0 ? ` · ${plan.frozen} up-to-date` : "";
            const dropped = invalidDropped > 0 ? ` · ${invalidDropped} invalid dropped` : "";
            setMeta("stats", `${sendList.length} refs${batched} → ${allEntities.length} hydrated (${breakdown})${unresolved}${deferred}${frozen}${dropped}`);
          }
          if (branch && !isFreshBaseSession(branch ?? "", found.length)) {
            const branchResult = await stage("branch-runs", () => rpcCall("branchRuns", { directory: current.directory, branch, trace: traceFor("branchRuns", trigger, cadence) }));
            const { runs: branchRuns, prs } = branchResult;
            if (branchResult.unavailable)
              quotaError ??= quotaUnavailableMessage(branchResult.unavailable, "branch runs");
            if (!currentRefresh()) {
              resumeInFlightBranch = undefined;
              return false;
            }
            const hydratedKeys = new Set(allEntities.map(entityKey));
            const branchPrs = prs.filter((pull) => !hydratedKeys.has(entityKey(pull)));
            const directRuns = new Map(allEntities.filter((entity) => entity.kind === "run").map((run) => [entityKey(run), run]));
            const branchRunsForStore = branchRuns.map((run) => directRuns.get(entityKey(run)) ?? run);
            if (!branchResult.unavailable) {
              setRuns(branchRunsKey(repo, branch), branchRunsForStore);
              saveRuns(repo, branch, branchRunsForStore);
            }
            branchRunsBranch = branch;
            if (resumeInFlightBranch === branch)
              resumeInFlightBranch = undefined;
            noteObservedMergeTransitions(branchPrs, true);
            merge(branchPrs);
            for (const pull of branchPrs)
              if (pull.state === "merged" && repoKey(pull.repo) === repoKey(repo))
                freshMergedPulls.push(pull);
          }
          if (!isOperationCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration, opId, lastSentOp)) {
            resumeInFlightBranch = undefined;
            return false;
          }
          setMeta("error", quotaError ?? hydrateError ?? null);
          await judgeFound(current.id, current.directory, found, epoch);
          if (!isOperationCurrent(sessionAttemptCurrent(current, session()), generation, refreshGeneration, opId, lastSentOp))
            return false;
          publishFreshSafety(opId, freshKeys, armedRuns);
          rechain();
          if (isFreshBaseSession(branch ?? "", found.length) && resumeInFlightBranch === branch)
            resumeInFlightBranch = undefined;
          const knownPulls = entityLists().pulls.filter((entity) => repoKey(entity.repo) === repoKey(repo));
          for (const pull of knownPulls) {
            const key = mergeKey(pull.repo, pull.number);
            if (pull.state === "open") {
              mergeAwaiting(key);
              continue;
            }
            removeArmsForPR(pull.repo, pull.number);
            mergedAwaitingRefresh.delete(key);
          }
          const freshMerged = new Map;
          for (const pull of freshMergedPulls)
            if (!freshMerged.has(entityKey(pull)))
              freshMerged.set(entityKey(pull), pull);
          for (const pull of freshMerged.values())
            admitObservedCleanup(pull, current, repo);
          return true;
        } catch (error) {
          resumeInFlightBranch = undefined;
          setMeta("error", error instanceof Error ? error.message : String(error));
          return false;
        }
      })();
      const dbg = await rpcCall("debug", {}).catch(() => null);
      setMeta("debug", dbg ? `srv ${dbg.server}` : "srv ?");
      const api = await rpcCall("telemetry", { summary: true }).catch(() => null);
      if (api) {
        const fetches = api.counters.filter((row) => row.kind === "fetch");
        const hourly = fetches.reduce((sum, row) => sum + row.count, 0);
        const top = fetches.slice(0, 3).map((row) => `${row.resource}:${row.route} ${row.count}`).join(" · ");
        setMeta("api", `api ${hourly}/h${top ? ` · ${top}` : ""}${api.partial ? " · partial" : ""}`);
      }
      if (!currentRefresh())
        return false;
      return refreshed;
    } finally {
      if (shouldClearActiveRefresh(refreshActiveKey, refreshActiveGeneration, key, generation))
        refreshActiveKey = undefined;
    }
  };
  const requestAutoRefresh = (trigger = "poll", cadence = "normal") => {
    if (!windowVisible())
      return;
    const current = session();
    if (!current)
      return;
    if (!shouldRunAutoRefresh(refreshActiveKey, refreshKeyFor(current.id, current.directory)))
      return;
    refresh({ trigger, cadence });
  };
  const onSessionKeyChanged = () => {
    setEntities(cached());
    setRuns(cachedRuns());
    setChains([]);
    setVerdicts(undefined);
    setSessionReady(false);
    branchRunsBranch = undefined;
    resumePendingBranch = undefined;
    resumeInFlightBranch = undefined;
    branchLoaded = false;
    refresh({ full: true });
  };
  let timer;
  const messageEffect = async () => {
    const found = (await ensureExtracted()).refs;
    const isFresh = fresh();
    const hadTimer = timer !== undefined;
    cancelLater(timer);
    timer = undefined;
    if (hadTimer && resumePendingBranch !== undefined)
      resumePendingBranch = undefined;
    if (isFresh) {
      refreshGeneration++;
      resumePendingBranch = undefined;
      resumeInFlightBranch = undefined;
      rechain();
      return;
    }
    if (found.length === 0)
      return;
    if (!windowVisible())
      return;
    const active = session();
    if (!active)
      return;
    if (active.id !== meta.sessionID) {
      requestAutoRefresh("message");
      return;
    }
    if (!meta.repo)
      return;
    if (found.length > 0 && isFreshBaseSession(meta.branch, 0) && branchRunsBranch !== meta.branch && resumePendingBranch !== meta.branch && resumeInFlightBranch !== meta.branch) {
      const generationAtSchedule = refreshGeneration;
      resumePendingBranch = meta.branch;
      timer = later(() => {
        timer = undefined;
        if (!windowVisible()) {
          resumePendingBranch = undefined;
          return;
        }
        if (generationAtSchedule !== refreshGeneration) {
          resumePendingBranch = undefined;
          return;
        }
        if (isFreshBaseSession(meta.branch, refs().length)) {
          resumePendingBranch = undefined;
          return;
        }
        if (branchRunsBranch === meta.branch) {
          resumePendingBranch = undefined;
          return;
        }
        resumePendingBranch = undefined;
        resumeInFlightBranch = meta.branch;
        requestAutoRefresh("message");
      }, HYDRATE_DEBOUNCE_MS);
      return;
    }
    const generationAtSchedule = refreshGeneration;
    timer = later(async () => {
      timer = undefined;
      if (!windowVisible())
        return;
      if (generationAtSchedule !== refreshGeneration)
        return;
      if (isFreshBaseSession(meta.branch, refs().length))
        return;
      const current = session();
      if (!current)
        return;
      const epoch = ++judgeEpoch;
      const base = refs();
      const bucketsAtCapture = buckets();
      const extractedAtCapture = extracted();
      await ensureCreateScan();
      if (!windowVisible() || generationAtSchedule !== refreshGeneration)
        return;
      if (session()?.id !== current.id || buckets() !== bucketsAtCapture || extracted() !== extractedAtCapture)
        return;
      const creation = creationRequests(base);
      const admission = admitHydration({
        requested: [...base, ...creation],
        recovery: [],
        creation,
        full: false,
        gen: generationAtSchedule,
        sessionRepo: meta.repo ?? undefined
      });
      const { sendList, batches, plan, ledger, opId, armedRuns } = admission;
      const isDebounceCurrent = () => generationAtSchedule === refreshGeneration && sessionAttemptCurrent(current, session()) && !isFreshBaseSession(meta.branch, refs().length);
      if (sendList.length === 0) {
        judgeFound(current.id, current.directory, refs(), epoch).then(() => {
          if (!isDebounceCurrent() || opId !== lastSentOp)
            return;
          rechain();
        });
        return;
      }
      let results;
      try {
        results = await Promise.all(batches.map((refs) => rpcCall("hydrate", { directory: current.directory, refs, trace: traceFor("hydrate", "message") })));
      } catch {
        releaseReservations(ledger, opId);
        return;
      }
      const completed = settleHydration({
        admission,
        results,
        sessionRepo: meta.repo ?? undefined,
        isCurrent: isDebounceCurrent,
        latestOp: lastSentOp,
        onStale: () => {
          return;
        }
      });
      if (!completed)
        return;
      noteObservedMergeTransitions(completed.entities, false);
      merge(completed.entities);
      setMeta("unresolved", completed.unresolved.length + plan.awaitingRetry);
      await judgeFound(current.id, current.directory, refs(), epoch);
      if (!isDebounceCurrent() || opId !== lastSentOp)
        return;
      publishFreshSafety(opId, freshKeysFor(completed.entities), armedRuns);
      rechain();
      if (meta.repo) {
        const observedRepo = meta.repo;
        for (const entity of completed.entities)
          if (entity.kind === "pr" && entity.state === "merged")
            admitObservedCleanup(entity, current, observedRepo);
      }
    }, HYDRATE_DEBOUNCE_MS);
  };
  let pollTimer;
  let pollDisposed = false;
  App.VisibilityChanged.Connect((visible) => {
    windowVisibleState = visible;
    if (visible)
      requestAutoRefresh("visibility");
  });
  const hasPendingCleanup = (current) => stores.pendingCleanups.Get().entries.some((entry) => entry.sessionID === current.id && entry.at >= Date.now() - retentionMs());
  const hasActionablePendingCleanup = (current) => {
    const now = Date.now();
    return stores.pendingCleanups.Get().entries.some((entry) => {
      if (entry.sessionID !== current.id || entry.at < now - retentionMs())
        return false;
      if (entry.outcome === "failed" || entry.outcome === "declined")
        return false;
      if (entry.outcome === "unconfirmed" && entry.dispatchedStep === undefined)
        return false;
      const resumed = isResumedCleanupRecord(entry);
      if (!resumed && entry.directory !== current.directory)
        return false;
      if ((entry.outcome === "ff-retry" || entry.ffOnly === true) && stores.settings.Get().fastForwardBase !== true)
        return false;
      if (entry.outcome !== "ff-retry" && !entry.ffOnly && stores.settings.Get().deleteBranch !== true)
        return false;
      const entity = entityLists().pulls.find((candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo));
      if (!resumed) {
        if (!entity || entity.state !== "merged")
          return false;
        if (current.id !== meta.sessionID || meta.repo === null)
          return false;
        if (!cleanupActionAvailable({ pull: entity, session: { repo: meta.repo, branch: meta.branch, headSha: meta.headSha }, inFlight: false }).available)
          return false;
        if (autoCleanupDeclined(entity))
          return false;
      } else if (entity && entry.ffOnly !== true && autoCleanupDeclined(entity))
        return false;
      return autoCleanupRetryDue(entry.retryAt, now);
    });
  };
  const schedulePollAt = (ms) => {
    if (pollDisposed)
      return;
    pollTimer = later(() => {
      if (pollDisposed)
        return;
      if (!windowVisible()) {
        schedulePollAt(POLL_NORMAL_MS);
        return;
      }
      if (publishedPolicy === "")
        publishArmPolicy();
      const current = session();
      if (current) {
        const cadence = ms <= POLL_FAST_MS ? "fast" : "normal";
        const poll = () => requestAutoRefresh("poll", cadence);
        client.vcsBranch(current.directory).then((branch) => {
          if (current.id !== meta.sessionID)
            poll();
          else if (meta.repo === null)
            poll();
          else if (meta.error !== null)
            poll();
          else if (branch !== meta.branch && (meta.branch !== "" || branchLoaded))
            poll();
          else if (chains().length > 0)
            poll();
          else if (refs().length > 0)
            poll();
          else if (hasPendingCleanup(current))
            poll();
          else if (hasUnverifiedTransition(current))
            poll();
        }).catch(() => {
          if (current.id !== meta.sessionID)
            poll();
          else if (chains().length > 0)
            poll();
          else if (refs().length > 0)
            poll();
          else if (hasPendingCleanup(current))
            poll();
          else if (hasUnverifiedTransition(current))
            poll();
        }).finally(() => schedulePollAt(meta.error !== null ? POLL_NORMAL_MS : hasActionablePendingCleanup(current) ? POLL_FAST_MS : pollInterval(chains().flatMap((chain) => chain.runs))));
      } else {
        schedulePollAt(POLL_NORMAL_MS);
      }
    }, ms);
  };
  schedulePollAt(POLL_NORMAL_MS);
  onCleanup(() => {
    pollDisposed = true;
    cancelLater(pollTimer);
    cancelLater(timer);
  });
  const waitForAllStatusChecks = () => stores.settings.Get().waitForAllStatusChecks !== false;
  const requireApproval = () => stores.settings.Get().requireApproval === true;
  const requireResolvedThreads = () => stores.settings.Get().requireResolvedThreads === true;
  const MAX_PILLS = 5;
  const eligibilityContext = () => {
    const mentioned = mentionEvidence(filteredRefs(), entities, verdictsForSession());
    return {
      sessionBranch: meta.branch || undefined,
      sessionRepo: meta.repo || undefined,
      sessionHeadSha: meta.headSha || undefined,
      created: createdKeys(),
      mentioned
    };
  };
  const safetyRefsFor = (input) => safetyRefs({
    chains: chains(),
    eligibleKeys: new Set(pillState().eligible.map((chain) => chain.key)),
    pinnedKey: pinnedChain(chains(), stores.pinned.Get())?.key,
    armed: stores.armed.Get().entries,
    recovery: input.recovery,
    creation: input.creation,
    target: input.target,
    cleanupTargets: session() === undefined ? [] : stores.pendingCleanups.Get().entries.filter((entry) => entry.sessionID === session().id && (entry.directory === session().directory || isResumedCleanupRecord(entry)) && entry.at >= Date.now() - retentionMs()).map((entry) => ({ repo: entry.repo, number: entry.number }))
  });
  const armedHydrationRepos = () => new Set(stores.armed.Get().entries.map((entry) => repoKey(entry.repo)));
  const armedRunRequirements = () => {
    const out = new Map;
    for (const entry of stores.armed.Get().entries) {
      const key = mergeKey(entry.repo, entry.number);
      for (const chain of chains()) {
        const pull = chain.prs.find((candidate) => candidate.number === entry.number && repoKey(candidate.repo) === repoKey(entry.repo));
        if (!pull)
          continue;
        const runs = new Map;
        for (const run of chain.runs) {
          if (repoKey(run.repo) !== repoKey(pull.repo) || run.headSha !== pull.headSha)
            continue;
          runs.set(freshKeyFor(run.repo, "run", run.id), { repo: run.repo, number: run.id, kind: "run", tier: "user" });
        }
        const known = requiredArmedRuns.get(key);
        if (known && known.headSha === pull.headSha)
          for (const [runKey, ref] of known.runs)
            runs.set(runKey, ref);
        out.set(key, { headSha: pull.headSha, runs });
      }
    }
    return out;
  };
  const admitHydration = (input) => {
    const safety = safetyRefsFor({ recovery: input.recovery, creation: input.creation, target: input.target });
    const armedRuns = armedRunRequirements();
    const safetyKey = (ref) => `${ref.kind ?? ""}:${ref.repo ? repoKey(ref.repo) : ""}#${ref.number}`;
    const safetyKeys = new Set(safety.map(safetyKey));
    for (const requirement of armedRuns.values())
      for (const ref of requirement.runs.values())
        if (!safetyKeys.has(safetyKey(ref))) {
          safetyKeys.add(safetyKey(ref));
          safety.push(ref);
        }
    const valid = input.requested.filter((ref) => Number.isSafeInteger(ref.number) && ref.number > 0);
    const invalid = input.requested.length - valid.length;
    const { kept: uncovered } = excludeCoveredRefs(valid, safety, input.sessionRepo);
    const { live, discovery } = partitionRefs(uncovered, input.sessionRepo, armedHydrationRepos());
    const ledger = discoveryLedger();
    const opId = ++hydrateOp;
    lastSentOp = opId;
    const discoveryBudget = Math.max(0, WIRE_REF_CAP - safety.length - live.length);
    const plan = planDiscovery(discovery, input.sessionRepo, ledger, input.gen, Date.now(), input.full, discoveryBudget, opId);
    const sendList = [...safety, ...live, ...plan.admit];
    const batches = [];
    for (let i = 0;i < sendList.length; i += WIRE_REF_CAP)
      batches.push(sendList.slice(i, i + WIRE_REF_CAP));
    return { sendList, batches, plan, ledger, opId, invalid, armedRuns };
  };
  const settleHydration = (input) => {
    if (!shouldSettle(input.admission.opId, input.latestOp, input.isCurrent())) {
      releaseReservations(input.admission.ledger, input.admission.opId);
      input.onStale();
      return;
    }
    const entities = [];
    const unresolved = [];
    for (const result of input.results) {
      entities.push(...result.entities);
      unresolved.push(...result.unresolved);
    }
    commitDiscovery(input.admission.ledger, input.admission.plan.admit, unresolved, input.sessionRepo, Date.now());
    return { entities, unresolved };
  };
  const computePillState = () => {
    if (fresh())
      return { eligible: [], pickable: [], picked: undefined, picks: [], provenance: new Map };
    const eligibilityCtx = eligibilityContext();
    const eligible = chains().filter((chain) => pillEligible(chain, eligibilityCtx));
    const provenance = new Map(chains().map((chain) => [chain.key, eligibilityProvenances(chain, eligibilityCtx)]));
    const pickable = pickableChains(eligible, dismissedKeys());
    const normal = pillPick(pickable, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads());
    const pinned = pinnedChain(chains(), stores.pinned.Get());
    const picks = pillDisplay(pickable, pinned, waitForAllStatusChecks(), MAX_PILLS, requireApproval(), requireResolvedThreads());
    if (pinned) {
      return { eligible, pickable, picked: { chain: pinned, reason: "pinned", considered: pickable.length + 1 }, picks, provenance };
    }
    return { eligible, pickable, picked: normal, picks, provenance };
  };
  let pillStateCache;
  const pillState = createMemo(() => {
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
      repoKey: meta.repo ? repoKey(meta.repo) : ""
    };
    if (pillStateCache && pillStateCache.chains === key.chains && pillStateCache.entities === key.entities && pillStateCache.extracted === key.extracted && pillStateCache.created === key.created && pillStateCache.dismissed === key.dismissed && pillStateCache.pinnedVersion === key.pinnedVersion && pillStateCache.settingsVersion === key.settingsVersion && pillStateCache.judged === key.judged && pillStateCache.branch === key.branch && pillStateCache.headSha === key.headSha && pillStateCache.repoKey === key.repoKey)
      return pillStateCache.value;
    const value = computePillState();
    pillStateCache = { ...key, value };
    return value;
  });
  const isPinned = (chain) => {
    const pin = stores.pinned.Get();
    if (pin.number !== undefined && pin.repo)
      return pinnedChain([chain], pin) !== undefined;
    if (pin.key !== undefined)
      return chain.key === pin.key;
    return false;
  };
  const togglePin = (chain) => {
    if (isPinned(chain)) {
      const key = createdKeyFor();
      setDismissedBySession((previous) => {
        const updated = new Set(previous.get(key) ?? []);
        updated.add(chain.key);
        return new Map(previous).set(key, updated);
      });
      updateStore(stores.pinned, (draft) => {
        const current = draft;
        delete current.repo;
        delete current.number;
        delete current.kind;
        delete current.key;
        delete current.owner;
      });
      return;
    }
    const next = pinForChain(chain);
    const owner = session()?.id;
    if (dismissedKeys().has(chain.key)) {
      const key = createdKeyFor();
      setDismissedBySession((previous) => {
        const updated = new Set(previous.get(key) ?? []);
        updated.delete(chain.key);
        return new Map(previous).set(key, updated);
      });
    }
    updateStore(stores.pinned, (draft) => {
      const current = draft;
      if (next.repo)
        current.repo = next.repo;
      else
        delete current.repo;
      if (next.number !== undefined)
        current.number = next.number;
      else
        delete current.number;
      if (next.kind !== undefined)
        current.kind = next.kind;
      else
        delete current.kind;
      if (next.key !== undefined)
        current.key = next.key;
      else
        delete current.key;
      if (owner !== undefined)
        current.owner = owner;
      else
        delete current.owner;
    });
  };
  const menuLeadFor = (chain) => chain.prs.filter((pull) => pull.state === "open").map((pull) => ({ chain, pull }))[0];
  const removeMergedPick = (chain) => {
    if (isPinned(chain)) {
      togglePin(chain);
      return;
    }
    const key = createdKeyFor();
    setDismissedBySession((previous) => {
      if ((previous.get(key) ?? EMPTY_CREATED).has(chain.key))
        return previous;
      const updated = new Set(previous.get(key) ?? []);
      updated.add(chain.key);
      return new Map(previous).set(key, updated);
    });
  };
  const isArmed = (pull) => stores.armed.Get().entries.some((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number) || !!pull.autoMerge;
  const record = (pull, kind, via, method, detail) => {
    updateStore(stores.activity, (draft) => {
      draft.entries.unshift({
        at: Date.now(),
        repo: pull.repo,
        number: pull.number,
        kind,
        via,
        ...method ? { method } : {},
        ...detail ? { detail } : {}
      });
      if (draft.entries.length > 200)
        draft.entries.length = 200;
    });
  };
  const fireMergeOnce = async (pull, method, via, confirmedStack, attemptId, resumeOnly, choices, origin, suppressInFlightToast = false) => {
    if (!origin.sessionID)
      return "transport";
    const deleteBranch = choices.deleteBranch;
    let result;
    try {
      result = await rpcCall("merge", {
        directory: origin.directory,
        number: pull.number,
        method,
        expectedHeadSha: pull.headSha,
        confirmedStack: [...confirmedStack],
        attemptId,
        resumeOnly,
        policyRev: choices.policyRev,
        waitForAllStatusChecks: choices.waitForAllStatusChecks,
        requireApproval: choices.requireApproval,
        requireResolvedThreads: choices.requireResolvedThreads
      });
    } catch (error) {
      console.warn("[muninn] merge RPC transport failure", error);
      return "transport";
    }
    if (!result)
      return "transport";
    const pendingKey = mergeKey(pull.repo, pull.number);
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
        requireResolvedThreads: choices.requireResolvedThreads
      });
    } else if (result.attemptId === attemptId) {
      pendingMergeAttempts.delete(pendingKey);
    }
    if (!result.merged) {
      if (result.attemptGone) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} merge no longer retained`, description: result.message, variant: "default" });
        return "attempt-gone";
      }
      if (result.unavailable) {
        if (via === "manual")
          toast({
            title: `PR #${pull.number} merge unavailable`,
            description: result.attempted ? "The merge was submitted, but the forge quota was exhausted while checking its result. After the quota resets, resume checking from the pull request to check its result." : "The forge quota is exhausted; the merge was not attempted. Try merging again after the quota resets.",
            variant: "default"
          });
        return "quota";
      }
      if (result.policyChanged) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} not merged`, description: result.message ?? "Gate settings changed; retry merging.", variant: "error" });
        await reconcilePolicy();
        return "failed";
      }
      if (result.inFlight || result.pending) {
        const justSubmitted = result.pending === true && result.inFlight !== true && result.attemptId === attemptId && !resumeOnly;
        if (via === "manual" && !suppressInFlightToast)
          toast(justSubmitted ? { title: `PR #${pull.number} merge submitted`, description: result.message ?? "GitHub is processing this pull request; Muninn will keep checking.", variant: "default" } : { title: `PR #${pull.number} merge already in progress`, description: result.message ?? "GitHub is merging this pull request in the background; Muninn will keep checking.", variant: "default" });
        return result.attemptId === attemptId ? "in-flight-owned" : "in-flight";
      }
      if (result.alreadyHandled) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} was already merged`, variant: "default" });
        return "already-handled";
      }
      if (result.headChanged) {
        toast({
          title: `PR #${pull.number} head changed`,
          description: via === "when-ready" ? "Refreshing the latest head; Muninn will retry only after its checks and reviews are ready." : "Refreshing the latest PR state. Review readiness and retry the merge against the new head.",
          variant: "default"
        });
        return "head-changed";
      }
      if (result.enqueued) {
        if (!deleteBranch)
          declineAutoCleanup(pull, { id: origin.sessionID, directory: origin.directory });
        if (!result.external)
          record(pull, "merge-enqueued", via, method, result.message);
        if (via === "manual")
          toast({
            title: result.external ? `PR #${pull.number} already in the merge queue` : `PR #${pull.number} added to the merge queue`,
            description: result.message ?? "GitHub will merge it once the queue processes it.",
            variant: "success"
          });
        return "enqueued";
      }
      if (result.outcomeUnknown) {
        if (via === "manual")
          toast({ title: `PR #${pull.number} merge outcome unknown`, description: result.message, variant: "default" });
        return "failed";
      }
      if (result.external) {
        if (via === "manual")
          toast({ title: `PR #${pull.number}'s pending merge request failed`, description: result.message, variant: "default" });
        return "failed";
      }
      record(pull, "merge-failed", via, method, result.message);
      toast({ title: `PR #${pull.number} merge failed`, description: result.message, variant: "error" });
      return "failed";
    }
    if (result.attemptId !== attemptId || result.via && result.via !== "manual" || result.method && result.method !== method) {
      if (via === "manual")
        toast({ title: `PR #${pull.number} was already merged`, variant: "default" });
      return "already-handled";
    }
    mergedAwaitingRefresh.set(mergeKey(pull.repo, pull.number), Date.now());
    record(pull, "merged", via, method);
    let description = `${method} into ${pull.baseBranch}`;
    const fastForward = shouldFastForwardBase(choices.fastForward, result.merged);
    if (deleteBranch || fastForward) {
      const kind = await checkoutKind(origin.directory);
      const attempt = attemptHonoringDispatched(pull, { id: origin.sessionID, directory: origin.directory }, {
        trigger: "manual-merge",
        checkout: kind === "canonical" ? "canonical" : "linked",
        deleteBranch,
        fastForward,
        ...deleteBranch ? {} : { ffOnly: true }
      });
      const summary = await runCleanupAttempt(attempt, pull, { id: origin.sessionID, directory: origin.directory }, {
        report: false,
        originRepo: origin.repo
      });
      description += ` · ${summary.toast.description}`;
      if (summary.ledger?.kind === "branch-deleted")
        record(pull, "branch-deleted", via, method, summary.ledger.detail);
      else if (summary.ledger?.kind === "branch-delete-failed")
        record(pull, "branch-delete-failed", via, method, summary.ledger.detail);
    }
    toast({ title: `PR #${pull.number} merged`, description, variant: "success" });
    return "merged";
  };
  const MERGE_TRANSPORT_BACKOFF_MS = [1000, 2000, 4000];
  const fireMerge = async (pull, method, via, confirmedStack, attemptId, resumeOnly, choices, originSession) => {
    const attemptSession = originSession;
    const sessionCurrent = () => sessionAttemptCurrent(attemptSession, session());
    const loopKey = mergeKey(pull.repo, pull.number);
    if (mergeInFlight.has(loopKey)) {
      if (via === "manual")
        toast({ title: `PR #${pull.number} merge is already being checked in this window`, variant: "default" });
      return "in-flight";
    }
    mergeInFlight.add(loopKey);
    try {
      const origin = { sessionID: originSession.id, directory: originSession.directory, repo: meta.repo ?? null };
      let transportAttempt = 0;
      let autoResumeWaits = 0;
      let resume = resumeOnly;
      let suppressInFlightToast = false;
      for (;; ) {
        if (!origin.repo)
          origin.repo = meta.repo ?? null;
        const outcome = await fireMergeOnce(pull, method, via, confirmedStack, attemptId, resume, choices, origin, suppressInFlightToast);
        if (outcome === "transport") {
          if (via === "when-ready")
            return outcome;
          const backoff = MERGE_TRANSPORT_BACKOFF_MS[transportAttempt++];
          if (backoff === undefined || !sessionCurrent())
            return outcome;
          await new Promise((resolve) => later(resolve, backoff + Math.floor(Math.random() * backoff / 4)));
          if (!sessionCurrent())
            return outcome;
          continue;
        }
        if (outcome === "in-flight-owned") {
          if (via !== "manual" || !shouldAutoResumeMerge({ sessionCurrent: sessionCurrent(), waitsUsed: autoResumeWaits })) {
            if (via === "manual" && sessionCurrent() && autoResumeWaits >= MAX_AUTO_RESUME_WAITS)
              toast({ title: `PR #${pull.number} still merging on GitHub`, description: "Automatic checking stopped. Use Resume checking on the pull request to continue.", variant: "default" });
            return "in-flight";
          }
          autoResumeWaits++;
          resume = true;
          suppressInFlightToast = true;
          await new Promise((resolve) => later(resolve, 1000 + Math.floor(Math.random() * 250)));
          if (!sessionCurrent())
            return "in-flight";
          continue;
        }
        if (outcome === "attempt-gone" && autoResumeWaits > 0)
          return "in-flight";
        return outcome;
      }
    } finally {
      mergeInFlight.delete(loopKey);
    }
  };
  const mergePull = async (pull) => {
    const finish = (outcome) => {
      if (outcome === "transport") {
        toast({
          title: `PR #${pull.number} merge unavailable`,
          description: "Muninn couldn't confirm the merge outcome while its forge connection was reloading. Check the PR before retrying.",
          variant: "default"
        });
        return;
      }
      refresh({ full: true });
    };
    const pendingKey = mergeKey(pull.repo, pull.number);
    const stored = pendingMergeAttempts.get(pendingKey);
    const sessionBeforeResume = session();
    const resumable = stored && sessionBeforeResume && stored.sessionID === sessionBeforeResume.id && stored.directory === sessionBeforeResume.directory && stored.headSha === pull.headSha ? stored : undefined;
    if (stored && !resumable)
      pendingMergeAttempts.delete(pendingKey);
    const sessionChangedAbort = () => {
      toast({
        title: `PR #${pull.number} merge not dispatched`,
        description: "The session changed while confirming. Review the pull request and try again.",
        variant: "default"
      });
    };
    if (resumable && sessionBeforeResume) {
      const resumeMethodName = `${resumable.method[0].toUpperCase()}${resumable.method.slice(1)}`;
      const resume = await Dialog.ConfirmAsync({
        title: `Resume checking PR #${pull.number}?`,
        body: `A merge you confirmed earlier (${resumeMethodName}) is still being checked on GitHub${resumable.deleteBranch ? ", with the local cleanup from that confirmation" : ""}. Resuming only checks that request's result — it does not submit a new merge.`,
        confirmLabel: "Resume checking"
      });
      if (!resume)
        return;
      if (!sessionAttemptCurrent(sessionBeforeResume, session())) {
        sessionChangedAbort();
        return;
      }
      const outcome = await fireMerge(pull, resumable.method, "manual", [], resumable.attemptId, true, {
        deleteBranch: resumable.deleteBranch,
        fastForward: resumable.fastForward,
        policyRev: resumable.policyRev,
        waitForAllStatusChecks: resumable.waitForAllStatusChecks,
        requireApproval: resumable.requireApproval,
        requireResolvedThreads: resumable.requireResolvedThreads
      }, sessionBeforeResume);
      if (outcome !== "attempt-gone") {
        finish(outcome);
        return;
      }
      pendingMergeAttempts.delete(pendingKey);
    }
    const dialogPolicy = armPolicy();
    if (publishedPolicy === "" || publishedPolicy !== JSON.stringify(dialogPolicy) || policyWrite || policyRetry) {
      publishArmPolicy();
      toast({ title: `PR #${pull.number} not merged`, description: "Gate settings are not yet confirmed; retry once they settle.", variant: "error" });
      return;
    }
    const method = stores.settings.Get().mergeMethod;
    const deleteBranch = stores.settings.Get().deleteBranch;
    const fastForward = stores.settings.Get().fastForwardBase;
    const reviewNotice = pendingReviewNotice(pull, requireApproval());
    const kind = await checkoutKind(session()?.directory ?? "");
    const methodName = `${method[0].toUpperCase()}${method.slice(1)}`;
    const cleanupClause = !deleteBranch ? "" : kind === "canonical" ? `, switches to ${pull.baseBranch}${fastForward ? ", fast-forwards it when safe," : ""} and deletes the local branch ${pull.headBranch}` : ` and deletes the clean local tree and branch ${pull.headBranch}`;
    const ffClause = fastForward && (!deleteBranch || kind !== "canonical") ? ` and fast-forwards the local ${pull.baseBranch} when safe` : "";
    const current = session();
    const scope = current ? await rpcCall("stackScope", { directory: current.directory, number: pull.number }).catch(() => ({ numbers: [] })) : { numbers: [] };
    const stackClause = scope.numbers.length ? ` This also merges ${scope.numbers.map((entry) => `#${entry}`).join(", ")} below it in the stack, atomically.` : "";
    const ok = await Dialog.ConfirmAsync({
      title: reviewNotice ? `Merge PR #${pull.number} without approval?` : `Merge PR #${pull.number}?`,
      body: `${methodName}-merges "${pull.title}" into ${pull.baseBranch}${cleanupClause}${ffClause}.${stackClause}${reviewNotice ? ` ${reviewNotice[0].toUpperCase()}${reviewNotice.slice(1)} — merge anyway?` : ""}`,
      confirmLabel: "Merge",
      destructive: true
    });
    if (!ok)
      return;
    if (!current || !sessionAttemptCurrent(current, session())) {
      sessionChangedAbort();
      return;
    }
    if (JSON.stringify(armPolicy()) !== JSON.stringify(dialogPolicy)) {
      toast({ title: `PR #${pull.number} not merged`, description: "Gate settings changed while confirming; review and merge again.", variant: "error" });
      return;
    }
    if (!deleteBranch)
      declineAutoCleanup(pull, { id: current.id, directory: current.directory });
    const outcome = await fireMerge(pull, method, "manual", scope.numbers, sys.RandomId(), false, {
      deleteBranch,
      fastForward: fastForward ?? false,
      policyRev: publishedRev,
      waitForAllStatusChecks: dialogPolicy.waitForAllStatusChecks,
      requireApproval: dialogPolicy.requireApproval,
      requireResolvedThreads: dialogPolicy.requireResolvedThreads
    }, current);
    finish(outcome);
  };
  const cleanupPending = new Set;
  const cleanupInFlight = new Set;
  const canCleanup = (pull) => cleanupActionAvailable({
    pull,
    session: { repo: meta.repo ?? undefined, branch: meta.branch, headSha: meta.headSha },
    inFlight: false
  }).available;
  const recordCleanupOutcomeOnce = (pull, detail) => {
    if (cleanupOutcomeRecorded(stores.activity.Get().entries, pull.repo, pull.number, "cleanup-failed", detail))
      return false;
    record(pull, "cleanup-failed", "manual", undefined, detail);
    return true;
  };
  const autoCleanupDeclined = (pull) => stores.declinedCleanups.Get().entries.some((entry) => entry.number === pull.number && entry.headSha === pull.headSha && repoKey(entry.repo) === repoKey(pull.repo));
  const declineAutoCleanup = (pull, origin) => {
    updateStore(stores.declinedCleanups, (draft) => {
      const known = draft.entries.some((entry) => entry.number === pull.number && entry.headSha === pull.headSha && repoKey(entry.repo) === repoKey(pull.repo));
      if (known)
        return;
      draft.entries.push({ repo: pull.repo, number: pull.number, headSha: pull.headSha });
    });
    dropPendingCleanup(pull, origin);
  };
  const writePendingCleanupState = (pull, originSession, state) => {
    const checkpoint = pendingCleanupCheckpoint(state);
    updateStore(stores.pendingCleanups, (draft) => {
      const entry = draft.entries.find((candidate) => candidate.sessionID === originSession.id && candidate.directory === originSession.directory && candidate.number === pull.number && repoKey(candidate.repo) === repoKey(pull.repo));
      if (!entry)
        return;
      const target = entry;
      for (const key of PENDING_CLEANUP_CHECKPOINT_KEYS) {
        if (key in checkpoint)
          target[key] = checkpoint[key];
        else
          delete target[key];
      }
      if (state.confirmationAccepted)
        delete target.confirmationRequired;
    });
  };
  const freshCleanupAttempt = (pull, originSession, opts) => ({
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
    ...opts.confirmationRequired ? { confirmationRequired: true } : {},
    ...opts.ffOnly ? { ffOnly: true } : {},
    deleteBranch: opts.deleteBranch,
    fastForward: opts.fastForward
  });
  const attemptHonoringDispatched = (pull, originSession, opts) => {
    const entry = pendingEntryForSession(pull, originSession.id) ?? pendingFor(pull, originSession);
    if (entry?.dispatchedStep === undefined)
      return freshCleanupAttempt(pull, originSession, opts);
    const resumed = attemptFromPendingRecord(entry, { repo: pull.repo, number: pull.number, headSha: pull.headSha, headBranch: pull.headBranch, baseBranch: pull.baseBranch }, { deleteBranch: opts.deleteBranch, fastForward: opts.fastForward, checkout: opts.checkout });
    return { ...resumed, trigger: opts.trigger };
  };
  const attemptFromPending = (pull, originSession, entry, opts) => {
    return attemptFromPendingRecord(entry, { repo: pull.repo, number: pull.number, headSha: pull.headSha, headBranch: pull.headBranch, baseBranch: pull.baseBranch }, opts);
  };
  const admitObservedCleanup = async (pull, originSession, repo) => {
    const claim = mergeKey(pull.repo, pull.number);
    if (mergeInFlight.has(claim))
      return;
    if (session()?.id !== originSession.id)
      return;
    const exact = pendingFor(pull, originSession);
    const pending = exact ?? pendingEntryForSession(pull, originSession.id);
    if (!pending)
      return;
    const resumed = isResumedCleanupRecord(pending);
    const ffRetry = pending.outcome === "ff-retry" || pending.ffOnly === true;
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
      deleteEnabled: stores.settings.Get().deleteBranch === true
    });
    if (!decision.admit)
      return;
    if (!resumed && !sessionAttemptCurrent(originSession, session()))
      return;
    const runnerOrigin = { id: pending.sessionID, directory: pending.directory };
    mergeInFlight.add(claim);
    cleanupPending.add(runnerOrigin.directory);
    try {
      const classified = resumed ? undefined : await checkoutKindClassified(runnerOrigin.directory);
      if (classified === "unavailable") {
        const attempt = attemptFromPending(pull, runnerOrigin, pending, {
          deleteBranch: stores.settings.Get().deleteBranch === true,
          fastForward: stores.settings.Get().fastForwardBase === true,
          checkout: pending.checkout ?? "linked"
        });
        writePendingCleanupState(pull, runnerOrigin, { ...attempt, retryAt: Date.now() + AUTO_CLEANUP_RETRY_MS, outcome: "deferred" });
        recordCleanupOutcomeOnce(pull, "local checkout classification could not be verified; left it intact");
        return;
      }
      const attempt = attemptFromPending(pull, runnerOrigin, pending, {
        deleteBranch: stores.settings.Get().deleteBranch === true,
        fastForward: stores.settings.Get().fastForwardBase === true,
        checkout: pending.checkout ?? (classified === "canonical" ? "canonical" : "linked")
      });
      await runCleanupAttempt(attempt, pull, runnerOrigin, { report: true, recordVia: "manual", callerPendingClaim: true, originRepo: resumed ? pull.repo : repo });
    } finally {
      mergeInFlight.delete(claim);
      cleanupPending.delete(runnerOrigin.directory);
    }
  };
  const cleanupPull = async (pull) => {
    const current = session();
    const directory = current?.directory;
    const repo = meta.repo;
    if (!current || !directory || !repo) {
      toast({ title: `PR #${pull.number} cleanup unavailable`, description: "No session checkout to clean up.", variant: "default" });
      return;
    }
    if (cleanupPending.has(directory) || cleanupInFlight.has(directory)) {
      toast({ title: `PR #${pull.number} cleanup already in progress`, description: "Wait for it to finish.", variant: "default" });
      return;
    }
    const eligible = cleanupActionAvailable({
      pull,
      session: { repo, branch: meta.branch, headSha: meta.headSha },
      inFlight: false
    });
    if (!eligible.available) {
      toast({ title: `PR #${pull.number} cleanup unavailable`, description: eligible.reason ?? "Local checkout left intact.", variant: "default" });
      return;
    }
    cleanupPending.add(directory);
    try {
      const physical = (await resolvePhysical([directory])).get(directory) ?? null;
      if (!physical) {
        toast({ title: `PR #${pull.number} cleanup skipped`, description: "Local checkout could not be resolved; left it intact.", variant: "default" });
        return;
      }
      const claimGit = await gitWorktreeOf(directory);
      const claimRootPhysical = claimGit.root !== null ? (await resolvePhysical([claimGit.root])).get(claimGit.root) ?? null : null;
      if (claimGit.root === null || claimRootPhysical === null) {
        toast({ title: `PR #${pull.number} cleanup skipped`, description: "Local checkout could not be verified; left it intact.", variant: "default" });
        return;
      }
      const claimKey = claimRootPhysical;
      if (cleanupInFlight.has(claimKey)) {
        toast({ title: `PR #${pull.number} cleanup already in progress`, description: "Wait for it to finish.", variant: "default" });
        return;
      }
      cleanupInFlight.add(claimKey);
      try {
        const kind = await checkoutKind(directory);
        const fastForward = stores.settings.Get().fastForwardBase === true;
        const plan = kind === "canonical" ? `switch this checkout to ${pull.baseBranch}${fastForward ? ", fast-forward it when safe," : ""} and delete the local branch ${pull.headBranch}` : `move this session out of the local tree, remove the linked worktree when present, and delete the local branch ${pull.headBranch} (shared by linked worktrees of this local repository)`;
        const ok = await Dialog.ConfirmAsync({
          title: `Clean up local ${pull.headBranch}?`,
          body: `PR #${pull.number} is merged. Muninn will verify the checkout again, then ${plan}.`,
          confirmLabel: "Clean up",
          destructive: true
        });
        if (!ok) {
          declineAutoCleanup(pull, { id: current.id, directory });
          return;
        }
        const live = session();
        const liveRepo = await rpcCall("repo", { directory: physical }).catch(() => {
          return;
        });
        const rechecked = cleanupActionFresh({
          confirmed: { sessionID: current.id, directory, physical, repo },
          current: {
            sessionID: live?.id,
            directory: live?.directory,
            physical: (await resolvePhysical([live?.directory ?? ""])).get(live?.directory ?? "") ?? null,
            repo: liveRepo?.repo
          }
        });
        if (!rechecked.fresh) {
          toast({ title: `PR #${pull.number} cleanup skipped`, description: rechecked.message ?? "Checkout changed; left it intact.", variant: "default" });
          return;
        }
        if (await checkoutKind(directory) !== kind) {
          toast({ title: `PR #${pull.number} cleanup skipped`, description: "Checkout layout changed; left it intact.", variant: "default" });
          return;
        }
        const attempt = attemptHonoringDispatched(pull, { id: current.id, directory }, {
          trigger: "explicit-action",
          checkout: kind === "canonical" ? "canonical" : "linked",
          deleteBranch: true,
          fastForward
        });
        await runCleanupAttempt(attempt, pull, { id: current.id, directory }, {
          report: true,
          recordVia: "manual",
          physicalPreclaimed: true,
          preclaimedRoot: claimKey,
          callerPendingClaim: true,
          originRepo: repo
        });
      } finally {
        cleanupInFlight.delete(claimKey);
      }
    } catch (error) {
      toast({ title: `PR #${pull.number} local cleanup did not complete`, description: `Local checkout could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}`, variant: "default" });
    } finally {
      cleanupPending.delete(directory);
    }
  };
  const armPull = async (pull, enable) => {
    if (enable) {
      const armSession = session();
      const armBranch = meta.branch;
      const armHeadSha = meta.headSha;
      const dialogPolicy = armPolicy();
      const method = dialogPolicy.mergeMethod;
      const reviewNotice = pendingReviewNotice(pull, dialogPolicy.requireApproval);
      const sentences = [`Muninn watches "${pull.title}" and merges into ${pull.baseBranch} with ${method} once checks pass and merge requirements are satisfied.`];
      sentences.push(stores.settings.Get().deleteBranch ? "After the merge, Muninn deletes the clean local tree and branch automatically; if the tree has leftover files, Muninn asks you first, then permanently deletes them." : "After the merge, clean up the local branch from the history panel.");
      if (reviewNotice)
        sentences.push(`${reviewNotice[0].toUpperCase()}${reviewNotice.slice(1)} — Muninn will wait for an approval before merging.`);
      sentences.push("You can cancel any time.");
      const ok = await Dialog.ConfirmAsync({
        title: `Merge PR #${pull.number} when ready?`,
        body: sentences.join(" "),
        confirmLabel: "Merge when ready"
      });
      if (!ok)
        return;
      if (JSON.stringify(armPolicy()) !== JSON.stringify(dialogPolicy)) {
        toast({ title: `PR #${pull.number} not armed`, description: "Gate settings changed while confirming; review and arm again.", variant: "error" });
        return;
      }
      const current = session();
      const desired = armPolicy();
      const confirmed = publishedPolicy !== "" && publishedPolicy === JSON.stringify(desired) && !policyWrite && !policyRetry;
      if (!confirmed) {
        publishArmPolicy();
        toast({ title: `PR #${pull.number} not armed`, description: "Gate settings are not yet confirmed; retry once they settle.", variant: "error" });
        return;
      }
      const result = current ? await rpcCall("arm", {
        directory: current.directory,
        repo: pull.repo,
        number: pull.number,
        method,
        policyRev: publishedRev
      }).catch(() => ({
        armed: false,
        ambiguous: true
      })) : { armed: false, ambiguous: true };
      if (!result.armed) {
        if (result.ambiguous) {
          toast({
            title: `PR #${pull.number} arm unconfirmed`,
            description: "Could not confirm whether this PR was armed; check its current state before retrying.",
            variant: "error"
          });
          refresh({ full: true });
          return;
        }
        await reconcilePolicy();
        toast({
          title: `PR #${pull.number} could not be armed`,
          description: result.message ?? "Gate settings are unconfirmed; retry once they settle.",
          variant: "error"
        });
        return;
      }
      const newArmID = result.armID ?? sys.RandomId();
      let armStillCurrent = false;
      if (client) {
        const authoritative = await rpcCall("arms", {}).catch(() => {
          return;
        });
        if (authoritative && !authoritative.unavailable) {
          const projected = deriveArmedState({
            current: stores.armed.Get().entries,
            serverArms: authoritative.entries,
            landedArms: authoritative.landed,
            pullStates: new Map(entityLists().pulls.map((entry) => [pullStateKey(entry.repo, entry.number), entry.state])),
            unavailable: false
          });
          updateStore(stores.armed, (draft) => {
            draft.entries = projected;
          });
          reconcilePendingArmGrants(authoritative.landed);
          armStillCurrent = authoritative.entries.find((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number)?.armID === newArmID || authoritative.landed.find((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number)?.armID === newArmID;
        }
      }
      const stillCurrent = armSession !== undefined && session()?.id === armSession.id && session()?.directory === armSession.directory;
      if (stillCurrent && armBranch !== "" && armBranch === pull.headBranch && armHeadSha !== null && armHeadSha === pull.headSha) {
        if (armStillCurrent)
          dropSupersededArmGrants(pull, newArmID);
        notePendingCleanup(pull, { origin: armSession, armID: newArmID, insertOnly: !armStillCurrent });
      }
      refresh({ full: true });
      return;
    }
    const disarmSession = session();
    const armID = stores.armed.Get().entries.find((entry) => repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number)?.armID;
    if (disarmSession && armID) {
      const reply = await rpcCall("disarm", { directory: disarmSession.directory, repo: pull.repo, number: pull.number, armID }).catch(() => {
        return;
      });
      const decision = disarmOutcomeDecision({ status: reply?.status, transportError: reply === undefined, armID, number: pull.number });
      toast(decision.toast);
      if (decision.clearArmID === undefined)
        return;
      const clearedArmID = decision.clearArmID;
      updateStore(stores.armed, (draft) => {
        draft.entries = draft.entries.filter((entry) => !(repoKey(entry.repo) === repoKey(pull.repo) && entry.number === pull.number && entry.armID === clearedArmID));
      });
      if (!decision.keepLandedGrant) {
        dropPendingCleanupForArm(pull, clearedArmID);
        if (decision.dropSessionGrant)
          dropPendingCleanup(pull, disarmSession);
      }
    } else {
      removeArmsForPR(pull.repo, pull.number);
      if (armID !== undefined)
        dropPendingCleanupForArm(pull, armID);
      if (disarmSession)
        dropPendingCleanup(pull, disarmSession);
    }
    const current = session();
    if (pull.autoMerge && current)
      await rpcCall("autoMerge", { directory: current.directory, number: pull.number, enable: false, method: pull.autoMerge }).catch((error) => console.error("[muninn] forge disarm failed", error));
    refresh({ full: true });
  };
  const armPolicy = () => ({
    waitForAllStatusChecks: waitForAllStatusChecks(),
    requireApproval: requireApproval(),
    requireResolvedThreads: requireResolvedThreads(),
    mergeMethod: stores.settings.Get().mergeMethod
  });
  let publishedPolicy = "";
  let publishedRev = 0;
  let desiredPolicy;
  let policyWrite;
  let policyWriteSeq = 0;
  let policyRetry;
  let policyAttempts = 0;
  let policyDisposed = false;
  let policyBlocked = false;
  let reconcileTimer;
  let reconcileAttempts = 0;
  const scheduleReconcile = () => {
    if (reconcileTimer || policyDisposed)
      return;
    const delay = [1000, 2000, 4000][Math.min(reconcileAttempts, 2)];
    reconcileAttempts++;
    reconcileTimer = later(() => {
      reconcileTimer = undefined;
      reconcilePolicy();
    }, delay);
  };
  const reconcilePolicy = async () => {
    if (policyDisposed)
      return;
    if (policyWrite || policyRetry)
      return;
    const writeSeqAtStart = policyWriteSeq;
    const server = await rpcCall("gatePolicy", {}).catch(() => {
      return;
    });
    if (policyDisposed)
      return;
    if (policyWriteSeq !== writeSeqAtStart)
      return;
    if (!server) {
      scheduleReconcile();
      return;
    }
    reconcileAttempts = 0;
    publishedRev = server.rev;
    publishedPolicy = JSON.stringify({
      waitForAllStatusChecks: server.waitForAllStatusChecks,
      requireApproval: server.requireApproval,
      requireResolvedThreads: server.requireResolvedThreads,
      mergeMethod: server.mergeMethod
    });
    if (JSON.stringify(armPolicy()) !== publishedPolicy) {
      policyAttempts = 0;
      policyBlocked = true;
      toast({
        title: "Gate settings changed elsewhere",
        description: "Review the settings to publish your version; nothing was overwritten.",
        variant: "default"
      });
      return;
    }
    policyBlocked = false;
    policyAttempts = 0;
  };
  const schedulePolicyRetry = () => {
    if (policyRetry)
      cancelLater(policyRetry);
    const delay = [1000, 2000, 4000][Math.min(policyAttempts, 2)];
    policyAttempts++;
    policyRetry = later(() => {
      policyRetry = undefined;
      publishArmPolicy();
    }, delay);
  };
  const publishArmPolicy = (force = false) => {
    if (policyDisposed || policyBlocked)
      return;
    const policy = armPolicy();
    if (policyRetry) {
      cancelLater(policyRetry);
      policyRetry = undefined;
    }
    if (!force && JSON.stringify(policy) === publishedPolicy && !policyWrite)
      return;
    desiredPolicy = policy;
    if (policyWrite)
      return;
    policyWriteSeq++;
    if (reconcileTimer) {
      cancelLater(reconcileTimer);
      reconcileTimer = undefined;
    }
    policyWrite = (async () => {
      for (;; ) {
        const next = desiredPolicy;
        if (!next || policyDisposed)
          return;
        desiredPolicy = undefined;
        try {
          const result = await rpcCall("setArmPolicy", { ...next, expectedRev: publishedRev });
          if (policyDisposed)
            return;
          if (result.error) {
            publishedPolicy = "";
            schedulePolicyRetry();
            return;
          }
          if (result.conflict) {
            publishedRev = result.rev;
            publishedPolicy = "";
            policyAttempts = 0;
            policyBlocked = true;
            scheduleReconcile();
            return;
          }
          publishedPolicy = JSON.stringify(next);
          publishedRev = result.rev;
          policyAttempts = 0;
        } catch {
          if (policyDisposed)
            return;
          publishedPolicy = "";
          if (policyAttempts === 0)
            toast({
              title: "Gate settings not confirmed",
              description: "Muninn will retry; existing arms use the last confirmed server policy.",
              variant: "default"
            });
          schedulePolicyRetry();
          return;
        }
      }
    })().finally(() => {
      policyWrite = undefined;
    });
  };
  onCleanup(() => {
    policyDisposed = true;
    if (policyRetry)
      cancelLater(policyRetry);
    if (reconcileTimer)
      cancelLater(reconcileTimer);
  });
  const armPolicyEffect = () => {
    JSON.stringify(armPolicy());
    policyBlocked = false;
    publishArmPolicy();
  };
  const debugLine = () => {
    const current = session();
    const gate = current?.id === meta.sessionID ? "✓" : "✗";
    const { eligible, pickable, picked, picks, provenance } = pillState();
    const lead = picked ? pillLeadOf(picked.chain, picked.reason) : undefined;
    const pill = picks.length === 0 ? eligible.length === 0 ? "off: nothing eligible" : pickable.length === 0 ? "off: all dismissed" : "off: no eligible chains" : picks.map(({ chain, reason }) => {
      const chainLead = pillLeadOf(chain, reason);
      const chainRun = chainLead ? undefined : latestRun(chain.runs);
      if (chainLead)
        return `#${chainLead.number} ${chainLead.title.slice(0, 36)}${chainLead.state === "merged" ? " · merged" : ""}`;
      if (chainRun)
        return `run #${chainRun.id}`;
      return "off";
    }).join(" | ");
    const refList = refs();
    const tiers = { user: 0, command: 0, prose: 0, output: 0 };
    let hits = 0;
    for (const ref of refList) {
      tiers[ref.tier]++;
      const base = ref.repo ? repoKey(ref.repo) : undefined;
      const found = ref.kind ? entities[refKey(ref)] !== undefined : base !== undefined && ["issue", "pr", "run"].some((kind) => entities[`${base}#${kind}${ref.number}`] !== undefined);
      if (found)
        hits++;
    }
    const pick = !picked ? "pick: none" : `pick: ${picked.reason}${picked.considered > 1 ? ` of ${picked.considered}` : ""} · lead ${picked.chain.prs[0] ? picked.chain.prs[0].headBranch === meta.branch ? "branch match" : "newest" : "—"}`;
    const via = picks.length === 0 ? "" : ` · via ${picks.map(({ chain, reason }) => {
      const lead = pillLeadOf(chain, reason);
      const rules = provenance.get(chain.key) ?? [];
      const shown = isPinned(chain) ? ["pinned", ...rules] : rules.length > 0 ? rules : ["none"];
      return `#${lead?.number ?? "?"}:${shown.join("+")}`;
    }).join(", ")}`;
    const error = meta.error ? ` · err ${meta.error.slice(0, 200)}` : "";
    const pullEvidence = pillPullDiagnostics(lead);
    return `mn gui ${"287d04c+04:22:22"}${meta.debug ? ` · ${meta.debug}` : " · srv ?"} · gate ${gate} ${current?.id ?? "?"} · chains ${chains().length} · eligible ${eligible.length} · pill: ${pill} · ${pick}${via}${pullEvidence ? ` · ${pullEvidence}` : ""} · refs ${refList.length} (user ${tiers.user} cmd ${tiers.command} prose ${tiers.prose} out ${tiers.output}) → hits ${hits}/${Object.keys(entities).length} ents${error}${meta.stats ? ` · ${meta.stats}` : ""}${meta.api ? ` · ${meta.api}` : ""}${policyWrite ? " · policy pending" : publishedPolicy === "" ? " · policy unconfirmed" : ""}${slowSpots.length ? ` · slow ${slowSpots.map((spot) => spot.ms > 0 ? `${spot.label} ${spot.ms}ms` : spot.label).join(", ")}` : ""}`;
  };
  const SPIN_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  let spinFrame = 0;
  const spin = () => spinFrame;
  const spinChanged = ctx.CreateSignal();
  task.spawn(async () => {
    while (!disposed) {
      await task.wait(0.14);
      if (disposed)
        break;
      const armedVisible = pillState().picks.some((entry) => {
        const lead = pillLeadOf(entry.chain, entry.reason);
        return lead?.state === "open" && isArmed(lead);
      });
      if (!armedVisible)
        continue;
      spinFrame = (spinFrame + 1) % SPIN_FRAMES.length;
      spinChanged.Fire();
    }
  });
  const runGlyphIcon = (status) => {
    if (status === "succeeded")
      return "mn-check";
    if (status === "failed")
      return "mn-cross";
    if (status === "cancelled")
      return "mn-cancelled";
    return "mn-queued";
  };
  const copyLink = (url) => {
    sys.CopyText(url);
  };
  const toast = (options) => Toast.Show({
    ...options,
    actions: [
      ...options.actions ?? [],
      { label: "Copy", run: () => sys.CopyText(`${options.title}${options.description ? `
${options.description}` : ""}`) }
    ]
  });
  let sessionsCache;
  const sessionsAtWorktree = async (directory, opts) => {
    if (!opts?.fresh && sessionsCache && Date.now() - sessionsCache.at < 5000)
      return sessionsCache.data;
    const projects = await client.projectList();
    const lists = await Promise.all(projects.map(async (project) => {
      const first = await client.sessionPage(project.id);
      const sessions = [...first.data];
      const seen = new Set;
      let cursor = first.next;
      while (cursor) {
        if (seen.has(cursor))
          throw new Error("session list pagination repeated a cursor");
        seen.add(cursor);
        const page = await client.sessionPage(project.id, cursor);
        sessions.push(...page.data);
        cursor = page.next;
      }
      return sessions.map((item) => ({
        id: item.id,
        directory: item.directory,
        parentID: item.parentID,
        outcome: item.outcome,
        time: { busy: item.time.busy, idle: item.time.idle, archived: item.time.archived }
      }));
    }));
    const flat = lists.flat();
    sessionsCache = { at: Date.now(), data: flat };
    return flat;
  };
  const resolvePhysical = async (paths) => {
    const unique = [...new Set(paths)];
    if (unique.length === 0)
      return new Map;
    const resolved = await rpcCall("resolvePaths", { directories: unique });
    return new Map(unique.map((path, index) => [path, resolved.paths[index] ?? null]));
  };
  const physicalSessions = async (sessions, rootPhysical) => {
    const resolved = await resolvePhysical(sessions.map((item) => item.directory));
    return sessions.map((item) => ({ ...item, directory: resolved.get(item.directory) ?? rootPhysical }));
  };
  const cleanupProjects = async () => {
    const listed = await Promise.all((await client.projectList()).map(async (project) => ({
      id: project.id,
      canonical: project.canonical,
      trees: await client.worktreeList(project.id).catch(() => {
        return;
      })
    })));
    const routedProjectID = Sessions.Routed()?.projectId;
    const sessionCanonical = routedProjectID ? listed.find((project) => project.id === routedProjectID)?.canonical : undefined;
    const resolved = await resolvePhysical([
      ...listed.flatMap((project) => [project.canonical, ...project.trees ?? []]),
      ...sessionCanonical ? [sessionCanonical] : []
    ]);
    const physical = (path) => resolved.get(path) ?? path;
    const canonicalSpelling = new Map(listed.map((project) => [project.id, project.canonical]));
    return {
      projects: listed.map((project) => ({
        id: project.id,
        canonical: physical(project.canonical),
        trees: project.trees === undefined || project.trees.some((tree) => resolved.get(tree) === null) ? undefined : project.trees.map(physical)
      })),
      sessionCanonical: sessionCanonical && resolved.get(sessionCanonical) ? physical(sessionCanonical) : undefined,
      canonicalSpelling
    };
  };
  const gitWorktreeOf = async (directory) => {
    try {
      const info = await rpcCall("localWorktreeInfo", { directory });
      if (!info.root || info.unavailable === true || info.mainWorktree === undefined)
        return { kind: "unavailable", root: null };
      return { kind: info.mainWorktree ? "main" : "linked", root: info.root };
    } catch {
      return { kind: "unavailable", root: null };
    }
  };
  const checkoutKindClassified = async (directory) => {
    const { kind } = await gitWorktreeOf(directory);
    return kind === "main" ? "canonical" : kind === "linked" ? "worktree" : "unavailable";
  };
  const checkoutKind = async (directory) => {
    const { kind } = await gitWorktreeOf(directory);
    return kind === "main" ? "canonical" : kind === "linked" ? "worktree" : "unmanaged";
  };
  const occupancyRefusalMessage = (decision, fallback) => decision.otherSessionIDs?.length ? `${decision.message ?? fallback} (other sessions: ${decision.otherSessionIDs.join(", ")})` : decision.message ?? fallback;
  const runCleanupAttempt = async (attemptIn, pull, originSession, opts) => {
    let state = { ...attemptIn, sessionID: originSession.id, directory: originSession.directory };
    let listedCache;
    let lastFacts = { now: Date.now() };
    let ffMessage;
    let promptAbortedRetryable = false;
    const finalFactsFrom = (current, extras) => ({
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
      failureMessage: extras?.failureMessage ?? current.failureMessage ?? lastFacts.blocker ?? (listedCache?.message !== undefined ? `leftover files could not be verified: ${listedCache.message}` : undefined),
      declined: current.declined,
      durableDecline: current.durableDecline,
      busySuppressed: current.promptBusySuppressedFor !== undefined && lastFacts.originKnownBusy === true || current.trigger === "observed-merge" && lastFacts.originKnownBusy === true && current.moved !== true && current.branchDeleteAttempted !== true && (current.leftoversDeletedPaths?.length ?? 0) === 0,
      unconfirmed: current.outcome === "unconfirmed",
      retryable: extras?.retryable ?? (lastFacts.blockerRetryable === true || promptAbortedRetryable)
    });
    const spellingKey = originSession.directory;
    const addedPending = opts.callerPendingClaim !== true && !cleanupPending.has(spellingKey);
    if (!opts.callerPendingClaim)
      cleanupPending.add(spellingKey);
    let physical;
    let acquiredPhysical = false;
    const heldRoots = new Set;
    if (opts.physicalPreclaimed !== true) {
      const claimDirectory = (state.moved === true || state.removed === true || state.ffOnly === true) && state.baseDirectory !== undefined ? state.baseDirectory : spellingKey;
      const claimGit = await gitWorktreeOf(claimDirectory);
      if (claimGit.root === null) {
        if (addedPending)
          cleanupPending.delete(spellingKey);
        return summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "local checkout could not be verified; left it intact", retryable: true }), Date.now());
      }
      physical = (await resolvePhysical([claimGit.root])).get(claimGit.root) ?? undefined;
      if (!physical || cleanupInFlight.has(physical)) {
        if (addedPending)
          cleanupPending.delete(spellingKey);
        return summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "cleanup already in progress; wait for it to finish", retryable: true }), Date.now());
      }
      cleanupInFlight.add(physical);
      heldRoots.add(physical);
      acquiredPhysical = true;
    }
    const ensureClaimFor = async (targetDirectory) => {
      if (targetDirectory === undefined)
        return false;
      const targetGit = await gitWorktreeOf(targetDirectory);
      if (targetGit.root === null)
        return false;
      const targetRoot = (await resolvePhysical([targetGit.root])).get(targetGit.root) ?? null;
      if (targetRoot === null)
        return false;
      if (heldRoots.has(targetRoot) || targetRoot === opts.preclaimedRoot)
        return true;
      if (cleanupInFlight.has(targetRoot))
        return false;
      cleanupInFlight.add(targetRoot);
      heldRoots.add(targetRoot);
      return true;
    };
    const consentLiveNow = (current) => {
      if (current.ffOnly === true) {
        if (stores.settings.Get().fastForwardBase !== true)
          return false;
        if (!pendingEntryForSession(pull, originSession.id))
          return false;
        return session()?.id === originSession.id;
      }
      if (current.trigger !== "observed-merge")
        return true;
      if (!pendingFor(pull, originSession))
        return false;
      if (stores.settings.Get().deleteBranch !== true)
        return false;
      if (autoCleanupDeclined(pull))
        return false;
      return current.moved === true ? session()?.id === originSession.id : sessionAttemptCurrent(originSession, session());
    };
    const dispatchGuard = (guardState) => {
      if (!cleanupSessionMatches(guardState.sessionID, session()?.id))
        return "active session changed during cleanup; left it intact";
      if (!guardState.moved && guardState.ffOnly !== true && !sessionAttemptCurrent(originSession, session()))
        return "session moved during cleanup; left it intact";
      if (guardState.trigger === "observed-merge" && !consentLiveNow(guardState))
        return "cleanup consent or session state changed; left it intact";
      return;
    };
    const gather = async (current) => {
      const env = {};
      const facts = {
        now: Date.now(),
        checkout: current.checkout,
        merged: pull.state === "merged",
        sameRepo: opts.originRepo === null ? false : opts.originRepo !== undefined ? repoKey(opts.originRepo) === repoKey(pull.repo) : true,
        sessionCurrent: current.moved === true || current.ffOnly === true ? session()?.id === current.sessionID : sessionAttemptCurrent(originSession, session()),
        consentLive: consentLiveNow(current)
      };
      if (facts.sameRepo === false) {
        facts.blocker = cleanupDecision({ enabled: true, merged: true, sameRepo: false, managedWorktree: false, branchMatches: false, headMatches: false, clean: false }).message;
        facts.blockerTerminal = true;
        return { facts, env };
      }
      const originGone = current.removed === true;
      if (originGone)
        facts.originGone = true;
      const ffOnlyPinned = current.ffOnly === true && current.baseDirectory !== undefined;
      let gitKind = "unavailable";
      let gitRoot = null;
      if (!originGone && !ffOnlyPinned) {
        const git = await gitWorktreeOf(originSession.directory);
        gitKind = git.kind;
        gitRoot = git.root;
        if (git.kind === "unavailable") {
          facts.blocker = "local checkout could not be verified; left it intact";
          facts.blockerRetryable = current.trigger === "observed-merge";
          facts.blockerTerminal = current.trigger !== "observed-merge";
          return { facts, env };
        }
        const kind = git.kind === "main" ? "canonical" : "linked";
        facts.checkout = kind;
        if (kind !== current.checkout) {
          facts.blocker = "local checkout changed during cleanup; left it intact";
          facts.blockerTerminal = true;
          return { facts, env };
        }
      }
      const root = gitRoot ?? current.rootDirectory;
      if (root !== undefined)
        env.root = root;
      const rootPhysical = root !== undefined ? (await resolvePhysical([root])).get(root) ?? current.physicalRoot : current.physicalRoot;
      if (rootPhysical !== undefined)
        env.rootPhysical = rootPhysical;
      if (current.checkout === "canonical") {
        env.verifiedRoot = rootPhysical ?? root ?? current.baseDirectory;
        facts.identityVerified = gitKind === "main" || ffOnlyPinned && env.verifiedRoot !== undefined;
        env.baseDirectory = env.verifiedRoot;
      } else if (ffOnlyPinned) {
        env.baseDirectory = current.baseDirectory;
        facts.identityVerified = current.baseDirectory !== undefined;
        facts.linkageVerified = current.baseDirectory !== undefined;
        facts.baseReady = true;
        if (current.baseDirectory === undefined) {
          facts.blocker = "base checkout could not be verified; left it intact";
          facts.blockerRetryable = true;
        }
      } else if (!current.removed) {
        const { projects, sessionCanonical, canonicalSpelling } = await cleanupProjects();
        const located = rootPhysical !== undefined ? locateCleanupProject(projects, rootPhysical, sessionCanonical, gitKind) : undefined;
        if (!located || "unknownRegistration" in located) {
          facts.blocker = "local checkout could not be identified; left it intact";
          facts.blockerTerminal = true;
          return { facts, env };
        }
        env.baseDirectory = located.canonical;
        env.canonicalHost = canonicalSpelling.get(located.id);
        env.locatedID = located.id;
        env.locatedRegistered = located.registered;
        const linkedInfo = root !== undefined ? await rpcCall("localWorktreeInfo", { directory: root, canonicalDirectory: located.canonical }).catch(() => null) : null;
        facts.identityVerified = linkedInfo !== null && linkedInfo.root === root;
        facts.linkageVerified = linkedInfo !== null && linkedInfo.linked && linkedInfo.root === root && linkedInfo.identityVerified === true;
        if (!current.moved && current.deleteBranch) {
          const baseClean = await rpcCall("checkClean", { directory: located.canonical }).catch(() => {
            return;
          });
          const baseBranch = baseClean?.branch !== undefined ? baseClean.branch : await client.vcsBranch(env.canonicalHost ?? located.canonical).catch(() => {
            return;
          }) || undefined;
          const baseDecision = baseCheckoutDecision({
            differentTree: located.canonical !== rootPhysical,
            onBaseBranch: baseBranch === undefined ? undefined : baseBranch === pull.baseBranch,
            clean: cleanFromCheck(baseClean),
            cleanMessage: baseClean?.message
          });
          facts.baseReady = baseDecision.move;
          if (!baseDecision.move && baseDecision.message !== undefined) {
            facts.blocker = baseDecision.message;
            facts.blockerRetryable = gitKind === "unavailable" || baseDecision.retryable === true;
            facts.blockerTerminal = !facts.blockerRetryable;
          }
        } else {
          facts.baseReady = true;
        }
      } else {
        env.baseDirectory = current.baseDirectory;
        facts.linkageVerified = true;
        facts.baseReady = true;
        const baseInfo = current.baseDirectory !== undefined ? await rpcCall("localWorktreeInfo", { directory: current.baseDirectory }).catch(() => null) : null;
        facts.identityVerified = baseInfo !== null && baseInfo.root !== null && baseInfo.unavailable !== true && baseInfo.mainWorktree === true;
        if (!facts.identityVerified) {
          facts.blocker = "base checkout could not be verified; left it intact";
          facts.blockerRetryable = true;
        }
      }
      facts.baseDirectory = env.baseDirectory ?? current.baseDirectory ?? null;
      if (env.baseDirectory === undefined && current.baseDirectory !== undefined)
        env.baseDirectory = current.baseDirectory;
      if (current.deleteBranch && current.ffOnly !== true && !(current.checkout === "canonical" && current.moved) && !current.removed) {
        const checkRoot = current.checkout === "canonical" ? env.verifiedRoot : env.root;
        if (checkRoot !== undefined) {
          const tracked = await rpcCall("checkLocalWorktree", { directory: checkRoot, branch: pull.headBranch, expectedHeadSha: pull.headSha, trackedOnly: true }).catch(() => {
            return;
          });
          facts.branchMatches = facts.headMatches = facts.cleanTracked = tracked?.eligible === true;
          const strict = await rpcCall("checkLocalWorktree", {
            directory: checkRoot,
            branch: pull.headBranch,
            expectedHeadSha: pull.headSha,
            trackedOnly: false,
            ...current.checkout === "linked" ? { includeIgnored: true } : {}
          }).catch(() => {
            return;
          });
          facts.cleanStrict = strict?.eligible === true;
          if (tracked?.eligible !== true) {
            facts.blocker = tracked?.message ?? "local checkout is not ready; left it intact";
            facts.blockerTerminal = current.trigger === "observed-merge" ? tracked !== undefined : true;
            facts.blockerRetryable = current.trigger === "observed-merge" && tracked === undefined;
          }
        }
      } else {
        facts.branchMatches = true;
        facts.headMatches = true;
        facts.cleanTracked = true;
        facts.cleanStrict = true;
      }
      const needsOccupancy = occupancyReadNeeded({
        step: current.step,
        checkout: current.checkout,
        listedPresent: listedCache !== undefined,
        listedCount: listedCache?.entries.length ?? 0,
        confirmationPending: current.confirmationRequired === true && !current.confirmationAccepted,
        busySuppressionPending: current.promptBusySuppressedFor !== undefined
      });
      const occupancyRoot = current.checkout === "canonical" ? env.verifiedRoot : rootPhysical;
      if (needsOccupancy && occupancyRoot !== undefined && !current.removed) {
        const rawSessions = await sessionsAtWorktree(occupancyRoot, { fresh: true }).catch(() => {
          return;
        });
        if (rawSessions !== undefined && rootPhysical !== undefined) {
          const occupants = await physicalSessions(rawSessions, rootPhysical);
          Object.assign(facts, occupancyFacts({ sessions: occupants, originSessionID: current.sessionID, rootPhysical, originMoved: current.moved === true }));
        } else {
          facts.occupancyVerified = false;
        }
      } else if (needsOccupancy) {
        facts.occupancyVerified = false;
      }
      if (current.checkout === "linked" && current.moved && env.baseDirectory !== undefined) {
        const liveDir = await client.sessionDirectory(current.sessionID).catch(() => {
          return;
        });
        const livePhysical = liveDir !== undefined ? (await resolvePhysical([liveDir])).get(liveDir) ?? null : null;
        facts.sessionAtBase = livePhysical !== null && livePhysical === env.baseDirectory ? true : livePhysical !== null ? false : null;
      }
      if (current.checkout === "canonical" && current.moved && env.verifiedRoot !== undefined) {
        const base = await client.vcsBranch(env.verifiedRoot).catch(() => {
          return;
        });
        facts.baseReady = base === pull.baseBranch;
        facts.sessionAtBase = facts.baseReady;
      }
      if (listedCache !== undefined) {
        facts.leftovers = listedCache.entries;
        facts.leftoversListed = true;
        facts.leftoversError = listedCache.message;
        facts.leftoversTooMany = listedCache.tooMany;
        facts.manifestKey = leftoverManifestKey(listedCache.entries);
      } else if (current.checkout === "linked" && current.moved && !current.removed && env.root !== undefined && (current.step === "fast-forward-base" || current.step === "remove-worktree" || current.step === "delete-branch")) {
        const listed = await rpcCall("listLocalLeftovers", { directory: env.root }).catch(() => {
          return;
        });
        listedCache = listed ?? { entries: [], message: "leftover files could not be verified" };
        facts.leftovers = listedCache.entries;
        facts.leftoversListed = true;
        facts.leftoversError = listedCache.message;
        facts.leftoversTooMany = listedCache.tooMany;
        facts.manifestKey = leftoverManifestKey(listedCache.entries);
      }
      return { facts, env };
    };
    const originIdleAt = async (rootPhysical) => {
      if (rootPhysical === undefined)
        return;
      const sessions = await sessionsAtWorktree(rootPhysical, { fresh: true }).catch(() => {
        return;
      });
      const entry = sessions?.find((candidate) => candidate.id === originSession.id);
      if (!entry || entry.time.idle === undefined)
        return;
      return entry.time.busy === undefined || entry.time.busy <= entry.time.idle;
    };
    const waitForOriginIdle = async (rootPhysical) => {
      const deadline = Date.now() + 60000;
      for (;; ) {
        const idle = await originIdleAt(rootPhysical);
        if (idle === true)
          return "idle";
        if (idle === undefined)
          return "unknown";
        if (Date.now() >= deadline)
          return "busy";
        await new Promise((resolve) => later(resolve, 2000));
      }
    };
    const executePrompt = async (current, facts, env, forcedKind) => {
      const kind = forcedKind ?? ((facts.leftovers?.length ?? 0) > 0 ? "leftovers" : current.confirmationRequired && !current.confirmationAccepted ? "confirmation" : "occupancy");
      if (kind === "leftovers") {
        const entries = facts.leftovers ?? [];
        const manifestKey = facts.manifestKey ?? leftoverManifestKey(entries);
        if (!cleanupSessionMatches(current.sessionID, session()?.id))
          return { promptOutcome: "aborted", promptKind: kind, message: "active session changed during cleanup; left it intact" };
        if (!current.moved && session()?.directory !== current.directory)
          return { promptOutcome: "aborted", promptKind: kind, message: "session moved during cleanup; left it intact" };
        if (current.trigger === "observed-merge" && !consentLiveNow(current))
          return { promptOutcome: "aborted", promptKind: kind, message: "cleanup consent or session state changed; left it intact" };
        const otherWarning = (facts.otherSessionIDs ?? []).length ? " Another session also uses this worktree; removing it will leave that session without this directory." : "";
        const ok = await Dialog.ConfirmAsync({
          title: `Dirty worktree for PR #${pull.number}`,
          body: `PR #${pull.number} is merged, but the worktree is dirty — it still contains these untracked or ignored paths: ${formatLeftoverEntries(entries, MAX_CONFIRMABLE_LEFTOVER_PATHS)}.${otherWarning} Delete permanently removes every listed path, files and folders alike. Then the worktree is removed and the local branch ${pull.headBranch} deleted. Tracked files are never touched. Deletion cannot be undone.`,
          confirmLabel: "Delete",
          destructive: true
        });
        if (!ok)
          return {
            promptOutcome: "declined",
            promptKind: kind,
            message: `leftover files were kept because deletion was ${current.trigger === "observed-merge" ? "not confirmed" : "declined"}, so the local branch was not deleted: ${formatLeftoverEntries(entries, 8)}`,
            sessionStillCurrent: cleanupSessionMatches(current.sessionID, session()?.id) && (current.moved || session()?.directory === current.directory)
          };
        const idle = await originIdleAt(env.rootPhysical);
        if (idle === false) {
          if (current.trigger !== "observed-merge")
            return { promptOutcome: "busy-timeout", promptKind: kind, manifestKey };
          const waited = await waitForOriginIdle(env.rootPhysical);
          if (waited === "busy")
            return { promptOutcome: "busy-timeout", promptKind: kind, manifestKey };
          if (waited === "unknown")
            return { promptOutcome: "aborted", promptKind: kind, message: "origin session state could not be verified; left it intact" };
        } else if (idle === undefined) {
          return { promptOutcome: "aborted", promptKind: kind, message: "origin session state could not be verified; left it intact" };
        }
        return {
          promptOutcome: "accepted",
          promptKind: kind,
          manifestKey,
          otherSessionIDs: facts.otherSessionIDs
        };
      }
      if (kind === "confirmation") {
        const ok = await Dialog.ConfirmAsync({
          title: `Clean up merged PR #${pull.number}?`,
          body: current.checkout === "canonical" ? `This checkout (${originSession.directory}) is on the merged PR's branch at its merged head, but Muninn has no cleanup record from when it merged — for example, it merged across a plugin upgrade. Clean it up now? This checkout switches to ${pull.baseBranch} and the local branch ${pull.headBranch} is deleted.` : `This checkout (${originSession.directory}) is on the merged PR's branch at its merged head, but Muninn has no cleanup record from when it merged — for example, it merged across a plugin upgrade. Clean it up now? This session moves to the base checkout, the worktree is removed, and the local branch ${pull.headBranch} is deleted.`,
          confirmLabel: "Clean up",
          destructive: true
        });
        if (!ok)
          return { promptOutcome: "declined", promptKind: kind, message: "cleanup was not confirmed, so the local branch was not deleted" };
        return { promptOutcome: "accepted", promptKind: kind };
      }
      const ok = await Dialog.ConfirmAsync({
        title: `Remove worktree for PR #${pull.number}?`,
        body: `Another idle session also uses this worktree. Remove the worktree and delete the local branch ${pull.headBranch} anyway? That session will lose this directory.`,
        confirmLabel: "Remove worktree and clean up",
        destructive: true
      });
      if (!ok)
        return {
          promptOutcome: "declined",
          promptKind: kind,
          message: `worktree removal was ${current.trigger === "observed-merge" ? "not confirmed" : "declined"}, so the local branch was not deleted`,
          sessionStillCurrent: cleanupSessionMatches(current.sessionID, session()?.id)
        };
      return { promptOutcome: "accepted", promptKind: kind, otherSessionIDs: facts.otherSessionIDs };
    };
    const executeEffect = async (action, current, facts, env, markDispatched) => {
      switch (action.kind) {
        case "list-leftovers": {
          if (env.root === undefined)
            return { ok: false, message: "local tree root could not be resolved" };
          const listed = await rpcCall("listLocalLeftovers", { directory: env.root });
          listedCache = listed;
          return { ok: listed.message === undefined && listed.tooMany !== true, message: listed.message };
        }
        case "prompt-user":
          return executePrompt(current, facts, env, action.promptKind);
        case "delete-leftovers": {
          if (env.root === undefined || env.baseDirectory === undefined)
            return { ok: false, message: "local checkout could not be identified; left it intact" };
          let relisted;
          try {
            relisted = await rpcCall("listLocalLeftovers", { directory: env.root });
          } catch (error) {
            return { ok: false, message: `leftover files could not be rechecked after confirmation, so the local branch was not deleted: ${error instanceof Error ? error.message : String(error)}` };
          }
          if (relisted.message !== undefined || relisted.tooMany === true)
            return { ok: false, message: `leftover files could not be rechecked after confirmation, so the local branch was not deleted: ${relisted.message ?? "too many leftover paths"}` };
          const confirmed = facts.leftovers ?? [];
          if (!leftoverEntriesEqual(relisted.entries, confirmed)) {
            listedCache = relisted;
            return { ok: false, relist: true, message: "leftover files changed while confirming; re-listing" };
          }
          listedCache = relisted;
          if (current.trigger === "observed-merge" && !consentLiveNow(current))
            return { ok: false, message: "cleanup consent or session state changed; left it intact" };
          if (!current.moved && !sessionAttemptCurrent(originSession, session()))
            return { ok: false, message: "session moved during cleanup; left it intact" };
          if (current.moved && session()?.id !== current.sessionID)
            return { ok: false, message: "active session changed during cleanup; left it intact" };
          if (env.rootPhysical !== undefined) {
            let occupants;
            try {
              occupants = await physicalSessions(await sessionsAtWorktree(env.rootPhysical, { fresh: true }), env.rootPhysical);
            } catch (error) {
              return { ok: false, message: `worktree occupants could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}` };
            }
            const decision = leftoverCleanupOccupancyDecision(occupants, current.sessionID, env.rootPhysical, current.moved === true);
            if (!decision.safe)
              return { ok: false, message: occupancyRefusalMessage(decision, "another session is active in the worktree; left it intact") };
            const coveredNow = decision.otherSessionIDs.every((id) => (current.consentedOccupants ?? []).includes(id));
            if (!coveredNow)
              return { ok: false, message: "worktree occupants changed while confirming, so the local branch was not deleted; retry cleanup" };
            if (current.moved && originSessionInTree(occupants, current.sessionID, env.rootPhysical))
              return { ok: false, message: "active session moved back into the worktree; left it intact" };
          }
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, message: guardBlock };
          markDispatched();
          const deleted = await rpcCall("deleteLocalLeftovers", {
            directory: env.root,
            canonicalDirectory: env.baseDirectory,
            branch: pull.headBranch,
            expectedHeadSha: pull.headSha,
            entries: confirmed.map((entry) => ({ path: entry.path, manifest: entry.manifest ?? "" }))
          });
          if (!deleted.deleted)
            return { ok: false, message: deleted.message ?? "leftover files could not be fully deleted", deletedPaths: deleted.deletedPaths, leftoverRemaining: deleted.remaining };
          return { ok: true, deletedPaths: deleted.deletedPaths, leftoverRemaining: deleted.remaining };
        }
        case "move-session": {
          const destination = env.baseDirectory?.trim();
          if (destination === undefined || destination === "" || env.baseDirectory === undefined)
            return { ok: false, terminal: true, message: "base checkout could not be verified; left it intact" };
          let destinationPhysical;
          try {
            destinationPhysical = (await resolvePhysical([destination])).get(destination) ?? null;
          } catch (error) {
            return { ok: false, terminal: true, message: `base checkout spelling could not be verified; left it intact: ${error instanceof Error ? error.message : String(error)}` };
          }
          if (destinationPhysical !== env.baseDirectory)
            return { ok: false, terminal: true, message: "base checkout spelling does not resolve to the approved checkout; left it intact" };
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, message: guardBlock };
          markDispatched();
          await client.sessionMove(current.sessionID, destination);
          for (let i = 0;i < 20; i++) {
            const landed = await client.sessionDirectory(current.sessionID).catch(() => {
              return;
            });
            if (landed !== undefined && ((await resolvePhysical([landed])).get(landed) ?? null) === env.baseDirectory)
              return { ok: true };
            if (i < 19)
              await new Promise((resolve) => later(resolve, 100));
          }
          return { ok: false, dispatched: true, message: "session move is pending or unconfirmed; cleanup stopped" };
        }
        case "switch-base": {
          if (env.verifiedRoot === undefined)
            return { ok: false, message: "local checkout could not be resolved; left it intact" };
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, message: guardBlock };
          markDispatched();
          const switched = await rpcCall("checkoutBase", {
            directory: env.verifiedRoot,
            baseBranch: pull.baseBranch,
            expectedBranch: pull.headBranch,
            expectedHeadSha: pull.headSha,
            ...current.trigger !== "manual-merge" ? { noOverwriteIgnored: true } : {}
          });
          if (switched.unconfirmed === true)
            return { ok: false, unconfirmed: true, message: switched.message ?? `local checkout switch to ${pull.baseBranch} could not be confirmed; cleanup stopped` };
          if (!switched.switched && (switched.message !== undefined || switched.previous !== pull.baseBranch))
            return { ok: false, message: switched.message ?? `could not switch to ${pull.baseBranch}; checkout left intact` };
          return { ok: true };
        }
        case "fast-forward-base": {
          const ffDirectory = current.checkout === "canonical" ? env.verifiedRoot : env.baseDirectory;
          if (ffDirectory === undefined)
            return { ok: false, ffOutcome: "refused", message: "could not identify the local base checkout" };
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, ffOutcome: "refused", message: guardBlock };
          markDispatched();
          const reply = await safeFastForward(rpcCall("fastForwardBase", {
            directory: ffDirectory,
            repo: pull.repo,
            baseBranch: pull.baseBranch,
            ...current.checkout === "linked" && !current.removed && env.root !== undefined ? { worktreeDirectory: env.root } : {},
            ...current.trigger !== "manual-merge" ? { noOverwriteIgnored: true } : {}
          }));
          if (reply.transport === true)
            return { transport: true, message: reply.message };
          return {
            ok: reply.outcome === "fast-forwarded" || reply.outcome === "already-current",
            ffOutcome: reply.outcome,
            message: reply.message
          };
        }
        case "remove-worktree": {
          if (env.root === undefined || env.baseDirectory === undefined)
            return { ok: false, message: "local tree could not be identified; left it intact" };
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, message: guardBlock };
          markDispatched();
          const removal = await rpcCall("removeLocalWorktree", { directory: env.root, canonicalDirectory: env.baseDirectory, branch: pull.headBranch, expectedHeadSha: pull.headSha });
          if (!removal.removed)
            return { ok: false, holding: removal.holding, message: removal.message ?? "worktree could not be removed" };
          if (env.locatedRegistered === true && env.locatedID !== undefined)
            await client.worktreeRefresh(env.locatedID).catch((error) => {
              console.warn("[muninn] worktree registry refresh failed; the removed tree's row may linger", error);
            });
          return { ok: true, holding: removal.holding, message: removal.message };
        }
        case "delete-branch": {
          const directory = current.checkout === "linked" ? env.baseDirectory : env.verifiedRoot;
          if (directory === undefined)
            return { ok: false, message: "local branch could not be safely deleted" };
          const guardBlock = dispatchGuard(current);
          if (guardBlock !== undefined)
            return { ok: false, message: guardBlock };
          markDispatched();
          const result = await rpcCall("deleteLocalBranch", {
            directory,
            branch: pull.headBranch,
            expectedHeadSha: pull.headSha,
            force: true,
            skipHooks: stores.settings.Get().skipHooksOnBranchDelete !== false
          });
          if (result.deleted)
            return { ok: true };
          return {
            ok: false,
            message: current.checkout === "linked" ? treeRemovedBranchUnconfirmedMessage(result.message ?? "branch could not be safely deleted", current.moved === true) : result.message ?? "local branch could not be safely deleted"
          };
        }
        case "settle":
          return { ok: true };
      }
    };
    const reconcileDispatched = async (current) => {
      switch (current.dispatchedStep) {
        case "delete-leftovers":
          return "unknown";
        case "move-session": {
          const liveDir = await client.sessionDirectory(current.sessionID).catch(() => {
            return;
          });
          if (liveDir === undefined || current.baseDirectory === undefined)
            return "unknown";
          const livePhysical = (await resolvePhysical([liveDir])).get(liveDir) ?? null;
          if (livePhysical === current.baseDirectory)
            return "applied";
          return "unknown";
        }
        case "switch-base": {
          const directory = current.rootDirectory ?? originSession.directory;
          const branch = await client.vcsBranch(directory).catch(() => {
            return;
          });
          if (branch === pull.baseBranch)
            return "applied";
          return "unknown";
        }
        case "remove-worktree": {
          const directory = current.rootDirectory ?? originSession.directory;
          const info = await rpcCall("localWorktreeInfo", { directory, canonicalDirectory: current.baseDirectory }).catch(() => null);
          if (!info || info.unavailable === true)
            return "unknown";
          if (info.root !== null)
            return "unknown";
          return info.registered === false && info.holding === false ? "applied" : "unknown";
        }
        case "fast-forward-base":
          return "unknown";
        case "delete-branch": {
          const directory = current.checkout === "linked" ? current.baseDirectory : current.rootDirectory ?? originSession.directory;
          if (directory === undefined)
            return "unknown";
          const check = await rpcCall("checkLocalWorktree", { directory, branch: pull.headBranch, expectedHeadSha: pull.headSha, trackedOnly: true }).catch(() => null);
          if (!check)
            return "unknown";
          if (check.branchExists === false)
            return "applied";
          return "unknown";
        }
        default:
          return "unknown";
      }
    };
    try {
      notePendingCleanup(pull, { origin: originSession, insertOnly: true });
      if (state.dispatchedStep !== undefined) {
        state = reconcileCleanupAttempt(state, await reconcileDispatched(state));
        if (state.outcome === "unconfirmed") {
          const summary = summarizeCleanupOutcome(finalFactsFrom(state), Date.now());
          writePendingCleanupState(pull, originSession, { ...state, retryAt: summary.retryAt });
          if (opts.report) {
            let recorded = true;
            if (summary.ledger?.kind === "cleanup-failed")
              recorded = recordCleanupOutcomeOnce(pull, summary.ledger.detail);
            else if (summary.ledger?.kind === "branch-delete-failed") {
              recorded = !cleanupOutcomeRecorded(stores.activity.Get().entries, pull.repo, pull.number, "branch-delete-failed", summary.ledger.detail);
              if (recorded)
                record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail);
            } else if (summary.ledger !== undefined)
              record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail);
            if (session()?.id === originSession.id && shouldShowCleanupToast({
              trigger: state.trigger,
              outcome: summary.outcome,
              ledgerKind: summary.ledger?.kind,
              recorded
            }))
              toast(summary.toast);
            if (state.moved === true)
              refresh({ full: true });
          }
          return summary;
        }
      }
      writePendingCleanupState(pull, originSession, state);
      let summary;
      for (let iteration = 0;iteration < 40; iteration++) {
        const gathered = await gather(state);
        lastFacts = gathered.facts;
        const action = nextCleanupAction(state, gathered.facts);
        if (action.kind === "settle") {
          summary = summarizeCleanupOutcome(finalFactsFrom(state), Date.now());
          break;
        }
        state = {
          ...state,
          step: action.kind,
          ...gathered.env.baseDirectory !== undefined ? { baseDirectory: gathered.env.baseDirectory } : {},
          ...gathered.env.root !== undefined ? { rootDirectory: gathered.env.root } : {},
          ...gathered.env.rootPhysical !== undefined ? { physicalRoot: gathered.env.rootPhysical } : {}
        };
        const destructive = action.kind === "delete-leftovers" || action.kind === "move-session" || action.kind === "switch-base" || action.kind === "fast-forward-base" || action.kind === "remove-worktree" || action.kind === "delete-branch";
        if (destructive) {
          const targetDirectory = action.kind === "switch-base" ? gathered.env.verifiedRoot : action.kind === "fast-forward-base" ? state.checkout === "canonical" ? gathered.env.verifiedRoot : gathered.env.baseDirectory : action.kind === "delete-branch" ? state.checkout === "linked" ? gathered.env.baseDirectory : gathered.env.verifiedRoot : gathered.env.root;
          if (!await ensureClaimFor(targetDirectory)) {
            summary = summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "local checkout reservation could not be acquired; left it intact", retryable: true }), Date.now());
            break;
          }
        }
        writePendingCleanupState(pull, originSession, state);
        const markDispatched = () => {
          state = { ...state, dispatchedStep: action.kind };
          writePendingCleanupState(pull, originSession, state);
        };
        let result;
        try {
          result = await executeEffect(action, state, gathered.facts, gathered.env, markDispatched);
        } catch (error) {
          result = { transport: true, message: error instanceof Error ? error.message : String(error) };
        }
        if (action.kind === "fast-forward-base" && result.message !== undefined)
          ffMessage = result.message;
        if (result.promptOutcome === "aborted")
          promptAbortedRetryable = true;
        state = advanceCleanupAttempt(state, action, result);
        if (result.relist === true || action.kind === "delete-leftovers" && result.ok === true || action.kind === "move-session" || action.kind === "switch-base" || action.kind === "fast-forward-base")
          listedCache = undefined;
        writePendingCleanupState(pull, originSession, state);
      }
      summary ??= summarizeCleanupOutcome(finalFactsFrom(state, { failureMessage: "cleanup did not settle; left it intact", retryable: true }), Date.now());
      if (state.durableDecline === true) {
        declineAutoCleanup(pull, originSession);
      } else if (summary.outcome === "ff-retry") {
        writePendingCleanupState(pull, originSession, { ...state, step: "fast-forward-base", ffOnly: true, outcome: "ff-retry", retryAt: summary.retryAt });
      } else if (summary.clearPending) {
        dropPendingCleanup(pull, originSession);
      } else {
        writePendingCleanupState(pull, originSession, {
          ...state,
          step: deferredPendingStep(state.step, summary.outcome),
          outcome: summary.outcome,
          retryAt: summary.retryAt,
          dispatchedStep: state.dispatchedStep
        });
      }
      if (opts.report) {
        let recorded = true;
        if (summary.ledger !== undefined) {
          if (summary.ledger.kind === "cleanup-failed")
            recorded = recordCleanupOutcomeOnce(pull, summary.ledger.detail);
          else
            record(pull, summary.ledger.kind, opts.recordVia ?? "manual", opts.recordMethod, summary.ledger.detail);
        }
        if (session()?.id === originSession.id && shouldShowCleanupToast({
          trigger: state.trigger,
          outcome: summary.outcome,
          ledgerKind: summary.ledger?.kind,
          recorded
        }))
          toast(summary.toast);
        if (state.branchDeleted === true || state.moved === true)
          refresh({ full: true });
      }
      return summary;
    } finally {
      for (const heldRoot of heldRoots)
        cleanupInFlight.delete(heldRoot);
      if (addedPending)
        cleanupPending.delete(spellingKey);
    }
  };
  const visiblePicks = () => applyDismissal(pillState().picks, dismissedKeys());
  const pillSlotView = (index) => {
    const entry = visiblePicks()[index];
    if (!entry)
      return;
    if (pillLeadOf(entry.chain, entry.reason)?.state === "merged")
      return;
    const pull = pillLeadOf(entry.chain, entry.reason);
    const armed = pull?.state === "open" ? isArmed(pull) : false;
    return pillViewForPick(entry, {
      waitForAllStatusChecks: waitForAllStatusChecks(),
      requireApproval: requireApproval(),
      requireResolvedThreads: requireResolvedThreads(),
      armed,
      spinFrame: SPIN_FRAMES[spin() % SPIN_FRAMES.length] ?? "",
      t: (key) => t(key)
    });
  };
  const mergedActionViewFor = (index) => {
    const picks = visiblePicks();
    const entry = picks[index];
    if (!entry || pillLeadOf(entry.chain, entry.reason)?.state !== "merged")
      return;
    const view = mergedActionView(entry, (key) => t(key), waitForAllStatusChecks(), requireApproval(), requireResolvedThreads());
    if (!view)
      return;
    const overflow = pillSlotOverflow();
    const title = index === picks.length - 1 && lastMenuIndex(picks) === -1 && overflow > 0 ? `${view.title} · ${overflowLabel(overflow)}` : view.title;
    return { ...view, title, run: () => removeMergedPick(entry.chain) };
  };
  const mergedPillSlotView = (index) => mergedActionViewFor(index);
  const pillSlotOverflow = () => overflowCount(pillState().pickable, pillState().picks);
  const popoverHandlers = (close) => ({
    onOpen: (url) => {
      close();
      open(url);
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
    requireResolvedThreads
  });
  const pillChainRows = (chain, close) => {
    const handlers = popoverHandlers(close);
    const gates = {
      wait: waitForAllStatusChecks(),
      approval: requireApproval(),
      threads: requireResolvedThreads()
    };
    const rows = [];
    for (const pull of chain.prs) {
      const glyph = mergeGlyphDisplay(mergeDisplayState(chain, pull, gates.wait, gates.approval, gates.threads));
      const conflicted = prConflicted(pull);
      const children = [
        ui.box({ help: t(conflicted ? "state.pr-conflict" : `state.${pull.state}`) }, [
          ui.icon(pull.state === "merged" ? "mn-merged" : conflicted ? "mn-pull-conflict" : "mn-pull", {
            color: conflicted ? "status-danger" : pull.state === "merged" ? "#8250df" : "status-success"
          })
        ]),
        ui.box({
          help: `merge: ${glyph.state}${pull.reviewState ? ` · reviews: ${pull.reviewState}` : ""}${isArmed(pull) ? " · Muninn is watching" : ""}`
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
            close();
            open(pull.url);
          }
        })
      ];
      const button = mergeButton(chain, pull, handlers, gates);
      if (button)
        children.push(button);
      children.push(ui.box({ onPress: () => copyLink(pull.url), cursor: "pointer", label: "Copy PR link", help: "Copy PR link", pad: 4, radius: 6, hover: "surface-hover" }, [ui.icon("mn-copy", { size: 16, color: "text-weak" })]));
      rows.push(ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-pr-${pull.number}` }, children));
    }
    for (const issue of chain.issues) {
      rows.push(ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-issue-${issue.number}` }, [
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
            close();
            open(issue.url);
          }
        }),
        ui.box({ onPress: () => copyLink(issue.url), cursor: "pointer", label: "Copy issue link", help: "Copy issue link", pad: 4, radius: 6, hover: "surface-hover" }, [ui.icon("mn-copy", { size: 16, color: "text-weak" })])
      ]));
    }
    for (const run of chain.runs.slice(0, 3)) {
      const relatedPull = pullForRun(run, chain.prs);
      rows.push(ui.row({ align: "center", gap: 8, py: 5, px: 8, radius: 7, hover: "surface-hover", key: `pop-run-${run.id}` }, [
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
            close();
            open(run.url);
          }
        }),
        ui.box({ onPress: () => copyLink(run.url), cursor: "pointer", label: "Copy run link", help: "Copy run link", pad: 4, radius: 6, hover: "surface-hover" }, [ui.icon("mn-copy", { size: 16, color: "text-weak" })])
      ]));
    }
    if (chain.runs.length > 3) {
      rows.push(ui.text(`+${chain.runs.length - 3} runs in the sidebar`, {
        size: 11,
        color: "text-weaker",
        px: 8,
        py: 4,
        cursor: "pointer",
        key: "pop-more",
        onPress: () => {
          close();
          Layout.OpenPanel("history");
        }
      }));
    }
    return rows;
  };
  const slotMenu = (index, close) => {
    const entry = visiblePicks()[index];
    if (!entry || pillLeadOf(entry.chain, entry.reason)?.state === "merged")
      return null;
    const chain = entry.chain;
    const lead = menuLeadFor(chain);
    const foot = [];
    if (lead) {
      const armed = isArmed(lead.pull);
      const toggleTitle = armed ? `Merging when ready (${lead.pull.autoMerge ? "also on the forge" : "watched locally"}); ${mergeReady(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads()) ? "merging on the next check (within ~30s)" : `waiting: ${mergeWhy(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())}`} — click to stop` : mergeReady(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads()) ? "green now — Muninn merges on its next check (within ~30s)" : `Muninn merges once checks pass and merge requirements are satisfied — now blocked: ${mergeWhy(lead.chain, lead.pull, waitForAllStatusChecks(), requireApproval(), requireResolvedThreads())}`;
      foot.push(ui.col({ gap: 7, pt: 8, px: 8, pb: 4, border: "border-weak", borderWidth: 1, key: "pop-foot" }, [
        ui.row({ align: "center", gap: 8, key: "pop-foot-line" }, [
          ui.checkbox({
            checked: armed,
            text: "merge when ready",
            help: toggleTitle,
            onChange: (event) => void armPull(lead.pull, event.checked === true)
          }),
          ui.spacer({}),
          ui.box({
            key: "merge-method",
            onPress: () => {
              const currentMethod = stores.settings.Get().mergeMethod;
              Menu.OpenAsync({
                anchorKey: "merge-method",
                label: "Merge method",
                align: "end",
                items: [
                  { id: "squash", title: "squash", checked: currentMethod === "squash" },
                  { id: "merge", title: "merge commit", checked: currentMethod === "merge" },
                  { id: "rebase", title: "rebase", checked: currentMethod === "rebase" }
                ]
              }).then((picked) => {
                if (picked === "squash" || picked === "merge" || picked === "rebase")
                  updateStore(stores.settings, (draft) => {
                    draft.mergeMethod = picked;
                  });
              });
            },
            cursor: "pointer",
            label: "Merge method",
            help: "Merge method",
            fill: "surface-2",
            radius: 6,
            border: "border-weak",
            borderWidth: 1
          }, [
            ui.row({ align: "center", gap: 4, px: 8, py: 5, key: "merge-method-row" }, [
              ui.text(stores.settings.Get().mergeMethod === "merge" ? "merge commit" : stores.settings.Get().mergeMethod === "rebase" ? "rebase" : "squash", { textAlign: "end", grow: 1, minW: 0, size: 12.5 }),
              ui.icon("chevron-down", { size: 12, color: "text-weak" })
            ])
          ])
        ]),
        ui.checkbox({
          checked: stores.settings.Get().deleteBranch,
          text: "delete tree + branch",
          onChange: (event) => updateStore(stores.settings, (draft) => {
            draft.deleteBranch = event.checked === true;
          })
        }),
        ui.checkbox({
          checked: stores.settings.Get().fastForwardBase === true,
          text: "fast-forward base branch",
          help: "Fetch and fast-forward only when the local base checkout is clean and can advance without a merge commit.",
          onChange: (event) => updateStore(stores.settings, (draft) => {
            draft.fastForwardBase = event.checked === true;
          })
        })
      ]));
    }
    const hostsOverflow = lastMenuIndex(visiblePicks()) === index;
    if (hostsOverflow && pillSlotOverflow() > 0) {
      foot.push(ui.text(overflowLabel(pillSlotOverflow()), {
        size: 11,
        color: "text-weaker",
        px: 8,
        py: 4,
        cursor: "pointer",
        key: "pop-overflow",
        onPress: () => {
          close();
          Layout.OpenPanel("history");
        }
      }));
    }
    return ui.col({ gap: 2, w: "full", maxW: 340, clip: true, key: `slot-menu-${index}` }, [...pillChainRows(chain, close), ...foot]);
  };
  for (let slot = 0;slot < MAX_PILLS; slot++) {
    const index = slot;
    ctx.AddComposerPill({
      id: `links-${index}`,
      order: 10 + index,
      show: (props) => props.sessionId !== meta.sessionID ? undefined : pillSlotView(index),
      renderMenu: (view, props) => slotMenu(index, () => PopoverClose())
    });
    ctx.AddComposerPill({
      id: `links-${index}-merged`,
      order: 10 + index,
      show: (props) => {
        if (props.sessionId !== meta.sessionID)
          return;
        const view = mergedPillSlotView(index);
        return view ? { label: view.label, icon: view.icon, tone: view.tone, title: view.title } : undefined;
      },
      run: () => mergedPillSlotView(index)?.run()
    });
  }
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: t("tab.title"),
    icon: pillIcon(meta.provider),
    opened: (sessionId) => Layout.PanelState("history", sessionId) !== "closed",
    run: () => Layout.OpenPanel("history")
  });
  const historyUI = {
    expandedRuns: new Set,
    collapsedChains: new Set,
    copied: null,
    notify: () => changed.Fire()
  };
  const panelHandlers = {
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
    requireResolvedThreads
  };
  ctx.AddPanel({
    id: "history",
    title: t("tab.title"),
    description: "Session sources",
    icon: pillIcon(meta.provider),
    fallback: true,
    mobile: { title: t("tab.title"), order: 60, kind: "menu", icon: pillIcon(meta.provider) },
    render: (view, props) => view.Memo("history-panel", `${props.sessionId}:${changed.Version()}:${stores.cache.Version()}:${stores.branchRuns.Version()}:${stores.settings.Version()}:${stores.activity.Version()}:${stores.armed.Version()}:${stores.pinned.Version()}:${stores.pendingCleanups.Version()}:${stores.declinedCleanups.Version()}`, () => timedSync("panel-render", () => ui.col({ w: "full", h: "full", scrollY: true, px: 8, py: 6 }, [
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
        t
      })
    ])))
  });
  const retentionEditor = ctx.CreateEditor(String(Math.max(1, Math.round(stores.settings.Get().retentionDays))));
  const customProviderEditor = ctx.CreateEditor((stores.settings.Get().candidateProviderID ?? "").trim());
  const modelEditor = ctx.CreateEditor(stores.settings.Get().candidateModel ?? "");
  let providersState = { loading: true, ids: [], ok: true };
  let customForced = false;
  let settingsUiVersion = 0;
  let committedModel = stores.settings.Get().candidateModel ?? "";
  let committedCustom = (stores.settings.Get().candidateProviderID ?? "").trim();
  let modelCommit;
  let customCommit;
  let retentionCommit;
  const providerLabel = (id) => id === CUSTOM_PROVIDER ? t("settings.candidateProviderID.__custom") : decisionProviderIds().includes(id) ? t(`settings.candidateProviderID.${id}`) : decisionProviderLabel(id);
  let pickerCache;
  const picker = () => {
    const version = stores.settings.Version();
    if (pickerCache && pickerCache.version === version && pickerCache.ids === providersState.ids)
      return pickerCache.value;
    const value = mergeProviderOptions({
      catalogIds: decisionProviderIds(),
      discoveredIds: providersState.ids,
      stored: (stores.settings.Get().candidateProviderID ?? "").trim(),
      fallback: DEFAULT_DECISION_PROVIDER_ID,
      labels: providerLabel
    });
    pickerCache = { version, ids: providersState.ids, value };
    return value;
  };
  const selectedProviderID = () => {
    const merged = picker();
    return customForced ? CUSTOM_PROVIDER : merged.selectValue;
  };
  const showCustomInput = () => customForced || picker().showCustomInput;
  const validatedProviderID = () => (stores.settings.Get().candidateProviderID ?? "").trim() || DEFAULT_DECISION_PROVIDER_ID;
  const blankNote = (providerID) => {
    const canonical = defaultModelForProvider(providerID);
    return canonical ? { status: "default", message: `Empty uses the provider default (${canonical}).` } : { status: "unverified", message: "No default for this provider — enter a model." };
  };
  const initialModelCheck = () => {
    const committed = (stores.settings.Get().candidateModel ?? "").trim();
    if (!committed)
      return blankNote(validatedProviderID());
    const syntax = validateModelSyntax(committed);
    return syntax.ok ? { status: "checking" } : { status: "invalid", message: syntax.reason };
  };
  let modelCheckState = initialModelCheck();
  let modelEpoch = 0;
  const setModelCheck = (next) => {
    modelCheckState = next;
    settingsUiVersion++;
    changed.Fire();
  };
  let modelCheckKey = "";
  const runModelCheck = () => {
    const providerID = validatedProviderID();
    const committed = (stores.settings.Get().candidateModel ?? "").trim();
    const checkKey = `${providerID}|${committed}`;
    if (checkKey === modelCheckKey)
      return;
    modelCheckKey = checkKey;
    if (!committed) {
      modelEpoch++;
      setModelCheck(blankNote(providerID));
      return;
    }
    const syntax = validateModelSyntax(committed);
    if (!syntax.ok) {
      modelEpoch++;
      setModelCheck({ status: "invalid", message: syntax.reason });
      return;
    }
    const epoch = ++modelEpoch;
    setModelCheck({ status: "checking" });
    rpcCall("resolveModel", { providerID, model: committed }).then((result) => {
      if (epoch !== modelEpoch)
        return;
      setModelCheck({
        status: result.status,
        ...result.message ? { message: result.message } : {}
      });
    }).catch(() => {
      if (epoch !== modelEpoch)
        return;
      setModelCheck({
        status: "unverified",
        message: "Validation unreachable; judging will try it and fall back to heuristic on failure."
      });
    });
  };
  const modelStatusLine = () => {
    if (modelCheckState.status === "checking")
      return t("settings.candidateModel.checking");
    return modelCheckState.message ?? "";
  };
  retentionEditor.Changed.Connect((text) => {
    cancelLater(retentionCommit);
    retentionCommit = later(() => {
      retentionCommit = undefined;
      const parsed = Number.parseInt(text, 10);
      if (Number.isFinite(parsed))
        updateStore(stores.settings, (draft) => {
          draft.retentionDays = Math.min(365, Math.max(1, parsed));
        });
    }, 500);
  });
  customProviderEditor.Changed.Connect((text) => {
    cancelLater(customCommit);
    customCommit = later(() => {
      customCommit = undefined;
      const knownIds = picker().options.filter((option) => option.value !== CUSTOM_PROVIDER).map((option) => option.value);
      const applied = resolveCustomCommit(text, knownIds);
      committedCustom = applied.store ?? "";
      customForced = applied.forced;
      updateStore(stores.settings, (draft) => {
        draft.candidateProviderID = applied.store;
      });
    }, 500);
  });
  modelEditor.Changed.Connect((text) => {
    cancelLater(modelCommit);
    modelCommit = later(() => {
      modelCommit = undefined;
      const value = text.trim();
      committedModel = value;
      updateStore(stores.settings, (draft) => {
        draft.candidateModel = value || undefined;
      });
    }, 500);
  });
  const syncSettingsEditors = () => {
    const currentModel = stores.settings.Get().candidateModel ?? "";
    if (currentModel !== committedModel) {
      committedModel = currentModel;
      modelEditor.SetText(currentModel);
    }
    const currentProvider = (stores.settings.Get().candidateProviderID ?? "").trim();
    if (currentProvider !== committedCustom) {
      committedCustom = currentProvider;
      customProviderEditor.SetText(currentProvider);
      cancelLater(customCommit);
      customCommit = undefined;
      customForced = false;
    }
    if (!retentionEditor.Focused()) {
      if (retentionCommit) {
        cancelLater(retentionCommit);
        retentionCommit = undefined;
        const parsed = Number.parseInt(retentionEditor.Text(), 10);
        if (Number.isFinite(parsed))
          updateStore(stores.settings, (draft) => {
            draft.retentionDays = Math.min(365, Math.max(1, parsed));
          });
      }
      const daysText = String(Math.max(1, Math.round(stores.settings.Get().retentionDays)));
      if (retentionEditor.Text() !== daysText)
        retentionEditor.SetText(daysText);
    }
  };
  for (const editor of [retentionEditor, customProviderEditor, modelEditor]) {
    editor.FocusChanged.Connect((focused) => {
      if (!focused)
        syncSettingsEditors();
    });
  }
  onCleanup(() => {
    cancelLater(retentionCommit);
    cancelLater(customCommit);
    cancelLater(modelCommit);
    modelEpoch++;
  });
  task.spawn(async () => {
    try {
      const ids = await client.decisionProviderIDs();
      providersState = { loading: false, ids, ok: true };
      settingsUiVersion++;
    } catch {
      providersState = { loading: false, ids: [], ok: false };
      settingsUiVersion++;
    }
    changed.Fire();
  });
  runModelCheck();
  const switchRow = (id, key, checked, apply) => ui.settingsRow({ key: id, id, title: t(key), description: t(`${key}.description`) }, ui.switch({
    checked,
    label: t(key),
    onChange: (event) => apply(event.checked === true)
  }));
  const settingsSection = (title, rows) => ui.col({ gap: 8, key: `section-${title}` }, [
    ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
    ui.settingsList({}, rows)
  ]);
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
      { id: "candidate-model", page: "settings", title: t("settings.candidateModel"), description: t("settings.candidateModel.description"), keywords: "decision model id pinned jev luna gemini validate" }
    ],
    render: (view) => view.Memo("muninn-settings", `${stores.settings.Version()}:${settingsUiVersion}:${customForced}:${retentionEditor.Version()}:${customProviderEditor.Version()}:${modelEditor.Version()}`, () => ui.col({ w: "full", maxW: 760, gap: 22, py: 6 }, [
      ui.col({ gap: 2, key: "settings-head" }, [
        ui.text(t("settings.title"), { size: 20, weight: "semibold", color: "text-strong" }),
        ui.text(t("settings.description"), { size: 12.5, color: "text-weak", wrap: true })
      ]),
      settingsSection(t("settings.section.caching"), [
        ui.settingsRow({ key: "retention", id: "retention", title: t("settings.retention"), description: t("settings.retention.description") }, ui.row({ align: "center", gap: 6, key: "retention-control" }, [
          ui.field({ key: "retention-days", editor: retentionEditor, label: t("settings.retention"), w: 84 }),
          ui.text(t("settings.retention.days"), { size: 11, color: "text-weaker" })
        ])),
        switchRow("debug", "settings.debug", stores.settings.Get().debugMode, (checked) => updateStore(stores.settings, (draft) => {
          draft.debugMode = checked;
        }))
      ]),
      settingsSection(t("settings.section.merging"), [
        ui.settingsRow({ key: "merge-method", id: "merge-method", title: t("settings.mergeMethod"), description: t("settings.mergeMethod.description") }, ui.select({
          label: t("settings.mergeMethod"),
          value: stores.settings.Get().mergeMethod,
          options: [
            { value: "squash", label: "squash" },
            { value: "merge", label: "merge commit" },
            { value: "rebase", label: "rebase" }
          ],
          onChange: (event) => {
            const value = event.value;
            if (value === "squash" || value === "merge" || value === "rebase")
              updateStore(stores.settings, (draft) => {
                draft.mergeMethod = value;
              });
          }
        })),
        switchRow("delete-branch", "settings.deleteBranch", stores.settings.Get().deleteBranch, (checked) => updateStore(stores.settings, (draft) => {
          draft.deleteBranch = checked;
        })),
        switchRow("skip-hooks-on-branch-delete", "settings.skipHooksOnBranchDelete", stores.settings.Get().skipHooksOnBranchDelete !== false, (checked) => updateStore(stores.settings, (draft) => {
          draft.skipHooksOnBranchDelete = checked;
        })),
        switchRow("fast-forward-base", "settings.fastForwardBase", stores.settings.Get().fastForwardBase === true, (checked) => updateStore(stores.settings, (draft) => {
          draft.fastForwardBase = checked;
        })),
        switchRow("wait-for-all-status-checks", "settings.waitForAllStatusChecks", stores.settings.Get().waitForAllStatusChecks !== false, (checked) => updateStore(stores.settings, (draft) => {
          draft.waitForAllStatusChecks = checked;
        })),
        switchRow("require-approval", "settings.requireApproval", stores.settings.Get().requireApproval === true, (checked) => updateStore(stores.settings, (draft) => {
          draft.requireApproval = checked;
        })),
        switchRow("require-resolved-threads", "settings.requireResolvedThreads", stores.settings.Get().requireResolvedThreads === true, (checked) => updateStore(stores.settings, (draft) => {
          draft.requireResolvedThreads = checked;
        }))
      ]),
      settingsSection(t("settings.section.decisionModels"), [
        switchRow("decision-models-enabled", "settings.decisionModelsEnabled", stores.settings.Get().decisionModelsEnabled === true, (checked) => updateStore(stores.settings, (draft) => {
          draft.decisionModelsEnabled = checked;
        })),
        ui.settingsRow({ key: "candidate-provider-id", id: "candidate-provider-id", title: t("settings.candidateProviderID"), description: t("settings.candidateProviderID.description") }, ui.col({ align: "end", gap: 4 }, [
          ui.select({
            label: t("settings.candidateProviderID"),
            options: picker().options,
            value: selectedProviderID(),
            onChange: (event) => {
              const value = event.value ?? "";
              if (value === CUSTOM_PROVIDER) {
                customForced = true;
                changed.Fire();
                return;
              }
              cancelLater(customCommit);
              customCommit = undefined;
              const knownIds = picker().options.filter((option) => option.value !== CUSTOM_PROVIDER).map((option) => option.value);
              const applied = resolveCustomCommit(value, knownIds);
              committedCustom = applied.store ?? "";
              customProviderEditor.SetText(applied.store ?? "");
              customForced = applied.forced;
              updateStore(stores.settings, (draft) => {
                draft.candidateProviderID = applied.store;
              });
            }
          }),
          ...providersState.loading ? [ui.text("Checking connected providers…", { size: 10.5, color: "text-weaker" })] : [],
          ...!providersState.loading && !providersState.ok ? [ui.text("Couldn't reach connected providers; showing known providers.", { size: 10.5, color: "status-warning" })] : [],
          ...showCustomInput() ? [ui.field({ key: "candidate-provider-custom", editor: customProviderEditor, label: t("settings.candidateProviderID"), w: 220 })] : []
        ])),
        ui.settingsRow({ key: "candidate-model", id: "candidate-model", title: t("settings.candidateModel"), description: t("settings.candidateModel.description") }, ui.col({ align: "end", gap: 4 }, [
          ui.field({
            key: "candidate-model",
            editor: modelEditor,
            label: t("settings.candidateModel"),
            placeholder: defaultModelForProvider(validatedProviderID()) ?? "",
            invalid: modelCheckState.status === "invalid",
            w: 260
          }),
          ...modelCheckState.status !== "default" ? [
            ui.text(modelStatusLine(), {
              size: 10.5,
              color: modelCheckState.status === "invalid" || modelCheckState.status === "unverified" ? "status-warning" : "text-weaker",
              px: 4
            })
          ] : []
        ]))
      ])
    ]))
  });
  const Popover = ctx.GetService("Popover");
  const Menu = ctx.GetService("Menu");
  const PopoverClose = () => Popover.Close();
  const judgeScope = () => `${decisionModelsEnabled()}|${candidateProviderID()}|${candidateModel()}`;
  let lastJudgeScope = judgeScope();
  let lastArmPolicyJson = JSON.stringify(armPolicy());
  stores.settings.Changed.Connect(() => {
    const scope = judgeScope();
    if (scope !== lastJudgeScope) {
      lastJudgeScope = scope;
      setVerdicts(undefined);
      ensureExtracted().then(() => ensureCreateScan()).then(() => {
        if (judgeScope() === scope) {
          rechain();
          changed.Fire();
        }
      }).catch((error) => console.warn("[muninn] settings rechain failed", error));
      messageEffect().catch((error) => console.warn("[muninn] message pipeline failed", error));
    }
    const armJson = JSON.stringify(armPolicy());
    if (armJson !== lastArmPolicyJson) {
      lastArmPolicyJson = armJson;
      armPolicyEffect();
    }
    syncSettingsEditors();
    runModelCheck();
    changed.Fire();
  });
  armPolicyEffect();
  let lastSessionKey = "\x00";
  let lastMessagesVersion = -1;
  let fetchInFlight = "";
  let fetchDebounceTimer;
  let fetchRetryTimer;
  let fetchRetry = initialFetchRetryState();
  let fetchEventDuringFlight = false;
  const fetchMessages = async (sessionID) => {
    if (fetchInFlight === sessionID)
      return "stale";
    fetchInFlight = sessionID;
    try {
      const messages = await client.sessionMessages(sessionID);
      if (disposed)
        return "stale";
      if (session()?.id !== sessionID)
        return "stale";
      projectedFor = sessionID;
      projectedMessages = messages.length > 0 ? messages : EMPTY_MESSAGES;
      changed.Fire();
      messageEffect().catch((error) => console.warn("[muninn] message pipeline failed", error));
      return "ok";
    } catch {
      return session()?.id === sessionID ? "failed" : "stale";
    } finally {
      if (fetchInFlight === sessionID)
        fetchInFlight = "";
    }
  };
  const maybeFetchMessages = () => {
    const current = Sessions.Routed();
    if (!current)
      return;
    const version = current.messagesVersion ?? current.version ?? -1;
    if (current.id === fetchInFlight) {
      fetchEventDuringFlight = true;
      return;
    }
    if (current.id === projectedFor && version !== -1 && version === lastMessagesVersion)
      return;
    if (fetchBlocked(fetchRetry, current.id, version, fetchRetryTimer !== undefined))
      return;
    if (fetchDebounceTimer)
      return;
    fetchDebounceTimer = later(() => {
      fetchDebounceTimer = undefined;
      if (disposed)
        return;
      const live = Sessions.Routed();
      if (!live)
        return;
      const liveVersion = live.messagesVersion ?? live.version ?? -1;
      if (live.id === projectedFor && liveVersion !== -1 && liveVersion === lastMessagesVersion)
        return;
      fetchMessages(live.id).then((outcome) => {
        if (disposed)
          return;
        if (outcome === "stale")
          return;
        if (outcome === "failed") {
          const recorded = recordFetchFailure(fetchRetry, live.id, liveVersion);
          fetchRetry = recorded.state;
          if (!recorded.schedule) {
            maybeFetchMessages();
            return;
          }
          cancelLater(fetchRetryTimer);
          fetchRetryTimer = later(() => {
            fetchRetryTimer = undefined;
            if (!disposed)
              maybeFetchMessages();
          }, 5000);
          maybeFetchMessages();
          return;
        }
        fetchRetry = initialFetchRetryState();
        cancelLater(fetchRetryTimer);
        fetchRetryTimer = undefined;
        const routedNow = Sessions.Routed();
        if (routedNow?.id === live.id)
          lastMessagesVersion = liveVersion;
        const nowVersion = routedNow?.id === live.id ? routedNow.messagesVersion ?? routedNow.version ?? -1 : liveVersion;
        const recheck = nowVersion !== liveVersion || fetchEventDuringFlight;
        fetchEventDuringFlight = false;
        if (recheck)
          maybeFetchMessages();
      });
    }, current.busy && current.id === projectedFor ? 2000 : 300);
  };
  onCleanup(() => {
    cancelLater(fetchDebounceTimer);
    cancelLater(fetchRetryTimer);
  });
  const onRoutedChanged = () => {
    const key = createdKeyFor();
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      projectedFor = "";
      projectedMessages = EMPTY_MESSAGES;
      lastMessagesVersion = -1;
      fetchRetry = initialFetchRetryState();
      fetchEventDuringFlight = false;
      cancelLater(fetchDebounceTimer);
      fetchDebounceTimer = undefined;
      cancelLater(fetchRetryTimer);
      fetchRetryTimer = undefined;
      onSessionKeyChanged();
    }
    changed.Fire();
    maybeFetchMessages();
  };
  Sessions.RoutedChanged.Connect(() => onRoutedChanged());
  Sessions.Changed.Connect(() => {
    maybeFetchMessages();
  });
  Server.OnEvent("session.").Connect(() => maybeFetchMessages());
  onRoutedChanged();
};
var window_default = plugin.defineWindow(setup);

module.exports = exports_window.default;
