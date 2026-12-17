import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_SETTINGS, updateStore, type Settings } from "./stores"
import type { StoreValue } from "./host"

describe("DEFAULT_SETTINGS", () => {
  test("fresh installs start at the opencode provider default", () => {
    expect(DEFAULT_SETTINGS.candidateProviderID).toBe("opencode")
  })

  test("carries the pre-port defaults", () => {
    expect(DEFAULT_SETTINGS.retentionDays).toBe(30)
    expect(DEFAULT_SETTINGS.debugMode).toBe(true)
    expect(DEFAULT_SETTINGS.mergeMethod).toBe("squash")
    expect(DEFAULT_SETTINGS.deleteBranch).toBe(true)
    expect(DEFAULT_SETTINGS.skipHooksOnBranchDelete).toBe(true)
    expect(DEFAULT_SETTINGS.waitForAllStatusChecks).toBe(true)
    expect(DEFAULT_SETTINGS.decisionModelsEnabled).toBe(false)
  })
})

describe("updateStore", () => {
  // The host decodes a fresh JS value on every Get(), so drafts never alias
  // the stored value; the fake mirrors that contract.
  const fakeValue = (initial: Settings): { value: StoreValue<Settings>; stored: () => Settings } => {
    let stored = initial
    return {
      stored: () => stored,
      value: {
        Get: () => JSON.parse(JSON.stringify(stored)) as Settings,
        Set: (next) => {
          stored = next
        },
        Version: () => 0,
        Changed: undefined as never,
      },
    }
  }

  test("mutates the decoded draft and sets it", () => {
    const fake = fakeValue({ ...DEFAULT_SETTINGS })
    updateStore(fake.value, (draft) => {
      draft.retentionDays = 7
    })
    expect(fake.stored().retentionDays).toBe(7)
    expect(DEFAULT_SETTINGS.retentionDays).toBe(30)
  })

  test("legacy persisted settings (pre-optional fields) stay readable", () => {
    // Values written by the old Electron SDK decode under the new host too:
    // required fields present, newer optionals absent (code reads them with
    // !== false / === true checks, so absence keeps the historical default).
    const legacy = { retentionDays: 14, debugMode: false, mergeMethod: "merge" as const, deleteBranch: false }
    const fake = fakeValue(legacy)
    const settings = fake.value.Get()
    expect(settings.skipHooksOnBranchDelete).toBeUndefined()
    expect(settings.skipHooksOnBranchDelete !== false).toBe(true)
    expect(settings.waitForAllStatusChecks !== false).toBe(true)
    expect(settings.decisionModelsEnabled === true).toBe(false)
    updateStore(fake.value, (draft) => {
      draft.retentionDays = 21
    })
    expect(fake.stored().retentionDays).toBe(21)
    expect(fake.stored().mergeMethod).toBe("merge")
  })
})

describe("en locale catalog", () => {
  const en = JSON.parse(
    readFileSync(join(import.meta.dir, "../../gui/locales/en.json"), "utf8"),
  ) as Record<string, string>

  // The host interpolates only `{{name}}` (resolveTemplate); a single-brace
  // placeholder renders raw — `({message})` showed verbatim in the panel.
  test("templates interpolate with {{name}} placeholders, never single braces", () => {
    for (const [key, template] of Object.entries(en)) {
      const single = template.match(/(?<!\{)\{(\w+)\}(?!\})/g)
      expect(single, `${key} has a single-brace placeholder`).toBeNull()
    }
  })

  test("plural messages exist as .one/.other and interpolate {{count}}", () => {
    expect(en["auth.unresolved.one"]).toContain("{{count}}")
    expect(en["auth.unresolved.other"]).toContain("{{count}}")
  })

  test("every settings row and section has a title and description", () => {
    expect(en["settings.section.decisionModels"]).toBe("Decision models")
    for (const id of ["mergeMethod", "deleteBranch", "fastForwardBase"] as const) {
      expect(en[`settings.${id}`]!.length).toBeGreaterThan(0)
      expect(en[`settings.${id}.description`]!.length).toBeGreaterThan(0)
    }
  })
})
