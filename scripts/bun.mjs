import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

// npm ci --ignore-scripts installs the platform binary without creating Bun's launcher.
const require = createRequire(import.meta.url)
const platform = process.platform === "win32" ? "windows" : process.platform
const arch = process.arch === "arm64" ? "aarch64" : process.arch
const suffix = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime ? "-musl" : ""
let executable
try {
  executable = require.resolve(`@oven/bun-${platform}-${arch}${suffix}/bin/bun${process.platform === "win32" ? ".exe" : ""}`)
} catch {
  console.error("Bundled Bun is missing. Install dev and optional dependencies with npm ci --ignore-scripts.")
  process.exit(1)
}
const cwd = fileURLToPath(new URL("../", import.meta.url))
function rendererTests() {
  const tests = readdirSync(new URL("../tests/", import.meta.url))
    .filter(name => /^tui.*\.tsx$/.test(name))
    .map(name => `./tests/${name}`)
  if (!tests.length) throw new Error("No TUI renderer tests found.")
  return ["test", "--conditions=browser", "--preload", "@opentui/solid/preload", ...tests]
}

const args = process.argv[2] === "test" ? rendererTests() : ["./scripts/build-ui.mjs"]
const child = spawn(executable, args, { cwd, stdio: "inherit" })
child.on("error", error => { console.error(error); process.exitCode = 1 })
child.on("exit", code => { process.exitCode = code ?? 1 })
