import { describe, expect, test } from "bun:test"
import { deliberateRefs, messageBuckets, type Buckets } from "../extract"
import { githubLexicon } from "../providers/github/lexicon"
import type { RepoRef } from "../model"
import { heuristicExtract, heuristicExtractAsync } from "./heuristic"
import { CACHE_MAX_ENTRIES, candidateCacheKey, createCandidateCache } from "./cache"
import { jevCodec } from "./codecs/jev"

const repo: RepoRef = { host: "github.com", owner: "sst", repo: "opencode" }

const assistant = (content: unknown[]) => ({ type: "assistant", id: "m2", content, time: { created: 0 } })
const toolPart = (input: unknown, output: string) => ({
  type: "tool",
  id: "t1",
  name: "bash",
  state: { status: "completed", input, content: [{ type: "text", text: output }] },
})

describe("heuristic strict matches deliberateRefs", () => {
  test("focused output kept, listing dropped", () => {
    const buckets = messageBuckets([assistant([toolPart({ command: "gh pr view 3670" }, "PR 3670 is open")])])
    const strict = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const expected = deliberateRefs(buckets, repo, [githubLexicon])
    expect(strict.refs).toEqual(expected)
    expect(strict.snippets.size).toBe(1)
  })

  test("CLI-only command refs recruit at command tier in strict and permissive, with snippets", () => {
    const buckets = messageBuckets([assistant([toolPart({ command: "gh pr view 3670" }, "all green")])])
    for (const mode of ["strict", "permissive"] as const) {
      const { refs, snippets } = heuristicExtract(buckets, repo, [githubLexicon], mode)
      expect(refs, mode).toEqual([{ kind: "pr", number: 3670, repo, tier: "command" }])
      expect(snippets.get("github.com/sst/opencode#pr3670"), mode).toEqual({ text: "gh pr view 3670" })
    }
  })

  test("a command invocation never shadows output prose for the snippet", () => {
    const buckets = messageBuckets([assistant([toolPart({ command: "gh pr view 3670" }, "PR 3670 is open")])])
    const { snippets } = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    expect(snippets.get("github.com/sst/opencode#pr3670")).toEqual({
      text: "PR 3670 is open",
      command: "gh pr view 3670",
    })
  })

  test("snippet keeps the output's own command, not a neighbor's", () => {
    const buckets = messageBuckets([
      assistant([toolPart({ command: "gh pr list" }, "PR 100 x"), toolPart({ command: "gh pr view 3670" }, "PR 3670 is open")]),
    ])
    const strict = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    expect(strict.snippets.get("github.com/sst/opencode#pr3670")).toEqual({
      text: "PR 3670 is open",
      command: "gh pr view 3670",
    })
  })

  test("permissive keeps 3-kind listing for the model", () => {
    const buckets = messageBuckets([assistant([toolPart({ command: "gh pr list" }, "PR 100 x\nPR 200 y\nPR 300 z")])])
    const strict = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const permissive = heuristicExtract(buckets, repo, [githubLexicon], "permissive")
    expect(strict.refs).toEqual([])
    expect(permissive.refs.map((r) => r.number).sort((a, b) => a - b)).toEqual([100, 200, 300])
  })

  test("both drop huge run listings", () => {
    const listing = Array.from({ length: 8 }, (_, i) => `https://github.com/sst/opencode/actions/runs/${900 + i}`).join("\n")
    const buckets = { user: [listing], commands: [], prose: [], outputs: [] }
    expect(heuristicExtract(buckets, repo, [githubLexicon], "strict").refs).toEqual([])
    expect(heuristicExtract(buckets, repo, [githubLexicon], "permissive").refs).toEqual([])
  })
})

