import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir, userInfo } from "node:os"
import { dirname, join, parse, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OpenCode, type OpenCodeClient, type RpcEventPayload } from "@opencode/client"
import manifest from "../package.json" with { type: "json" }
import { EnglishTeacher } from "../src/rpc.ts"
import { PLUGIN_ID } from "../src/contracts.ts"
import { headerEvidence, providerID, syntheticProvider } from "./host-provider.ts"

export { providerID, type Captured, type Wire } from "./host-provider.ts"
export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const hostVersion = manifest.devDependencies["@opencode/client"]
const previousHosts = { "0.3.0": "2.4.3", "0.5.0": "2.5.1", "0.6.0": "2.6.0" }
export const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
export type CorrectedEvent = RpcEventPayload<typeof EnglishTeacher, "corrected">

// OpenCode reads managed configuration independently of HOME and ProgramData.
// Check for its presence only; never load it into the synthetic host.
async function checkSystemConfig() {
  const paths = ["/etc/opencode"]
  if (process.platform === "win32") {
    const windows = process.env.SystemRoot
    assert.ok(windows)
    paths[0] = join(parse(windows).root, "ProgramData", "opencode")
    const policy = spawnSync(join(windows, "System32", "reg.exe"),
      ["query", "HKLM\\SOFTWARE\\Policies\\opencode", "/v", "Config", "/reg:64"], { stdio: "ignore", windowsHide: true })
    assert.equal(policy.status, 1, "Cannot rule out managed OpenCode policy. Use an isolated test machine.")
  } else if (process.platform === "darwin") {
    paths[0] = "/Library/Application Support/opencode"
    const plist = "ai.opencode.managed.plist"
    paths.push(join("/Library/Managed Preferences", plist), join("/Library/Managed Preferences", userInfo().username, plist))
  }
  for (const path of paths) {
    await assert.rejects(access(path), { code: "ENOENT" }, "System OpenCode configuration may be present. Use an isolated test machine.")
  }
}

export async function within<T>(task: Promise<T>, timeout: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeout)
  })
  try { return await Promise.race([task, expired]) }
  finally { clearTimeout(timer) }
}

export async function fingerprint(directory: string, nested = false): Promise<string> {
  const hash = createHash("sha256")
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!nested && !["server.ts", "tui.ts", "src", "dist", "docs", "package.json", "README.md", "LICENSE"].includes(entry.name)) continue
    const path = join(directory, entry.name)
    hash.update(entry.name)
    hash.update(entry.isDirectory() ? await fingerprint(path, true) : await readFile(path))
  }
  return hash.digest("hex")
}

async function isolatedEnvironment(root: string, workspace: string, configDirectory: string, password: string) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const [key, value] of Object.entries({
    HOME: "home", USERPROFILE: "home", OPENCODE_TEST_HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data",
    XDG_CACHE_HOME: "cache", XDG_STATE_HOME: "state", XDG_RUNTIME_DIR: "runtime", APPDATA: "appdata", LOCALAPPDATA: "localappdata", ProgramData: "programdata",
    TEMP: "temp", TMP: "temp", TMPDIR: "temp",
  })) {
    env[key] = join(root, value)
    await mkdir(env[key], { recursive: true })
  }
  await mkdir(workspace)
  await mkdir(configDirectory, { recursive: true })
  Object.assign(env, {
    OPENCODE_CONFIG_DIR: configDirectory, OPENCODE_CONFIG_PROJECT_DISABLE: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true",
    OPENCODE_MODELS_PATH: join(root, "empty-catalog.json"), OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_FFF: "true", OPENCODE_PASSWORD: password,
    OPENCODE_LOG_LEVEL: "DEBUG", OPENCODE_DB: join(root, "data", "smoke.db"), LANG: "C.UTF-8", TERM: "xterm-256color",
    npm_config_userconfig: join(root, "npmrc"), npm_config_globalconfig: join(root, "global-npmrc"),
    npm_config_cache: join(root, "cache", "npm"), npm_config_registry: "https://registry.npmjs.org/",
  })
  await writeFile(env.npm_config_userconfig!, "")
  await writeFile(env.npm_config_globalconfig!, "")
  await writeFile(env.OPENCODE_MODELS_PATH!, "{}")
  return env
}

