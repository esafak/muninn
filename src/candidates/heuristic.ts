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

import { collectScan, deliberateRefs, finishScan, LISTING_THRESHOLD, listedRunKeys, mergeDetailed, scanCommandDetailed, scanCommandRefs, scanDetailed, splitTopLevel, stripCodeChunked } from "../extract"
import type { Buckets, ScanCollected, TieredRef } from "../extract"
import { refKey } from "../model"
import type { Lexicon } from "../providers/lexicon"
import type { RepoRef } from "../model"
import { PERMISSIVE_LISTING_THRESHOLD } from "./constants"
import type { CandidateSnippet } from "./types"

const CHUNK_CHARS = 1_024

/**
 * Line-aligned pieces of at most CHUNK_CHARS for one text. Refs are
 * within-line by construction (kind word + number share a line), so
 * line-boundary splits preserve matches; a single over-long line is
 * hard-split as a last resort (a ref spanning the cut is lost — bounded
 * damage versus an unbounded synchronous scan).
 */
const splitPieces = (text: string): string[] => {
  if (text.length <= CHUNK_CHARS) return [text]
  const pieces: string[] = []
  let current = ""
  const flush = (): void => {
    if (current) pieces.push(current)
    current = ""
  }
  for (const line of text.split("\n")) {
    if (line.length > CHUNK_CHARS) {
      flush()
      for (let at = 0; at < line.length; at += CHUNK_CHARS) pieces.push(line.slice(at, at + CHUNK_CHARS))
      continue
    }
    if (current && current.length + line.length + 1 > CHUNK_CHARS) flush()
    current += (current ? "\n" : "") + line
  }
  flush()
  return pieces
}

type DetailedRef = ReturnType<typeof scanDetailed>[number]

/**
 * Chunked twin of `heuristicExtract` for hosts with a CPU slice: identical
 * refs (same scan order, tier dedupe, and listing guards), but awaits
 * `yieldNow` between pieces so no synchronous stretch runs long. Fences are
 * stripped once over the whole text first (chunk-safe), pieces are collected
 * unmerged, and `finishScan` applies the same cross-piece suppression/dedupe
 * as a whole-text scan — refs repeated across pieces merge exactly as sync
 * merges them. Snippets keep the raw text up to one chunk (sync parity);
 * oversized texts keep the stripped containing piece as evidence.
 */