describe("heuristicExtractAsync matches heuristicExtract", () => {
  const messages = [
    // First evidence for the unique PR 4243, with an inline-code span the
    // sync snippet keeps raw only the async small-text path also keeps.
    { type: "user", text: "see `gh pr view 999` in code, but PR 4243 is real" },
    { type: "user", text: "look at PR 3670 and issue 12" },
    assistant([
      toolPart({ command: "gh pr view 3670" }, "PR 3670 is open\nsee https://github.com/sst/opencode/actions/runs/4242"),
      toolPart({ command: "gh pr list" }, "PR 100 x\nPR 200 y\nPR 300 z"),
      toolPart({ command: "gh run view 4242" }, "run 4242 failed"),
    ]),
    assistant([{ type: "text", text: "also #99 in prose, and PR 3670 again" }]),
  ]
  const buckets = messageBuckets(messages)

  for (const mode of ["strict", "permissive"] as const) {
    test(`identical refs and snippets (${mode})`, async () => {
      const expected = heuristicExtract(buckets, repo, [githubLexicon], mode)
      const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], mode)
      expect(actual.refs).toEqual(expected.refs)
      expect(Object.fromEntries(actual.snippets)).toEqual(Object.fromEntries(expected.snippets))
      expect(actual.snippets.get("github.com/sst/opencode#pr4243")?.text).toContain("`gh pr view 999`")
    })
  }

  test("oversized command snippet stays bounded to one piece", async () => {
    const filler = Array.from({ length: 900 }, (_, i) => `filler command line ${i}`).join("\n")
    const buckets: Buckets = { user: [], commands: [`${filler}\ngh pr view 4244`], prose: [], outputs: [] }
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(actual.refs).toContainEqual(expect.objectContaining({ number: 4244 }))
    const snippet = actual.snippets.get("github.com/sst/opencode#pr4244")
    expect(snippet?.text.length).toBeLessThanOrEqual(17_000)
    expect(snippet?.text).toContain("gh pr view 4244")
  })

  test("oversized quoted command body does not leak refs from inside quotes", async () => {
    const filler = "x".repeat(900)
    const buckets: Buckets = {
      user: [],
      commands: [`gh pr view 123 --body "${filler} gh pr view 456 ${filler}"`],
      prose: [],
      outputs: [],
    }
    const sync = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(sync.refs.map((r) => r.number)).toEqual([123])
    expect(actual.refs.map((r) => r.number)).toEqual([123])
  })

  test("oversized command: explicit suppression spans clauses", async () => {
    const filler = "x".repeat(950)
    const buckets: Buckets = {
      user: [],
      commands: [`gh pr view https://github.com/other/repo/pull/55 --body "${filler}" && echo Issue #55`],
      prose: [],
      outputs: [],
    }
    const sync = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(actual.refs).toEqual(sync.refs)
    expect(sync.refs).toEqual([
      { kind: "pr", number: 55, repo: { host: "github.com", owner: "other", repo: "repo" }, tier: "command" },
    ])
  })

  test("oversized command: multi-line fence spanning clauses does not leak", async () => {
    const filler = Array.from({ length: 40 }, (_, i) => `filler line ${i} with some text`).join("\n")
    const buckets: Buckets = {
      user: [],
      commands: [`echo start && cat <<'EOF'\n\`\`\`\nPR 999999 inside the fence\n${filler}\n\`\`\`\nPR 4244 after the fence\nEOF`],
      prose: [],
      outputs: [],
    }
    const sync = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(actual.refs).toEqual(sync.refs)
    expect(sync.refs.map((r) => r.number)).toContain(4244)
    expect(sync.refs.some((r) => r.number === 999999)).toBe(false)
  })

  test("oversized command: unbalanced quote merging clauses keeps refs past 1KB", async () => {
    const filler = Array.from({ length: 40 }, (_, i) => `filler line ${i} with some text`).join("\n")
    const buckets: Buckets = {
      user: [],
      commands: [`cat <<'EOF'\nDon't panic, this heredoc never balances\n${filler}\nPR 4244 is open\nEOF`],
      prose: [],
      outputs: [],
    }
    const sync = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(actual.refs).toEqual(sync.refs)
    expect(sync.refs.map((r) => r.number)).toContain(4244)
  })

  test("token joined across a matched fence matches sync", async () => {
    const buckets: Buckets = {
      user: ["PR ```\ncode\n```4244 is real"],
      commands: [],
      prose: [],
      outputs: [],
    }
    const sync = heuristicExtract(buckets, repo, [githubLexicon], "strict")
    const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(sync.refs.map((r) => r.number)).toEqual([4244])
    expect(actual.refs).toEqual(sync.refs)
  })

  test("empty buckets stay empty", async () => {
    const actual = await heuristicExtractAsync({ user: [], commands: [], prose: [], outputs: [] }, repo, [githubLexicon])
    expect(actual.refs).toEqual([])
    expect(actual.snippets.size).toBe(0)
  })

  test("huge texts: refs identical to sync, listing guard spans pieces", async () => {
    const filler = Array.from({ length: 400 }, (_, i) => `filler line ${i} with some text to bulk the scan`).join("\n")
    const runUrl = "https://github.com/sst/opencode/actions/runs/4242"
    const fenced = `\`\`\`\nPR 999999 inside a fence that spans pieces\n${filler}\n\`\`\``
    const hugeUser = `#55 bare mention, suppressed by the explicit URL later\n${filler}\nPR 3670 is open and https://github.com/sst/opencode/pull/888 early\n${filler}\nsee issue 55 and ${runUrl}\n${filler}\n${runUrl} again\n${fenced}\n${filler}\nlate issue https://github.com/sst/opencode/issues/777\n${filler}`
    const hugeListing = `${filler}\nPR 100 x\n${filler}\nPR 200 y\n${filler}\nPR 300 z\n${filler}`
    const buckets = messageBuckets([
      { type: "user", text: hugeUser },
      assistant([toolPart({ command: "gh pr list" }, hugeListing)]),
    ])
    for (const mode of ["strict", "permissive"] as const) {
      const expected = heuristicExtract(buckets, repo, [githubLexicon], mode)
      let yields = 0
      const actual = await heuristicExtractAsync(buckets, repo, [githubLexicon], mode, async () => {
        yields++
      })
      expect(yields, mode).toBeGreaterThan(0)
      expect(actual.refs, mode).toEqual(expected.refs)
      // Snippet for a ref inside a huge text is the containing piece; it
      // must still evidence the ref.
      const snippet = actual.snippets.get("github.com/sst/opencode#pr3670")
      expect(snippet?.text).toContain("PR 3670")
    }
    // Strict mode drops the spread-out listing (guard accumulates per
    // original text); permissive keeps it. Both already asserted via
    // equality with sync above. The fenced PR never becomes a candidate,
    // the bare #55 is suppressed by the explicit issue URL, and the
    // repeated run URL dedupes across pieces.
    const strict = await heuristicExtractAsync(buckets, repo, [githubLexicon], "strict")
    expect(strict.refs.map((r) => r.number).sort((a, b) => a - b)).toEqual([55, 777, 888, 3670, 4242])
    expect(strict.refs.some((r) => r.number === 999999)).toBe(false)
  })
})

