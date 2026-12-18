/**
 * `bun run watch`: rebuild `gui/init.js` on any `src/` change (the bundle
 * pulls pure logic from across `src/`, so the whole tree is watched; a
 * rebuild is cheap). Each rebuild reloads the GUI in running windows when
 * the app runs with `--plugin-hot` or via Settings › Reload.
 *
 * Builds are serialized through one runner: a change landing mid-build
 * queues exactly one rerun instead of overlapping writes to `gui/init.js`,
 * and a rejected build (e.g. the Desktop host holding the bundle) logs
 * instead of crashing the watcher. The watcher registers before the
 * initial build so edits during it are captured by the same queue.
 */
import { watch } from "node:fs"
import { buildGui } from "./build-gui"

let building = false
let queued = false
const run = async (): Promise<void> => {
  if (building) {
    queued = true
    return
  }
  building = true
  try {
    await buildGui()
  } catch (error) {
    console.error("[watch-gui] build failed", error)
  } finally {
    building = false
    if (queued) {
      queued = false
      void run()
    }
  }
}

let timer: ReturnType<typeof setTimeout> | undefined
watch("src", { recursive: true }, (_event, filename) => {
  if (!filename || filename.endsWith("~")) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    void run()
  }, 150)
})
console.log("watching src/ — rebuilding gui/init.js on change (ctrl-c to stop)")
void run()
