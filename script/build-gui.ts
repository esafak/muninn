/**
 * Builds the Psychoscript GUI bundle (`gui/init.js`) from the TypeScript
 * source in `src/gui-psy/`. The Desktop host loads that folder's CommonJS
 * directly — nothing to compile at install time — so the bundle is committed
 * alongside `gui/plugin.toml`. `@opencode/plugin` and `@opencode/ui` stay
 * external `require`s the host provides.
 */
import { execSync } from "node:child_process"

const sha = (() => {
  try {
    return execSync("git rev-parse --short HEAD").toString().trim()
  } catch {
    return "dev"
  }
})()

export const buildGui = async (): Promise<boolean> => {
  const result = await Bun.build({
    entrypoints: ["src/gui-psy/window.ts"],
    target: "browser",
    format: "cjs",
    external: ["@opencode/plugin", "@opencode/ui"],
    define: {
      __MN_BUILD__: JSON.stringify(`${sha}+${new Date().toISOString().slice(11, 19)}`),
    },
  })

  if (!result.success) {
    for (const log of result.logs) console.error(log)
    return false
  }

  const output = result.outputs.find((entry) => entry.kind === "entry-point") ?? result.outputs[0]
  if (!output) {
    console.error("build produced no output")
    return false
  }
  // Bun's CJS format wraps the entry's exports object; the host expects
  // `module.exports` to BE the defined half, so unwrap `.default`. The wrapped
  // assignment sits near the top (over lazy getters), so reassign at the end,
  // after `window_default` is initialized.
  let text = await output.text()
  const wrapped = "module.exports = __toCommonJS(exports_window);"
  if (!text.includes(wrapped)) {
    console.error(`unexpected bundle shape: expected ${JSON.stringify(wrapped)}`)
    return false
  }
  text = `${text.replace(wrapped, "")}\nmodule.exports = exports_window.default;\n`
  // Fail loudly if a future Bun changes the wrapper shape beyond recognition.
  for (const required of ["exports_window.default", 'require("@opencode/plugin")', 'require("@opencode/ui")']) {
    if (!text.includes(required)) {
      console.error(`unexpected bundle shape: missing ${JSON.stringify(required)}`)
      return false
    }
  }
  await Bun.write("gui/init.js", text)
  console.log(`built gui/init.js (${text.length} bytes, ${sha})`)
  return true
}

if (import.meta.main) {
  const ok = await buildGui()
  if (!ok) process.exit(1)
}
