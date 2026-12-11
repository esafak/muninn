/**
 * Heuristic implementation: today's tier rules, extracted verbatim.
 * Default and current behavior. Pure and GUI-safe: no Node, no network.
 *
 * Strict mode == `deliberateRefs` exactly (LISTING_THRESHOLD 3, run-limit 6).
 * Permissive mode (DecisionModel on) relaxes the per-kind listing guard to 10
 * so the model — which sees `bucket + command` — judges borderline 3–9
 * enumerations semantically instead of dropping them by count. The huge-run
 * guard stays: paying hydrate+LLM for 50 `gh run list` rows is never worth it.
 */

import { deliberateRefs, scanCommandDetailed, scanDetailed } from "../extract"
import type { Buckets, TieredRef } from "../extract"
import { refKey } from "../model"
import type { Lexicon } from "../providers/lexicon"
import type { RepoRef } from "../model"
import { PERMISSIVE_LISTING_THRESHOLD } from "./constants"
import type { CandidateSnippet } from "./types"

export const heuristicExtract = (
  buckets: Buckets,
  repo: RepoRef | undefined,
  lexicons: readonly Lexicon[] = [],
  mode: "strict" | "permissive" = "strict",
): { refs: TieredRef[]; snippets: Map<string, CandidateSnippet> } => {
  // Strict is deliberateRefs exactly; permissive only relaxes the per-kind
  // listing guard so the model judges borderline enumerations semantically
  // instead of dropping them by count. The huge-run guard stays in both:
  // paying hydrate+LLM for 50 `gh run list` rows is never worth it.
  const refs = mode === "strict"
    ? deliberateRefs(buckets, repo, lexicons)
    : deliberateRefs(buckets, repo, lexicons, { listingThreshold: PERMISSIVE_LISTING_THRESHOLD })
  return { refs, snippets: snippetMap(buckets, refs, repo, lexicons) }
}

/** First bucket string (plus invoking command for outputs) that yields each ref.
 * Scan order prefers the richest judge evidence, not tier rank: user words,
 * then agent prose, then tool output prose (with its invoking command), and
 * bare command invocations last — so `gh pr view 3670` never shadows the
 * output prose it produced. CLI-only refs still get their command as text. */
const snippetMap = (
  buckets: Buckets,
  refs: readonly TieredRef[],
  repo: RepoRef | undefined,
  lexicons: readonly Lexicon[] = [],
): Map<string, CandidateSnippet> => {
  const wanted = new Set(refs.map((ref) => refKey(ref)))
  const out = new Map<string, CandidateSnippet>()
  const consider = (text: string, command?: string, isCommand = false) => {
    if (out.size >= wanted.size) return
    const scanned = isCommand ? scanCommandDetailed(text, repo, lexicons) : scanDetailed(text, repo, lexicons)
    for (const ref of scanned) {
      const { origin: _origin, ...rest } = ref
      void rest
      const key = refKey(ref)
      if (wanted.has(key) && !out.has(key)) out.set(key, { text, ...(command ? { command } : {}) })
    }
  }
  for (const text of buckets.user) consider(text)
  for (const text of buckets.prose) consider(text)
  for (const output of buckets.outputs) for (const text of output.texts) consider(text, output.command)
  for (const text of buckets.commands) consider(text, undefined, true)
  return out
}
