/**
 * Rule-11 module: every question, threshold, weight, and timeout the judge
 * policy uses lives here. Tune thresholds on labeled traffic; re-fit after
 * any model change. Provider/model IDs live in the provider-layer registry
 * (`src/providers/decision-catalog.ts`) — never here.
 */

/**
 * Window a snippet around the ref's own occurrence instead of cutting at a
 * fixed head slice: a long prose block once hid its only `#3` at char 1560
 * of 1565 from the judge. Explicit shapes (`#N`, a path segment like
 * `pull/4821`) win over a bare number; an absent number falls back to the
 * head slice.
 */
export const snippetWindow = (snippet: string, number: number, max = 800): string => {
  if (snippet.length <= max) return snippet
  // Hash first, then a path segment (`pull/4821` — a leading letter keeps
  // dates like `2024/3` from masquerading as the ref), then a bare number.
  const patterns = [new RegExp(`#${number}\\b`), new RegExp(`[A-Za-z][\\w-]*/${number}\\b`), new RegExp(`\\b${number}\\b`)]
  const index = patterns.map((pattern) => snippet.search(pattern)).find((found) => found >= 0) ?? -1
  if (index < 0) return snippet.slice(0, max)
  const start = Math.min(Math.max(0, index - Math.floor(max / 2)), snippet.length - max)
  return snippet.slice(start, start + max)
}

/** Noul instruction builder: one atomic judgment per candidate. */
export const trackInstruction = (input: {
  number: number
  kind?: string
  tier: string
  snippet: string
  command?: string
  title?: string
  state?: string
}): string => {
  const kind = input.kind ?? "reference"
  const where = input.command ? ` from \`${input.command}\`` : ""
  const hydrated = input.title ?? input.state ? ` Known details: ${[input.title, input.state].filter(Boolean).join(" · ")}.` : ""
  return (
    `Does this excerpt show the session working on ${kind} #${input.number}${where}, ` +
    `rather than merely listing or encountering it in passing? ` +
    `Excerpt (${input.tier}): """${snippetWindow(input.snippet, input.number)}""".${hydrated} ` +
    `Answer yes only when the excerpt singles this ${kind} out as work to track.`
  )
}

/** P(yes) gate: keep at or above this. No human-review band in this UI —
 * the fallback is heuristic keep-all in code, never a review queue. */
export const KEEP_THRESHOLD = 0.7

export const DECISION_TIMEOUT_MS = 60_000

/** Heuristic listing guard. Permissive mode (model on) only keeps the huge-run guard. */
export const PERMISSIVE_LISTING_THRESHOLD = 10
