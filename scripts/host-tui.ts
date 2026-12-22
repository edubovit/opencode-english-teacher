import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { spawn } from "@lydell/node-pty"
import headless from "@xterm/headless"
import { providerID, within, type HostFixture } from "./host-fixture.ts"
import { sessionSteps } from "./host-session.ts"
import type { Correction } from "../src/contracts.ts"

const clean = "The latest clear ash example is already correct."
const pageUp = "\x1b[5~"
const pageDown = "\x1b[6~"
const arrowDown = "\x1b[B"
const arrowUp = "\x1b[A"
const escape = "\x1b"

function connect(test: HostFixture, sessionID: string, label: string) {
  const screen = new headless.Terminal({ cols: 100, rows: 30, allowProposedApi: true, scrollback: 0 })
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(test.executable, ["--server", test.url, "--session", sessionID, test.workspace], {
      cols: screen.cols, rows: screen.rows, cwd: test.workspace, env: test.env, name: "xterm-256color",
    })
  } catch (error) {
    screen.dispose()
    throw error
  }
  let raw = ""
  let ended = false
  let pending = Promise.resolve()
  let writeError: unknown
  const exited = new Promise<number>(done => child.onExit(event => { ended = true; done(event.exitCode) }))
  screen.onData(data => { if (!ended) child.write(data) })
  child.onData(data => {
    raw = (raw + data).slice(-4_000_000)
    pending = pending.then(() => new Promise<void>(done => screen.write(data, done))).catch(error => { writeError ??= error })
  })
  async function drain() {
    await within(pending, 5_000, `${label} terminal output`)
    if (writeError) throw writeError
  }
  const text = async () => {
    await drain()
    const buffer = screen.buffer.active
    return Array.from({ length: screen.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true, 0, screen.cols) ?? "").join("\n")
  }
  const colors = async () => {
    await drain()
    const buffer = screen.buffer.active
    return JSON.stringify(Array.from({ length: screen.rows }, (_, row) => {
      const line = buffer.getLine(buffer.viewportY + row)
      return Array.from({ length: screen.cols }, (_, column) => {
        const cell = line?.getCell(column)
        return [cell?.getFgColor(), cell?.getBgColor()]
      })
    }))
  }
  const keys = async (value: string) => {
    assert.ok(!ended, "Owned TUI exited before input")
    child.write(value)
    await test.quiet(100)
  }
  const seen = (value: string) => test.until(async () => {
    assert.ok(!ended, `Owned TUI exited before displaying ${value}`)
    return (await text()).includes(value)
  }, `installed TUI: ${value}`)
  const snapshot = async (name: string) => test.save(`${label}-${name}.txt`, await text())
  const resize = async (cols: number, rows: number) => {
    screen.resize(cols, rows)
    child.resize(cols, rows)
    await test.quiet(250)
  }
  const openTeacher = async () => {
    await seen(clean)
    await keys("/english")
    await test.until(async () => /\/english\s+English teacher/.test(await text()), "slash-command discovery before Return")
    await keys("\r")
    await seen("English teacher")
  }
  async function stop(completed: boolean) {
    const kill = setTimeout(() => { if (!ended) child.kill() }, 8_000)
    try {
      if (!ended) child.write("\x03\x03")
      const code = await within(exited, 12_000, `${label} exit`)
      if (completed) assert.equal(code, 0, "Owned TUI did not exit cleanly")
    } finally {
      clearTimeout(kill)
      if (!ended || process.platform === "win32") child.kill()
    }
  }
  async function close(completed: boolean) {
    try {
      try { await snapshot("last-screen") }
      finally { await stop(completed) }
      await drain()
    } finally {
      screen.dispose()
      await test.save(`${label}-output.log`, raw)
    }
  }
  return { text, colors, keys, seen, snapshot, resize, openTeacher, close }
}

type Terminal = ReturnType<typeof connect>

async function withTerminal(test: HostFixture, sessionID: string, label: string, inspect: (terminal: Terminal) => Promise<void>) {
  const terminal = connect(test, sessionID, label)
  let completed = false
  try {
    await inspect(terminal)
    completed = true
  } finally { await terminal.close(completed) }
}

