/**
 * Muninn's server part. Runs inside the user's OpenCode server: it resolves
 * the session directory's forge repository, hydrates extracted references over the
 * provider APIs, and serves all of it to desktop windows through the RPC contract.
 * Providers register here; dispatch is by claimed host.
 */

import { Credential, Plugin } from "@opencode/plugin"
import { github, RateLimitError, unavailable } from "./providers/github"
import type { PullEntity, Ref, RepoRef, RunEntity } from "./model"
import { jsonReady, mergeEvidenceSufficient, mergeReadyEvidence, mergeWhy, refKey } from "./model"
import type { SourceProvider } from "./providers/types"
import { parseRemoteUrl, readRemote } from "./remote"
import { Muninn } from "./rpc"
import { fastForwardDecision, gitOutputLine, isCleanStatus, parseWorktreeList, selectCanonicalRemote, selectDirectRemote, untrackedFilesArg } from "./local-cleanup"
import { candidateCacheKey, createCandidateCache } from "./candidates/cache"
import { DECISION_TIMEOUT_MS, KEEP_THRESHOLD } from "./candidates/constants"
import { defaultModelForProvider, decisionProviderLabel, isAuthoritativeProvider, knownModelsForProvider } from "./providers/decision-catalog"
import { buildServerJudgeRequest, buildVerdict, mapServerJudgeAnswers, matchRegistryModel, resolveModelStatus, toRegistryModels } from "./candidates/server-judge"
import { validateModelSyntax } from "./candidates/model-id"
import type { JudgeInput } from "./candidates/types"
import { execFile } from "node:child_process"
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve as resolveJoin, sep } from "node:path"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { coordinateMerge } from "./merge-coordinator"
import { createTelemetry, setTelemetry, telemetrySnapshot, withTelemetry, type OperationTrace } from "./telemetry"
import { createArmedScheduler } from "./armed-scheduler"
import { disarmArm, hasPolicy, mergeRequiredRuns, readArms, readPolicy, readPolicyState, withPolicyLock, writeArm, writePolicyLocked } from "./armed-store"

const exec = promisify(execFile)
const safeBranch = (branch: string): boolean => Boolean(branch) && !branch.startsWith("-") && !branch.includes("..")
/** Ignored-file rows (`!!`) for the removal gates. `--untracked-files=normal`
 * overrides a repo config of status.showUntrackedFiles=no (which would hide
 * ignored files entirely) while keeping ignored directories collapsed to a
 * single row — `=all` would enumerate every file inside ignore dirs. Only
 * `!!` rows count: an untracked-files mode may also surface `??` rows, which
 * are the strict status check's concern, not this gate's. */
const ignoredStatus = async (directory: string): Promise<string> =>
  (await exec("git", ["-C", directory, "status", "--porcelain", "--ignored", "--untracked-files=normal"], { timeout: 5_000 })).stdout
    .split("\n").filter((line) => line.startsWith("!!")).join("\n")
