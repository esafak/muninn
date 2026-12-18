/**
 * The Muninn panel body (history): chains as triplet cards under day
 * headers, newest activity first — the Psychoscript port of the old Solid
 * `History`/`MergeButton` components (`src/gui/history.tsx`). Pure render:
 * every value arrives as a prop snapshot, every action goes through a
 * handler, and transient UI state (expanded runs, collapsed groups, the
 * copied marker) lives in the `HistoryUIState` the window half owns.
 */
import type { Chain, PullEntity, RepoRef, RunEntity, RunStatus } from "../model"
import { chainTone, mergeDisplayState, mergeFailed, mergeHardBlockWhy, mergeReady, mergeWhy, prConflicted, repoKey } from "../model"
import { mergeGlyphDisplay } from "../gui/pill-status"
import { auditTitle, time } from "../gui/audit-title"
import type { ActivityEntry } from "./stores"
import { markIcon } from "./marks"
import { ui, type UiNode } from "./host"

export interface HistoryHandlers {
  onOpen: (url: string) => void
  /** Merges the pull request now (method + delete-branch from settings, head-SHA guarded). */
  onMerge: (pull: PullEntity) => Promise<void>
  /** Whether this window still owns a pending confirmed merge attempt for the pull. */
  canResume: (pull: PullEntity) => boolean
  /** Arms or disarms merge-when-ready (Muninn drives the merge when green). */
  onArm: (pull: PullEntity, enable: boolean) => Promise<void>
  /** Cleans up the local checkout/branch of a merged PR, after confirmation. */
  onCleanup: (pull: PullEntity) => Promise<void>
  canCleanup: (pull: PullEntity) => boolean
  isArmed: (pull: PullEntity) => boolean
  isPinned: (chain: Chain) => boolean
  onPin: (chain: Chain) => void
  copyText: (text: string) => void
  activityEntries: () => readonly ActivityEntry[]
  waitForAllStatusChecks: () => boolean
  requireApproval: () => boolean
  requireResolvedThreads: () => boolean
}

interface HistoryUIState {
  expandedRuns: Set<string>
  collapsedChains: Set<string>
  copied: string | null
  /** Asks the window half to redraw after a UI-state change. */
  notify: () => void
}

interface HistoryViewProps {
  chains: readonly Chain[]
  repo: RepoRef | null
  branch: string
  authenticated: boolean
  unresolved: number
  error: string | null
  debug: string
  showDebug: boolean
  sessionReady: boolean
  handlers: HistoryHandlers
  uiState: HistoryUIState
  t: (key: string, args?: Record<string, string | number>) => string
}

const dayLabel = (epoch: number): string => new Date(epoch).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })

const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString()

const MERGED_COLOR = "#8250df"

const kindColor = (state: string): string => {
  if (state === "pr-merged" || state === "merged") return MERGED_COLOR
  if (state === "pr-open" || state === "issue-open" || state === "open" || state === "succeeded") return "status-success"
  if (state === "pr-closed" || state === "issue-closed" || state === "closed" || state === "failed") return "status-danger"
  if (state === "pr-conflict") return "status-danger"
  if (state === "pr-draft" || state === "draft" || state === "queued" || state === "cancelled") return "text-weaker"
  if (state === "running") return "status-warning"
  return "icon-base"
}

const statusIcon = (status: RunStatus): UiNode =>
  status === "succeeded"
    ? ui.icon("mn-check", { color: "status-success" })
    : status === "failed"
      ? ui.icon("mn-cross", { color: "status-danger" })
      : status === "cancelled"
        ? ui.icon("mn-cancelled", { color: "text-weaker" })
        : status === "running"
          ? ui.loader({})
          : ui.icon("mn-queued", { color: "status-warning" })

const pinButton = (pinned: boolean, title: string, onPin: () => void): UiNode =>
  ui.iconButton({
    size: "small",
    icon: pinned ? "mn-pin-solid" : "mn-pin",
    label: title,
    help: title,
    color: pinned ? "text-interactive" : "text-weaker",
    pressed: pinned,
    onPress: () => onPin(),
  })

