/**
 * `bun run watch`: rebuild `gui/init.js` on any `src/` change (the bundle
 * pulls pure logic from across `src/`, so the whole tree is watched; a
 * rebuild is cheap). Each rebuild reloads the GUI in running windows when
 * the app runs with `--plugin-hot` or via Settings › Reload.
 */
import { watch } from "node:fs"
import { buildGui } from "./build-gui"

await buildGui()

let timer: ReturnType<typeof setTimeout> | undefined
watch("src", { recursive: true }, (_event, filename) => {
  if (!filename || filename.endsWith("~")) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    void buildGui()
  }, 150)
})
console.log("watching src/ — rebuilding gui/init.js on change (ctrl-c to stop)")
