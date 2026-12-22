import assert from "node:assert/strict"
import { test } from "node:test"
import { createSignal, onCleanup, Show } from "solid-js"
import { testRender, useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { KeyCodes, MouseButtons } from "@opentui/core/testing"
import { KeyEvent, parseKeypress, type BoxRenderable, type ScrollBoxRenderable, type TextRenderable } from "@opentui/core"
import { HueStep, MarkdownToken, SyntaxToken, parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"
import { Teacher, type TeacherUI } from "../src/ui/teacher.tsx"
import { TeacherModel } from "../src/ui/model.ts"
import { comment, deferred, fixture, type CommentList, type View } from "./tui-fixtures.ts"
import plugin from "../tui.ts"
import sourcePlugin from "../src/tui.tsx"
import type { Context, KeymapLayer, PanelInput, Route, SlotClaim, ToastOptions } from "@opencode/plugin/tui/context"

function themeFixture(mode: "dark" | "light" = "dark") {
  const primary = "#aaccff", muted = "#8899aa"
  const actions = { primary: { base: primary }, secondary: { base: muted }, destructive: { base: "#ff0000" } }
  const feedback = Object.fromEntries(["info", "warning", "success", "error"].map(kind => [kind, { base: primary, muted }]))
  const backgrounds = { added: "#112233", removed: "#332211", context: "#101014" }
  const scale = (color: string) => Object.fromEntries(HueStep.literals.map(step => [step, color]))
  const hue = { accent: scale("#ff0000"), interactive: scale("#00ff00"), neutral: scale(muted) }
  return resolveThemeDocument(parseThemeDocument({
    base: {
      categorical: ["accent"],
      text: { base: "#eeeeee", muted, action: actions, formfield: { base: "#dddddd", $focused: primary }, feedback },
      background: { base: "#101014", raised: { base: "#202028", high: "#303038", max: "#404048" }, action: actions, formfield: { base: "#101014", $selected: "#202028" }, feedback },
      border: { base: muted }, scrollbar: { base: muted },
      diff: { text: { ...backgrounds, hunkHeader: muted }, background: backgrounds, highlight: backgrounds, lineNumber: { text: muted, background: backgrounds } },
      syntax: Object.fromEntries(SyntaxToken.literals.map(token => [token, "$hue.neutral.500"])),
      markdown: Object.fromEntries(MarkdownToken.literals.map(token => [token, "$hue.neutral.500"])),
    },
    dark: { hue }, light: { hue, text: { base: "#101014" }, background: { base: "#ffffff" } },
  }), mode)
}

// The standalone renderer has no OpenCode keymap. Route unmodified keys to the
// component layer only in base mode, with the event supplied to named commands.
function testKeymap() {
  let mode = "base", active = 0
  let global!: KeymapLayer
  const keymap = {
    mode: { current: () => mode },
    layer(factory: () => KeymapLayer) {
      const layer = factory()
      if (layer.mode === "global") {
        global = layer
        return
      }
      assert.equal(layer.mode, undefined)
      assert.ok(layer.commands?.every(command => command.id))
      active++
      onCleanup(() => { active-- })
      useKeyboard(key => {
        if (mode !== "base" || key.defaultPrevented || key.ctrl || key.meta || key.option || key.shift || key.super || key.hyper) return
        const command = layer.commands?.find(item => item.bind === key.name)
        if (command) void command.run(undefined, key)
      })
    },
  } as Context["keymap"]
  return { keymap, get global() { return global }, active: () => active, setMode(value: string) { mode = value } }
}

async function setup(t: { after(fn: () => void | Promise<void>): void }, width = 80, height = 24, options: { empty?: boolean; child?: boolean; readError?: boolean; error?: string; disabled?: boolean } = {}) {
  const f = fixture(options.empty ? [] : [comment("newest", true), ...Array.from({ length: 25 }, (_, i) => comment(`older-${i}`))])
  f.data.eligible = !options.child
  f.data.enabled = !options.disabled
  f.data.error = options.error ?? null
  const read = f.remote.view
  f.remote.view = async (...args) => {
    if (options.readError) throw new Error("unreachable")
    return structuredClone(await read(...args))
  }
  const model = new TeacherModel(f.remote)
  let closed = 0
  const keys = testKeymap()
  const [theme, setTheme] = createSignal(themeFixture())
  const api: TeacherUI = { get theme() { return theme() }, keymap: keys.keymap }
  const screen = await testRender(() => {
    const size = useTerminalDimensions()
    const panel = { get width() { return size().width }, focused: true, close() { closed++ } }
    return <Teacher api={api} panel={panel} model={model} title="Fixture session" />
  }, { width, height })
  t.after(() => screen.dispose())
  const frame = () => screen.captureCharFrame()
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 25)); await screen.renderOnce(); await screen.renderOnce() }
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 40; i++) { await settle(); if (predicate()) return }
    assert.fail(frame())
  }
  const key = async (name: string) => {
    screen.mockInput.pressKey(name)
    await settle()
  }
  await until(() => options.readError ? !!model.state.error : !!model.state.view)
  return { ...f, model, screen, frame, settle, until, key, setTheme, setMode: keys.setMode, closed: () => closed, active: keys.active }
}