/**
 * The PR action button, shared by the panel and the pill's dropdown — GitHub's
 * states: a green check when it can merge now; a red reason icon linking to the
 * review when blocked; an amber clock while something is still running
 * (click to arm); a spinner once watched (click stops it). Nothing renders
 * for merged/closed PRs — except Resume checking while this window owns a
 * pending confirmed attempt, and Clean up for session-owned merged PRs.
 */
export const mergeButton = (
  chain: Chain,
  pull: PullEntity,
  handlers: HistoryHandlers,
  gates: { wait: boolean; approval: boolean; threads: boolean },
): UiNode | null => {
  const { wait, approval, threads } = gates
  const readyLabel = "Merge now — method and delete-branch follow the pill menu's choices"
  if (handlers.canResume(pull)) {
    const resumeLabel = "Resume checking — a merge you confirmed is still being checked on GitHub"
    return ui.iconButton({
      size: "small",
      icon: "mn-queued",
      color: "status-warning",
      label: resumeLabel,
      help: resumeLabel,
      onPress: () => void handlers.onMerge(pull),
    })
  }
  if (pull.state === "open") {
    if (handlers.isArmed(pull)) {
      const forge = pull.autoMerge ? ` (also on the forge as ${pull.autoMerge})` : ""
      const state = mergeReady(chain, pull, wait, approval, threads)
        ? "ready — merging on the next check (within ~30s)"
        : `${mergeWhy(chain, pull, wait, approval, threads)} — will merge when green`
      const watchedTitle = `Merging when ready${forge}: ${state}. Click to stop.`
      return ui.box(
        { onPress: () => void handlers.onArm(pull, false), cursor: "pointer", label: watchedTitle, help: watchedTitle, px: 4, py: 2 },
        [ui.loader({})],
      )
    }
    if (mergeReady(chain, pull, wait, approval, threads)) {
      return ui.iconButton({
        size: "small",
        icon: "mn-check",
        color: "status-success",
        label: readyLabel,
        help: readyLabel,
        onPress: () => void handlers.onMerge(pull),
      })
    }
    if (mergeFailed(chain, pull, wait, approval, threads)) {
      const failedTitle = `${mergeHardBlockWhy(chain, pull, wait, approval, threads) ?? mergeWhy(chain, pull, wait, approval, threads)} — fix this before it can merge`
      const link =
        pull.reviewState === "changes_requested" && pull.reviewUrl
          ? { url: pull.reviewUrl, noun: "the review" }
          : { url: pull.url, noun: "the PR" }
      const failedLabel = `${failedTitle} · click to open ${link.noun}`
      return ui.iconButton({
        size: "small",
        icon: pull.reviewState === "changes_requested" ? "mn-review-changes" : "mn-blocker",
        color: "status-danger",
        label: failedLabel,
        help: failedLabel,
        onPress: () => handlers.onOpen(link.url),
      })
    }
    const pendingLabel = `${mergeWhy(chain, pull, wait, approval, threads)} — click to merge when ready (auto-merge)`
    return ui.iconButton({
      size: "small",
      icon: "mn-queued",
      color: "status-warning",
      label: pendingLabel,
      help: pendingLabel,
      onPress: () => void handlers.onArm(pull, true),
    })
  }
  if (pull.state === "merged" && handlers.canCleanup(pull)) {
    const cleanupLabel = `Clean up local branch ${pull.headBranch}`
    return ui.iconButton({
      size: "small",
      icon: "mn-cross",
      color: "text-weak",
      label: cleanupLabel,
      help: `Clean up the local checkout and branch for merged PR #${pull.number}`,
      onPress: () => void handlers.onCleanup(pull),
    })
  }
  return null
}

const copyId = (state: HistoryUIState, handlers: HistoryHandlers, text: string, key: string): void => {
  handlers.copyText(text)
  state.copied = key
  state.notify()
  task.delay(0.9, () => {
    if (state.copied === key) {
      state.copied = null
      state.notify()
    }
  })
}

