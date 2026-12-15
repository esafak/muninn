import { describe, expect, test } from "bun:test"
import { snippetWindow, trackInstruction } from "./constants"

describe("snippetWindow", () => {
  test("short snippets pass through unchanged", () => {
    expect(snippetWindow("fixes #123 in the flow", 123)).toBe("fixes #123 in the flow")
  })

  test("an absent number falls back to the head slice", () => {
    const windowed = snippetWindow("x".repeat(2000), 123)
    expect(windowed).toHaveLength(800)
    expect(windowed).toBe("x".repeat(800))
  })

  test("windows around a late explicit occurrence instead of cutting it away", () => {
    // The #3 incident: the only "#3" sat at char 1560 of a 1565-char block,
    // past the old head slice — the judge never saw the evidence.
    const snippet = `${"word ".repeat(400)}only do one thing: **#3**.`
    const windowed = snippetWindow(snippet, 3)
    expect(windowed).toHaveLength(800)
    expect(windowed).toContain("only do one thing: **#3**")
    expect(snippet.slice(0, 800)).not.toContain("#3")
  })

  test("explicit shapes win over an earlier bare number", () => {
    const snippet = `4821 ${"word ".repeat(500)}see #4821 tail-marker`
    const windowed = snippetWindow(snippet, 4821)
    expect(windowed).toContain("see #4821 tail-marker")
    expect(windowed.startsWith("4821")).toBe(false)
  })

  test("table: URL and bare-number occurrences are found", () => {
    const cases = [
      { snippet: `${"word ".repeat(400)}https://github.com/a/b/pull/4821 tail`, expect: "/pull/4821" },
      { snippet: `${"word ".repeat(400)}PR 4821 tail`, expect: "PR 4821" },
      { snippet: `${"word ".repeat(400)}gh pr view 4821 tail`, expect: "gh pr view 4821" },
    ]
    for (const { snippet, expect: marker } of cases) expect(snippetWindow(snippet, 4821)).toContain(marker)
  })

  test("a date-like slash number does not steal the window from a kindword ref", () => {
    const snippet = `PR 3 is the target. ${"x".repeat(500)} 2024/3 report ${"y".repeat(500)}`
    expect(snippetWindow(snippet, 3)).toContain("PR 3 is the target")
  })

  test("a match longer than the window keeps the match visible", () => {
    const snippet = `${"a".repeat(2000)}#7 ${"b".repeat(2000)}`
    const windowed = snippetWindow(snippet, 7)
    expect(windowed).toHaveLength(800)
    expect(windowed).toContain("#7")
  })
})

describe("trackInstruction", () => {
  test("the excerpt carries the ref's late context, not just the head slice", () => {
    const snippet = `${"word ".repeat(400)}only do one thing: **#3**.`
    const instruction = trackInstruction({ number: 3, tier: "prose", snippet })
    expect(instruction).toContain("only do one thing: **#3**")
    expect(instruction).toContain("reference #3")
  })

  test("short snippets and hydrated details are unchanged", () => {
    const instruction = trackInstruction({
      number: 123,
      kind: "pr",
      tier: "command",
      snippet: "fixes #123",
      command: "gh pr view 123",
      title: "Big fix",
      state: "open",
    })
    expect(instruction).toContain("fixes #123")
    expect(instruction).toContain("gh pr view 123")
    expect(instruction).toContain("Big fix · open")
  })
})
