/**
 * Muninn's server part. Runs inside the user's OpenCode server: it resolves
 * the session directory's forge repository, hydrates extracted references over the
 * provider APIs, and serves all of it to desktop windows through the RPC contract.
 * Providers register here; dispatch is by claimed host.
 */

import { Credential, Plugin } from "@opencode/plugin"
import { github, RateLimitError, unavailable } from "./providers/github"
import type { PullEntity, Ref, RepoRef, RunEntity } from "./model"
import { mergeEvidenceSufficient, mergeReadyEvidence, mergeWhy, refKey } from "./model"
import type { SourceProvider } from "./providers/types"
import { parseRemoteUrl, readRemote } from "./remote"
import { Muninn, type MuninnHandlers } from "./rpc"
import { branchDeletePushArgs, buildStagedIdentityMap, collapseLeftoverEntries, deleteLeftoversReply, fastForwardDecision, refusedFastForwardOutcome, gitOutputLine, heldPlanMatches, isCleanStatus, isSafeLeftoverPath, leftoverManifestEncoding, parseLeftoverStatus, parseWorktreeList, rebasedLeftoverPath, selectCanonicalRemote, selectDirectRemote, stagedNodeContained, symbolicProbeExitCode, symbolicProbeOutcome, untrackedFilesArg, worktreeKindOf, wrapRpcMethods, type HeldPlanNode } from "./local-cleanup"
import { candidateCacheKey, createCandidateCache } from "./candidates/cache"
import { DECISION_TIMEOUT_MS, KEEP_THRESHOLD } from "./candidates/constants"
import { defaultModelForProvider, decisionProviderLabel, isAuthoritativeProvider, knownModelsForProvider } from "./providers/decision-catalog"
import { buildServerJudgeRequest, buildVerdict, mapServerJudgeAnswers, matchRegistryModel, resolveModelStatus, toRegistryModels } from "./candidates/server-judge"
import { validateModelSyntax } from "./candidates/model-id"
import type { JudgeInput } from "./candidates/types"
import { execFile } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync } from "node:fs"
import { chmod, link, mkdir, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve as resolveJoin, sep } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { coordinateMerge } from "./merge-coordinator"
import { createTelemetry, setTelemetry, telemetrySnapshot, withTelemetry, type OperationTrace } from "./telemetry"
import { acquireSharedScheduler, createArmedScheduler } from "./armed-scheduler"
import { disarmArm, hasPolicy, mergeRequiredRuns, readArms, readLandedArms, readPolicy, readPolicyState, withPolicyLock, writeArm, writePolicyLocked } from "./armed-store"

const exec = promisify(execFile)
const safeBranch = (branch: string): boolean => Boolean(branch) && !branch.startsWith("-") && !branch.includes("..")
const errorCode = (error: unknown): string =>
  error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : ""
/** Ignored-file rows (`!!`) for the removal gates. `--untracked-files=normal`
 * overrides a repo config of status.showUntrackedFiles=no (which would hide
 * ignored files entirely) while keeping ignored directories collapsed to a
 * single row — `=all` would enumerate every file inside ignore dirs. Only
 * `!!` rows count: an untracked-files mode may also surface `??` rows, which
 * are the strict status check's concern, not this gate's. */
const ignoredStatus = async (directory: string, prefix: readonly string[] = ["-C", directory]): Promise<string> =>
  (await exec("git", [...prefix, "status", "--porcelain", "--ignored", "--untracked-files=normal"], { timeout: 5_000 })).stdout
    .split("\n").filter((line) => line.startsWith("!!")).join("\n")