const runRow = (
  run: RunEntity,
  chain: Chain,
  runIndex: number,
  props: HistoryViewProps,
): UiNode[] => {
  const key = `${chain.key}#${run.id}`
  const displayName = run.name || `run #${run.id}`
  const fullTitle = run.name ? `${run.name} (run #${run.id})` : `run #${run.id}`
  const expanded = props.uiState.expandedRuns.has(key)
  const nodes: UiNode[] = [
    ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: 26, key: `run-${run.id}` }, [
      ui.icon(markIcon(run.provider), {
        color: "icon-weak",
        help: "Open run on the forge",
        cursor: "pointer",
        onPress: () => props.handlers.onOpen(run.url),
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
          if (expanded) props.uiState.expandedRuns.delete(key)
          else props.uiState.expandedRuns.add(key)
          props.uiState.notify()
        },
      }),
      ui.text(time(run.updatedAt), { size: 11, color: "text-weak", weight: "semibold", mono: true }),
      ...(chain.prs.length === 0 && chain.issues.length === 0 && runIndex === 0
        ? [pinButton(props.handlers.isPinned(chain), props.t(props.handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => props.handlers.onPin(chain))]
        : []),
    ]),
  ]
  if (expanded) {
    for (const check of run.checks) {
      nodes.push(
        ui.row({ align: "center", gap: 8, py: 2, pl: 52, pr: 10, key: `check-${check.name}` }, [
          ui.box({ help: props.t(`state.${check.status}`) }, [statusIcon(check.status)]),
          ui.text(check.name, { size: 12, color: "text-weak", truncate: true, grow: 1, help: check.name }),
        ]),
      )
    }
  }
  return nodes
}