async function prepareHistory(test: HostFixture, sessionID: string) {
  const { status, analyze } = sessionSteps(test)
  const corrections: Correction[] = ["First", "Second", "Third", "Fourth", "Fifth"].map(ordinal => ({
    original: `${ordinal} synthetic phrase gives advices about the café example and explains how the team can check a deliberately long sentence without relying on any earlier conversation or attached files.`,
    replacement: `${ordinal} synthetic phrase gives advice about the café example and explains how the team can check a deliberately long sentence without relying on any earlier conversation or attached files.`,
    explanation: `${ordinal} scrolling explanation. Advice is uncountable. This synthetic comment checks wrapping and independent vertical scrolling inside the installed terminal interface.`,
  }))
  const marker = `The scrolling elm example. ${corrections.map(item => item.original).join(" ")}`
  assert.equal((await status(sessionID)).count, 2, "TUI navigation needs both admissions from the current server process")
  await analyze(sessionID, marker, corrections)
  await analyze(sessionID, clean, [])
}

function theme(test: HostFixture, mode: "dark" | "light") {
  const cliConfig = join(test.root, "config", "opencode", "cli.json")
  return writeFile(cliConfig, JSON.stringify({ theme: { mode }, animations: false, tabs: { mode: "off" } }))
}

export async function verifyTui(test: HostFixture, sessionID: string) {
  await prepareHistory(test, sessionID)
  await theme(test, "dark")
  const history = await test.client.session.context({ sessionID })
  const inbox = await test.client.session.inbox.list({ sessionID })
  const comments = await test.rpc.list({ sessionID }, test.rpcOptions)
  const pid = (await test.client.server.info()).pid
  const calls = test.requests.length
  await withTerminal(test, sessionID, "tui", async terminal => {
    await terminal.openTeacher()
    await terminal.seen("Analysis on")
    await terminal.seen("1/3 newest first")
    await terminal.seen("scrolling elm")
    await terminal.seen('1. "First synthetic phrase')
    await terminal.snapshot("slash-latest")
    await verifyNotification(test, terminal)
    assert.equal(test.requests.length, calls + 2, "Unexpected requests in cross-session notification fixture")
    await verifyPaging(test, sessionID, terminal)
    await verifyScrollingAndTheme(test, terminal)
    await verifyToggleAndList(test, sessionID, terminal)
    await verifyPaletteDraft(test, terminal, false)
    await verifyPaletteDraft(test, terminal, true)
  })
  const noticeCount = test.corrected.length
  await withTerminal(test, sessionID, "tui-reconnect", async terminal => {
    const { text, keys, seen, snapshot, openTeacher, resize } = terminal
    await openTeacher()
    await seen("1/3 newest first")
    await seen('1. "First synthetic phrase')
    await keys(pageUp)
    await seen("2/3 newest first")
    await seen("queued maple")
    assert.ok(!(await text()).includes("New comment available."), "Reconnect replayed an old notification")
    await snapshot("older")
    await resize(150, 36)
    await chooseTeacher(test, terminal, "wide-palette")
    await seen("1/3 newest first")
    await seen("scrolling elm")
    await snapshot("reopened")
    await keys(escape)
    await seen(clean)
    // Start a new draft on Home without creating a session or submitting anything.
    await keys("\x18")
    await keys("n")
    await test.until(async () => !(await text()).includes(clean), "new session draft on Home")
    const draft = "Synthetic home draft"
    await keys(draft)
    await seen(draft)
    await chooseTeacher(test, terminal, "home-palette")
    await seen("Open a session first.")
    await seen(draft)
    await snapshot("home")
    await keys("\x15")
  })
  assert.equal((await test.client.server.info()).pid, pid)
  assert.deepEqual(await test.rpc.list({ sessionID }, test.rpcOptions), comments)
  assert.equal(test.corrected.length, noticeCount, "Reconnect published an old event")
  assert.equal(test.requests.length, calls + 2, "Teacher navigation or reconnect submitted an unintended prompt")
  assert.deepEqual(await test.client.session.context({ sessionID }), history, "Teacher input modified coding history")
  assert.deepEqual(await test.client.session.inbox.list({ sessionID }), inbox, "Teacher input modified the inbox")
  test.checks.push("the palette preserves editable chat and shell drafts, including shell mode, with no submission or execution")
  test.checks.push("a second installed terminal reconnects to the same server PID and reads and navigates the same three RAM comments without publishing or regenerating")
  test.checks.push("on a wide terminal the palette reopens the panel at the newest comment; on Home it keeps the draft in place")
}