const checkLocalWorktree = async (directory: string, branch: string, expectedHeadSha: string, trackedOnly = false, includeIgnored = false) => {
  // Ref-existence evidence independent of the checked-out branch: callers
  // reconciling a lost branch deletion need to prove the ref is gone even
  // though the base checkout is (correctly) on another branch by then.
  // Exit 1 (documented -q "not found") proves absence; anything else
  // inconclusive (spawn failure, timeout kill) omits the field.
  let branchExists: boolean | undefined
  if (safeBranch(branch)) {
    const probe = await exec("git", ["-C", directory, "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { timeout: 5_000 })
      .then(() => true as const)
      .catch((error: unknown) => {
        const code = symbolicProbeExitCode(error)
        return code === 1 ? false as const : undefined
      })
    branchExists = probe
  }
  const existsField = branchExists !== undefined ? { branchExists } : {}
  if (!safeBranch(branch)) return { eligible: false, ...existsField, message: "local branch name is not safe to remove" }
  try {
    const current = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (current !== branch) return { eligible: false, ...existsField, message: "local worktree is not on the PR branch; left it intact" }
    const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
    if (head !== expectedHeadSha) return { eligible: false, ...existsField, message: "local branch differs from the merged PR head; left it intact" }
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(trackedOnly)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { eligible: false, ...existsField, message: "local worktree has changes; left it intact" }
    // Manual-tree removal (plain `worktree remove`) would silently delete
    // ignored files, so the pre-move gate sees them too; the removal RPC
    // re-checks immediately before deleting.
    if (includeIgnored && !isCleanStatus(await ignoredStatus(directory)))
      return { eligible: false, ...existsField, message: "local worktree has ignored files; left it intact" }
    return { eligible: true, ...existsField }
  } catch (error) {
    return { eligible: false, ...existsField, message: error instanceof Error ? error.message : String(error) }
  }
}
const deleteLocalBranch = async (directory: string, branch: string, expectedHeadSha: string, force = false, skipHooks = true) => {
  if (!safeBranch(branch))
    return { deleted: false, message: "local branch name is not safe to delete" }
  try {
    // A symbolic branch ref (alias → another branch) must never reach a
    // deletion dispatch: push-style deletes follow it and remove the
    // TARGET branch, leaving the alias dangling (verified empirically).
    // Fail closed: only git's documented exit 1 (not a symbolic ref)
    // proceeds; any other probe failure (timeout, spawn error, fatal)
    // aborts deletion. Residual race, documented honestly: a ref
    // converted direct→symbolic between this probe and the push (with
    // the same target SHA, so the lease cannot distinguish) could still
    // be followed by the push — the probe eliminates pre-existing
    // symbolic refs, which is the realistic case; it cannot atomically
    // bind the mutation to the probed ref kind.
    // No --no-recurse: that flag needs Git ≥2.39 and older releases exit
    // 129 (unknown option), which would abort every deletion. Default
    // recursion preserves the classification on all versions (symbolic
    // targets print and exit 0; cycles exit 128 → unknown → abort).
    const probe = await exec("git", ["-C", directory, "symbolic-ref", "-q", `refs/heads/${branch}`], { timeout: 5_000 })
      .then((result) => ({ stdout: result.stdout, exitCode: 0 }))
      .catch((error: unknown) => ({ stdout: undefined, exitCode: symbolicProbeExitCode(error) }))
    const probeOutcome = symbolicProbeOutcome(probe)
    if (probeOutcome.kind === "symbolic")
      return { deleted: false, message: "local branch is a symbolic ref; left it intact" }
    if (probeOutcome.kind === "unknown")
      return { deleted: false, message: "local branch could not be verified; left it intact" }
    const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
    if (head !== expectedHeadSha)
      return { deleted: false, message: "local branch has commits newer or different from the merged PR" }
    const trees = (await exec("git", ["-C", directory, "worktree", "list", "--porcelain"], { timeout: 5_000 })).stdout
    if (trees.split("\n").some((line) => line === `branch refs/heads/${branch}`))
      return { deleted: false, message: "local branch is still checked out in another worktree" }
    if (force) {
      // Expected-SHA deletion via lease push to the local repo itself:
      // the expected-SHA check is part of the ref transaction (atomic
      // CAS at mutation time); the checked-out-branch refusal is a
      // separate receive-side check before commit, not an atomicity
      // guarantee (and it is configurable). --no-verify skips pre-push
      // hooks for this internal deletion push only when the user hasn't
      // turned it off (skipHooksOnBranchDelete, default on): no code is
      // being published, and hooks here are otherwise pure failure
      // surface (full test suites, and tooling like hk that may be
      // unresolvable in the desktop server's PATH).
      await exec(
        "git",
        branchDeletePushArgs({ directory, branch, expectedHeadSha, skipHooks }),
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
/** Resolve a path recorded in a Git metadata file (a worktree's `.git`
 * pointer or an admin entry's `gitdir` backlink), which may be relative —
 * `git worktree add --relative-paths` stores both relatively. Relative
 * values resolve against the directory containing the file (never the
 * server cwd), component by component with symlink expansion spliced into
 * the queue — the kernel's own order, so a `..` after a symlink pops the
 * symlink TARGET's directory, as Git resolves it. Neither path.join nor
 * realpathSync can be trusted here: both collapse `..` lexically first
 * (join always; Bun's realpathSync empirically too), which disagrees with
 * the kernel whenever a segment is a symlink. The platform root (POSIX
 * `/`, Windows drive `C:\` or UNC share) is carried separately from the
 * segment stack so candidates never become `\C:\...` and `..` can never
 * pop the root; drive-relative (`C:foo`) and rooted-without-drive (`\foo`)
 * forms fail closed. Separators split on the platform separator only
 * (plus `/` on Windows), so literal backslashes in POSIX filenames
 * survive. Every component must exist (identity targets always do);
 * anything unresolvable or looping fails closed with null. */
const splitPathComponents = (path: string): string[] =>
  path.split(sep).flatMap((part) => (sep === "\\" ? part.split("/") : [part])).filter((part) => part !== "" && part !== ".")
const parsePathRoot = (path: string): { root: string; segments: string[] } | null => {
  if (sep !== "\\") return path.startsWith("/") ? { root: "/", segments: splitPathComponents(path) } : null
  const drive = path.match(/^[a-zA-Z]:[\\/]/)
  if (drive) return { root: `${path[0]!.toUpperCase()}:\\`, segments: splitPathComponents(path.slice(3)) }
  if (/^[\\/]{2}/.test(path)) {
    // Extended/device paths (\\?\UNC\..., \\.\...) fail closed; ordinary UNC
    // in either separator direction is accepted with its share as root.
    if (/^[\\/]{2}[?.][\\/]/.test(path)) return null
    const parts = splitPathComponents(path)
    return parts.length >= 2 ? { root: `\\\\${parts[0]}${sep}${parts[1]}${sep}`, segments: parts.slice(2) } : null
  }
  return null
}
const resolvePathComponents = (root: string, initial: readonly string[], valueSegments: readonly string[]): string | null => {
  let currentRoot = root
  const resolved = [...initial]
  let queue = [...valueSegments]
  let follows = 0
  while (queue.length) {
    const component = queue.shift()!
    if (component === "..") {
      resolved.pop()
      continue
    }
    const candidate = `${currentRoot}${[...resolved, component].join(sep)}`
    let stat
    try {
      stat = lstatSync(candidate)
    } catch {
      return null
    }
    if (stat.isSymbolicLink()) {
      if (++follows > 40) return null
      let target: string
      try {
        target = readlinkSync(candidate)
      } catch {
        return null
      }
      if (sep === "\\" && /^[a-zA-Z]:/.test(target) && !/^[a-zA-Z]:[\\/]/.test(target)) return null
      if (isAbsolute(target)) {
        const parsed = parsePathRoot(target)
        if (!parsed) return null
        currentRoot = parsed.root
        resolved.length = 0
        queue = [...parsed.segments, ...queue]
      } else {
        queue = [...splitPathComponents(target), ...queue]
      }
      continue
    }
    resolved.push(component)
  }
  return `${currentRoot}${resolved.join(sep)}`
}
const resolveGitMetadataPath = (containingFile: string, value: string): string | null => {
  if (!value) return null
  if (sep === "\\" && /^[a-zA-Z]:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value)) return null
  if (isAbsolute(value)) {
    const parsed = parsePathRoot(value)
    return parsed ? resolvePathComponents(parsed.root, [], parsed.segments) : null
  }
  const base = resolveOnePath(dirname(containingFile))
  if (!base) return null
  const parsedBase = parsePathRoot(base)
  return parsedBase ? resolvePathComponents(parsedBase.root, parsedBase.segments, splitPathComponents(value)) : null
}
/** Exact worktree root of a directory, plus whether it is linked to the given
 * canonical checkout (shared git-common-dir, listed, and not the canonical
 * checkout's own root under any spelling). Root resolution is independent of
 * the canonical so callers can gate occupancy and registration on the
 * physical root before any linkage claim is consulted. */
const localWorktreeInfo = async (directory: string, canonicalDirectory?: string) => {
  const root = await toplevelOf(directory).catch(() => "")
  if (!root) {
    // Distinguish proven absence from a failed probe: ONLY an ENOENT lstat
    // on the directory itself proves it is gone (`root: null`, NOT
    // unavailable). Every other error (permission, I/O) is unknown —
    // absence of a pathname alone never proves a removal transaction
    // completed (it may be mid-flight inside a holding rename).
    let absent = false
    try {
      lstatSync(directory)
    } catch (error) {
      absent = errorCode(error) === "ENOENT"
      if (!absent) return { root: null, linked: false, unavailable: true }
    }
    if (!absent) return { root: null, linked: false, unavailable: true }
    if (!canonicalDirectory) return { root: null, linked: false }
    // Authoritative completion evidence for a removal: the tree must also
    // be unregistered in git (admin entry gone from `worktree list`) with
    // no `.muninn-holding-*` sibling still holding the renamed tree.
    // Either read failing stays unavailable.
    try {
      const canonicalCommonDir = await commonDirOf(canonicalDirectory)
      if (!canonicalCommonDir) return { root: null, linked: false, unavailable: true }
      const registered = (await listedWorktrees(canonicalCommonDir)).includes(directory)
      const holding = readdirSync(dirname(directory)).some((name) => name.startsWith(".muninn-holding-"))
      return { root: null, linked: false, registered, holding }
    } catch {
      return { root: null, linked: false, unavailable: true }
    }
  }
  // Git identity of this directory, computed for every caller: main when
  // its git-dir IS the common dir. Routing callers use it to override
  // host project/tree listings, which can carry stale sibling claims.
  const [gitDir, commonDir] = await Promise.all([gitDirOf(directory).catch(() => ""), commonDirOf(directory).catch(() => "")])
  const kind = worktreeKindOf(gitDir, commonDir)
  const mainWorktree = kind === "unavailable" ? undefined : kind === "main"
  const identity = mainWorktree === undefined ? { unavailable: true as const } : { mainWorktree }
  if (!canonicalDirectory) return { root, linked: false, ...identity }
  try {
    const [canonicalCommonDir, canonicalRoot] = await Promise.all([commonDirOf(canonicalDirectory), toplevelOf(canonicalDirectory)])
    // Empty reads are unavailable evidence, not a proven mismatch: callers
    // that spend attempts on structural blocks must not treat a failed git
    // read as proof the tree is unlinked.
    if (!commonDir || !canonicalCommonDir || !canonicalRoot || !gitDir) return { root, linked: false, unavailable: true }
    // Linked means this tree's own git dir is a per-worktree dir under the
    // shared store — the main working tree (git-dir == common-dir) is listed
    // by `worktree list` too, but is never a disposable linked tree.
    if (commonDir !== canonicalCommonDir || canonicalRoot === root || canonicalRoot.startsWith(root.endsWith("/") ? root : `${root}/`) || gitDir === commonDir) return { root, linked: false, ...identity }
    const linked = (await listedWorktrees(commonDir)).includes(root)
    if (!linked) return { root, linked, ...identity }
    // Identity binding for the linked tree, checked here so callers can fail
    // BEFORE side effects (session moves, deletions): the tree's `.git`
    // pointer and the admin entry's backlink must resolve to each other
    // (either may be relative in --relative-paths worktrees).
    let identityVerified = false
    let identityUnavailable = false
    try {
      // A completed lstat reporting a non-regular `.git` is a proven
      // structural refusal, not a failed read: return it directly.
      if (!lstatSync(join(root, ".git")).isFile()) return { root, linked, identityVerified: false, ...identity }
      const pointerFile = readFileSync(join(root, ".git"), "utf8").trim()
      const pointer = pointerFile.startsWith("gitdir: ") ? pointerFile.slice("gitdir: ".length).trim() : ""
      const backlink = readFileSync(join(gitDir, "gitdir"), "utf8").trim()
      const pointerTarget = resolveGitMetadataPath(join(root, ".git"), pointer)
      const gitDirResolved = resolveOnePath(gitDir)
      const backlinkTarget = resolveGitMetadataPath(join(gitDir, "gitdir"), backlink)
      const gitFileResolved = resolveOnePath(join(root, ".git"))
      identityVerified = Boolean(pointer) &&
        pointerTarget !== null && gitDirResolved !== null && pointerTarget === gitDirResolved &&
        backlinkTarget !== null && gitFileResolved !== null && backlinkTarget === gitFileResolved
    } catch {
      // A failed metadata read is unavailable evidence; only a completed
      // read whose paths disagree proves an identity mismatch.
      identityUnavailable = true
    }
    return { root, linked, identityVerified, ...identity, ...(identityUnavailable ? { unavailable: true } : {}) }
  } catch {
    return { root, linked: false, ...identity, unavailable: true }
  }
}
/** Collect a held tree's nodes bottom-up (children before their directory),
 * never following symlinks and never descending across a filesystem
 * boundary (a nested mount is outside the verified scope). */
const collectHeldTree = (target: string, rootDev?: number, out: HeldPlanNode[] = []): HeldPlanNode[] => {
  const stat = lstatSync(target)
  if (rootDev !== undefined && stat.dev !== rootDev)
    throw new Error(`held path ${target} crosses a filesystem mount; left held`)
  if (!stat.isDirectory()) {
    out.push({ target, directory: false, dev: stat.dev, ino: stat.ino })
    return out
  }
  for (const name of readdirSync(target)) collectHeldTree(join(target, name), rootDev ?? stat.dev, out)
  out.push({ target, directory: true, dev: stat.dev, ino: stat.ino })
  return out
}

/** Whether a collected held node still matches its captured identity. */
const heldNodeMatches = (node: HeldPlanNode): boolean => {
  const current = lstatSync(node.target)
  return current.dev === node.dev && current.ino === node.ino && current.isDirectory() === node.directory
}

/** Whether every ancestor of a held node up to the pinned holding root
 * still matches its captured identity (plan node, or the holding root's
 * own pinned dev+inode) and is a real directory. An ancestor outside the
 * captured plan fails closed instead of walking to the filesystem root. */
const heldAncestorsMatch = (holdingRoot: string, holdingRootIdentity: { dev: number; ino: number }, expected: ReadonlyMap<string, { dev: number; ino: number }>, target: string): boolean => {
  let ancestor = dirname(target)
  for (;;) {
    const identity = ancestor === holdingRoot ? holdingRootIdentity : expected.get(ancestor)
    if (!identity) return false
    const stat = lstatSync(ancestor)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino) return false
    if (ancestor === holdingRoot) return true
    ancestor = dirname(ancestor)
  }
}

/** Permanently purge one held tree from its CAPTURED plan only: the tree
 * must still be exactly the captured plan (heldPlanMatches — late
 * additions, removals, or replacements abort the purge untouched), then
 * every node is re-verified (identity + pinned ancestors) immediately
 * before its bottom-up removal. Throws on any mismatch; the caller
 * reports the remainder as held, never as deleted. */
const purgeHeldTree = async (holdingRoot: string, holdingRootIdentity: { dev: number; ino: number }, tree: string, plan: readonly HeldPlanNode[]): Promise<void> => {
  if (!heldPlanMatches(plan, collectHeldTree(tree)))
    throw new Error(`held tree at ${tree} changed since verification; left held`)
  const expected = new Map(plan.map((node) => [node.target, { dev: node.dev, ino: node.ino }]))
  for (const node of plan) {
    if (!heldNodeMatches(node) || !heldAncestorsMatch(holdingRoot, holdingRootIdentity, expected, node.target))
      throw new Error(`held path ${node.target} changed during purge`)
    if (node.directory) await rmdir(node.target)
    else await unlink(node.target)
  }
}

/** Remove a manually created linked worktree the host never registered. Only
 * the git-verified shape qualifies, re-checked immediately before removal:
 * the directory is the exact worktree root (never widened to a root the
 * caller did not gate), same git-common-dir as the canonical checkout,
 * listed by `worktree list`, on the expected branch at the expected head
 * SHA, and clean including ignored files (a plain `worktree remove` would
 * silently delete ignored files such as a local `.env`). The tree is then
 * renamed into an owner-only holding folder as a transactional snapshot,
 * re-verified there, unregistered by moving only its admin entry, and
 * finally purged permanently (identity-bound, bottom-up). The holding
 * path is returned only when that purge or a rollback fails. */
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
    // Independent identity binding, before anything follows a pointer: Git's
    // per-worktree dir for this checkout must be a direct child of the
    // physical worktrees root, and its backlink must name THIS checkout. A
    // `.git` pointer already mismatched at entry makes gitDirOf follow it to
    // another worktree's entry — whose backlink names that other checkout,
    // failing here before any repair can run.
    const worktreesRoot = resolveOnePath(join(commonDir, "worktrees"))
    const adminPhysical = resolveOnePath(gitDir)
    if (!worktreesRoot || !adminPhysical || dirname(adminPhysical) !== worktreesRoot)
      return { removed: false, message: "worktree admin directory could not be verified; left intact" }
    const originalBacklinkBuffer = readFileSync(join(gitDir, "gitdir"))
    const originalBacklink = originalBacklinkBuffer.toString("utf8").trim()
    if (resolveGitMetadataPath(join(gitDir, "gitdir"), originalBacklink) !== resolveOnePath(join(toplevel, ".git")))
      return { removed: false, message: "worktree admin backlink does not match this checkout; left intact" }
    // The pointer is bound pre-rename too (regular file, resolves to the
    // verified admin entry from this location); its exact bytes are captured
    // and required unchanged after the rename, so no post-rename resolution
    // against the moved tree is ever needed.
    if (!lstatSync(join(toplevel, ".git")).isFile())
      return { removed: false, message: "worktree .git is not a regular file; left intact" }
    const originalPointerBuffer = readFileSync(join(toplevel, ".git"))
    const originalPointerText = originalPointerBuffer.toString("utf8")
    const originalPointer = originalPointerText.trim().startsWith("gitdir: ") ? originalPointerText.trim().slice("gitdir: ".length).trim() : ""
    if (!originalPointer || resolveGitMetadataPath(join(toplevel, ".git"), originalPointer) !== resolveOnePath(gitDir))
      return { removed: false, message: "worktree .git pointer does not match the verified admin entry; left intact" }
    // Capture the admin entry's filesystem identity now: while the tree is
    // held (renamed away), another process could prune this entry and reuse
    // the same admin path for a new worktree with the same basename/branch/
    // SHA — path-string checks alone would then move the REPLACEMENT's
    // entry. Re-verified (inode + backlink vs the captured original) before
    // the held-tree Git checks and again immediately before the admin move.
    let adminIdentity: { dev: number; ino: number }
    try {
      const adminStat = lstatSync(gitDir)
      if (!adminStat.isDirectory())
        return { removed: false, message: "worktree admin directory could not be verified; left intact" }
      adminIdentity = { dev: adminStat.dev, ino: adminStat.ino }
    } catch {
      return { removed: false, message: "worktree admin directory could not be verified; left intact" }
    }
    // Post-move verification compares identity, not resolved paths: the
    // backlink target (original tree) no longer exists once held, so path
    // resolution through it would always fail — raw backlink bytes captured
    // pre-rename must instead match exactly, alongside dev/ino equality and
    // a real directory (never a symlink to the same inode).
    const verifyAdminEntry = (): boolean => {
      try {
        const current = lstatSync(gitDir)
        if (!current.isDirectory()) return false
        if (current.dev !== adminIdentity.dev || current.ino !== adminIdentity.ino) return false
        return readFileSync(join(gitDir, "gitdir")).equals(originalBacklinkBuffer)
      } catch {
        return false
      }
    }
    const cleanlinessBlocker = async (dir: string, explicitGitDir = false): Promise<string | undefined> => {
      // --no-optional-locks on the held-tree reads: plain `git status`
      // refreshes (rewrites) the admin index, replacing its inode and
      // invalidating the captured purge plan through no fault of any
      // writer. Lock-free reads leave the captured identities intact.
      const prefix = explicitGitDir ? ["--no-optional-locks", "--git-dir", gitDir, "--work-tree", dir] : ["-C", dir]
      const current = (await exec("git", [...prefix, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
      if (current !== branch) return "local worktree is not on the PR branch; left it intact"
      const head = (await exec("git", [...prefix, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
      if (head !== expectedHeadSha) return "local branch differs from the merged PR head; left it intact"
      const status = (await exec("git", [...prefix, "status", "--porcelain", untrackedFilesArg(false)], { timeout: 5_000 })).stdout
      if (!isCleanStatus(status)) return "local worktree has changes; left it intact"
      if (!isCleanStatus(await ignoredStatus(dir, prefix))) return "local worktree has ignored files; left it intact"
      return undefined
    }
    const blocker = await cleanlinessBlocker(directory)
    if (blocker) return { removed: false, message: blocker }
    // Snapshot by rename into an owner-only holding folder, re-verify, then
    // unregister by moving the verified admin entry into storage, and purge
    // the held copy only after unregister succeeds: files created at the original path after
    // the rename are preserved, late arrivals inside the held tree are caught
    // by the post-rename check, a writer already inside the tree can only
    // write into the recoverable holding copy, and a later failure moves both
    // the tree and its admin entry back. The recovery manifest is written
    // BEFORE the first rename, so an interruption at any later step still
    // leaves a durable record tying tree, admin entry, and recovery ref
    // together for manual restoration.
    const holdingRoot = join(dirname(toplevel), `.muninn-holding-${process.pid}-${randomUUID()}`)
    await mkdir(holdingRoot, { mode: 0o700 })
    await chmod(holdingRoot, 0o700)
    const held = join(holdingRoot, basename(toplevel))
    const adminHeld = join(holdingRoot, `.admin-${basename(gitDir)}`)
    const recoveryRef = `refs/muninn/recovery/${randomUUID()}`
    let adminMoved = false
    let recoveryRefCreated = false
    let heldPlan: HeldPlanNode[] | undefined
    let adminPlan: HeldPlanNode[] | undefined
    let holdingRootIdentity: { dev: number; ino: number } | undefined
    await writeFile(join(holdingRoot, "muninn-holding.json"), `${JSON.stringify({
      originalPath: toplevel,
      heldPath: held,
      adminOriginalPath: gitDir,
      adminHeldPath: adminHeld,
      branch,
      headSha: expectedHeadSha,
      recoveryRef,
      commonDir,
    }, null, 2)}\n`)
    await rename(toplevel, held)
    try {
      // No repair pass: Git's broad repair follows the held tree's `.git`
      // pointer and can rewrite another worktree's backlink when a relative
      // pointer resolves through a symlink alias. Identity was bound
      // pre-rename (pointer + backlink vs this checkout); here the held
      // `.git` must be a regular file with unchanged bytes, and cleanliness
      // runs with explicit --git-dir/--work-tree so no metadata is touched.
      if (!lstatSync(join(held, ".git")).isFile())
        throw new Error("worktree .git is not a regular file; left intact")
      if (!readFileSync(join(held, ".git")).equals(originalPointerBuffer))
        throw new Error("worktree .git changed during removal; left intact")
      if (!verifyAdminEntry())
        throw new Error("worktree admin entry changed during removal; left intact")
      // Capture the purge plans BEFORE the held cleanliness check: only
      // identities captured here may be purged after unregister. Anything
      // arriving later (a writer still inside the held tree) is outside
      // the captured plan and is preserved + reported, never adopted.
      const holdingRootStat = lstatSync(holdingRoot)
      holdingRootIdentity = { dev: holdingRootStat.dev, ino: holdingRootStat.ino }
      heldPlan = collectHeldTree(held)
      adminPlan = collectHeldTree(gitDir).map((node) => ({ ...node, target: node.target === gitDir ? adminHeld : join(adminHeld, relative(gitDir, node.target)) }))
      const postBlocker = await cleanlinessBlocker(held, true)
      if (postBlocker) throw new Error(`worktree changed during removal (${postBlocker})`)
      if (existsSync(join(gitDir, "locked")))
        throw new Error("worktree is locked; left intact")
      // Preserve the merged tip against GC once the branch ref is deleted:
      // a recovery ref in the shared repository keeps the (possibly
      // squash-only) commit reachable until the held copy is purged.
      // Named in the manifest (written before the first rename); removed
      // again on a full rollback or after a successful purge.
      await exec("git", ["-C", canonicalDirectory, "update-ref", recoveryRef, expectedHeadSha], { timeout: 30_000 })
      recoveryRefCreated = true
      if (!verifyAdminEntry())
        throw new Error("worktree admin entry changed during removal; left intact")
      // Atomic rename only — a cross-volume move (EXDEV) refuses and rolls
      // the tree back intact rather than copying metadata non-atomically.
      await rename(gitDir, adminHeld)
      adminMoved = true
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      try {
        if (adminMoved) await rename(adminHeld, gitDir)
        await rename(held, toplevel)
      } catch {
        return { removed: false, holding: holdingRoot, message: `worktree removal failed and the tree could not be restored; preserved at ${held}${adminMoved ? ` (admin entry at ${adminHeld})` : ""}: ${detail}` }
      }
      // No repair on rollback: metadata was never rewritten (held-tree
      // checks used explicit --git-dir/--work-tree), so renaming both halves
      // back restores the exact original registration, relative forms and
      // all. The recovery ref is dropped only on this fully-restored path.
      if (recoveryRefCreated)
        await exec("git", ["-C", canonicalDirectory, "update-ref", "-d", recoveryRef], { timeout: 30_000 }).catch(() => undefined)
      return { removed: false, message: `worktree removal failed; left it intact: ${detail}` }
    }
    try {
      await purgeHeldTree(holdingRoot, holdingRootIdentity!, held, heldPlan!)
      await purgeHeldTree(holdingRoot, holdingRootIdentity!, adminHeld, adminPlan!)
      await unlink(join(holdingRoot, "muninn-holding.json"))
      await rmdir(holdingRoot)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { removed: true, holding: holdingRoot, message: `worktree removed; held copy could not be fully deleted, files held at ${holdingRoot}: ${detail}` }
    }
    if (recoveryRefCreated) {
      const refError = await exec("git", ["-C", canonicalDirectory, "update-ref", "-d", recoveryRef], { timeout: 30_000 }).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
      if (refError !== undefined)
        return { removed: true, message: `worktree removed; recovery ref could not be deleted: ${recoveryRef}: ${refError}` }
    }
    return { removed: true }
  } catch (error) {
    return { removed: false, message: error instanceof Error ? error.message : String(error) }
  }
}
/** Topmost untracked/ignored paths still present in a worktree, for the
 * cleanup confirmation. Status runs with untracked directories collapsed and
 * ignored entries matched, so a build tree is one entry; directory entries
 * carry their expanded file count (untracked ∪ ignored beneath them) for the
 * confirmation text. Tracked changes never appear here. */
const listLocalLeftovers = async (directory: string) => {
  try {
    const root = await toplevelOf(directory).catch(() => "")
    if (!root) return { entries: [], message: "local tree root could not be resolved" }
    const status = (await exec("git", ["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })).stdout
    const collapsed = collapseLeftoverEntries(parseLeftoverStatus(status).map((entry) => ({ ...entry, files: 1 })))
    if (collapsed.length > 256)
      return { entries: [], message: `too many leftover paths (${collapsed.length}) in the worktree; remove some and retry`, tooMany: true }
    // One filesystem scan per entry drives everything the confirmation
    // needs: the exact plan nodes (for the manifest), repository detection,
    // and nothing else. An embedded/bare repository may sit below the
    // topmost entry (an untracked directory collapsed to its root), so the
    // walk looks for any `.git` child or bare layout (HEAD + objects +
    // refs), never descending into symlinked directories. The walk is
    // bounded: an unverifiable tree fails closed as a repository rather
    // than being offered for movement.
    const scanEntry = (path: string): { embeddedRepo: boolean; nodes: { path: string; directory: boolean }[] } => {
      const normalized = path.replace(/\/+$/, "")
      let target: string
      let isDir = false
      try {
        target = join(root, ...path.split("/").filter(Boolean))
        isDir = lstatSync(target).isDirectory()
      } catch {
        return { embeddedRepo: false, nodes: [{ path: normalized, directory: false }] }
      }
      if (!isDir) return { embeddedRepo: false, nodes: [{ path: normalized, directory: false }] }
      const rootDev = lstatSync(target).dev
      const nodes = [{ path: normalized, directory: true }]
      const stack = [target]
      let visited = 0
      while (stack.length) {
        const dir = stack.pop()!
        let dirents
        try {
          dirents = readdirSync(dir, { withFileTypes: true })
        } catch {
          continue
        }
        visited += dirents.length
        if (visited > 250_000) return { embeddedRepo: true, nodes }
        const names = new Set(dirents.map((dirent) => dirent.name))
        if (names.has(".git") || (names.has("HEAD") && names.has("objects") && names.has("refs")))
          return { embeddedRepo: true, nodes }
        for (const dirent of dirents) {
          const child = join(dir, dirent.name)
          // Never descend across a filesystem boundary: a nested mount is
          // treated like an embedded repository (refused at confirmation).
          if (dirent.isDirectory() && lstatSync(child).dev !== rootDev) return { embeddedRepo: true, nodes }
          nodes.push({ path: relative(root, child).split(sep).join("/"), directory: dirent.isDirectory() })
          if (dirent.isDirectory()) stack.push(child)
        }
      }
      return { embeddedRepo: false, nodes }
    }
    const manifestOfPlan = (nodes: readonly { path: string; directory: boolean }[]): string =>
      createHash("sha256").update(leftoverManifestEncoding(nodes)).digest("hex")
    const entries = []
    for (const entry of collapsed) {
      const scan = scanEntry(entry.path)
      if (!entry.path.endsWith("/")) {
        entries.push({ ...entry, embeddedRepo: scan.embeddedRepo, manifest: manifestOfPlan(scan.nodes) })
        continue
      }
      const [untracked, ignored] = await Promise.all([
        exec("git", ["-C", root, "ls-files", "-z", "--others", "--exclude-standard", "--", `:(literal)${entry.path}`], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }),
        exec("git", ["-C", root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", `:(literal)${entry.path}`], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }),
      ])
      const files = new Set([...untracked.stdout.split("\0"), ...ignored.stdout.split("\0")].filter(Boolean)).size
      entries.push({ ...entry, files: files || 1, embeddedRepo: scan.embeddedRepo, manifest: manifestOfPlan(scan.nodes) })
    }
    return { entries }
  } catch (error) {
    return { entries: [], message: error instanceof Error ? error.message : String(error) }
  }
}
/** Permanently delete confirmed leftover paths from a worktree, files and
 * folder trees alike — only ever on an explicit user choice in the cleanup
 * dialog, never unattended; there is no archive/quarantine mode. The
 * directory must be the exact root of the worktree linked to the canonical
 * checkout the caller gated. Each path is verified immediately before its
 * own disposal: PR branch/head and tracked cleanliness rechecked, safe
 * relative path, no symlink segment crossed, non-symlink target resolving
 * inside the root, no tracked files beneath it (literal pathspecs),
 * currently untracked or ignored, no embedded or bare repository beneath
 * it, and the filesystem plan about to be deleted hashing exactly to the
 * confirmed manifest. Disposal stages the verified target (file, symlink,
 * or whole folder tree) into an owner-only staging folder under an
 * immediate-child name, revalidates the staged tree's identity
 * (dev+inode) and manifest, binds every removal to the collected node and
 * ancestor identities, and deletes only verified entries bottom-up,
 * reporting any partial deletion with the staging location (staged
 * directories are never restored over a recreated path — they stay held
 * recoverably at the staging root; files/symlinks restore via atomic
 * link). A path that vanished since the confirmation is already gone and
 * is skipped. */
const disposeLocalLeftovers = async (directory: string, canonicalDirectory: string, branch: string, expectedHeadSha: string, entries: readonly { path: string; manifest: string }[]): Promise<{ disposed: boolean; remaining?: string; deletedPaths?: string[]; message?: string }> => {
  if (!safeBranch(branch))
    return { disposed: false, message: "local branch name is not safe to clean up" }
  let deleteStagingRoot = ""
  const deletedPaths: string[] = []
  let removedInEntry: string[] = []
  let removedInEntryCount = 0
  let deleteStagingRootIdentity: { dev: number; ino: number } | undefined
  // Partial deletions are reported explicitly on every failure path
  // (including the outer catch): completed entries and nodes removed
  // within the current entry are named, never silently implied.
  // Partial-deletion evidence is bounded: completed top-level entries are
  // exact, the incomplete entry contributes its first 8 removed paths as
  // a sample plus a count. A huge folder tree failing partway must not
  // produce a multi-megabyte RPC reply or store record.
  const partialNote = (): string => {
    const sample = [...deletedPaths, ...removedInEntry]
    const total = deletedPaths.length + removedInEntryCount
    return total ? `Deleted already: ${sample.join(", ")}${total > sample.length ? ` (+${total - sample.length} more)` : ""}. ` : ""
  }
  let deleteStagingCreated = false
  try {
    const root = await toplevelOf(directory).catch(() => "")
    if (!root || root !== directory)
      return { disposed: false, message: "local tree is not the exact worktree root; leftover files kept" }
    const linked = await localWorktreeInfo(directory, canonicalDirectory)
    if (!linked.linked || linked.root !== directory)
      return { disposed: false, message: "local tree is not the verified linked worktree of the base checkout; leftover files kept" }
    const rootPhysical = resolveOnePath(root)
    if (!rootPhysical) return { disposed: false, message: "local tree root could not be resolved; leftover files kept" }
    deleteStagingRoot = join(dirname(root), `.muninn-delete-staging-${process.pid}-${randomUUID()}`)
    const fail = (message: string, remaining?: string) => {
      // An early failure may leave the lazily created staging root empty
      // (failure before the first rename, or after every staged node was
      // restored): remove it instead of stranding an empty folder. A
      // non-empty root holds a reported remainder and stays.
      if (remaining === undefined && deleteStagingCreated) {
        try {
          if (readdirSync(deleteStagingRoot).length === 0) rmdirSync(deleteStagingRoot)
        } catch {}
      }
      return {
        disposed: false,
        ...(remaining !== undefined ? { remaining } : {}),
        ...([...deletedPaths, ...removedInEntry].length ? { deletedPaths: [...deletedPaths, ...removedInEntry] } : {}),
        message: `${partialNote()}${message}`,
      }
    }
    const filesUnder = async (args: readonly string[]): Promise<string[]> =>
      (await exec("git", ["-C", root, ...args], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\0").filter(Boolean)
    const gitStateBlocker = async (): Promise<string | undefined> => {
      const current = (await exec("git", ["-C", root, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
      if (current !== branch) return "local worktree is not on the PR branch; leftover files kept"
      const head = (await exec("git", ["-C", root, "rev-parse", `refs/heads/${branch}`], { timeout: 5_000 })).stdout.trim()
      if (head !== expectedHeadSha) return "local branch differs from the merged PR head; leftover files kept"
      const trackedStatus = (await exec("git", ["-C", root, "status", "--porcelain", untrackedFilesArg(true)], { timeout: 5_000 })).stdout
      if (!isCleanStatus(trackedStatus)) return "local worktree has tracked changes; leftover files kept"
      return undefined
    }
    type PlanNode = { target: string; directory: boolean; dev: number; ino: number }
    const planManifest = (plan: readonly PlanNode[]): string =>
      createHash("sha256").update(leftoverManifestEncoding(plan.map((node) => ({ path: relative(root, node.target).split(sep).join("/"), directory: node.directory })))).digest("hex")
    const collect = async (target: string, displayPath: string, rootDev?: number, out: PlanNode[] = []): Promise<PlanNode[]> => {
      const stat = lstatSync(target)
      if (!stat.isDirectory()) {
        out.push({ target, directory: false, dev: stat.dev, ino: stat.ino })
        return out
      }
      // Never descend across a filesystem boundary: a nested mount inside
      // the confirmed scope would put outside files in the disposal plan.
      if (rootDev !== undefined && stat.dev !== rootDev)
        throw new Error(`leftover path ${displayPath} crosses a filesystem mount; kept`)
      const names = await readdir(target)
      if (names.includes(".git") || (names.includes("HEAD") && names.includes("objects") && names.includes("refs")))
        throw new Error(`leftover path ${displayPath} contains a repository; kept`)
      for (const name of names)
        await collect(join(target, name), displayPath, rootDev ?? stat.dev, out)
      out.push({ target, directory: true, dev: stat.dev, ino: stat.ino })
      return out
    }
    for (const entry of entries) {
      const path = entry.path
      const gitBlocker = await gitStateBlocker()
      if (gitBlocker) return fail(gitBlocker)
      if (!isSafeLeftoverPath(path))
        return fail(`leftover path ${path} is not safe to move; kept`)
      const segments = path.split("/").filter(Boolean)
      const target = join(root, ...segments)
      let cursor = root
      let missing = false
      let targetIdentity: { dev: number; ino: number } | undefined
      for (const [index, segment] of segments.entries()) {
        cursor = join(cursor, segment)
        let stat
        try {
          stat = lstatSync(cursor)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          if (errorCode(error) !== "ENOENT")
            return fail(`leftover path ${path} could not be inspected; kept: ${detail}`)
          missing = true
          break
        }
        if (stat.isSymbolicLink() && index < segments.length - 1)
          return fail(`leftover path ${path} crosses a symlink; kept`)
        if (index === segments.length - 1) {
          targetIdentity = { dev: stat.dev, ino: stat.ino }
          if (!stat.isSymbolicLink()) {
            const real = resolveOnePath(cursor)
            if (!real || !(real === rootPhysical || real.startsWith(`${rootPhysical}${sep}`)))
              return fail(`leftover path ${path} resolves outside the worktree; kept`)
          }
        }
      }
      if (missing) continue
      const tracked = await filesUnder(["ls-files", "-z", "--", `:(literal)${path}`])
      if (tracked.length)
        return fail(`leftover path ${path} contains tracked files; kept`)
      const [untracked, ignored] = await Promise.all([
        filesUnder(["ls-files", "-z", "--others", "--exclude-standard", "--", `:(literal)${path}`]),
        filesUnder(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", `:(literal)${path}`]),
      ])
      if (!untracked.length && !ignored.length) {
        // Empty ignored/untracked directories emit no ls-files rows; accept
        // only an exact scoped-status row for this path (a scoped query can
        // also return an ignored ancestor instead of the requested child).
        let acceptedEmptyDir = false
        if (lstatSync(target).isDirectory()) {
          const statusOut = (await exec("git", ["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--", `:(literal)${path}`], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout
          acceptedEmptyDir = parseLeftoverStatus(statusOut).some((statusEntry) => statusEntry.path === path)
        }
        if (!acceptedEmptyDir)
          return fail(`leftover path ${path} is not an untracked or ignored path; kept`)
      }
      let plan: PlanNode[]
      try {
        plan = await collect(target, path)
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error))
      }
      if (planManifest(plan) !== entry.manifest)
        return fail(`leftover path ${path} changed since confirmation; kept`)
      // Ancestor revalidation immediately before the single rename: a
      // directory swapped for a symlink after collection stops the move
      // instead of redirecting it outside the worktree.
      let ancestor = root
      let ancestorGone = false
      for (const segment of segments.slice(0, -1)) {
        ancestor = join(ancestor, segment)
        let ancestorStat
        try {
          ancestorStat = lstatSync(ancestor)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          if (errorCode(error) !== "ENOENT")
            return fail(`leftover path ${path} could not be inspected; kept: ${detail}`)
          ancestorGone = true
          break
        }
        if (!ancestorStat.isDirectory())
          return fail(`leftover path ${path} changed during deletion; stopped`)
      }
      if (ancestorGone) continue
      // Delete via staging, never a recursive rm on the live tree:
      // rename the verified target (file, symlink, or whole folder tree) into the owner-only staging
      // root as an IMMEDIATE CHILD under a unique generated name — no
      // intermediate directories exist below the private root, so the
      // ancestor chain at mutation time is exactly that root (identity
      // captured at creation) and cannot be swapped underneath the
      // unlink. Revalidate the staged target's identity (dev+ino) and
      // manifest against the original collection, then remove it
      // node by node, bottom-up.
      // The original path is kept separately for reporting/recovery.
      // A staged mismatch restores files/symlinks via atomic link(),
      // else reports the staging folder as the recovery point
      // (partial deletion is reported explicitly, never silently).
      const staged = join(deleteStagingRoot, randomUUID())
      try {
        if (!deleteStagingCreated) {
          await mkdir(deleteStagingRoot, { mode: 0o700 })
          await chmod(deleteStagingRoot, 0o700)
          const rootStat = lstatSync(deleteStagingRoot)
          deleteStagingRootIdentity = { dev: rootStat.dev, ino: rootStat.ino }
          deleteStagingCreated = true
        }
      } catch (error) {
        return fail(`delete staging folder could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
      }
      removedInEntry = []
      removedInEntryCount = 0
      try {
        await rename(target, staged)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        if (errorCode(error) === "ENOENT") continue
        return fail(`leftover files could not be staged for deletion: ${detail}`)
      }
      // Restore is no-clobber for files/symlinks via link()+unlink (link
      // fails EEXIST atomically if the original path was recreated).
      // Directories are NEVER restored: even after an atomic mkdir, a
      // child created in the fresh directory could be overwritten by a
      // per-child rename — the staged copy stays put and is reported.
      const restoreOrFail = async (message: string) => {
        try {
          const current = lstatSync(staged)
          if (current.isDirectory())
            return fail(`${message}; remaining files held at ${staged} (original path ${path})`, deleteStagingRoot)
          await link(staged, target)
          await unlink(staged)
          return fail(message)
        } catch {
          return fail(`${message}; remaining files held at ${staged} (original path ${path})`, deleteStagingRoot)
        }
      }
      let stagedStat
      try {
        stagedStat = lstatSync(staged)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return fail(`staged leftover path ${path} could not be inspected; remaining files held at ${staged}: ${detail}`, deleteStagingRoot)
      }
      if (!targetIdentity || stagedStat.dev !== targetIdentity.dev || stagedStat.ino !== targetIdentity.ino)
        return restoreOrFail(`leftover path ${path} changed since confirmation; kept`)
      let stagedPlan: PlanNode[]
      try {
        stagedPlan = await collect(staged, path)
      } catch (error) {
        return restoreOrFail(error instanceof Error ? error.message : String(error))
      }
      // Entry paths for directories carry a trailing slash in git status;
      // the confirmed manifest uses normalized (no trailing slash) paths,
      // so hash/report against the rebased path or a folder tree would
      // always mismatch and never delete.
      const stagedManifest = createHash("sha256").update(leftoverManifestEncoding(stagedPlan.map((node) => {
        const rel = relative(staged, node.target).split(sep).join("/")
        return { path: rebasedLeftoverPath(path, rel), directory: node.directory }
      }))).digest("hex")
      if (stagedManifest !== entry.manifest)
        return restoreOrFail(`leftover path ${path} changed since confirmation; kept`)
      // Original-vs-staged identity equality: every staged node's
      // dev+inode must equal the corresponding collected node's — a
      // replacement during the staging window (same names/types,
      // different files) is caught here, before anything is removed.
      const originalIdentity = new Map(plan.map((node) => [relative(target, node.target), { dev: node.dev, ino: node.ino }]))
      const stagedIdentityOk = stagedPlan.length === originalIdentity.size && stagedPlan.every((node) => {
        const original = originalIdentity.get(relative(staged, node.target))
        return original !== undefined && original.dev === node.dev && original.ino === node.ino
      })
      if (!stagedIdentityOk)
        return restoreOrFail(`leftover path ${path} changed since confirmation; kept`)
      const identityByTarget = buildStagedIdentityMap(stagedPlan, [])
      let nodeRemoved = false
      for (const node of stagedPlan) {
        // Identity binding per node (stagedNodeContained): the node's
        // own dev+inode AND every ancestor's dev+inode (collected plan
        // nodes and the staging root identity captured at creation)
        // must still match immediately before the
        // operation. Node/Bun exposes no dirfd-relative unlink, so this
        // lstat-then-operate sequence against captured identities is
        // the enforceable bound: any replacement, swapped ancestor, or
        // bind mount (different inode) stops deletion with the
        // remainder held recoverably in staging.
        let contained = false
        let vanished = false
        try {
          const nodeStat = lstatSync(node.target)
          const ancestorsActual: { dev: number; ino: number; directory: boolean; symlink: boolean }[] = []
          const ancestorsExpected: ({ dev: number; ino: number } | undefined)[] = []
          let cur = dirname(node.target)
          for (;;) {
            const s = lstatSync(cur)
            ancestorsActual.push({ dev: s.dev, ino: s.ino, directory: s.isDirectory(), symlink: s.isSymbolicLink() })
            ancestorsExpected.push(cur === deleteStagingRoot ? deleteStagingRootIdentity : identityByTarget.get(cur))
            if (cur === deleteStagingRoot || dirname(cur) === cur) break
            cur = dirname(cur)
          }
          const expectedNode = identityByTarget.get(node.target)
          contained = stagedNodeContained({
            nodeActual: { dev: nodeStat.dev, ino: nodeStat.ino, directory: nodeStat.isDirectory() },
            nodeExpected: expectedNode ? { ...expectedNode, directory: node.directory } : undefined,
            ancestorsActual,
            ancestorsExpected,
          })
        } catch (error) {
          if (errorCode(error) === "ENOENT") vanished = true
        }
        if (vanished) continue
        if (!contained)
          return fail(`leftover deletion stopped: staged path ${path} changed during deletion; remaining files held at ${staged} (original path ${path})`, deleteStagingRoot)
        try {
          if (node.directory) await rmdir(node.target)
          else await unlink(node.target)
          nodeRemoved = true
          removedInEntryCount++
          if (removedInEntry.length < 8) removedInEntry.push(rebasedLeftoverPath(path, relative(staged, node.target).split(sep).join("/")))
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          if (errorCode(error) === "ENOENT") continue
          return fail(`leftover deletion stopped partway; remaining files held at ${staged} (original path ${path}): ${detail}`, deleteStagingRoot)
        }
      }
      // Only an actually-removed node counts as deleted by Muninn: a
      // node that vanished on its own (ENOENT skip above) is already
      // gone, but reporting it as our deletion would falsely turn a
      // later failure into a terminal mutation outcome.
      if (nodeRemoved) {
        deletedPaths.push(path)
        removedInEntry = []
        removedInEntryCount = 0
      }
      // The staging root itself stays private (0o700) for the whole batch
      // and is removed once at the end — never recreated with default
      // permissions between entries. Staged targets are immediate
      // children, so there are no staging parents to clean per entry.
    }
    if (deleteStagingCreated) await rmdir(deleteStagingRoot).catch(() => undefined)
    return {
      disposed: true,
      ...(deletedPaths.length ? { deletedPaths: [...deletedPaths] } : {}),
    }
  } catch (error) {
    return {
      disposed: false,
      ...(deleteStagingCreated ? { remaining: deleteStagingRoot } : {}),
      ...([...deletedPaths, ...removedInEntry].length ? { deletedPaths: [...deletedPaths, ...removedInEntry] } : {}),
      message: `${partialNote()}${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

const deleteLocalLeftovers = async (directory: string, canonicalDirectory: string, branch: string, expectedHeadSha: string, entries: readonly { path: string; manifest: string }[]) => {
  const result = await disposeLocalLeftovers(directory, canonicalDirectory, branch, expectedHeadSha, entries)
  return deleteLeftoversReply(result)
}
/** Switch a canonical checkout to its base branch after a merge. The caller
 * verifies PR ownership and head identity; this re-checks tracked dirt at the
 * environment boundary so no staged/tracked work is carried across branches.
 * Untracked files intentionally ride along (same as fast-forward): `switch`
 * either preserves them or fails safely on overwrite, which we report intact. */
const switchToBase = async (directory: string, branch: string, noOverwriteIgnored = false, expectedBranch?: string, expectedHeadSha?: string) => {
  if (!safeBranch(branch)) return { switched: false, message: "base branch name is invalid" }
  let switchDispatched = false
  try {
    const current = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    // Mutation-time enforcement when the caller gated on a specific source
    // branch/head: the switch refuses unless the checkout is still exactly
    // there, closing the race between GUI-side checks and this dispatch.
    // Runs BEFORE the already-on-base no-op below: a checkout manually
    // switched onto the base branch in the race window is a refusal (with
    // message), not a success — callers key genuine no-ops on the absence
    // of a message. When expectedBranch and branch share a name (fork PR
    // whose head branch matches the base), the branch check passes
    // trivially and the SHA check decides.
    if (expectedBranch !== undefined) {
      if (current !== expectedBranch) return { switched: false, previous: current, message: `local checkout is not on ${expectedBranch}; left it intact` }
      if (expectedHeadSha !== undefined) {
        const head = (await exec("git", ["-C", directory, "rev-parse", `refs/heads/${expectedBranch}`], { timeout: 5_000 })).stdout.trim()
        if (head !== expectedHeadSha) return { switched: false, previous: current, message: "local branch differs from the merged PR head; left it intact" }
      }
    }
    if (current === branch) return { switched: false, previous: current }
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(true)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { switched: false, previous: current, message: "local checkout has changes; left it intact" }
    // Branch-only semantics: unlike `checkout`, `switch` never detaches HEAD
    // onto a same-named tag. Verify the landing spot regardless.
    switchDispatched = true
    await exec("git", ["-C", directory, "switch", ...(noOverwriteIgnored ? ["--no-overwrite-ignore"] : []), branch], { timeout: 5_000 })
    const landed = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (landed !== branch) return { switched: false, previous: current, unconfirmed: true, message: `local checkout switch to ${branch} could not be confirmed; cleanup stopped` }
    return { switched: true, previous: current }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // Once the switch itself was dispatched, a failure is an unconfirmed
    // mutation — the checkout may already be on the base branch — never a
    // proven "left intact".
    return switchDispatched
      ? { switched: false, unconfirmed: true, message: `local checkout switch to ${branch} could not be confirmed: ${detail}` }
      : { switched: false, message: detail }
  }
}
/** Tracked-only cleanliness for the worktree-flow canonical gate. Untracked
 * files never count; any command failure is fail-closed (clean false) so a
 * missing checkout cannot pass the gate. */
const checkClean = async (directory: string): Promise<{ clean: boolean; branch?: string | null; message?: string }> => {
  try {
    const branch = await exec("git", ["-C", directory, "symbolic-ref", "--short", "-q", "HEAD"], { timeout: 5_000 })
      .then((res) => gitOutputLine(res.stdout) || undefined)
      .catch((error: unknown) => {
        // With -q, git exits 1 on detached HEAD regardless of locale; signalled/timeout/other codes stay undefined (unavailable).
        if (symbolicProbeExitCode(error) === 1) return null
        return undefined
      })
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", untrackedFilesArg(true)], { timeout: 5_000 })).stdout
    if (!isCleanStatus(status)) return { clean: false, ...(branch !== undefined ? { branch } : {}), message: "canonical checkout has changes; worktree left intact" }
    return { clean: true, ...(branch !== undefined ? { branch } : {}) }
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
  if (!safeBranch(branch)) return { fastForwarded: false, outcome: "refused" as const, message: "base branch name is invalid" }
  const fetchedRef = `refs/muninn/fast-forward/${process.pid}-${randomUUID()}`
  // Once the ff-only merge itself is dispatched a failure is unconfirmed
  // (it may have landed); failures before that dispatch are retryable.
  let mergeDispatched = false
  try {
    // A same-remote clone shares the forge remote but not the git store:
    // never fast-forward one clone's canonical for another clone's tree.
    if (worktreeDirectory) {
      const [commonDir, worktreeCommonDir] = await Promise.all([commonDirOf(directory), commonDirOf(worktreeDirectory)])
      if (!commonDir || commonDir !== worktreeCommonDir)
        return { fastForwarded: false, outcome: "refused" as const, message: "local tree is not linked to the base checkout; left it unchanged" }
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
    if (!matchingRemote) return { fastForwarded: false, outcome: "refused" as const, message: "no configured remote matches the PR base repository" }
    await exec("git", ["-C", directory, "check-ref-format", "--branch", branch], { timeout: 5_000 })
    const currentBranch = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    if (currentBranch !== branch) return { fastForwarded: false, outcome: "refused" as const, message: `local checkout is not on ${branch}` }
    // Tracked dirt only: untracked files never block a fast-forward (`merge
    // --ff-only` below refuses safely on its own), so plan files and the like
    // must not veto the base update. Worktree removal keeps the strict check.
    const status = (await exec("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], { timeout: 5_000 })).stdout
    if (status.trim()) return { fastForwarded: false, outcome: "refused" as const, message: "local base checkout has changes" }
    await exec("git", ["-C", directory, "fetch", "--no-tags", matchingRemote, `refs/heads/${branch}:${fetchedRef}`], { timeout: 30_000 })
    const target = (await exec("git", ["-C", directory, "rev-parse", `${fetchedRef}^{commit}`], { timeout: 5_000 })).stdout.trim()
    const before = (await exec("git", ["-C", directory, "rev-parse", "HEAD"], { timeout: 5_000 })).stdout.trim()
    const counts = (await exec("git", ["-C", directory, "rev-list", "--left-right", "--count", `${before}...${target}`], { timeout: 5_000 }))
      .stdout.trim().split(/\s+/).map(Number)
    if (counts.length !== 2 || counts.some((count) => !Number.isInteger(count)))
      return { fastForwarded: false, outcome: "unknown" as const, message: "could not compare local and forge base history" }
    const decision = fastForwardDecision({
      enabled: true,
      merged: true,
      onBaseBranch: currentBranch === branch,
      clean: !status.trim(),
      localOnly: counts[0]!,
      remoteOnly: counts[1]!,
    })
    if (!decision.advance)
      return { fastForwarded: false, outcome: refusedFastForwardOutcome(counts[0]!, counts[1]!), message: decision.message }

    const recheckBranch = (await exec("git", ["-C", directory, "branch", "--show-current"], { timeout: 5_000 })).stdout.trim()
    const recheckStatus = (await exec("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], { timeout: 5_000 })).stdout
    const recheckHead = (await exec("git", ["-C", directory, "rev-parse", "HEAD"], { timeout: 5_000 })).stdout.trim()
    if (recheckBranch !== branch || recheckStatus.trim() || recheckHead !== before)
      return { fastForwarded: false, outcome: "retryable" as const, message: "local base changed during fetch; left it unchanged" }
    mergeDispatched = true
    await exec("git", ["-C", directory, "merge", "--ff-only", ...(noOverwriteIgnored ? ["--no-overwrite-ignore"] : []), target], { timeout: 10_000 })
    return { fastForwarded: true, outcome: "fast-forwarded" as const }
  } catch (error) {
    return { fastForwarded: false, outcome: mergeDispatched ? "unknown" as const : "retryable" as const, message: error instanceof Error ? error.message : String(error) }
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
    // One process-wide scheduler across every location instance: setup()
    // runs per directory, and an unguarded scheduler per instance would
    // multiply the same arm loops over shared storage. The cleanup below
    // releases this instance's reference; the last one stops it.
    const scheduler = acquireSharedScheduler(() => createArmedScheduler(ctx, github, () => github.auth(ctx)))

    const handlers: MuninnHandlers = {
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
        // The registration wrapper strips any `undefined` keys/elements at
        // the boundary; entity shaping here stays plain.
        return {
          entities: results.flatMap((result) => result.entities),
          unresolved: results.flatMap((result) => result.unresolved),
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
        return {
          runs: result.runs,
          prs: result.prs,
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
      disarm: async (input) => ({ status: await disarmArm(ctx, input.repo, input.number, input.armID) }),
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
      arms: async () => {
        // A failed storage read is explicit unavailable state, never an
        // authoritative empty list: the GUI must not sync projections,
        // reconcile grants, or resume cleanups against unknown evidence.
        let unavailable = false
        const entries = await readArms(ctx).then((arms) => arms.map((entry) => ({
          repo: entry.repo,
          number: entry.number,
          method: entry.method,
          armID: entry.armID,
        }))).catch(() => { unavailable = true; return [] as { repo: RepoRef; number: number; method: "merge" | "squash" | "rebase"; armID: string }[] })
        const landed = await readLandedArms(ctx).then((arms) => arms.map((entry) => ({
          repo: entry.repo,
          number: entry.number,
          armID: entry.armID,
          at: entry.at,
        }))).catch(() => { unavailable = true; return [] as { repo: RepoRef; number: number; armID: string; at: number }[] })
        return { entries, landed, ...(unavailable ? { unavailable: true } : {}) }
      },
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
      deleteLocalBranch: async (input) => deleteLocalBranch(input.directory, input.branch, input.expectedHeadSha, input.force ?? false, input.skipHooks ?? true),
      resolvePaths: async (input) => ({ paths: resolvePaths(input.directories) }),
      localWorktreeInfo: async (input) => localWorktreeInfo(input.directory, input.canonicalDirectory),
      removeLocalWorktree: async (input) => removeLocalWorktree(input.directory, input.canonicalDirectory, input.branch, input.expectedHeadSha),
      listLocalLeftovers: async (input) => listLocalLeftovers(input.directory),
      deleteLocalLeftovers: async (input) => deleteLocalLeftovers(input.directory, input.canonicalDirectory, input.branch, input.expectedHeadSha, input.entries),
      checkoutBase: async (input) => switchToBase(input.directory, input.baseBranch, input.noOverwriteIgnored ?? false, input.expectedBranch, input.expectedHeadSha),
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
    }
    await ctx.rpc.register(Muninn, wrapRpcMethods(handlers))

    return () => {
      scheduler.stop()
      setTelemetry(undefined)
    }
  },
})