describe("candidate cache key", () => {
  test("tier promotion misses, identical hits", () => {
    const base = { ref: { number: 4821, kind: "pr" as const, repo, tier: "output" as const }, snippet: "PR 4821", command: "gh pr list" }
    const scope = "openrouter:https://openrouter.ai/api/v1/systemone:typesafe/jev-1.13-20260917"
    const same = candidateCacheKey(base, scope)
    const promoted = candidateCacheKey({ ...base, ref: { ...base.ref, tier: "user" as const } }, scope)
    expect(candidateCacheKey(base, scope)).toBe(same)
    expect(promoted).not.toBe(same)
  })

  test("hydrated titles and states are evidence: changing them misses", () => {
    const base = { ref: { number: 4821, kind: "pr" as const, repo, tier: "output" as const }, snippet: "PR 4821" }
    const scope = "openrouter:https://openrouter.ai/api/v1/systemone:typesafe/jev-1.13-20260917"
    const open = candidateCacheKey({ ...base, title: "Fix scroll", state: "open" }, scope)
    const closed = candidateCacheKey({ ...base, title: "Fix scroll", state: "closed" }, scope)
    expect(open).not.toBe(closed)
    expect(candidateCacheKey(base, scope)).not.toBe(open)
  })

  test("judge identity scopes the key: same evidence, different backend, miss", () => {
    const base = { ref: { number: 4821, kind: "pr" as const, repo, tier: "output" as const }, snippet: "PR 4821" }
    expect(candidateCacheKey(base, "openrouter:e1:build-1")).not.toBe(candidateCacheKey(base, "openai:e2:build-1"))
    expect(candidateCacheKey(base, "openrouter:e1:build-1")).not.toBe(candidateCacheKey(base, "openrouter:e1:build-2"))
  })

  test("bounded: oldest entries evict past the cap", () => {
    const cache = createCandidateCache(2)
    cache.set("a", { keep: true })
    cache.set("b", { keep: true })
    cache.set("c", { keep: true })
    expect(cache.size()).toBe(2)
    expect(cache.get("a")).toBeUndefined()
    expect(cache.get("c")).toEqual({ keep: true })
    expect(CACHE_MAX_ENTRIES).toBeGreaterThan(100)
  })
})