async function verifyNotification(test: HostFixture, { seen, text, snapshot }: Terminal) {
  const session = await test.client.session.create({
    title: "Notify fixture", location: { directory: test.workspace }, model: { providerID, id: "source" },
  })
  const marker = "The notification alder example gives advices."
  test.reply(marker, [{ original: "gives advices", replacement: "gives advice", explanation: "TOAST_CONTENT_SENTINEL." }])
  await sessionSteps(test).prompt(session.id, marker)
  await seen("Notify fixture")
  await seen("New comment available.")
  assert.ok((await text()).includes("1/3 newest first"), "Cross-session notification changed the teacher selection or focus")
  assert.ok(!(await text()).includes("TOAST_CONTENT_SENTINEL"), "Notification exposed a correction body")
  await snapshot("cross-session-toast")
  await test.until(async () => !(await text()).includes("New comment available."), "correction toast expires without navigation")
  test.checks.push("installed cross-session correction toast identifies its source, contains no correction body, and preserves current teacher selection")
}

async function verifyPaging(test: HostFixture, sessionID: string, { keys, seen, text, snapshot }: Terminal) {
  await keys(pageUp)
  await seen("2/3 newest first")
  await seen("queued maple")

  // Ctrl+O opens the host's session search. Type each key so "t" exercises the toggle shortcut.
  await keys("\x0f")
  await seen("Search sessions and projects")
  await keys(pageUp)
  for (const key of "notify") await keys(key)
  await seen("notify")
  await seen("Notify fixture")
  await snapshot("open-menu")
  await keys(escape)
  await test.until(async () => !(await text()).includes("notify"), "Escape dismisses the session search")
  await seen("2/3 newest first")
  await seen("queued maple")
  await seen("Analysis on")
  await sessionSteps(test).assertSetting(sessionID, { enabled: true, overridden: false })
  await keys(pageUp)
  await seen("3/3 newest first")
  await seen("coding hold")
  test.checks.push("Ctrl+O search owns Page Up and typed t; Escape preserves the selected comment and analysis setting and restores teacher navigation")

  await keys(pageUp)
  assert.ok((await text()).includes("3/3 newest first"), "Page Up wrapped at the oldest comment")
  await keys(pageDown)
  await seen("2/3 newest first")
  await keys(pageDown)
  await seen("1/3 newest first")
  await keys(pageDown)
  assert.ok((await text()).includes("1/3 newest first"), "Page Down wrapped at the newest comment")
}

async function verifyScrollingAndTheme(test: HostFixture, { resize, seen, text, keys, snapshot, colors }: Terminal) {
  await resize(66, 18)
  await seen('1. "First synthetic phrase')
  const top = await text()
  for (let i = 0; i < 16; i++) await keys(arrowDown)
  const scrolled = await text()
  assert.notEqual(scrolled, top, "Down did not scroll the comment body")
  assert.ok(scrolled.includes("1/3 newest first") && scrolled.includes("English teacher") && scrolled.includes("Esc close"), "Scrolling moved fixed chrome or changed the selected message")
  assert.ok(!scrolled.includes('1. "First synthetic phrase'), "Down did not move past the first correction")
  await keys(arrowUp)
  assert.notEqual(await text(), scrolled, "Up did not scroll the body independently")
  await snapshot("scrolled")
  await keys(pageUp)
  await seen("2/3 newest first")
  await keys(pageDown)
  await seen('1. "First synthetic phrase')
  const dark = await colors()
  await theme(test, "light")
  await test.until(async () => await colors() !== dark, "host theme updates the open teacher view")
  await seen("English teacher")
  await snapshot("light")
  await resize(48, 12)
  await seen("Esc close")
  await seen("PgUp older")
  await snapshot("short-narrow")
  await resize(100, 30)
}