async function installPacked(source: string, root: string, workspace: string, env: NodeJS.ProcessEnv, log: (output: string) => void) {
  let npm = process.env.NPM_CLI ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
  if (!process.env.NPM_CLI) {
    try { npm = join(dirname(createRequire(import.meta.url).resolve("npm/package.json")), "bin", "npm-cli.js") } catch {}
  }
  await access(npm)
  const runNpm = (args: string[], cwd: string) => {
    const result = spawnSync(process.execPath, [npm, ...args], {
      cwd, env, encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 4_000_000, windowsHide: true,
    })
    log(result.stdout + result.stderr)
    if (result.error) throw result.error
    assert.equal(result.status, 0, `Isolated npm ${args[0]} failed; see artifacts at ${root}`)
    return result.stdout
  }
  const packResult: unknown = JSON.parse(runNpm(["pack", source, "--json", "--ignore-scripts", "--pack-destination", root], workspace))
  assert.ok(packResult && typeof packResult === "object", "Unexpected npm pack response")
  const packed = (Array.isArray(packResult) ? packResult : Object.values(packResult)) as { filename: string }[]
  assert.equal(packed.length, 1)
  assert.equal(typeof packed[0].filename, "string")
  const install = join(root, "install")
  await mkdir(install)
  await writeFile(join(install, "package.json"), JSON.stringify({ name: "english-smoke-install", private: true, version: "0.0.0" }))
  runNpm(["install", join(root, packed[0].filename), "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"], install)
  const candidate = join(install, "node_modules", PLUGIN_ID)
  await access(join(candidate, "server.ts"))
  await access(join(candidate, "tui.ts"))
  const lock = JSON.parse(await readFile(join(install, "package-lock.json"), "utf8"))
  assert.deepEqual(Object.keys(lock.packages).filter(Boolean).sort(), [`node_modules/${PLUGIN_ID}`, "node_modules/zod"],
    "Installing the plugin should not duplicate host runtimes or pull in the development SDK")
  const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc")
  const check = spawnSync(process.execPath, [tsc, "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck",
    "--allowImportingTsExtensions", "--module", "esnext", "--moduleResolution", "bundler", "--target", "es2023",
    join(candidate, "src", "rpc.ts")], { cwd: install, env, encoding: "utf8", timeout: 30_000, windowsHide: true })
  log(check.stdout + check.stderr)
  if (check.error) throw check.error
  assert.equal(check.status, 0, "Standalone RPC contract cannot typecheck without the host SDK")
  return candidate
}