describe("decision codecs", () => {
  const input = { ref: { number: 4821, kind: "pr" as const, repo, tier: "user" as const }, snippet: "merge PR 4821", command: "gh pr view 4821" }

  test("jev build/parse round-trips raw probabilities", () => {
    const built = jevCodec.build([input])
    expect(built.questionKeys).toHaveLength(1)
    const key = built.questionKeys[0]!
    const answers = jevCodec.parse({ answers: { [key]: { type: "noul", noul: 0.9 } } }, [key])
    expect(answers).toEqual([{ key, probability: 0.9 }])
  })

  test("jev omits unanswered questions instead of defaulting them", () => {
    const built = jevCodec.build([input])
    const key = built.questionKeys[0]!
    expect(jevCodec.parse({ answers: {} }, [key])).toEqual([])
    expect(() => jevCodec.parse({ nope: true }, [key])).toThrow()
  })

  test("jev rejects out-of-range probabilities", () => {
    const built = jevCodec.build([input])
    const key = built.questionKeys[0]!
    expect(() => jevCodec.parse({ answers: { [key]: { type: "noul", noul: 1.5 } } }, [key])).toThrow()
    expect(() => jevCodec.parse({ answers: { [key]: { type: "noul", noul: -0.1 } } }, [key])).toThrow()
  })

  test("jev windows long snippets around the ref occurrence", () => {
    const long = { ...input, snippet: `${"word ".repeat(400)}merge PR 4821 tail-marker` }
    const built = jevCodec.build([long])
    const payload = built.payload as { state: { candidates: { snippet: string }[] }; questions: Record<string, { instructions: string }> }
    expect(payload.state.candidates[0]!.snippet).toContain("PR 4821 tail-marker")
    expect(Object.values(payload.questions)[0]!.instructions).toContain("PR 4821 tail-marker")
  })

  test("jev accepts the Gemini-native shape (noul plus confidence)", () => {
    const built = jevCodec.build([input])
    const key = built.questionKeys[0]!
    // Direct-shape reference only: the server path uses the array mapper in
    // server-judge.ts. Confidence rides along and is ignored here.
    expect(jevCodec.parse({ answers: { [key]: { type: "noul", noul: 0.9, confidence: 0.9 } } }, [key])).toEqual([
      { key, probability: 0.9 },
    ])
  })
})

describe("canonical builds", () => {
  test("verdict cache separates floating ID from canonical build", async () => {
    const cache = await import("./cache")
    const ref = { ref: { number: 4821, kind: "pr" as const, repo: { host: "github.com", owner: "sst", repo: "opencode" }, tier: "user" as const }, snippet: "merge PR 4821", command: "gh pr view 4821" }
    const aliasKey = cache.candidateCacheKey(ref, "openrouter:https://openrouter.ai/api/v1/systemone:openai/gpt-6-luna-decisions")
    const buildKey = cache.candidateCacheKey(ref, "openrouter:https://openrouter.ai/api/v1/systemone:openai/gpt-6-luna-decisions-20261006")
    expect(aliasKey).not.toBe(buildKey)
  })
})

describe("typed bare-ref filtering", () => {
  test("issue-keeps plus PR-drops keeps only the issue", async () => {
    const { bareSurvives, bareKindKept } = await import("./filtering")
    const base = "github.com/sst/opencode"
    const judged = new Map([
      [`${base}#issue42`, true],
      [`${base}#pr42`, false],
    ])
    expect(bareSurvives(judged, base, 42, ["issue", "pr"])).toBe(true)
    expect(bareKindKept(judged, base, 42, "issue")).toBe(true)
    expect(bareKindKept(judged, base, 42, "pr")).toBe(false)
    expect(bareKindKept(judged, base, 42, "run")).toBe(true)
    const allDropped = new Map([
      [`${base}#issue42`, false],
      [`${base}#pr42`, false],
      [`${base}#run42`, false],
    ])
    expect(bareSurvives(allDropped, base, 42, ["issue", "pr", "run"])).toBe(false)
    expect(bareSurvives(new Map(), base, 42, ["issue", "pr"])).toBe(true)
    expect(bareSurvives(undefined, base, 42, ["issue"])).toBe(true)
    expect(bareSurvives(allDropped, base, 42, [])).toBe(true)
  })

  test("sliced-off kind fails open: issue drops, PR unanswered, bare stays", async () => {
    const { bareSurvives, bareKindKept } = await import("./filtering")
    const base = "github.com/sst/opencode"
    // Expansion + 64-cap included the issue but cut the same bare ref's PR.
    const judged = new Map([[`${base}#issue42`, false]])
    expect(bareSurvives(judged, base, 42, ["issue", "pr"])).toBe(true)
    expect(bareKindKept(judged, base, 42, "pr")).toBe(true)
    expect(bareKindKept(judged, base, 42, "issue")).toBe(false)
  })
})