export const heuristicExtractAsync = async (
  buckets: Buckets,
  repo: RepoRef | undefined,
  lexicons: readonly Lexicon[] = [],
  mode: "strict" | "permissive" = "strict",
  yieldNow: () => Promise<unknown> = async () => {},
  onProgress?: (scannedChars: number) => void,
): Promise<{ refs: TieredRef[]; snippets: Map<string, CandidateSnippet> }> => {
  const listingThreshold = mode === "strict" ? LISTING_THRESHOLD : PERMISSIVE_LISTING_THRESHOLD
  const tierRank: Record<TieredRef["tier"], number> = { user: 0, command: 1, prose: 2, output: 3 }
  const byKey = new Map<string, TieredRef>()
  const put = (ref: DetailedRef, tier: TieredRef["tier"]): void => {
    const key = refKey(ref)
    const existing = byKey.get(key)
    if (!existing || tierRank[tier] < tierRank[existing.tier]) {
      const { origin: _origin, ...rest } = ref
      byKey.set(key, { ...rest, tier })
    }
  }

  let scannedChars = 0
  let totalScanned = 0
  const maybeYield = async (chars: number): Promise<void> => {
    scannedChars += chars
    totalScanned += chars
    onProgress?.(totalScanned)
    if (scannedChars >= CHUNK_CHARS) {
      scannedChars = 0
      await yieldNow()
    }
  }
  const scanText = async (text: string, isCommand: boolean): Promise<DetailedRef[]> => {
    if (isCommand) {
      if (text.length <= CHUNK_CHARS) return scanCommandDetailed(text, repo, lexicons)
      // Oversized commands: CLI addressing scans per top-level clause
      // (quote-aware splits keep quoted bodies intact); a clause longer
      // than one chunk scans only its first piece — refs deeper in a huge
      // quoted body are lost (bounded damage) rather than misread. The
      // scanDetailed portion below scans globally stripped pieces instead
      // and finishes globally, so explicit-number suppression spans the
      // whole command exactly as a whole-text scan applies it.
      // scanCommandRefs results merge after, mirroring
      // scanCommandDetailed's own ordering.
      const collected: ScanCollected[] = []
      const commandRefs: DetailedRef[] = []
      for (const clause of splitTopLevel(text)) {
        const piece = clause.text.length <= CHUNK_CHARS ? clause.text : clause.text.slice(0, CHUNK_CHARS)
        commandRefs.push(...scanCommandRefs(piece, repo, lexicons))
        await maybeYield(clause.text.length)
      }
      // scanDetailed portion strips fences over the WHOLE command first
      // (as sync does), so a fence spanning clauses cannot leak its content.
      // Pieces are line-aligned splitPieces (never truncated), not
      // splitTopLevel clauses: an unbalanced quote (heredoc apostrophe)
      // would merge every following line into one clause and the 1KB
      // truncation would lose sync's refs past it. collectScan needs no
      // clause boundaries.
      for (const piece of splitPieces(stripCodeChunked(text))) {
        collected.push(collectScan(piece, repo, lexicons))
        await maybeYield(piece.length)
      }
      const merged = new Map<string, DetailedRef>()
      for (const ref of finishScan(collected)) mergeDetailed(merged, ref)
      for (const ref of commandRefs) mergeDetailed(merged, ref)
      return [...merged.values()]
    }
    const source = stripCodeChunked(text)
    const collected: ScanCollected[] = []
    for (const piece of splitPieces(source)) {
      collected.push(collectScan(piece, repo, lexicons))
      await maybeYield(piece.length)
    }
    return finishScan(collected)
  }
  const addBlock = async (text: string, tier: TieredRef["tier"], isCommand = false): Promise<void> => {
    const detailed = await scanText(text, isCommand)
    const listed = listedRunKeys(detailed)
    for (const ref of detailed) if (!listed.has(refKey(ref))) put(ref, tier)
  }

  for (const text of buckets.user) await addBlock(text, "user")
  for (const text of buckets.commands) await addBlock(text, "command", true)
  for (const text of buckets.prose) await addBlock(text, "prose")
  for (const output of buckets.outputs)
    for (const text of output.texts) {
      const detailed = await scanText(text, false)
      const listed = listedRunKeys(detailed)
      const refs = detailed.filter((ref) => !listed.has(refKey(ref)))
      const perKind = new Map<string, number>()
      for (const ref of refs) {
        const group = ref.kind ?? "bare"
        perKind.set(group, (perKind.get(group) ?? 0) + 1)
      }
      for (const ref of refs) {
        const group = ref.kind ?? "bare"
        if ((perKind.get(group) ?? 0) < listingThreshold) put(ref, "output")
      }
    }
  const refs = [...byKey.values()]

  const wanted = new Set(refs.map((ref) => refKey(ref)))
  const snippets = new Map<string, CandidateSnippet>()
  const consider = async (text: string, command?: string, isCommand = false): Promise<void> => {
    if (snippets.size >= wanted.size) return
    // Bounded parity with sync snippetMap: inputs up to one chunk scan raw
    // once and keep the raw text as evidence (code spans included, exactly
    // as sync stores them). Oversized inputs scan stripped pieces and keep
    // the containing piece, so a huge snippet never reaches the judge
    // payload — for commands too (piece-wise command scans may split a
    // clause across the cut; bounded damage versus an unbounded snippet).
    if (text.length <= CHUNK_CHARS) {
      const scanned = isCommand ? scanCommandDetailed(text, repo, lexicons) : scanDetailed(text, repo, lexicons)
      for (const ref of scanned) {
        const key = refKey(ref)
        if (wanted.has(key) && !snippets.has(key)) snippets.set(key, { text, ...(command ? { command } : {}) })
      }
      await maybeYield(text.length)
      return
    }
    for (const piece of splitPieces(stripCodeChunked(text))) {
      if (snippets.size >= wanted.size) return
      const scanned = isCommand ? scanCommandDetailed(piece, repo, lexicons) : scanDetailed(piece, repo, lexicons)
      for (const ref of scanned) {
        const key = refKey(ref)
        if (wanted.has(key) && !snippets.has(key)) snippets.set(key, { text: piece, ...(command ? { command } : {}) })
      }
      await maybeYield(piece.length)
    }
  }
  for (const text of buckets.user) await consider(text)
  for (const text of buckets.prose) await consider(text)
  for (const output of buckets.outputs) for (const text of output.texts) await consider(text, output.command)
  for (const text of buckets.commands) await consider(text, undefined, true)
  return { refs, snippets }
}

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