export async function fixture(options: { plugin?: string; pack?: boolean; upgradeFrom?: string } = {}) {
  await checkSystemConfig()
  const executable = process.env.OPENCODE_BIN ?? (process.platform === "win32"
    ? join(dirname(process.execPath), "node_modules", "@opencode", "cli", "bin", "opencode.exe") : "opencode")
  assert.ok(!/\.(cmd|ps1)$/i.test(executable), "OPENCODE_BIN must name the native executable, not an npm shim")
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, "english-host-smoke-"))
  const workspace = join(root, "workspace")
  const configDirectory = join(root, "config", "opencode")
  const configPath = join(configDirectory, "opencode.json")
  const password = `synthetic-${randomUUID()}`
  const providerKey = `fixture-${randomUUID()}`
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const sanitize = (value: string) => value.replaceAll(password, "[test-password]").replaceAll(authorization, "[test-authorization]").replaceAll(providerKey, "[fixture-key]")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
  const deadline = AbortSignal.timeout(600_000)
  let fixtureError: unknown
  const fail = (error: unknown) => { fixtureError ??= error }
  const provider = syntheticProvider(providerKey, fail)
  let stage = "setup"
  let env: NodeJS.ProcessEnv
  let host: ChildProcess | undefined
  let hostURL = ""
  let hostOutput = ""
  let client: OpenCodeClient
  let events: { controller: AbortController; done: Promise<void> } | undefined
  let locationShutdowns = 0
  const corrected: CorrectedEvent[] = []
  const checks: string[] = []
  const source = resolve(options.plugin ?? repository)
  let sourceFingerprint: string | undefined
  const legacy = options.upgradeFrom && resolve(options.upgradeFrom)
  let previousVersion: keyof typeof previousHosts | undefined
  const servers: { pid: number; plugin: string; version: string }[] = []
  let plugin = source
  let candidate = source
  const namespace = `plugin:${Array.from(PLUGIN_ID, char => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:`
  const teacherRecords = () => {
    const db = new DatabaseSync(join(root, "data", "smoke.db"), { readOnly: true, timeout: 5000 })
    try { return db.prepare("SELECT key, value FROM kv WHERE key GLOB ? ORDER BY key").all(namespace + "*") }
    finally { db.close() }
  }

  function assertHealthy() {
    deadline.throwIfAborted()
    if (fixtureError) throw fixtureError
    assert.ok(!host || (host.exitCode === null && host.signalCode === null), "Owned private host exited unexpectedly")
  }

  async function quiet(milliseconds = 500) {
    await delay(milliseconds, undefined, { signal: deadline })
    assertHealthy()
  }

  async function until<T>(condition: () => T | Promise<T>, label: string, timeout = 30_000): Promise<NonNullable<T>> {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      assertHealthy()
      const value = await within(Promise.resolve(condition()), end - Date.now(), label)
      assertHealthy()
      if (value) return value
      const remaining = end - Date.now()
      if (remaining > 0) await quiet(Math.min(50, remaining))
    }
    throw new Error(`Timed out: ${label}`)
  }

  async function stop() {
    events?.controller.abort()
    const child = host
    let kill: ReturnType<typeof setTimeout> | undefined
    try {
      let exited: Promise<unknown> | undefined
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        exited = once(child, "exit")
        child.kill()
        kill = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
        }, 8_000)
      }
      await within(Promise.all([exited, events?.done]), 12_000, "owned host and event stream shutdown")
      host = undefined
      events = undefined
    } finally { clearTimeout(kill) }
  }

  const save = (name: string, value: string) => writeFile(join(root, name), sanitize(value))

  async function close(passed: boolean, error?: unknown) {
    const failures: string[] = []
    async function attempt(action: () => Promise<void> | void) {
      try { await action() }
      catch (failure) { failures.push(String(failure)) }
    }

    // A failed stop, fingerprint or artifact write must not leave the generated credentials on disk.
    if (passed) await attempt(assertHealthy)
    await attempt(stop)
    await attempt(() => within(provider.close(), 5_000, "loopback provider shutdown"))
    await attempt(() => rm(configPath, { force: true }))
    await attempt(() => rm(configPath + ".tmp", { force: true }))
    let unchanged = false
    if (sourceFingerprint) await attempt(async () => {
      unchanged = sourceFingerprint === await fingerprint(source)
      if (!unchanged) throw new Error("Production source changed during smoke; result invalidated")
    })
    await attempt(() => save("host-output.log", hostOutput))
    await attempt(async () => save("host.log", await readFile(join(root, "data", "opencode", "log", "opencode.log"), "utf8").catch(() => "")))
    await attempt(() => save("requests.json", JSON.stringify(provider.controls.requests, null, 2)))
    const cleanupError = failures.length ? failures.join("; ") : undefined
    await save("result.json", JSON.stringify({
      passed: passed && !cleanupError, stage, checks, version: hostVersion, executable, headerEvidence, plugin, servers,
      sourceFingerprint, sourceUnchanged: unchanged, error: error instanceof Error ? error.stack : error, cleanupError,
    }, null, 2))
    if (cleanupError) throw new Error(sanitize(`Fixture cleanup failed: ${cleanupError}; artifacts: ${root}`))
  }

  async function subscribe() {
    let connected = false
    const controller = new AbortController()
    const signal = AbortSignal.any([deadline, controller.signal])
    async function readEvents() {
      const response = await fetch(`${hostURL}/api/event`, { headers: { authorization }, redirect: "error", signal })
      assert.ok(response.ok && response.body, "Private event stream failed")
      let buffered = ""
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffered += chunk
        assert.ok(buffered.length < 2_000_000, "Event buffer exceeded bound")
        let end: number
        while ((end = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, end).trimEnd()
          buffered = buffered.slice(end + 1)
          if (!line.startsWith("data:")) continue
          const event = JSON.parse(line.slice(5))
          if (event.type === "server.connected") connected = true
          if (event.type === "location.shutdown" && event.location?.directory === workspace) locationShutdowns++
          if (event.type === "rpc.english-teacher.corrected") corrected.push(event)
        }
      }
      throw new Error("Private event stream ended")
    }
    const done = readEvents().catch(error => { if (!controller.signal.aborted) fail(error) })
    events = { controller, done }
    await until(() => connected, "private event subscription")
  }

  async function start(binary = executable, expectedVersion = hostVersion, port = "0") {
    hostURL = ""
    let output = ""
    host = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", port], { cwd: workspace, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    host.on("error", fail)
    for (const stream of [host.stdout, host.stderr]) stream!.on("data", chunk => {
      output = (output + chunk).slice(-256_000)
      hostOutput = (hostOutput + chunk).slice(-2_000_000)
    })
    hostURL = await until(() => output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)(?=[/\s])/)?.[1], "private server startup")
    const boundedFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error",
      signal: AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : []), AbortSignal.timeout(30_000)]) })
    client = OpenCode.make({ baseUrl: hostURL, headers: { authorization }, fetch: boundedFetch })
    const info = await client.server.info()
    assert.equal(info.version, expectedVersion)
    assert.equal(info.pid, host.pid, "Connected to a host we do not own")
    assert.ok(resolve(info.paths.tmp).startsWith(root + sep), "Host temp directory is not isolated")
    servers.push({ pid: info.pid, plugin, version: info.version })
    await subscribe()
    await loaded()
  }

  let config: Record<string, unknown>
  const writeOptions = async (options: Record<string, unknown>) => {
    config.plugins = [
      "-opencode.provider.*",
      ...(plugin === candidate ? ["opencode.provider.openai.persistent-reminders"] : []),
      { package: pathToFileURL(plugin).href, options },
    ]
    const next = configPath + ".tmp"
    await writeFile(next, JSON.stringify(config, null, 2))
    await rename(next, configPath)
  }
  const loaded = async (directory = workspace) => {
    await until(async () => {
      const list = (await client.plugin.list({ location: { directory } })).data
      assert.ok(list.every(item => item.source.type === "builtin" || item.id === PLUGIN_ID), "Unexpected external plugin loaded")
      const entry = list.find(item => item.id === PLUGIN_ID)
      if (entry?.state.status === "failed") throw new Error(`Production entrypoint failed: ${entry.state.error}`)
      if (!entry) return false
      assert.deepEqual(entry.source, { type: "local", path: plugin }, "Host loaded a different plugin directory")
      return entry.state.status === "active" && entry.features.server && entry.features.tui && entry.features.rpc
    }, "production server/TUI discovery")
    await until(async () => {
      const models = (await client.model.list({ location: { directory } })).data
      if (!models.length) return false
      assert.deepEqual(models.map(model => `${model.providerID}/${model.id}`).sort(),
        ["responses", "source", "teacher"].map(id => `${providerID}/${id}`), "Unexpected provider model inventory")
      return true
    }, "fixture model inventory")
    assert.deepEqual(await client.credential.list(), [], "Private host discovered credentials")
  }

  try {
    env = await isolatedEnvironment(root, workspace, configDirectory, password)
    const version = spawnSync(executable, ["--version"], {
      cwd: workspace, env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", windowsHide: true,
    })
    assert.equal(version.status, 0, `Cannot execute native OpenCode; set OPENCODE_BIN. ${version.error?.message ?? ""}`)
    assert.equal(version.stdout.trim(), `opencode v${hostVersion}`, `This harness targets OpenCode ${hostVersion}; set OPENCODE_BIN`)
    sourceFingerprint = await fingerprint(source)
    if (options.pack) {
      stage = "fresh npm pack/install"
      candidate = await installPacked(source, root, workspace, env, output => { hostOutput += sanitize(output) })
      assert.equal(await fingerprint(candidate), sourceFingerprint, "Packed production contents differ from source")
      checks.push("fresh tarball installed with normal peer resolution and registered by file directory (isolated npm config/cache; public package downloads only)")
    }
    if (legacy) {
      const { name, version } = JSON.parse(await readFile(join(legacy, "package.json"), "utf8"))
      assert.equal(name, PLUGIN_ID)
      assert.ok(Object.hasOwn(previousHosts, version), `Supply a built plugin: ${Object.keys(previousHosts).join(", ")}`)
      previousVersion = version
      assert.notEqual(legacy, source)
    }
    plugin = legacy ?? candidate
    const loopback = await provider.listen(AbortSignal.any([deadline, AbortSignal.timeout(10_000)]))
    config = {
      $schema: "https://opencode.ai/config.json", model: `${providerID}/source`,
      providers: { [providerID]: loopback },
      policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: providerID, effect: "allow" }],
      permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }],
      agents: {
        build: { system: "Synthetic coding fixture. REPOSITORY_INSTRUCTIONS_SENTINEL." },
        "fixture-agent": { mode: "primary", model: `${providerID}/teacher#low`, system: "Synthetic selected-agent fixture. REPOSITORY_INSTRUCTIONS_SENTINEL." },
        "fixture-default": { mode: "primary", system: "Synthetic location-default fixture. REPOSITORY_INSTRUCTIONS_SENTINEL." },
      },
      update: "disable", snapshots: false, formatter: false, compaction: { auto: false }, warming: false,
    }
    await writeFile(join(workspace, "AGENTS.md"), "Synthetic repository instructions. REPOSITORY_INSTRUCTIONS_SENTINEL.\n")
    await writeOptions({})
    stage = "private host startup"
    const previous = legacy && process.env.OPENCODE_PREVIOUS_BIN
    if (previous && previousVersion) {
      assert.ok(!/\.(cmd|ps1)$/i.test(previous), "OPENCODE_PREVIOUS_BIN must point to a native executable")
      await start(previous, previousHosts[previousVersion])
    } else await start()
  } catch (error) {
    let message = `Fixture setup failed: ${String(error)}; sanitized artifacts: ${root}`
    try { await close(false, error) }
    catch (cleanupError) { message += `; ${String(cleanupError)}` }
    throw new Error(sanitize(message))
  }

  return {
    ...provider.controls,
    root, workspace, executable, env, previousVersion, corrected, checks, until, quiet, loaded, writeOptions, sanitize, save, close, teacherRecords,
    get locationShutdowns() { return locationShutdowns },
    get client() { return client }, get url() { return hostURL }, get rpc() { return client.rpc(EnglishTeacher) },
    get rpcOptions() { return { location: { directory: workspace }, signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]) } },
    stage(label: string) { stage = label; console.log(`SYNTHETIC ONLY: ${label}`) },
    async upgrade() {
      assert.ok(legacy && plugin === legacy)
      await stop()
      plugin = candidate
      await writeOptions({})
      await start()
    },
    async restart(disabledSession: string) {
      // An already connected --server terminal can rediscover this endpoint.
      const previousURL = hostURL
      await stop()
      // Only mutate the disposable fixture database, while its server is stopped.
      // OpenCode returns undefined for malformed JSON just as for an absent key.
      const key = `${namespace}v2/settings/${encodeURIComponent(disabledSession)}`
      const db = new DatabaseSync(join(root, "data", "smoke.db"), { timeout: 5000 })
      try {
        const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key)
        assert.deepEqual(JSON.parse(String(row?.value)), { sessionID: disabledSession, enabled: false })
        assert.equal(db.prepare("UPDATE kv SET value = ? WHERE key = ?").run("{", key).changes, 1)
      } finally { db.close() }
      await start(executable, hostVersion, new URL(previousURL).port)
      assert.equal(hostURL, previousURL)
    },
  }
}

export type HostFixture = Awaited<ReturnType<typeof fixture>>