/** The panel body: the session's chains as triplet cards under day headers. */
export const renderHistory = (props: HistoryViewProps): UiNode => {
  const { handlers, t } = props
  const sections: UiNode[] = []

  sections.push(
    ui.row({ align: "center", gap: 6, pt: 2, px: 4, pb: 10, key: "head" }, [
      ui.icon(markIcon(undefined, props.repo?.host), { color: "icon-weak" }),
      ui.text(props.repo ? `${props.repo.owner}/${props.repo.repo}` : t("repo.reading"), {
        size: 13,
        color: "text-base",
        mono: true,
        truncate: true,
      }),
      ...(props.branch
        ? [
            ui.spacer({}),
            ui.box({ fill: "surface-1", radius: 5, px: 7, py: 2 }, [
              ui.text(props.branch, { size: 12.5, color: "text-weak", mono: true }),
            ]),
          ]
        : []),
    ]),
  )

  if (props.repo && !props.authenticated) {
    sections.push(ui.text(t("auth.note"), { size: 10.5, color: "text-weaker", px: 4, pb: 8, key: "auth" }))
    if (props.unresolved > 0) {
      sections.push(
        ui.text(t("auth.unresolved", { count: props.unresolved }), { size: 10.5, color: "status-warning", px: 4, pb: 8, key: "unresolved" }),
      )
    }
  }

  if (props.error) {
    sections.push(
      ui.row({ align: "center", gap: 6, px: 4, pb: 8, key: "error" }, [
        ui.text(t("panel.error", { message: props.error }), { size: 10.5, color: "status-warning", grow: 1, wrap: true }),
        ui.button({
          text: props.uiState.copied === "error" ? t("panel.error.copied") : t("panel.error.copy"),
          size: "small",
          variant: "ghost",
          help: t("panel.error.copy"),
          onPress: () => copyId(props.uiState, handlers, props.error ?? "", "error"),
        }),
      ]),
    )
  }

  if (props.chains.length === 0) {
    sections.push(
      props.repo
        ? ui.col({ gap: 2, px: 4, py: 4, key: "empty" }, [
            ui.text(t("empty.title"), { size: 11, color: "text-weak", weight: "semibold" }),
            ui.text(t("empty.body"), { size: 11, color: "text-weaker", wrap: true }),
          ])
        : ui.text(props.sessionReady ? t("repo.none") : t("repo.reading"), { size: 11, color: "text-weaker", px: 4, py: 4, key: "empty" }),
    )
  }

  // Hoisted once per render: gate reads and the activity index would
  // otherwise re-decode host store values per PR (each Get() decodes fresh).
  const gates = {
    wait: handlers.waitForAllStatusChecks(),
    approval: handlers.requireApproval(),
    threads: handlers.requireResolvedThreads(),
  }
  const activityByPull = new Map<string, ActivityEntry[]>()
  for (const entry of handlers.activityEntries()) {
    const key = `${repoKey(entry.repo)}#${entry.number}`
    const list = activityByPull.get(key)
    if (list) list.push(entry)
    else activityByPull.set(key, [entry])
  }

  props.chains.forEach((chain, index) => {
    if (index === 0 || !sameDay(props.chains[index - 1]!.updatedAt, chain.updatedAt)) {
      sections.push(
        ui.text(dayLabel(chain.updatedAt).toUpperCase(), {
          size: 10,
          color: "text-weaker",
          weight: "semibold",
          px: 4,
          pt: 10,
          pb: 6,
          key: `day-${chain.key}`,
        }),
      )
    }
    const tone = chainTone(chain, gates.wait, gates.approval, gates.threads)
    const rows: UiNode[] = []

    chain.prs.forEach((pull, prIndex) => {
      const lead = prIndex === 0
      const collapsed = props.uiState.collapsedChains.has(chain.key)
      const audit = auditTitle(activityByPull.get(`${repoKey(pull.repo)}#${pull.number}`) ?? [], pull)
      const glyph = mergeGlyphDisplay(mergeDisplayState(chain, pull, gates.wait, gates.approval, gates.threads))
      const conflicted = prConflicted(pull)
      const kindState = conflicted ? "pr-conflict" : `pr-${pull.state}`
      const showMergeState = pull.state === "open" || pull.state === "draft" || pull.state === "merged" || audit !== undefined
      const mergeTitle =
        audit ??
        `merge: ${glyph.state}${pull.reviewState ? ` · reviews: ${pull.reviewState}` : ""}${handlers.isArmed(pull) ? " · Muninn is watching" : ""}`
      const mergeIcon = glyph.cross ? "mn-cross" : glyph.state === "unknown" ? "mn-unknown" : "mn-merge"
      const mergeColor =
        glyph.state === "merged"
          ? MERGED_COLOR
          : glyph.state === "ready"
            ? "status-success"
            : glyph.state === "blocked" || glyph.state === "conflict"
              ? "status-danger"
              : glyph.state === "pending"
                ? "status-warning"
                : handlers.isArmed(pull)
                  ? "status-success"
                  : "text-weaker"
      const copiedKey = `p${chain.key}${pull.number}`
      const rowChildren: UiNode[] = [
        ui.icon(markIcon(pull.provider), {
          color: "icon-weak",
          ...(lead ? { help: "Open PR on the forge", cursor: "pointer", onPress: () => handlers.onOpen(pull.url) } : {}),
        }),
        ui.box({ help: t(conflicted ? "state.pr-conflict" : `state.${pull.state}`) }, [
          ui.icon(pull.state === "merged" ? "mn-merged" : conflicted ? "mn-pull-conflict" : "mn-pull", { color: kindColor(kindState) }),
        ]),
      ]
      if (showMergeState) {
        rowChildren.push(ui.box({ help: mergeTitle }, [ui.icon(mergeIcon, { color: mergeColor })]))
      }
      rowChildren.push(
        ui.text(props.uiState.copied === copiedKey ? "✓" : `#${pull.number}`, {
          size: 12.5,
          color: props.uiState.copied === copiedKey ? "status-success" : "text-base",
          mono: true,
          weight: "semibold",
          cursor: "copy",
          help: "Click to copy PR URL",
          onPress: () => copyId(props.uiState, handlers, pull.url, copiedKey),
        }),
        ui.text(pull.title || `#${pull.number}`, {
          minW: 0,
          size: 13,
          lineHeight: 18,
          color: "text-weak",
          truncate: true,
          grow: 1,
          cursor: lead ? "pointer" : "default",
          help: lead ? (collapsed ? "Show group runs" : "Hide group runs") : pull.title || `#${pull.number}`,
          onPress: () => {
            if (lead) {
              if (collapsed) props.uiState.collapsedChains.delete(chain.key)
              else props.uiState.collapsedChains.add(chain.key)
              props.uiState.notify()
            } else {
              handlers.onOpen(pull.url)
            }
          },
        }),
      )
      const button = mergeButton(chain, pull, handlers, gates)
      if (button) rowChildren.push(button)
      if (lead) {
        rowChildren.push(
          pinButton(handlers.isPinned(chain), t(handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => handlers.onPin(chain)),
        )
      }
      rows.push(ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: lead ? 12 : 26, radius: 7, hover: "surface-hover", key: `pr-${pull.number}` }, rowChildren))
    })

    chain.issues.forEach((issue, issueIndex) => {
      const copiedKey = `i${chain.key}${issue.number}`
      const rowChildren: UiNode[] = [
        ui.icon(markIcon(issue.provider), { color: "icon-weak" }),
        ui.box({ help: t(`state.${issue.state}`) }, [
          ui.icon("mn-issue", { color: kindColor(`issue-${issue.state}`) }),
        ]),
        ui.text(props.uiState.copied === copiedKey ? "✓" : `#${issue.number}`, {
          size: 12.5,
          color: props.uiState.copied === copiedKey ? "status-success" : "text-base",
          mono: true,
          weight: "semibold",
          cursor: "copy",
          help: "Click to copy",
          onPress: () => copyId(props.uiState, handlers, `#${issue.number}`, copiedKey),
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
          onPress: () => handlers.onOpen(issue.url),
        }),
      ]
      if (chain.prs.length === 0 && issueIndex === 0) {
        rowChildren.push(
          pinButton(handlers.isPinned(chain), t(handlers.isPinned(chain) ? "chain.unpin" : "chain.pin"), () => handlers.onPin(chain)),
        )
      }
      rows.push(ui.row({ align: "center", gap: 8, py: 2, pr: 10, pl: 26, radius: 7, hover: "surface-hover", key: `issue-${issue.number}` }, rowChildren))
    })

    if (!props.uiState.collapsedChains.has(chain.key)) {
      chain.runs.forEach((run, runIndex) => rows.push(...runRow(run, chain, runIndex, props)))
    }

    if (chain.prs.length > 0 && chain.issues.length > 0) {
      rows.push(
        ui.box({ px: 12, pt: 5, pb: 6, key: "closes" }, [
          ui.text(`Closes ${chain.issues.map((issue) => `#${issue.number}`).join(", ")}`, { size: 11.5, color: "text-weaker" }),
        ]),
      )
    }

    sections.push(
      ui.col(
        {
          fill: "bg-weak",
          radius: 10,
          py: 2,
          mb: 8,
          border: tone === "danger" ? "status-danger" : "border-weak",
          borderWidth: 1,
          key: `chain-${chain.key}`,
        },
        rows,
      ),
    )
  })

  if (props.showDebug) {
    sections.push(
      ui.box(
        {
          px: 12,
          pt: 6,
          cursor: "pointer",
          help: "Click to copy diagnostics",
          border: "border-weak",
          borderWidth: 1,
          onPress: () => handlers.copyText(props.debug),
          key: "debug",
        },
        [
          ui.col({ gap: 1 }, [
            ...props.debug.split(" \u00b7 ").map((segment, i) => ui.text(segment, { size: 9.5, color: "text-weaker", mono: true, wrap: true, key: `dbg-${i}` })),
            ui.text("click to copy", { size: 9.5, color: "text-weaker", mono: true, key: "dbg-copy" }),
          ]),
        ],
      ),
    )
  }

  return ui.col({ w: "full", gap: 0 }, sections)
}