async function verifyToggleAndList(test: HostFixture, sessionID: string, { keys, seen, resize, snapshot, text }: Terminal) {
  await keys("t")
  await seen("Analysis off")
  assert.equal((await test.rpc.status({ sessionID }, test.rpcOptions)).enabled, false)
  await seen("1/3 newest first")
  await keys("t")
  await seen("Analysis on")
  await keys("l")
  await seen("Comments · page 1 · 3 in server memory")
  await keys(arrowDown)
  await seen("› The queued maple")
  await resize(48, 10)
  await seen("› The queued maple")
  await seen("#2")
  await snapshot("resized-selection")
  await keys("\r")
  await resize(100, 30)
  await seen("2/3 newest first")
  await keys("l")
  await seen("Comments · page 1 · 3 in server memory")
  await keys(escape)
  await seen("2/3 newest first")
  await keys(escape)
  await test.until(async () => !(await text()).includes("newest first"), "Escape returns to coding session")
  await seen(clean)
}

async function chooseTeacher(test: HostFixture, { keys, text, snapshot }: Terminal, label: string) {
  await keys("\x10")
  await keys("English teacher")
  await test.until(async () => /English teacher\s+Session/.test(await text()), "palette result before Return")
  await snapshot(label)
  await keys("\r")
}

async function verifyPaletteDraft(test: HostFixture, terminal: Terminal, shell: boolean) {
  const { keys, seen, text, snapshot } = terminal
  const draft = shell ? "echo unsent-draft-check" : "Unsent synthetic draft"
  if (shell) {
    await keys("!")
    await seen("exit shell mode")
  }
  await keys(draft)
  await seen(draft)
  await chooseTeacher(test, terminal, shell ? "shell-palette" : "palette")
  await seen("1/3 newest first")
  await seen('1. "First synthetic phrase')
  await keys(escape)
  await test.until(async () => !(await text()).includes("newest first"), "palette view closes cleanly")
  await seen(draft)
  if (shell) assert.ok((await text()).includes("exit shell mode"), "Closing English teacher converted a shell draft into chat input")
  await keys(" edited")
  await seen(`${draft} edited`)
  await snapshot(shell ? "restored-shell-draft" : "restored-draft")
  await keys("\x15")
  await test.until(async () => !(await text()).includes(draft), "clear editable draft before terminal exit")
  if (shell) await keys(escape)
}

export async function verifyReconnect(test: HostFixture, sessionID: string, restart: () => Promise<void>) {
  await withTerminal(test, sessionID, "tui-live-restart", async ({ text, keys, seen, snapshot, openTeacher }) => {
    await openTeacher()
    await seen("1/3 newest first")
    await keys("l")
    await seen("Comments · page 1 · 3 in server memory")
    await seen("queued maple")
    await restart()
    await seen("Comments · page 1 · 0 in server memory")
    await seen("No comments yet.")
    await seen("Analysis on")
    assert.doesNotMatch(await text(), /scrolling elm|queued maple|New comment available\./)
    await snapshot("reset-list")
    await keys(escape)
    await test.until(async () => !(await text()).includes("Comments · page"), "return from reconnected list")
    await seen("No comments yet.")
    assert.doesNotMatch(await text(), /scrolling elm|newest first/)
    await keys(escape)
  })
  test.checks.push("a continuously open terminal reconnects at the same endpoint after server restart and discards stale list and selection")
}

export async function verifyEmptyTui(test: HostFixture, sessionID: string) {
  const calls = test.requests.length
  await withTerminal(test, sessionID, "tui-restarted-server", async ({ text, keys, seen, snapshot, openTeacher }) => {
    await openTeacher()
    await seen("No comments yet.")
    await keys("l")
    await seen("Comments · page 1 · 0 in server memory")
    await seen("No comments yet.")
    assert.doesNotMatch(await text(), /scrolling elm|queued maple|newest first|New comment available\./)
    await snapshot("empty")
    await keys(escape)
    await keys(escape)
  })
  assert.equal(test.requests.length, calls)
  test.checks.push("after server restart, the installed terminal can see the old native session but the teacher view and list are empty without generation")
}
