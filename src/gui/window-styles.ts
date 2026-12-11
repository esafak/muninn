/* Muninn window styles. Leaf module: no reactive semantics, no imports. */

const STYLES = `
[data-muninn] {
  color: var(--v2-text-text-base);
  font-size: 12px;
  line-height: 1.45;
}
.mn-panel { height: 100%; min-height: 0; display: flex; flex-direction: column; }
.mn-scroll { min-height: 0; flex: 1; overflow-y: auto; padding: 10px 12px 14px; }
.mn-head { display: flex; align-items: center; gap: 6px; padding: 2px 4px 10px; color: var(--v2-text-text-muted); }
.mn-mark { color: var(--v2-icon-icon-muted); flex: none; display: inline-flex; }
.mn-mark.mn-link { cursor: pointer; }
.mn-mark.mn-link:hover { color: var(--v2-text-text-accent); }
.mn-title[data-toggle] { cursor: pointer; }
.mn-row[data-toggle] { cursor: pointer; }
.mn-repo { font-family: var(--v2-font-family-code); font-size: 11px; }
.mn-branch {
  margin-left: auto; font-size: 10.5px; font-family: var(--v2-font-family-code);
  color: var(--v2-text-text-faint); background: var(--v2-background-bg-layer-01);
  border-radius: 5px; padding: 2px 7px;
}
.mn-note { font-size: 10.5px; color: var(--v2-text-text-faint); padding: 0 4px 8px; }
.mn-note[data-warn] { color: var(--v2-state-fg-warning); }
.mn-day {
  font-size: 10px; font-weight: 600; letter-spacing: .07em; text-transform: uppercase;
  color: var(--v2-text-text-faint); padding: 10px 4px 6px;
}
.mn-chain {
  background: var(--v2-background-bg-deep);
  border-radius: 10px;
  box-shadow: inset 0 0 0 .5px var(--v2-border-border-muted);
  padding: 4px 0 2px;
  margin-bottom: 8px;
}
.mn-chain[data-tone="danger"] { box-shadow: inset 0 0 0 .5px var(--v2-state-border-danger); }
.mn-row { position: relative; display: flex; align-items: center; gap: 8px; padding: 6px 10px 6px 12px; border-radius: 7px; min-width: 0; }
.mn-row:hover { background: var(--v2-overlay-simple-overlay-hover); cursor: pointer; }
.mn-row.sub { padding-left: 26px; }
.mn-kind { flex: none; display: inline-flex; }
.mn-kind[data-state="issue-open"], .mn-kind[data-state="pr-open"] { color: var(--v2-state-fg-success); }
.mn-kind[data-state="pr-draft"] { color: var(--v2-icon-icon-faint); }
.mn-kind[data-state="pr-merged"] { color: #8250df; }
.mn-kind[data-state="issue-closed"] { color: var(--v2-text-text-accent); }
.mn-chain[data-tone="warning"] .mn-kind[data-state="pr-merged"], .mn-pop-chain[data-tone="warning"] .mn-kind[data-state="pr-merged"] { color: var(--v2-state-fg-warning); }
.mn-chain[data-tone="danger"] .mn-kind[data-state="pr-merged"], .mn-pop-chain[data-tone="danger"] .mn-kind[data-state="pr-merged"] { color: var(--v2-state-fg-danger); }
.mn-kind[data-state="pr-closed"] { color: var(--v2-state-fg-danger); }
.mn-kind[data-state="pr-conflict"] { color: var(--v2-state-fg-danger, #cf222e); }
.mn-id { font-family: var(--v2-font-family-code); font-size: 11.5px; font-weight: 600; flex: none; cursor: copy; }
.mn-id.copied { color: var(--v2-state-fg-success); }
.mn-chain[data-stale="true"] { opacity: .55; }
.mn-title { flex: 1; min-width: 0; font-size: 12px; color: var(--v2-text-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mn-pin {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 0; height: 22px; min-width: 0; margin: -4px -8px -4px 0; border: 0; border-radius: 6px; padding: 0;
  overflow: hidden; opacity: 0; pointer-events: none;
  background: transparent; color: var(--v2-text-text-faint); cursor: pointer;
}
/* Collapsed to zero width (the -8px right margin cancels its flex gap) until
 * the row is hovered or the pin itself is focused: rendered-but-invisible
 * stays keyboard-focusable, unlike display: none — and still reserves no
 * space either way. */
.mn-row:hover .mn-pin, .mn-pin:focus-visible, .mn-pin[data-pinned="true"] {
  width: 22px; margin: -4px 0; opacity: 1; pointer-events: auto;
}
.mn-pin:hover { background: var(--v2-overlay-simple-overlay-hover); color: var(--v2-text-text-base); }
.mn-pin:focus-visible { outline: 1px solid var(--v2-state-fg-warning, #9a6700); }
.mn-pin[data-pinned="true"] { color: var(--v2-text-text-accent, #0969da); }
.mn-meta { flex: none; font-size: 10.5px; color: var(--v2-text-text-faint); font-family: var(--v2-font-family-code); }
.mn-state { display: inline-flex; align-items: center; gap: 4px; flex: none; font-size: 10.5px; font-family: var(--v2-font-family-code); }
.mn-state[data-state="open"], .mn-state[data-status="succeeded"] { color: var(--v2-state-fg-success); }
.mn-state[data-state="merged"] { color: #8250df; }
.mn-state[data-state="closed"], .mn-state[data-status="running"] { color: var(--v2-text-text-accent); }
.mn-state[data-state="closed"][data-issue] { color: var(--v2-text-text-accent); }
.mn-state[data-state="draft"], .mn-state[data-status="queued"], .mn-state[data-status="cancelled"] { color: var(--v2-text-text-faint); }
.mn-state[data-state="closed"] { color: var(--v2-state-fg-danger); }
.mn-checks { overflow: hidden; max-height: 0; transition: max-height .18s ease; }
.mn-checks.show { max-height: 260px; }
.mn-check { display: flex; align-items: center; gap: 7px; padding: 3px 10px 3px 42px; font-size: 11px; font-family: var(--v2-font-family-code); color: var(--v2-text-text-muted); }
.mn-check-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mn-check [data-status="succeeded"] { color: var(--v2-state-fg-success); }
.mn-check [data-status="failed"] { color: var(--v2-state-fg-danger); }
.mn-check [data-status="running"] { color: var(--v2-text-text-accent); }
.mn-check [data-status="queued"], .mn-check [data-status="cancelled"] { color: var(--v2-text-text-faint); }
.mn-chain-foot {
  display: flex; align-items: center; gap: 8px; padding: 5px 12px 6px;
  border-top: 1px solid var(--v2-border-border-muted); margin-top: 3px;
  font-size: 10.5px; color: var(--v2-text-text-faint);
}
.mn-foot-ago { margin-left: auto; }
.mn-empty { color: var(--v2-text-text-faint); font-size: 11px; padding: 6px 4px; }
.mn-debug {
  flex: none; padding: 6px 12px 0;
  font-family: var(--v2-font-family-code); font-size: 9.5px;
  color: var(--v2-text-text-faint);
  border-top: 1px dashed var(--v2-border-border-muted);
  user-select: text; cursor: pointer;
}
.mn-debug:hover { color: var(--v2-text-text-muted); }
.mn-spin {
  width: 11px; height: 11px; border-radius: 50%; flex: none;
  border: 1.5px solid var(--v2-border-border-strong); border-top-color: var(--v2-text-text-accent);
  animation: mn-rot .9s linear infinite;
}
@keyframes mn-rot { to { transform: rotate(360deg); } }

/* Pill dropdown (custom popover content; the host owns the popover chrome). */
.mn-pop { display: flex; flex-direction: column; gap: 2px; min-width: 300px; max-width: 380px; max-height: 440px; overflow-y: auto; }
/* The host portals the pill menu to <body> with the generic popover layer
 * (z-index 50), which sits below the composer row and shell side regions
 * (z-index 70). Lift both the popper positioner and its content so a dropdown
 * opened near either sidebar is never tucked behind it. Scoped to our pill
 * popover's data-slot so other popovers keep their own stacking. */
[data-popper-positioner]:has([data-slot="session-plugin-pill-popover"]) { z-index: 100; }
[data-component="popover-content"][data-slot="session-plugin-pill-popover"] { z-index: 100; }
/* Accordion sections: one per PR group so long lists fit without cutoff.
 * First section open by default; the rest expand in place. Native details
 * keeps keyboard semantics; the caret rotates when open. */
.mn-acc { border-radius: 8px; box-shadow: inset 0 0 0 .5px var(--v2-border-border-muted); overflow: hidden; flex: none; }
.mn-acc + .mn-acc { margin-top: 4px; }
.mn-acc[data-tone="danger"] { box-shadow: inset 0 0 0 .5px var(--v2-state-border-danger); }
.mn-acc-head { display: flex; align-items: center; gap: 7px; padding: 7px 10px; cursor: pointer; list-style: none; min-width: 0; font-size: 11.5px; }
.mn-acc-head::-webkit-details-marker { display: none; }
.mn-acc-head:hover { background: var(--v2-overlay-simple-overlay-hover); }
.mn-acc-caret { flex: none; font-size: 10px; color: var(--v2-text-text-faint); transition: transform .15s ease; }
.mn-acc[open] .mn-acc-caret { transform: rotate(90deg); }
.mn-acc-dot { flex: none; font-size: 9px; line-height: 1; }
.mn-acc-dot[data-tone="success"] { color: var(--v2-state-fg-success, #1a7f37); }
.mn-acc-dot[data-tone="warning"] { color: var(--v2-state-fg-warning, #9a6700); }
.mn-acc-dot[data-tone="danger"] { color: var(--v2-state-fg-danger, #cf222e); }
.mn-acc-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: var(--v2-font-family-code); color: var(--v2-text-text-base); }
.mn-acc-pin { flex: none; font-size: 10.5px; color: var(--v2-text-text-faint); }
.mn-acc-body { padding: 2px 2px 4px; border-top: 1px solid var(--v2-border-border-muted); }
.mn-pop-chain { display: flex; flex-direction: column; gap: 1px; }
.mn-pop-chain + .mn-pop-chain { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--v2-border-border-muted); }
.mn-pop-row { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 7px; font-size: 12px; min-width: 0; }
.mn-pop-row:hover { background: var(--v2-overlay-simple-overlay-hover); cursor: pointer; }
.mn-copy-link { flex: none; border: 0; border-radius: 4px; padding: 2px 5px; background: transparent; color: var(--v2-text-text-muted); font: inherit; font-size: 10px; cursor: pointer; }
.mn-copy-link:hover { background: var(--v2-overlay-simple-overlay-hover); color: var(--v2-text-text-base); }
.mn-pop-id { font-family: var(--v2-font-family-code); font-size: 11px; color: var(--v2-text-text-muted); flex: none; }
.mn-pop-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--v2-text-text-base); }
.mn-pop-more { padding: 4px 8px; font-size: 11px; color: var(--v2-text-text-faint); cursor: pointer; border-radius: 7px; }
.mn-pop-more:hover { background: var(--v2-overlay-simple-overlay-hover); color: var(--v2-text-text-muted); }
.mn-pop-label { padding: 4px 8px 4px 0; font-size: 11px; color: var(--v2-text-text-faint); }
.mn-pop-foot {
  display: flex; flex-direction: column; align-items: stretch; gap: 7px;
  margin-top: 4px; padding: 8px 8px 4px;
  border-top: 1px solid var(--v2-border-border-muted);
  font-size: 11px; color: var(--v2-text-text-faint);
}
.mn-pop-toggle { display: flex; align-items: center; gap: 6px; cursor: pointer; min-width: 0; }
.mn-pop-toggle:has(input:disabled) { cursor: not-allowed; opacity: .55; }
.mn-pop-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mn-pop-line .mn-pop-toggle { flex: 1; }
.mn-pop-foot select {
  margin-left: auto; flex: none; width: auto; font-size: 11px; color: var(--v2-text-text-muted);
  background: var(--v2-background-bg-layer-01); border: 1px solid var(--v2-border-border-muted);
  border-radius: 5px; padding: 3px 6px;
}
.mn-kind { color: var(--v2-icon-icon-muted); flex: none; display: inline-flex; }
.mn-kind[data-state="open"], .mn-kind[data-state="succeeded"] { color: var(--v2-state-fg-success); }
.mn-kind[data-state="draft"], .mn-kind[data-state="queued"], .mn-kind[data-state="running"] { color: var(--v2-state-fg-warning); }
.mn-kind[data-state="merged"] { color: #8250df; }
.mn-kind[data-state="closed"], .mn-kind[data-state="failed"], .mn-kind[data-state="cancelled"] { color: var(--v2-state-fg-danger); }

/* Merge action: green when ready, amber while checks run, grey when blocked.
 * Both halves of each pair are owned here: the host's --v2-state-bg-success
 * can be a light green without a matching on-color, which stranded white
 * text on a light background. These stay legible in both schemes. */
.mn-merge {
  flex: none; font-size: 10.5px; font-weight: 600; line-height: 1;
  padding: 4px 9px; border-radius: 6px; cursor: pointer;
  color: #fff;
  background: #1f883d; border: none;
  outline: none; box-shadow: none;
}
.mn-merge:focus { outline: none; box-shadow: none; }
.mn-merge:focus-visible { outline: 1px solid var(--v2-state-fg-warning, #9a6700); outline-offset: 1px; box-shadow: none; }
@media (prefers-color-scheme: dark) {
  .mn-merge { background: #238636; }
}
.mn-merge:hover { filter: brightness(1.1); }
/* The hard-blocker button is a live link to the review, so the button keeps
 * its pointer cursor; only the wrapper stops the row's own click handler. */
.mn-wrap-fail { display: inline-flex; flex: none; }
.mn-merge.pending {
  background: #9a6700;
  color: #fff;
}
.mn-merge.failed {
  background: #cf222e;
  color: #fff;
}
@media (prefers-color-scheme: dark) {
  .mn-merge.failed { background: #da3633; }
}
/* Hard blocker: the disabled merge button carries the reason-specific glyph
 * (review bubble or alert); the full reason stays in its label. */
.mn-merge.icon { display: inline-flex; align-items: center; justify-content: center; padding: 4px 6px; }
.mn-merge.armed {
  background: none; color: var(--v2-state-fg-warning, #9a6700);
  box-shadow: inset 0 0 0 .5px var(--v2-state-border-warning, #9a6700);
  display: inline-flex; align-items: center; gap: 5px;
}
.mn-merge.armed:hover { background: var(--v2-overlay-simple-overlay-hover); filter: none; }
.mn-merge.armed.ready { color: var(--v2-state-fg-success, #1a7f37); box-shadow: inset 0 0 0 .5px var(--v2-state-fg-success, #1a7f37); }
.mn-merge.armed.failed { color: #cf222e; box-shadow: inset 0 0 0 .5px #cf222e; }
@media (prefers-color-scheme: dark) {
  .mn-merge.armed.failed { color: #f47067; box-shadow: inset 0 0 0 .5px #f47067; }
}
.mn-merge.armed.ready .mn-spin { color: var(--v2-state-fg-success, #1a7f37); box-shadow: inset 0 0 0 .5px var(--v2-state-fg-success, #1a7f37); background: none; }
.mn-merge.armed.failed .mn-spin { color: #cf222e; box-shadow: inset 0 0 0 .5px #cf222e; background: none; }
.mn-merge.armed .mn-spin {
  background: none; color: var(--v2-state-fg-warning, #9a6700);
  box-shadow: inset 0 0 0 .5px var(--v2-state-border-warning, #9a6700);
  width: 9px; height: 9px; border: 1px solid transparent;
  border-top-color: currentColor; border-left-color: currentColor;
  animation-duration: 1.1s;
}

/* Merge-status glyph: GitHub's circle-dot, colored by merge state. Unknown
 * (no mergeability yet) is in-flight amber — never the muted default, which
 * renders as black and matches no status color. Conflict is danger. */
.mn-merge-state { color: var(--v2-icon-icon-muted); flex: none; display: inline-flex; }
.mn-merge-state[data-state="ready"] { color: var(--v2-state-fg-success, #1a7f37); }
.mn-merge-state[data-state="pending"] { color: var(--v2-state-fg-warning, #9a6700); }
.mn-merge-state[data-state="blocked"] { color: var(--v2-state-fg-danger, #cf222e); }
.mn-merge-state[data-state="unknown"] { color: var(--v2-state-fg-warning, #9a6700); }
.mn-merge-state[data-state="conflict"] { color: var(--v2-state-fg-danger, #cf222e); }
.mn-merge-state[data-state="merged"] { color: #8250df; }
/* GitHub's merged purple needs its dark-mode pair. Placed after every merged
 * light declaration so it wins those ties; the armed rule below stays last so
 * the watching-pulse keeps precedence, and warning/danger chain tones win by
 * higher specificity anywhere. */
@media (prefers-color-scheme: dark) {
  .mn-kind[data-state="pr-merged"], .mn-kind[data-state="merged"], .mn-merge-state[data-state="merged"], .mn-state[data-state="merged"] { color: #a371f7; }
}
/* Armed: Muninn is watching — keep the pulse but let the per-PR state color
 * show through, so a blocked armed PR stays red and a ready one stays green. */
.mn-merge-state[data-armed] { animation: mn-pulse 1.6s ease-in-out infinite; }
@keyframes mn-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .3; } }

/* Merged action pills: hover swaps the green branch for an active pin whose
 * click unpins/dismisses via the contribution's host-routed \`run\` (no popover,
 * no capture interception). The \`.mn-merged-unpin\` marker is applied by JS
 * only to verified owned capsules (exact label + title match, fail closed),
 * never by accessible-text substring — an open PR titled \`· merged\` restyles
 * nothing. The icon box is fixed at 14px in both states so the swap never
 * resizes the capsule; the label is identical either way, so pill width holds. */
button[data-slot="session-plugin-pill"].mn-merged-unpin > svg[data-slot="icon-svg"] {
  width: 14px; height: 14px; flex: none;
}
@media (hover: hover) {
  button[data-slot="session-plugin-pill"].mn-merged-unpin:hover > svg[data-slot="icon-svg"] {
    display: none;
  }
  button[data-slot="session-plugin-pill"].mn-merged-unpin:hover::before {
    content: "";
    width: 14px; height: 14px; flex: none;
    background-color: var(--v2-text-text-accent, #0969da);
    -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m11.294.984 3.722 3.722a1.75 1.75 0 0 1-.504 2.826l-1.327.613a3.089 3.089 0 0 0-1.707 2.084l-.584 2.454c-.317 1.332-1.972 1.8-2.94.832L5.75 11.311 1.78 15.28a.749.749 0 1 1-1.06-1.06l3.969-3.97-2.204-2.204c-.968-.968-.5-2.623.832-2.94l2.454-.584a3.08 3.08 0 0 0 2.084-1.707l.613-1.327a1.75 1.75 0 0 1 2.826-.504Z'/%3E%3C/svg%3E");
    mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m11.294.984 3.722 3.722a1.75 1.75 0 0 1-.504 2.826l-1.327.613a3.089 3.089 0 0 0-1.707 2.084l-.584 2.454c-.317 1.332-1.972 1.8-2.94.832L5.75 11.311 1.78 15.28a.749.749 0 1 1-1.06-1.06l3.969-3.97-2.204-2.204c-.968-.968-.5-2.623.832-2.94l2.454-.584a3.08 3.08 0 0 0 2.084-1.707l.613-1.327a1.75 1.75 0 0 1 2.826-.504Z'/%3E%3C/svg%3E");
    -webkit-mask-size: contain; mask-size: contain;
    -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;
    -webkit-mask-position: center; mask-position: center;
  }
}
/* Keyboard focus shows the same pin so the unpin target stays discoverable. */
button[data-slot="session-plugin-pill"].mn-merged-unpin:focus-visible > svg[data-slot="icon-svg"] {
  display: none;
}
button[data-slot="session-plugin-pill"].mn-merged-unpin:focus-visible::before {
  content: "";
  width: 14px; height: 14px; flex: none;
  background-color: var(--v2-text-text-accent, #0969da);
  -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m11.294.984 3.722 3.722a1.75 1.75 0 0 1-.504 2.826l-1.327.613a3.089 3.089 0 0 0-1.707 2.084l-.584 2.454c-.317 1.332-1.972 1.8-2.94.832L5.75 11.311 1.78 15.28a.749.749 0 1 1-1.06-1.06l3.969-3.97-2.204-2.204c-.968-.968-.5-2.623.832-2.94l2.454-.584a3.08 3.08 0 0 0 2.084-1.707l.613-1.327a1.75 1.75 0 0 1 2.826-.504Z'/%3E%3C/svg%3E");
  mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m11.294.984 3.722 3.722a1.75 1.75 0 0 1-.504 2.826l-1.327.613a3.089 3.089 0 0 0-1.707 2.084l-.584 2.454c-.317 1.332-1.972 1.8-2.94.832L5.75 11.311 1.78 15.28a.749.749 0 1 1-1.06-1.06l3.969-3.97-2.204-2.204c-.968-.968-.5-2.623.832-2.94l2.454-.584a3.08 3.08 0 0 0 2.084-1.707l.613-1.327a1.75 1.75 0 0 1 2.826-.504Z'/%3E%3C/svg%3E");
  -webkit-mask-size: contain; mask-size: contain;
  -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;
  -webkit-mask-position: center; mask-position: center;
}
`

let injected = false
export const injectStyles = (): void => {
  if (injected || typeof document === "undefined") return
  const style = document.createElement("style")
  style.textContent = STYLES
  style.dataset.muninn = ""
  document.head.append(style)
  injected = true
}
