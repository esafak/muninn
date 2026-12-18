import { describe, expect, test } from "bun:test"
import { rpcOutput, sessionDirectoryOf } from "./client"

describe("rpcOutput", () => {
  const cases: ReadonlyArray<readonly [unknown, unknown]> = [
    [{ output: { server: "abc" } }, { server: "abc" }],
    [{ output: [1, 2] }, [1, 2]],
    [{ output: null }, null],
    [{ output: undefined }, undefined],
    [{ data: [1, 2] }, { data: [1, 2] }],
    [{}, {}],
    [null, null],
    ["text", "text"],
    [42, 42],
  ]

  for (const [input, expected] of cases) {
    test(`unwraps ${JSON.stringify(input)}`, () => {
      expect(rpcOutput(input)).toEqual(expected)
    })
  }
})

describe("sessionDirectoryOf", () => {
  const cases: ReadonlyArray<readonly [unknown, string | undefined]> = [
    [{ data: { location: { directory: "/work/app" } } }, "/work/app"],
    [{ location: { directory: "/bare" } }, "/bare"],
    [{ data: { location: {} } }, undefined],
    [{ data: null }, undefined],
    [null, undefined],
    [{ data: { location: { directory: 42 } } }, undefined],
  ]

  for (const [input, expected] of cases) {
    test(`reads ${JSON.stringify(input)}`, () => {
      expect(sessionDirectoryOf(input)).toEqual(expected)
    })
  }
})