for (const [width, height] of [[100, 30], [40, 12]]) test(`production comment wraps, scrolls and contains fixed chrome at ${width}x${height}`, async t => {
  const view = await setup(t, width, height)
  assert.match(view.frame(), /English teacher/)
  assert.match(view.frame(), /1\. "original newest/)
  assert.match(view.frame(), /Analysis on/)
  assert.match(view.frame(), /1\/26/)
  const body = view.screen.renderer.root.findDescendantById("english-body") as ScrollBoxRenderable
  const header = view.screen.renderer.root.findDescendantById("english-header") as BoxRenderable
  const hints = view.screen.renderer.root.findDescendantById("english-hints") as TextRenderable
  assert.ok(body.viewport.y >= header.y + header.height)
  assert.ok(body.viewport.y + body.viewport.height <= hints.y)
  assert.ok(body.scrollHeight > body.viewport.height)
  for (let i = 0; i < 8; i++) await view.key(KeyCodes.ARROW_DOWN)
  assert.ok(body.scrollTop > 0)
  assert.equal(view.model.state.view?.comment?.id, "newest")
  const scroll = body.scrollTop
  view.data.pending = 2
  await view.model.refresh()
  await view.settle()
  assert.equal(body.scrollTop, scroll)
  assert.match(view.frame(), /2 pending/)
  body.scrollTo(Infinity)
  await view.settle()
  assert.match(view.frame(), /END-4/)
  await view.key("\u001b[5~")
  assert.equal(view.model.state.view?.comment?.id, "older-0")
  assert.equal(body.scrollTop, 0)
  await view.key("\u001b[6~")
  assert.equal(view.model.state.view?.comment?.id, "newest")
  assert.match(view.frame(), /1\. "original newest/)
  const end = view.screen.renderer.root.findDescendantById("english-correction-4") as TextRenderable
  assert.ok(end.x >= body.viewport.x)
  assert.ok(end.x + end.width <= body.viewport.x + body.viewport.width)
})

test("single corrections are unnumbered and multiple corrections remain numbered", async t => {
  const view = await setup(t)
  assert.match(view.frame(), /1\. "original newest/)
  await view.key("\u001b[5~")
  assert.match(view.frame(), /"original older-0 0"/)
  assert.doesNotMatch(view.frame(), /1\. "original older-0/)
  await view.key("\u001b[6~")
  assert.match(view.frame(), /1\. "original newest/)
})

test("production history arrows, pagination, Enter and Escape preserve comment selection", async t => {
  const view = await setup(t, 60, 18)
  await view.key("l")
  assert.equal(view.model.state.mode, "list")
  for (let i = 0; i < 21; i++) await view.key(KeyCodes.ARROW_DOWN)
  assert.equal(view.model.state.pageIndex, 1)
  assert.equal(view.model.state.page?.items.length, 6)
  const selected = view.model.state.page!.items[view.model.state.selected].id
  view.data.items.unshift(comment("new-arrival"))
  view.model.changed()
  await view.settle()
  assert.equal(view.model.state.page!.items[view.model.state.selected].id, selected)
  assert.equal(view.model.state.listStale, true)
  const list = view.screen.renderer.root.findDescendantById("english-list") as ScrollBoxRenderable
  const row = view.screen.renderer.root.findDescendantById(`english-row-${selected}`) as BoxRenderable
  assert.ok(row.y >= list.viewport.y && row.y + row.height <= list.viewport.y + list.viewport.height)
  await view.key(KeyCodes.RETURN)
  assert.equal(view.model.state.view?.comment?.id, selected)
  await view.key("l")
  await view.key(KeyCodes.ARROW_UP)
  view.screen.mockInput.pressEscape()
  await view.settle()
  assert.equal(view.model.state.mode, "comment")
  assert.equal(view.model.state.view?.comment?.id, selected)
  assert.equal(view.closed(), 0)
  view.screen.mockInput.pressEscape()
  await view.until(() => view.closed() === 1)
})

test("Escape from history returns to the same scroll position in a long comment", async t => {
  const view = await setup(t, 60, 16)
  const body = () => view.screen.renderer.root.findDescendantById("english-body") as ScrollBoxRenderable
  for (let n = 0; n < 4; n++) await view.key(KeyCodes.ARROW_DOWN)
  const scroll = body().scrollTop
  assert.ok(scroll > 0)
  await view.key("l")
  await view.key(KeyCodes.ARROW_DOWN)
  await view.key(KeyCodes.ESCAPE)
  assert.equal(body().scrollTop, scroll)
  await view.key("\u001b[5~")
  assert.equal(body().scrollTop, 0)
})

test("refreshing a history page keeps the same selected row in view after an insertion", async t => {
  const view = await setup(t, 60, 14)
  await view.key("l")
  for (let i = 0; i < 7; i++) await view.key(KeyCodes.ARROW_DOWN)
  const id = view.model.state.page!.items[view.model.state.selected].id
  view.data.items.unshift(comment("arrival"))
  await view.key("r")
  assert.equal(view.model.state.page!.items[view.model.state.selected].id, id)
  const list = view.screen.renderer.root.findDescendantById("english-list") as ScrollBoxRenderable
  const row = view.screen.renderer.root.findDescendantById(`english-row-${id}`) as BoxRenderable
  assert.ok(row.y >= list.viewport.y && row.y + row.height <= list.viewport.y + list.viewport.height, view.frame())
})

test("Enter opens the visible row even while r refreshes both panes", async t => {
  const view = await setup(t)
  await view.key("l")
  await view.key(KeyCodes.ARROW_DOWN)
  const read = view.remote.view
  const commentRead = deferred<View>()
  const listRead = deferred<CommentList>()
  const signals: AbortSignal[] = []
  view.remote.view = (_, signal) => { signals.push(signal); return commentRead.promise }
  view.remote.list = (_, signal) => { signals.push(signal); return listRead.promise }
  await view.key("r")
  assert.equal(signals.length, 2)
  assert.match(view.frame(), /› Source older-0/)
  view.remote.view = read
  await view.key(KeyCodes.RETURN)
  assert.ok(signals.every(signal => signal.aborted))
  commentRead.reject(new Error("late view failure"))
  listRead.reject(new Error("late list failure"))
  await view.settle()
  assert.equal(view.model.state.mode, "comment")
  assert.match(view.frame(), /original older-0/)
  assert.doesNotMatch(view.frame(), /Could not load/)
})

test("a short narrow terminal still has room to scroll corrections alongside an error", async t => {
  const view = await setup(t, 32, 8, { error: "English analysis failed. Check model availability, credentials, and provider status." })
  const body = view.screen.renderer.root.findDescendantById("english-body") as ScrollBoxRenderable
  assert.ok(body.viewport.height > 0, view.frame())
  assert.match(view.frame(), /Esc\s+l list\s+t off\s+r refresh/)
  assert.match(view.frame(), /English analysis failed/)
  assert.match(view.frame(), /1\. "original newest/)
  await view.key(KeyCodes.ARROW_DOWN)
  assert.ok(body.scrollTop > 0)
  body.scrollTo(Infinity)
  await view.settle()
  assert.match(view.frame(), /END-4/)
})

test("native modal mode blocks every teacher navigation and toggle without changing selection", async t => {
  const view = await setup(t)
  view.setMode("modal")
  for (const key of ["t", "l", KeyCodes.ARROW_DOWN, "\u001b[5~", KeyCodes.RETURN]) await view.key(key)
  view.screen.mockInput.pressEscape()
  await view.settle()
  assert.equal(view.model.state.mode, "comment")
  assert.equal(view.model.state.view?.comment?.id, "newest")
  assert.equal(view.data.enabled, true)
  assert.equal(view.closed(), 0)
  const body = view.screen.renderer.root.findDescendantById("english-body") as ScrollBoxRenderable
  assert.equal(body.scrollTop, 0)
  view.setMode("base")
  await view.key("t")
  assert.equal(view.data.enabled, false)
  assert.match(view.frame(), /Analysis off/)
  assert.match(view.frame(), /1\. "original newest/)
})

test("modified shortcuts and repeated toggle, Enter and Escape events do not change the view", async t => {
  const view = await setup(t)
  for (const sequence of ["\u001b[116;2u", "\u001b[116;9u", "\u001b[116;17u", "\u001b[5;2~"]) {
    await view.key(sequence)
    assert.equal(view.data.enabled, true)
    assert.equal(view.model.state.view?.comment?.id, "newest")
  }
  await view.key("t")
  assert.equal(view.data.enabled, false)
  await view.key("\u001b[116;1:2u")
  assert.equal(view.data.enabled, false)
  await view.key("l")
  await view.key("\u001b[13;1:2u")
  assert.equal(view.model.state.mode, "list")
  await view.key(KeyCodes.ESCAPE)
  await view.key("\u001b[27;1:2u")
  assert.equal(view.closed(), 0)
})

test("only an unmodified left click on an action runs it", async t => {
  const view = await setup(t)
  const lines = view.frame().split("\n")
  const y = lines.findIndex(line => line.includes("t off"))
  assert.ok(y >= 0)
  const x = lines[y].indexOf("t off")
  const mouse = view.screen.mockMouse
  for (const button of [MouseButtons.MIDDLE, MouseButtons.RIGHT]) {
    await mouse.click(x, y, button)
    assert.equal(view.data.enabled, true)
  }
  await mouse.click(x, y, MouseButtons.LEFT, { modifiers: { shift: true } })
  assert.equal(view.data.enabled, true)
  await mouse.click(x - 1, y)
  assert.equal(view.data.enabled, true)
  await mouse.drag(x, y, x + 3, y)
  assert.equal(view.data.enabled, true)
  await mouse.drag(1, y, x, y)
  assert.equal(view.closed(), 0)
  assert.equal(view.data.enabled, true)
  view.setMode("modal")
  await mouse.click(x, y)
  assert.equal(view.data.enabled, true)
  view.setMode("base")
  await mouse.pressDown(x, y)
  assert.equal(view.data.enabled, true)
  await mouse.release(x, y)
  await view.until(() => !view.data.enabled)
  assert.match(view.frame(), /Analysis off/)
})

test("shrinking the terminal keeps the selected history row visible without another keypress", async t => {
  const view = await setup(t, 100, 32)
  await view.key("l")
  for (let i = 0; i < 8; i++) await view.key(KeyCodes.ARROW_DOWN)
  const selected = view.model.state.page!.items[view.model.state.selected].id
  view.screen.resize(40, 12)
  await view.settle()
  const list = view.screen.renderer.root.findDescendantById("english-list") as ScrollBoxRenderable
  const row = view.screen.renderer.root.findDescendantById(`english-row-${selected}`) as BoxRenderable
  assert.ok(row.y >= list.viewport.y && row.y + row.height <= list.viewport.y + list.viewport.height)
})

test("live resolved theme, Unicode and resize keep content and navigation usable", async t => {
  const view = await setup(t)
  const title = view.screen.renderer.root.findDescendantById("english-title") as TextRenderable
  const root = view.screen.renderer.root.findDescendantById("english-teacher") as BoxRenderable
  const before = title.fg
  view.setTheme(themeFixture("light"))
  await view.settle()
  assert.notDeepEqual(title.fg, before)
  assert.deepEqual(root.backgroundColor, themeFixture("light").background.base)
  view.screen.resize(40, 10)
  await view.settle()
  assert.match(view.frame(), /Esc close/)
  assert.match(view.frame(), /PgUp older/)
  const body = view.screen.renderer.root.findDescendantById("english-body") as ScrollBoxRenderable
  body.scrollTo(Infinity)
  await view.settle()
  assert.match(view.frame(), /END-4/)
  view.screen.resize(110, 28)
  await view.settle()
  await view.key("\u001b[5~")
  assert.match(view.frame(), /café 日本語/)
  assert.equal(body.scrollTop, 0)
  await view.key("l")
  view.screen.resize(40, 12)
  await view.settle()
  await view.key(KeyCodes.ARROW_DOWN)
  const selected = view.model.state.page!.items[view.model.state.selected]
  const list = view.screen.renderer.root.findDescendantById("english-list") as ScrollBoxRenderable
  const row = view.screen.renderer.root.findDescendantById(`english-row-${selected.id}`) as BoxRenderable
  assert.ok(row.y + row.height <= list.viewport.y + list.viewport.height)
})

for (const options of [{ empty: true }, { empty: true, disabled: true }, { child: true, empty: true }, { empty: true, error: "Provider unavailable: check model configuration." }]) test(`production status state ${JSON.stringify(options)}`, async t => {
  const view = await setup(t, 60, 16, options)
  const text = view.frame()
  if (options.child) {
    assert.match(text, /unavailable in child sessions/i)
    assert.match(text.replace(/\s+/g, " "), /memory maintenance sessions/)
    assert.doesNotMatch(text, /t off|t on/)
  } else {
    assert.match(text, /No comments yet\./)
    assert.match(text, options.disabled ? /Analysis off/ : /Analysis on/)
    assert.match(text, /Comments clear on server restart/)
    if (options.error) assert.match(text, /Provider unavailable/)
  }
  assert.doesNotMatch(text, /English is correct/)
})

test("an unavailable history is not labeled as loading, empty or zero in server memory", async t => {
  const view = await setup(t, 70, 16, { readError: true })
  assert.match(view.frame(), /Comments are unavailable/)
  assert.doesNotMatch(view.frame(), /Loading/)
  view.remote.list = async () => { throw new Error("offline") }
  await view.key("l")
  assert.match(view.frame(), /Could not load the comment list/)
  assert.doesNotMatch(view.frame(), /0 in server memory|No comments yet|Loading/)
  view.remote.view = fixture().remote.view
  view.model.changed()
  await view.settle()
  assert.match(view.frame(), /Could not load the comment list/)
  assert.doesNotMatch(view.frame(), /No comments yet/)
})

for (const pane of ["comment", "list"]) test(`an open ${pane} drops its text and count throughout a failed reconnect`, async t => {
  const view = await setup(t, 80, 18)
  await view.key("\u001b[5~")
  const oldView = view.model.state.view!
  const late = deferred<View>()
  view.remote.view = () => late.promise
  const oldRequest = view.model.refresh()
  if (pane === "list") {
    await view.key("l")
    await view.model.page("older")
    await view.settle()
    assert.match(view.frame(), /page 2 · 26 in server memory/)
    assert.match(view.frame(), /Source older-19/)
  } else {
    assert.match(view.frame(), /2\/26/)
    assert.match(view.frame(), /original older-0/)
  }
  const nextView = deferred<View>(), nextPage = deferred<CommentList>()
  view.remote.view = () => nextView.promise
  view.remote.list = () => nextPage.promise
  const reconnect = view.model.reconnect()
  await view.settle()
  const oldContent = /Source (?:older|newest)|original (?:older|newest)|replacement café|\/26|26 in server memory|page 2|#21/
  assert.doesNotMatch(view.frame(), oldContent)
  assert.match(view.frame(), /Loading comments/)
  nextView.reject(new Error("offline"))
  nextPage.resolve({ items: [], total: 0, next: null })
  await reconnect
  late.resolve(oldView)
  await oldRequest
  await view.settle()
  assert.doesNotMatch(view.frame(), oldContent)
  assert.doesNotMatch(view.frame(), /No comments yet|0 in server memory|Loading/)
  assert.match(view.frame(), /Comments are unavailable/)
  const fresh = fixture([])
  view.remote.view = fresh.remote.view
  view.remote.list = fresh.remote.list
  await view.key("r")
  assert.match(view.frame(), /No comments yet\./)
  assert.doesNotMatch(view.frame(), oldContent)
  if (pane === "list") {
    assert.match(view.frame(), /page 1 · 0 in server memory/)
    view.screen.mockInput.pressEscape()
    await view.settle()
    assert.doesNotMatch(view.frame(), oldContent)
    assert.match(view.frame(), /No comments yet\./)
  }
})

test("production unmount aborts pending request and releases the component keymap", async t => {
  const view = await setup(t)
  assert.equal(view.active(), 1)
  const late = deferred<View>()
  let signal!: AbortSignal
  view.remote.view = (_, request) => { signal = request; return late.promise }
  const refresh = view.model.refresh()
  await view.screen.dispose()
  assert.equal(signal.aborted, true)
  assert.equal(view.active(), 0)
  late.resolve({ ...view.model.state.view!, comment: comment("late") })
  await refresh
  assert.equal(view.closed(), 0)
  assert.notEqual(view.model.state.view?.comment?.id, "late")
})

async function pluginPanel(t: { after(fn: () => void | Promise<void>): void }, entrypoint = plugin) {
  const f = fixture([comment("first")])
  type Listener = (event: unknown) => void | Promise<void>
  const listeners = new Map<string, Listener>()
  const keys = testKeymap()
  const [panel, setPanel] = createSignal<PanelInput>()
  let slot!: SlotClaim<"session.panel">
  const host = {
    route: { type: "session", sessionID: "session-a" } as Route,
    reads: 0,
    toasts: [] as ToastOptions[],
    directory: "source-location",
    removed: false,
  }
  const showPanel: Context["ui"]["panel"]["open"] = (name, options) => {
    if (host.route.type !== "session") return false
    const { sessionID } = host.route
    if (panel()?.name === name && panel()?.sessionID === sessionID) return true
    setPanel({
      name, sessionID, width: 80, focused: true, presentation: options?.presentation ?? "panel",
      close: () => setPanel(undefined), focus() {}, toggleFullscreen() {},
    })
    return true
  }
  const api = {
    theme: themeFixture(),
    keymap: keys.keymap,
    data: {
      on: (name: string, callback: Listener) => {
        assert.ok(!listeners.has(name))
        listeners.set(name, callback)
        return () => listeners.delete(name)
      },
      session: { get: () => ({ title: "Source session" }) },
    },
    client: {
      session: { get: async () => ({ location: { directory: host.directory } }) },
      rpc: () => ({
        view: async (input: { id?: string }, options: { location: { directory: string }; signal: AbortSignal }) => {
          assert.equal(options.location.directory, host.directory)
          host.reads++
          return f.remote.view(input, options.signal)
        },
        list: (input: { cursor?: string }, options: { signal: AbortSignal }) => f.remote.list(input.cursor, options.signal),
      }),
    },
    ui: {
      slot(value: SlotClaim<"session.panel">) {
        assert.equal(value.append, "session.panel")
        slot = value
        return () => { host.removed = true }
      },
      panel: { open: showPanel },
      toast: { show: (toast: ToastOptions) => host.toasts.push(toast) },
    },
  } as unknown as Context
  const cleanup = await entrypoint.setup(api)
  t.after(() => cleanup?.())
  const screen = await testRender(() => <Show keyed when={panel()}>{input => slot.render(input)}</Show>, { width: 80, height: 20 })
  t.after(() => screen.dispose())
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 30)); await screen.renderOnce(); await screen.renderOnce() }
  const layer = keys.global
  const open = () => layer.commands![0].run()
  return { f, listeners, layer, host, keys, open, cleanup, panel, showPanel, screen, settle }
}

for (const stage of ["command", "subscription"]) test(`a failed ${stage} registration leaves no live listeners`, async () => {
  const listeners = new Set<string>()
  const api = {
    ui: { slot: () => () => {} },
    data: {
      on: (name: string) => {
        if (stage === "subscription" && listeners.size === 2) throw Error("registration failed")
        listeners.add(name)
        return () => listeners.delete(name)
      },
    },
    keymap: { layer: () => { if (stage === "command") throw Error("registration failed") } },
  } as unknown as Context
  await assert.rejects(async () => sourcePlugin.setup(api), /registration failed/)
  assert.equal(listeners.size, 0)
})

test("keyboard invocations yield to native modes and teardown releases a still-mounted panel", async t => {
  const { host, layer, keys, panel, screen, settle, cleanup, listeners } = await pluginPanel(t, sourcePlugin)
  const command = layer.commands![0]
  const event = new KeyEvent(parseKeypress(KeyCodes.F6)!)
  keys.setMode("modal")
  assert.equal(command.run(undefined, event), false)
  assert.equal(panel(), undefined)
  keys.setMode("base")
  await command.run(undefined, event)
  await settle()
  assert.equal(keys.active(), 1)
  assert.equal(host.reads, 1)
  event.repeated = true
  await command.run(undefined, event)
  await settle()
  assert.equal(host.reads, 1)
  await cleanup?.()
  await settle()
  assert.equal(keys.active(), 0)
  assert.equal(host.removed, true)
  assert.equal(listeners.size, 0)
  assert.doesNotMatch(screen.captureCharFrame(), /original first/)
})

test("outside a session the command only explains how to open the teacher", async t => {
  const { host, open, panel, keys } = await pluginPanel(t)
  for (const route of [{ type: "home" }, { type: "plugin", id: "another-plugin", name: "review" }] as const) {
    host.route = route
    await open()
    assert.deepEqual(host.toasts.pop(), { title: "English teacher", message: "Open a session first.", variant: "info" })
    assert.equal(host.route, route)
    assert.equal(panel(), undefined)
    assert.equal(keys.active(), 0)
    assert.equal(host.reads, 0)
  }
})

test("the teacher renders only its selected panel and Escape closes without navigating", async t => {
  const { host, panel, showPanel, keys, open, screen, settle } = await pluginPanel(t)
  showPanel("another-plugin.review")
  await settle()
  assert.equal(keys.active(), 0)
  assert.equal(host.reads, 0)
  assert.doesNotMatch(screen.captureCharFrame(), /English teacher/)
  await open()
  await settle()
  assert.equal(panel()?.presentation, "fullscreen")
  assert.equal(keys.active(), 1)
  assert.match(screen.captureCharFrame(), /original first/)
  screen.mockInput.pressEscape()
  await settle()
  assert.equal(panel(), undefined)
  assert.equal(keys.active(), 0)
  assert.deepEqual(host.route, { type: "session", sessionID: "session-a" })
})

test("session moves revoke old reads and reload only the affected panel at its new location", async t => {
  const { host, f, open, listeners, screen, settle } = await pluginPanel(t, sourcePlugin)
  await open()
  await settle()
  screen.mockInput.pressKey("l")
  await settle()
  assert.match(screen.captureCharFrame(), /Source first/)
  const late = deferred<View>()
  const original = f.remote.view
  let signal!: AbortSignal
  f.remote.view = (_, request) => { signal = request; return late.promise }
  listeners.get("rpc.english-teacher.changed")!({ data: { sessionID: "session-a" } })
  await settle()
  const move = (sessionID: string) => listeners.get("session.moved")!({ data: { sessionID, location: { directory: "destination" } } })
  move("other-session")
  assert.equal(signal.aborted, false)
  f.remote.view = original
  host.directory = "destination"
  f.data.items = [comment("destination")]
  move("session-a")
  assert.equal(signal.aborted, true)
  late.resolve({ status: f.status(), comment: comment("first"), position: 1, total: 1 })
  await settle()
  assert.match(screen.captureCharFrame(), /Source destination/)
  screen.mockInput.pressEscape()
  await settle()
  assert.match(screen.captureCharFrame(), /original destination/)
})

test("public entrypoint preserves live selection, resets on reconnect and forgets a restarted server's rows", async t => {
  const { f, listeners, layer, host, keys, panel, screen, settle } = await pluginPanel(t)
  assert.equal(layer.mode, "global")
  assert.equal(layer.commands?.length, 1)
  const command = layer.commands![0]
  assert.equal(command.id, "english-teacher.open")
  assert.equal(command.title, "English teacher")
  assert.equal(command.slash?.name, "english")
  assert.equal(command.palette, true)
  assert.equal(command.bind, undefined)
  await command.run()
  const originalPanel = panel()
  assert.equal(originalPanel?.sessionID, "session-a")
  assert.equal(originalPanel?.presentation, "fullscreen")
  const corrected = async (commentID: string) => {
    const event = { location: { directory: "source-location" }, data: { sessionID: "session-a", sessionTitle: "Source session", commentID } }
    await listeners.get("rpc.english-teacher.corrected")!(event)
  }
  await settle()
  assert.match(screen.captureCharFrame(), /original first/)
  await corrected("first")
  assert.equal(host.toasts.length, 1)
  f.data.items.unshift(comment("next"))
  const changed = () => listeners.get("rpc.english-teacher.changed")!({ data: { sessionID: "session-a" } })
  changed()
  await settle()
  assert.match(screen.captureCharFrame(), /original first/)
  assert.match(screen.captureCharFrame(), /2\/2/)
  const before = host.reads
  const connected = () => listeners.get("server.connected")!({})
  connected()
  await settle()
  assert.ok(host.reads > before)
  assert.match(screen.captureCharFrame(), /original next/)
  assert.match(screen.captureCharFrame(), /1\/2/)
  assert.equal(host.toasts.length, 1)
  await corrected("first")
  assert.equal(host.toasts.length, 1)
  await corrected("next")
  assert.equal(host.toasts.length, 2)
  connected()
  await settle()
  await corrected("next")
  assert.equal(host.toasts.length, 2)
  f.data.items.unshift(comment("latest"))
  const late = deferred<View>()
  const read = f.remote.view
  let pendingSignal: AbortSignal | undefined
  f.remote.view = (selection, signal) => {
    if (selection.id === "next") {
      pendingSignal = signal
      return late.promise
    }
    return read(selection, signal)
  }
  changed()
  await settle()
  assert.ok(pendingSignal)
  screen.mockInput.pressKey("l")
  await settle()
  assert.match(screen.captureCharFrame(), /page 1 · 3 in server memory/)
  await command.run()
  await settle()
  assert.equal(panel(), originalPanel)
  assert.equal(keys.active(), 1)
  assert.equal(pendingSignal.aborted, true)
  assert.match(screen.captureCharFrame(), /original latest/)
  assert.match(screen.captureCharFrame(), /1\/3/)
  late.resolve({ status: f.status(), comment: comment("first"), position: 3, total: 3 })
  await settle()
  assert.match(screen.captureCharFrame(), /original latest/)
  screen.mockInput.pressKey("l")
  await settle()
  assert.match(screen.captureCharFrame(), /page 1 · 3 in server memory/)
  f.data.items = []
  connected()
  await settle()
  assert.match(screen.captureCharFrame(), /page 1 · 0 in server memory/)
  assert.match(screen.captureCharFrame(), /No comments yet\./)
  assert.doesNotMatch(screen.captureCharFrame(), /Source (first|next|latest)/)
  screen.mockInput.pressEscape()
  await settle()
  assert.match(screen.captureCharFrame(), /No comments yet\./)
  assert.doesNotMatch(screen.captureCharFrame(), /original latest|1\/3/)
  assert.equal(host.toasts.length, 2)
  assert.equal(keys.active(), 1)
})

test("native deletion clears only its session's panes immediately, without waiting for the server", async t => {
  const { f, listeners, panel, open, screen, settle } = await pluginPanel(t)
  await open()
  await settle()
  assert.match(screen.captureCharFrame(), /original first/)
  screen.mockInput.pressKey("l")
  await settle()
  assert.match(screen.captureCharFrame(), /Source first/)
  const stale = comment("late-private")
  const view = deferred<View>(), list = deferred<CommentList>()
  const signals: AbortSignal[] = []
  f.remote.view = (_, signal) => { signals.push(signal); return view.promise }
  f.remote.list = (_, signal) => { signals.push(signal); return list.promise }
  screen.mockInput.pressKey("r")
  await settle()
  assert.equal(signals.length, 2)
  const deleted = (sessionID: string) => listeners.get("session.deleted")!({ data: { sessionID } })
  deleted("another-session")
  await settle()
  assert.ok(signals.every(signal => !signal.aborted))
  assert.match(screen.captureCharFrame(), /Source first/)
  deleted("session-a")
  assert.ok(signals.every(signal => signal.aborted))
  await settle()
  const forgotten = /Source (first|late-private)|original (first|late-private)|Source session|in server memory|1\/1|No comments yet|Loading|r refresh|l list/
  assert.doesNotMatch(screen.captureCharFrame(), forgotten)
  assert.match(screen.captureCharFrame(), /source session was deleted/i)
  view.resolve({ status: f.status(), comment: stale, position: 1, total: 1 })
  list.resolve({ items: [stale], total: 1, next: null })
  listeners.get("rpc.english-teacher.changed")!({ data: { sessionID: "session-a" } })
  listeners.get("server.connected")!({})
  screen.mockInput.pressKey("l")
  screen.mockInput.pressKey("r")
  await settle()
  assert.equal(signals.length, 2)
  assert.doesNotMatch(screen.captureCharFrame(), forgotten)
  screen.mockInput.pressEscape()
  await settle()
  assert.equal(panel(), undefined)
})