const checkLocalWorktree = async (directory: string, branch: string, expectedHeadSha: string, trackedOnly = false, includeIgnored = false) => {
  if (!safeBranch(branch)) return { eligible: false, message: "local branch name is not safe to remove" }
  try {
    const current = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (current !== branch) return { eligible: false, message: "local worktree is not on the PR branch; left it intact" }
    const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
    if (head !== expectedHeadSha) return { eligible: false, message: "local branch differs from the merged PR head; left it intact" }
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(trackedOnly)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { eligible: false, message: "local worktree has changes; left it intact" }
    // Manual-tree removal (plain `worktree remove`) would silently delete
    // ignored files, so the pre-move gate sees them too; the removal RPC
    // re-checks immediately before deleting.
    if (includeIgnored && !isCleanStatus(await ignoredStatus(directory)))
      return { eligible: false, message: "local worktree has ignored files; left it intact" }
    return { eligible: true }
  } catch (error) {
    return { eligible: false, message: error instanceof Error ? error.message : String(error) }
  }
}
const deleteLocalBranch = async (directory: string, branch: string, expectedHeadSha: string, force = false) => {
  if (!safeBranch(branch))
    return { deleted: false, message: "local branch name is not safe to delete" }
  try {
    const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
    if (head !== expectedHeadSha)
      return { deleted: false, message: "local branch has commits newer or different from the merged PR" }
    const trees = (await exec("git", ["-C", directory, "worktree", "list", "--porcelain"], { timeout: 5_000 })).stdout
    if (trees.split("\n").some((line) => line === `branch refs/heads/${branch}`))
      return { deleted: false, message: "local branch is still checked out in another worktree" }
    if (force) {
      // Atomic expected-SHA deletion: the lease rejects a tip that advanced
      // after validation, and the push refuses a checked-out branch. Plain
      // `git branch -D` and `update-ref -d` offer neither guarantee.
      await exec(
        "git",
        ["-C", directory, "push", `--force-with-lease=refs/heads/${branch}:${expectedHeadSha}`, directory, `:refs/heads/${branch}`],
        { timeout: 5_000 },
      )
    } else {
      await exec("git", ["-C", directory, "branch", "-d", "--", branch], { timeout: 5_000 })
    }
    return { deleted: true }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const lowered = detail.toLowerCase()
    return {
      deleted: false,
      message: lowered.includes("not fully merged")
        ? "local branch is not merged into the local base; kept it to preserve history"
        : lowered.includes("stale info")
          ? "local branch advanced during cleanup; left it intact"
          : detail,
    }
  }
}
const commonDirOf = async (directory: string): Promise<string> =>
  gitOutputLine((await exec("git", ["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 5_000 })).stdout)
const gitDirOf = async (directory: string): Promise<string> =>
  gitOutputLine((await exec("git", ["-C", directory, "rev-parse", "--path-format=absolute", "--git-dir"], { timeout: 5_000 })).stdout)
const toplevelOf = async (directory: string): Promise<string> =>
  gitOutputLine((await exec("git", ["-C", directory, "rev-parse", "--show-toplevel"], { timeout: 5_000 })).stdout)
const listedWorktrees = async (commonDir: string): Promise<string[]> =>
  parseWorktreeList((await exec("git", ["--git-dir", commonDir, "worktree", "list", "--porcelain", "-z"], { timeout: 5_000 })).stdout)
/** Physical paths for occupancy/registration identity: symlinks resolved
 * here so an aliased session location cannot hide inside or outside the
 * gated root. A missing leaf resolves through its nearest existing ancestor
 * (a session in a deleted subdirectory still classifies inside the root),
 * following dangling-symlink targets (bounded) instead of reconstructing the
 * alias spelling; null only for symlink loops or when no ancestor resolves,
 * and callers fail closed on null. */
const resolveOnePath = (directory: string): string | null => {
  // A `..` component is never collapsed lexically here: path resolution must
  // follow the filesystem in order (an intermediate symlink changes what
  // `..` points at), so any path that would require guessing across `..`
  // is unclassifiable — null, which callers treat as a veto.
  if (!directory || directory.split(/[\\/]/).includes("..")) return null
  const suffix: string[] = []
  // A trailing separator makes lstatSync follow a dangling symlink to its
  // missing target (and throw) instead of reporting the link itself, which
  // would skip the follow below and reconstruct the alias spelling.
  let current = sep === "\\" ? directory.replace(/[/\\]+$/, "") : directory.replace(/\/+$/, "")
  if (!current) current = sep
  else if (sep === "\\" && /^[a-zA-Z]:$/.test(current)) current += sep
  let follows = 0
  for (;;) {
    try {
      const resolved = realpathSync(current)
      return suffix.length ? join(resolved, ...suffix) : resolved
    } catch {
      // Dangling symlink: follow its target (bounded) rather than climbing
      // past it and reconstructing the alias as an unrelated path.
      let target: string | undefined
      try {
        if (lstatSync(current).isSymbolicLink()) target = readlinkSync(current)
      } catch {
        target = undefined
      }
      if (target !== undefined) {
        if (target.split(/[\\/]/).includes("..")) return null
        if (++follows > 40) return null
        current = resolveJoin(dirname(current), target)
        continue
      }
      const parent = dirname(current)
      if (parent === current) return null
      suffix.unshift(basename(current))
      current = parent
    }
  }
}
const resolvePaths = (directories: readonly string[]): (string | null)[] => directories.map(resolveOnePath)
/** Exact worktree root of a directory, plus whether it is linked to the given
 * canonical checkout (shared git-common-dir, listed, and not the canonical
 * checkout's own root under any spelling). Root resolution is independent of
 * the canonical so callers can gate occupancy and registration on the
 * physical root before any linkage claim is consulted. */
const localWorktreeInfo = async (directory: string, canonicalDirectory?: string) => {
  const root = await toplevelOf(directory).catch(() => "")
  if (!root || !canonicalDirectory) return { root: root || null, linked: false }
  try {
    const [commonDir, canonicalCommonDir, canonicalRoot, gitDir] = await Promise.all([commonDirOf(directory), commonDirOf(canonicalDirectory), toplevelOf(canonicalDirectory), gitDirOf(directory)])
    // Linked means this tree's own git dir is a per-worktree dir under the
    // shared store — the main working tree (git-dir == common-dir) is listed
    // by `worktree list` too, but is never a disposable linked tree.
    if (!commonDir || commonDir !== canonicalCommonDir || canonicalRoot === root || canonicalRoot.startsWith(root.endsWith("/") ? root : `${root}/`) || gitDir === commonDir) return { root, linked: false }
    return { root, linked: (await listedWorktrees(commonDir)).includes(root) }
  } catch {
    return { root, linked: false }
  }
}
/** Remove a manually created linked worktree the host never registered. Only
 * the git-verified shape qualifies, re-checked immediately before removal:
 * the directory is the exact worktree root (never widened to a root the
 * caller did not gate), same git-common-dir as the canonical checkout,
 * listed by `worktree list`, on the expected branch at the expected head
 * SHA, and clean including ignored files (a plain `worktree remove` would
 * silently delete ignored files such as a local `.env`). Then a plain
 * (never forced) removal via `--git-dir`, from any cwd once the session has
 * moved out. */
const removeLocalWorktree = async (directory: string, canonicalDirectory: string, branch: string, expectedHeadSha: string) => {
  try {
    if (!safeBranch(branch))
      return { removed: false, message: "local branch name is not safe to remove" }
    if (directory === canonicalDirectory)
      return { removed: false, message: "local tree is the canonical checkout; left it intact" }
    const [commonDir, canonicalCommonDir, gitDir] = await Promise.all([commonDirOf(directory), commonDirOf(canonicalDirectory), gitDirOf(directory)])
    if (!commonDir || commonDir !== canonicalCommonDir || gitDir === commonDir)
      return { removed: false, message: "local tree is not a linked worktree of the base checkout; left it intact" }
    const toplevel = await toplevelOf(directory)
    if (toplevel !== directory)
      return { removed: false, message: "local tree is not the worktree root; left it intact" }
    const canonicalRoot = await toplevelOf(canonicalDirectory)
    if (canonicalRoot === toplevel || canonicalRoot.startsWith(toplevel.endsWith("/") ? toplevel : `${toplevel}/`))
      return { removed: false, message: "base checkout is the local tree or inside it; left it intact" }
    if (!(await listedWorktrees(commonDir)).includes(toplevel))
      return { removed: false, message: "local tree is not a linked git worktree; left it intact" }
    const current = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (current !== branch)
      return { removed: false, message: "local worktree is not on the PR branch; left it intact" }
    const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
    if (head !== expectedHeadSha)
      return { removed: false, message: "local branch differs from the merged PR head; left it intact" }
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(false)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status))
      return { removed: false, message: "local worktree has changes; left it intact" }
    if (!isCleanStatus(await ignoredStatus(directory)))
      return { removed: false, message: "local worktree has ignored files; left it intact" }
    await exec("git", ["--git-dir", commonDir, "worktree", "remove", "--", toplevel], { timeout: 30_000 })
    return { removed: true }
  } catch (error) {
    return { removed: false, message: error instanceof Error ? error.message : String(error) }
  }
}
/** Switch a canonical checkout to its base branch after a merge. The caller
 * verifies PR ownership and head identity; this re-checks tracked dirt at the
 * environment boundary so no staged/tracked work is carried across branches.
 * Untracked files intentionally ride along (same as fast-forward): `switch`
 * either preserves them or fails safely on overwrite, which we report intact. */
const switchToBase = async (directory: string, branch: string, noOverwriteIgnored = false) => {
  if (!safeBranch(branch)) return { switched: false, message: "base branch name is invalid" }
  try {
    const current = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (current === branch) return { switched: false, previous: current }
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(true)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { switched: false, previous: current, message: "local checkout has changes; left it intact" }
    // Branch-only semantics: unlike `checkout`, `switch` never detaches HEAD
    // onto a same-named tag. Verify the landing spot regardless.
    await exec("git", ["-C", directory, "switch", ...(noOverwriteIgnored ? ["--no-overwrite-ignore"] : []), branch], { timeout: 5_000 })
    const landed = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (landed !== branch) return { switched: false, previous: current, message: `local checkout did not land on ${branch}; left it intact` }
    return { switched: true, previous: current }
  } catch (error) {
    return { switched: false, message: error instanceof Error ? error.message : String(error) }
  }
}
/** Tracked-only cleanliness for the worktree-flow canonical gate. Untracked
 * files never count; any command failure is fail-closed (clean false) so a
 * missing checkout cannot pass the gate. */
const checkClean = async (directory: string) => {
  try {
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(true)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { clean: false, message: "canonical checkout has changes; worktree left intact" }
    return { clean: true }
  } catch (error) {
    return { clean: false, message: error instanceof Error ? error.message : String(error) }
  }
}
const fastForwardBase = async (
  directory: string,
  expectedRepo: RepoRef,
  branch: string,
  canonicalize?: (repo: RepoRef) => Promise<RepoRef | undefined>,
  worktreeDirectory?: string,
  noOverwriteIgnored = false,
) => {
  if (!safeBranch(branch)) return { fastForwarded: false, message: "base branch name is invalid" }
  const fetchedRef = `refs/muninn/fast-forward/${process.pid}-${randomUUID()}`
  try {
    // A same-remote clone shares the forge remote but not the git store:
    // never fast-forward one clone's canonical for another clone's tree.
    if (worktreeDirectory) {
      const [commonDir, worktreeCommonDir] = await Promise.all([commonDirOf(directory), commonDirOf(worktreeDirectory)])
      if (!commonDir || commonDir !== worktreeCommonDir)
        return { fastForwarded: false, message: "local tree is not linked to the base checkout; left it unchanged" }
    }
    const remotes = (await exec("git", ["-C", directory, "remote"], { timeout: 5_000 })).stdout.trim().split(/\s+/).filter(Boolean)
    const candidates = await Promise.all(
      remotes.map(async (name) => {
        try {
          const url = (await exec("git", ["-C", directory, "remote", "get-url", name], { timeout: 5_000 })).stdout.trim()
          return { name, remote: parseRemoteUrl(url) }
        } catch {
          return { name, remote: undefined }
        }
      }),
    )
    const direct = selectDirectRemote(candidates, expectedRepo)
    let matchingRemote = direct
    if (!matchingRemote && canonicalize) {
      const canonicalByName = new Map<string, RepoRef | undefined>()
      for (const candidate of candidates) {
        if (candidate.remote === undefined) continue
        if (candidate.remote.host.toLowerCase() !== expectedRepo.host.toLowerCase()) continue
        try {
          canonicalByName.set(candidate.name, await canonicalize(candidate.remote))
        } catch {
          canonicalByName.set(candidate.name, undefined)
        }
      }
      matchingRemote = selectCanonicalRemote(candidates, expectedRepo, canonicalByName)
    }
    if (!matchingRemote) return { fastForwarded: false, message: "no configured remote matches the PR base repository" }
    await exec("git", ["-C", directory, "check-ref-format", "--branch", branch], { timeout: 5_000 })
    const currentBranch = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (currentBranch !== branch) return { fastForwarded: false, message: `local checkout is not on ${branch}` }
    // Tracked dirt only: untracked files never block a fast-forward (`merge
    // --ff-only` below refuses safely on its own), so plan files and the like
    // must not veto the base update. Worktree removal keeps the strict check.
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], { timeout: 5_000 })).stdout
    if (status.trim()) return { fastForwarded: false, message: "local base checkout has changes" }
    await exec("git", ["-C", directory, "fetch", "--no-tags", matchingRemote, `refs/heads/${branch}:${fetchedRef}`], { timeout: 30_000 })
    const target = (await exec("git", ["-C", directory, "rev-parse", `${fetchedRef}^{commit}`], { timeout: 5_000 })).stdout.trim()
    const before = (await exec("git", ["-C", directory, "rev-parse", "HEAD"], { timeout: 5_000 })).stdout.trim()
    const counts = (await exec("git", ["-C", directory, "rev-list", "--left-right", "--count", `${before}...${target}`], { timeout: 5_000 }))
      .stdout.trim().split(/\s+/).map(Number)
    if (counts.length !== 2 || counts.some((count) => !Number.isInteger(count)))
      return { fastForwarded: false, message: "could not compare local and forge base history" }
    const decision = fastForwardDecision({
      enabled: true,
      merged: true,
      onBaseBranch: currentBranch === branch,
      clean: !status.trim(),
      localOnly: counts[0]!,
      remoteOnly: counts[1]!,
    })
    if (!decision.advance) return { fastForwarded: false, message: decision.message }

    const recheckBranch = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    const recheckStatus = (await exec("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], { timeout: 5_000 })).stdout
    const recheckHead = (await exec("git", ["-C", directory, "rev-parse", "HEAD"], { timeout: 5_000 })).stdout.trim()
    if (recheckBranch !== branch || recheckStatus.trim() || recheckHead !== before)
      return { fastForwarded: false, message: "local base changed during fetch; left it unchanged" }
    await exec("git", ["-C", directory, "merge", "--ff-only", ...(noOverwriteIgnored ? ["--no-overwrite-ignore"] : []), target], { timeout: 10_000 })
    return { fastForwarded: true }
  } catch (error) {
    return { fastForwarded: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    await exec("git", ["-C", directory, "update-ref", "-d", fetchedRef], { timeout: 5_000 }).catch(() => undefined)
  }
}
/** The plugin directory on disk (…/src), for stamping the server build. */
const pluginRoot = new URL("..", import.meta.url).pathname

let serverSha: string | undefined
const serverBuild = async (): Promise<string> => {
  if (serverSha) return serverSha
  try {
    serverSha = (await exec("git", ["-C", pluginRoot, "rev-parse", "--short", "HEAD"], { timeout: 5_000 })).stdout.trim()
  } catch {
    serverSha = "unknown"
  }
  return serverSha
}

/** Every source provider Muninn ships. GitLab and friends join this array. */
const sources: readonly SourceProvider[] = [github]

const sourceFor = (host: string | undefined): SourceProvider | undefined =>
  sources.find((source) => host !== undefined && source.hosts.includes(host))

const telemetry = createTelemetry()

const traced = <T>(trace: OperationTrace | undefined, operation: string, fn: () => Promise<T>): Promise<T> =>
  withTelemetry({
    operation,
    trigger: trace?.trigger ?? "explicit",
    cadence: trace?.cadence ?? "single",
    ...(trace?.windowId ? { windowId: trace.windowId } : {}),
    ...(trace?.sessionId ? { sessionId: trace.sessionId } : {}),
  }, fn)

export default Plugin.define({
  id: "muninn",
  async setup(ctx) {
    // Decision auth is the user's connected OpenCode account (ChatGPT/Codex
    // OAuth, OpenRouter key, Console/Go, Gemini API): the plugin holds no
    // keys and reads no key options or key env vars. Hard transition.
    const judgeCache = createCandidateCache()
    setTelemetry(telemetry)
    const scheduler = createArmedScheduler(ctx, github, () => github.auth(ctx))
    scheduler.start()

    await ctx.rpc.register(Muninn, {
      repo: async (input) => traced(input.trace, "repo", async () => {
        const remote = await readRemote(input.directory)
        if (!remote) return { provider: null, repo: null, authenticated: false, headSha: null, merge: null }

        const source = sourceFor(remote.host)
        if (!source) return { provider: null, repo: remote, authenticated: false, headSha: null, merge: null }

        // Resolve the credential once per RPC. mergeSettings and canonicalRepo
        // both receive it, so a tick never pays for three token resolutions.
        const token = await source.auth(ctx)
        const auth = () => Promise.resolve(token)
        const authenticated = token !== undefined
        const [merge, canonical, headSha] = await Promise.all([
          source.mergeSettings(remote, auth).catch(() => undefined),
          source.canonicalRepo?.(remote, auth).catch(() => undefined),
          exec("git", ["-C", input.directory, "rev-parse", "HEAD"], { timeout: 5_000 })
            .then((result) => result.stdout.trim() || null)
            .catch(() => null),
        ])
        return { provider: source.id, repo: canonical ?? remote, authenticated, headSha, merge: merge ?? null }
      }),

      hydrate: async (input) => traced(input.trace, "hydrate", async () => {
        const sessionRepo = await readRemote(input.directory)
        const sessionSource = sourceFor(sessionRepo?.host)

        // Group references by their claimed provider; session-repository references
        // inherit the session's provider.
        const groups = new Map<SourceProvider, (Ref & { repo: RepoRef })[]>()
        for (const ref of input.refs) {
          const repo = ref.repo ?? sessionRepo
          if (!repo) continue
          const source = sourceFor(repo.host) ?? sessionSource
          if (!source) continue
          const group = groups.get(source) ?? []
          group.push({ ...ref, repo })
          groups.set(source, group)
        }

        const results = await Promise.all(
          [...groups].map(async ([source, refs]) => {
            try {
              return await source.hydrate(refs, sessionRepo, () => source.auth(ctx))
            } catch (cause) {
              // A whole-source failure (bad token, rate limit, transport) must
              // reach the footer: otherwise every ref just looks unresolved.
              return {
                entities: [],
                unresolved: refs as (Ref & { repo: RepoRef })[],
                error: cause instanceof Error ? cause.message : String(cause),
                ...(cause instanceof RateLimitError ? { unavailable: unavailable(cause) } : {}),
              }
            }
          }),
        )
        const error = results.map((result) => result.error).find((candidate) => candidate !== undefined)
        const quotaUnavailable = results.find((result) => result.unavailable !== undefined)?.unavailable
        return {
          entities: results.flatMap((result) => result.entities).map(jsonReady),
          unresolved: results.flatMap((result) => result.unresolved).map(jsonReady),
          // Omit the key when absent: the RPC encoder rejects `undefined` values.
          ...(error !== undefined ? { error } : {}),
          ...(quotaUnavailable !== undefined ? { unavailable: quotaUnavailable } : {}),
        }
      }),

      branchRuns: async (input) => traced(input.trace, "branchRuns", async () => {
        const repo = await readRemote(input.directory)
        const source = sourceFor(repo?.host)
        if (!repo || !source) return { runs: [], prs: [] }
        const result: { runs: RunEntity[]; prs: PullEntity[]; unavailable?: { unavailable: true; reason: "primary" | "secondary"; retryAfter: number } } =
          await source.branchRuns(repo, input.branch, () => source.auth(ctx)).catch((cause: unknown) => {
            console.warn("[muninn] branchRuns failed", cause)
            return { runs: [], prs: [] }
          })
        // Entity-carrying like hydrate: the strict-JSON boundary applies here too.
        return {
          runs: result.runs.map((run) => jsonReady(run)),
          prs: result.prs.map((pull) => jsonReady(pull)),
          ...(result.unavailable !== undefined ? { unavailable: result.unavailable } : {}),
        }
      }),
      debug: async () => ({ server: await serverBuild(), directory: pluginRoot }),
      telemetry: async (input) => telemetrySnapshot(telemetry, Date.now(), input.summary === true),
      arm: async (input) => {
        const armID = randomUUID()
        // Arming never rewrites the global policy. Under the policy lock, the
        // caller's acknowledged revision must still be the committed one; a
        // stale snapshot is rejected instead of weakening every arm.
        return withPolicyLock(async () => {
          if (!await hasPolicy(ctx).catch(() => false)) return { armed: false, message: "gate policy not yet confirmed" }
          const policy = await readPolicy(ctx).catch(() => undefined)
          if (!policy || policy.rev !== input.policyRev) return { armed: false, message: "gate policy changed; retry arming" }
          // Establish an empty same-head requirement now; the scheduler fills it
          // from verified evidence without any window or caller payload.
          const required = await mergeRequiredRuns(ctx, input.repo, input.number, "", [])
          await writeArm(ctx, {
            armID,
            repo: input.repo,
            number: input.number,
            method: input.method,
            requiredRev: required.rev,
          })
          return {
            armed: true,
            armID,
            policyRev: policy.rev,
            policy: {
              waitForAllStatusChecks: policy.waitForAllStatusChecks,
              requireApproval: policy.requireApproval,
              requireResolvedThreads: policy.requireResolvedThreads,
              mergeMethod: policy.mergeMethod,
            },
          }
        })
      },
      disarm: async (input) => ({ removed: await disarmArm(ctx, input.repo, input.number, input.armID) }),
      gatePolicy: async () => {
        const policy = await readPolicy(ctx)
        return {
          waitForAllStatusChecks: policy.waitForAllStatusChecks,
          requireApproval: policy.requireApproval,
          requireResolvedThreads: policy.requireResolvedThreads,
          mergeMethod: policy.mergeMethod,
          rev: policy.rev,
        }
      },
      setArmPolicy: async (input) =>
        withPolicyLock(async () => {
          const state = await readPolicyState(ctx).catch(() => undefined)
          if (!state) return { stored: false, rev: input.expectedRev, conflict: true, error: true }
          if (state.stored && state.policy.rev !== input.expectedRev)
            return { stored: false, rev: state.policy.rev, conflict: true }
          const committed = await writePolicyLocked(ctx, {
            waitForAllStatusChecks: input.waitForAllStatusChecks,
            requireApproval: input.requireApproval,
            requireResolvedThreads: input.requireResolvedThreads,
            mergeMethod: input.mergeMethod,
          })
          return { stored: true, rev: committed.rev, conflict: false }
        }),
      arms: async () => ({ entries: (await readArms(ctx).catch(() => [] as Awaited<ReturnType<typeof readArms>>)).map((entry) => ({
        repo: entry.repo,
        number: entry.number,
        method: entry.method,
        armID: entry.armID,
      })) }),
      merge: async (input) => traced(input.trace, "merge", async () => {
        const repo = await readRemote(input.directory)
        if (!repo) return { merged: false, message: "no repository resolved for this directory" }
        const source = sourceFor(repo.host)
        if (!source) return { merged: false, message: `no provider for ${repo.host}` }
        const key = `${repo.host.toLowerCase()}/${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}#${input.number}`
        const auth = () => source.auth(ctx)
        // A fresh submission re-reads its evidence here, under the committed
        // gate policy, and binds the submit to that read's generation —
        // the same fresh-evidence discipline armed writes already had. The
        // GUI's display entities may carry same-head evidence forward
        // across a throttled read for the pill's sake; that carry must
        // never authorize the write itself. The submission must also name
        // the acknowledged policy revision it was confirmed under: a
        // settings write that is still pending (or failed) leaves the
        // committed policy weaker than the one on screen, and reading that
        // weaker policy here would silently downgrade the gates. Two
        // cases skip the gate because they submit nothing new: a
        // resume-only call, and a transport-recovered retry whose attempt
        // the provider still retains (its PUT already landed under the
        // original confirmation; the provider enforces ownership).
        const retained = !input.resumeOnly && input.attemptId !== undefined &&
          source.retainedAttempt?.(repo, input.number, input.attemptId, input.expectedHeadSha) === true
        if (!input.resumeOnly && !retained) {
          // Serialize the final policy check, evidence read, and submission
          // against policy writes (the armed dispatch discipline): a
          // stricter policy committing mid-flight must not be outrun by a
          // submit that checked a weaker one moments earlier. Submit-only
          // under the lock; a pending result is returned for the caller's
          // resume loop to poll after the lock releases.
          return withPolicyLock(async () => {
            const state = await readPolicyState(ctx).catch(() => undefined)
            if (!state) return { merged: false, message: "gate policy unavailable; merge not submitted" }
            if (!state.stored) return { merged: false, message: "gate policy not yet confirmed; merge not submitted" }
            const policy = state.policy
            const policyMatches =
              input.policyRev === policy.rev &&
              (input.waitForAllStatusChecks === undefined || input.waitForAllStatusChecks === policy.waitForAllStatusChecks) &&
              (input.requireApproval === undefined || input.requireApproval === policy.requireApproval) &&
              (input.requireResolvedThreads === undefined || input.requireResolvedThreads === policy.requireResolvedThreads)
            if (!policyMatches) return { merged: false, policyChanged: true, message: "gate policy changed since this merge was confirmed; retry merging" }
            const discovered = await source.discoverRunIds(repo, input.expectedHeadSha, auth).catch(() => undefined)
            if (!discovered?.complete)
              return discovered?.unavailable
                ? { merged: false, unavailable: discovered.unavailable }
                : { merged: false, message: "could not confirm the checks on this head; merge not submitted" }
            const evidence = await source.mergeEvidence(repo, input.number, discovered.runIds, auth, policy.requireResolvedThreads).catch(() => undefined)
            if (!evidence) return { merged: false, message: "could not confirm the merge requirements; merge not submitted" }
            if (evidence.unavailable) return { merged: false, unavailable: evidence.unavailable }
            if (!evidence.pull || evidence.pull.headSha !== input.expectedHeadSha)
              return { merged: false, headChanged: true, message: "the pull request head changed; refresh before merging" }
            const pull = evidence.pull
            const ready = mergeReadyEvidence(pull, evidence.runs, policy.waitForAllStatusChecks, policy.requireApproval, policy.requireResolvedThreads)
            if (!mergeEvidenceSufficient(evidence.missingRunIds, ready)) {
              const chain = { key: "manual-gate", prs: [pull], issues: [], runs: evidence.runs, updatedAt: pull.updatedAt }
              return { merged: false, message: `merge requirements are not met: ${mergeWhy(chain, pull, policy.waitForAllStatusChecks, policy.requireApproval, policy.requireResolvedThreads)}` }
            }
            const generation = evidence.generation
            const beforePut = (current: number): boolean => current === generation
            return coordinateMerge(key, input.expectedHeadSha, () =>
              source.submitMerge(repo, input.number, input.method, input.expectedHeadSha, auth, beforePut, {
                confirmedStackNumbers: input.confirmedStack,
                origin: "manual",
                attemptId: input.attemptId,
              }),
            )
          })
        }
        // Resume-only and retained-recovery calls submit nothing new: force
        // resumeOnly so a retained entry that vanished mid-flight resolves
        // attempt-gone instead of falling through to an ungated PUT.
        return coordinateMerge(key, input.expectedHeadSha, () =>
          source.merge(repo, input.number, input.method, input.expectedHeadSha, auth, undefined, {
            confirmedStackNumbers: input.confirmedStack,
            origin: "manual",
            attemptId: input.attemptId,
            resumeOnly: true,
          }),
        )
      }),
      stackScope: async (input) => {
        const repo = await readRemote(input.directory)
        if (!repo) return { numbers: [] }
        const source = sourceFor(repo.host)
        if (!source) return { numbers: [] }
        // Best-effort disclosure source: the merge itself rechecks the
        // authoritative scope server-side and fails closed without consent.
        return { numbers: await source.downstackNumbers(repo, input.number, () => source.auth(ctx)).catch(() => []) }
      },
      checkLocalWorktree: async (input) => checkLocalWorktree(input.directory, input.branch, input.expectedHeadSha, input.trackedOnly ?? false, input.includeIgnored ?? false),
      deleteLocalBranch: async (input) => deleteLocalBranch(input.directory, input.branch, input.expectedHeadSha, input.force ?? false),
      resolvePaths: async (input) => ({ paths: resolvePaths(input.directories) }),
      localWorktreeInfo: async (input) => localWorktreeInfo(input.directory, input.canonicalDirectory),
      removeLocalWorktree: async (input) => removeLocalWorktree(input.directory, input.canonicalDirectory, input.branch, input.expectedHeadSha),
      checkoutBase: async (input) => switchToBase(input.directory, input.baseBranch, input.noOverwriteIgnored ?? false),
      checkClean: async (input) => checkClean(input.directory),
      fastForwardBase: async (input) => {
        const source = sourceFor(input.repo.host)
        const auth = () => source!.auth(ctx)
        return fastForwardBase(input.directory, input.repo, input.baseBranch, async (repo) =>
          source?.canonicalRepo?.(repo, auth).catch(() => undefined), input.worktreeDirectory, input.noOverwriteIgnored ?? false,
        )
      },
      autoMerge: async (input) => {
        const repo = await readRemote(input.directory)
        if (!repo) return { armed: false, message: "no repository resolved for this directory" }
        const source = sourceFor(repo.host)
        if (!source) return { armed: false, message: `no provider for ${repo.host}` }
        return source.setAutoMerge(repo, input.number, input.enable, input.method, () => source.auth(ctx))
      },
      judge: async (input) => {
        const sessionRepo = await readRemote(input.directory).catch(() => undefined)
        const candidates: JudgeInput[] = input.candidates.map((c) => ({
          ref: { number: c.number, ...(c.kind ? { kind: c.kind } : {}), ...(c.repo ?? sessionRepo ? { repo: (c.repo ?? sessionRepo)! } : {}), tier: c.tier },
          snippet: c.snippet,
          ...(c.command ? { command: c.command } : {}),
          ...(c.title ? { title: c.title } : {}),
          ...(c.state ? { state: c.state } : {}),
        }))
        const fallback = (reason: string) => ({
          verdicts: candidates.map((c) => ({ key: refKey(c.ref), keep: true, reason })),
        })
        if (candidates.length === 0) return { verdicts: [] }
        const providerID = input.providerID.trim()
        const requested = (input.model ?? "").trim()
        const defaultId = requested || defaultModelForProvider(providerID)
        if (!defaultId) return fallback("no default for this provider: heuristic fallback")
        // Canonicalize against the registry when discovery succeeds; otherwise
        // judge the requested/default ID verbatim (fail-open).
        const discovered = await ctx.model.list().catch(() => undefined)
        const canonicalId =
          matchRegistryModel(toRegistryModels(discovered?.data ?? []), providerID, defaultId)?.id ?? defaultId
        // Cache scope is the full judge identity: provider + canonical model.
        // Titles/states ride inside the key (see cache.ts), so verdicts never
        // leak across providers, models, or evidence.
        const scope = `${providerID}:${canonicalId}`
        const cacheKeys = candidates.map((c) => candidateCacheKey(c, scope))
        const cachedHits = cacheKeys.map((k) => judgeCache.get(k))
        const pendingIndexes: number[] = []
        cachedHits.forEach((hit, i) => {
          if (!hit) pendingIndexes.push(i)
        })
        if (pendingIndexes.length === 0) {
          return {
            verdicts: candidates.map((c, i) => {
              const hit = cachedHits[i]!
              return { key: refKey(c.ref), keep: hit.keep, reason: hit.reason, confidence: hit.confidence }
            }),
          }
        }
        const pendingInputs = pendingIndexes.map((i) => candidates[i]!)
        const { input: reqInput, questions, names } = buildServerJudgeRequest(pendingInputs)
        // One request for all pending questions (parallel + isolated); the
        // server resolves the user's connected account. Failure, timeout,
        // invalid answers, or error answers fall back to keep-all without
        // caching a drop. No chunking: only exact, verified splittable
        // signals would split, and none are verified for this boundary.
        const byKey = new Map<string, { keep: boolean; reason: string; confidence: number }>()
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), DECISION_TIMEOUT_MS)
        try {
          const result = await ctx.experimental.generate.decisions(
            { model: { providerID, id: canonicalId }, input: reqInput, questions },
            { signal: controller.signal },
          )
          for (const a of mapServerJudgeAnswers(result.answers, names)) {
            byKey.set(a.key, buildVerdict(a.key, a.probability, KEEP_THRESHOLD))
          }
        } catch {
          // Fail open below: unanswered questions keep-all, never cached.
        } finally {
          clearTimeout(timer)
        }
        pendingIndexes.forEach((origIdx, pos) => {
          const verdict = byKey.get(names[pos]!)
          if (verdict)
            judgeCache.set(cacheKeys[origIdx]!, {
              keep: verdict.keep,
              reason: verdict.reason,
              confidence: verdict.confidence,
            })
        })
        return {
          verdicts: candidates.map((c, i) => {
            const hit = cachedHits[i]
            if (hit) return { key: refKey(c.ref), keep: hit.keep, reason: hit.reason, confidence: hit.confidence }
            const verdict = byKey.get(refKey(c.ref))
            // Unanswered questions were never cached: keep-all without persisting a drop.
            return verdict
              ? { key: refKey(c.ref), keep: verdict.keep, reason: verdict.reason, confidence: verdict.confidence }
              : { key: refKey(c.ref), keep: true, reason: "no answer: heuristic fallback" }
          }),
        }
      },
      resolveModel: async (input) => {
        const providerID = input.providerID.trim()
        const label = decisionProviderLabel(providerID)
        const raw = (input.model ?? "").trim()
        if (!raw) {
          const canonical = defaultModelForProvider(providerID)
          if (!canonical)
            return {
              status: "unverified" as const,
              message: `No default for this provider — enter a model. Judging will try it and fall back to heuristic on failure.`,
            }
          return {
            status: "default" as const,
            canonical,
            message: `Empty uses the provider default (${canonical}).`,
          }
        }
        const syntax = validateModelSyntax(raw)
        if (!syntax.ok) return { status: "invalid" as const, message: syntax.reason }
        // Registry reads, location-scoped: "live" means available in OpenCode,
        // never endpoint-verified. Discovery failures fall back to
        // known/unverified — a failed read never reports "invalid".
        const [modelsResult, providersResult] = await Promise.all([
          ctx.model.list().catch(() => undefined),
          ctx.provider.list().catch(() => undefined),
        ])
        const registryModels = toRegistryModels(modelsResult?.data ?? [])
        const modelsListed = modelsResult !== undefined
        const match = matchRegistryModel(registryModels, providerID, raw)
        const providerAvailable =
          providersResult?.data.some((p) => p.id === providerID) ??
          registryModels.some((m) => m.providerID === providerID)
        const { status, canonical } = resolveModelStatus({
          requested: raw,
          defaultModel: defaultModelForProvider(providerID),
          listed: match !== undefined,
          decisionCapable:
            match === undefined ? undefined : match.type === "decision" ? true : match.type !== undefined ? false : undefined,
          providerAvailable,
          modelsListed,
          knownModels: knownModelsForProvider(providerID),
          authoritativeList: isAuthoritativeProvider(providerID),
        })
        // Canonical identity is the matched registry ID; otherwise the request.
        const id = status === "live" && match ? match.id : (canonical ?? raw)
        const contextLength = match?.contextLength
        switch (status) {
          case "live":
            return {
              status,
              canonical: id,
              ...(contextLength !== undefined ? { contextLength } : {}),
              message:
                contextLength !== undefined
                  ? `Resolves to ${id} · ${contextLength.toLocaleString("en-US")} tokens context.`
                  : `${id} is available in OpenCode.`,
            }
          case "known":
            return { status, canonical: id, message: `${id} is a known ${label} decision model.` }
          case "invalid":
            return {
              status,
              canonical: id,
              message: match
                ? `${id} is available in OpenCode but does not serve decisions.`
                : `Not in the ${label} decisions list.`,
            }
          case "unverified":
            if (match) {
              return {
                status,
                canonical: id,
                message: `${id} is available in OpenCode but its decision support is unknown; judging will try it and fall back to heuristic on failure.`,
              }
            }
            if (!modelsListed) {
              return {
                status,
                canonical: id,
                message: `${label} model list unreachable; judging will try it and fall back to heuristic on failure.`,
              }
            }
            return {
              status,
              canonical: id,
              message: providerAvailable
                ? `Not in the visible ${label} list; judging will try it and fall back to heuristic on failure.`
                : `${label} is unavailable in this project; judging will try it and fall back to heuristic on failure.`,
            }
          case "default":
            return { status, canonical: id, message: `Empty uses the provider default (${id}).` }
        }
      },
    })

    return () => {
      scheduler.stop()
      setTelemetry(undefined)
    }
  },
})
