import assert from "node:assert/strict"
import { test } from "node:test"
import type { Context } from "@opencode/plugin/tui/context"
import { teacherRemote, watchTeacher } from "../src/ui/client.ts"
import { TeacherModel } from "../src/ui/model.ts"
import { comment, deferred, fixture, type CommentList, type View } from "./tui-fixtures.ts"

test("latest, boundaries, source-order navigation and live selection preservation", async () => {
  const { data, remote } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  assert.equal(model.state.view?.comment?.id, "newest")
  await model.navigate("newer")
  assert.equal(model.state.view?.position, 1)
  await model.navigate("older")
  await model.navigate("older")
  assert.equal(model.state.view?.comment?.id, "older")
  data.items.unshift(comment("late-newest"))
  await model.refresh()
  assert.equal(model.state.view?.comment?.id, "older")
  assert.equal(model.state.view?.position, 3)
  await model.navigate("newer")
  assert.equal(model.state.view?.comment?.id, "newest")
  model.dispose()
  const reopened = new TeacherModel(remote)
  await reopened.refresh()
  assert.equal(reopened.state.view?.comment?.id, "late-newest")
  reopened.dispose()
})

test("queued live refresh cannot race navigation or a server-authoritative toggle", async () => {
  const { data, remote, status } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  const gate = deferred<View>()
  const original = remote.view
  remote.view = async () => gate.promise
  const navigation = model.navigate("older")
  model.changed()
  assert.equal(model.state.view?.comment?.id, "newest")
  remote.view = original
  gate.resolve({ status: status(), comment: data.items[1], position: 2, total: 2 })
  await navigation
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(model.state.view?.comment?.id, "older")
  const toggle = deferred<ReturnType<typeof status>>()
  remote.setEnabled = () => toggle.promise
  const changing = model.toggle()
  assert.equal(model.state.view?.status.enabled, true)
  model.changed()
  data.enabled = false
  toggle.resolve(status())
  await changing
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(model.state.view?.status.enabled, false)
  model.dispose()
})

test("bounded history pages select, return to prior comment, preserve identity on events", async () => {
  const { remote } = fixture(Array.from({ length: 45 }, (_, i) => comment(`item-${i}`)))
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  for (let i = 0; i < 21; i++) await model.select(1)
  assert.equal(model.state.page?.items.length, 20)
  assert.equal(model.state.page?.items[model.state.selected].id, "item-21")
  model.changed()
  assert.equal(model.state.page?.items[model.state.selected].id, "item-21")
  assert.equal(model.state.listStale, true)
  await new Promise(resolve => setImmediate(resolve))
  model.back()
  assert.equal(model.state.view?.comment?.id, "item-0")
  await model.openList()
  await model.openSelected()
  assert.equal(model.state.view?.comment?.id, "item-21")
  await model.openList()
  await model.page("newer")
  assert.equal(model.state.selected, 19)
  await model.page("older")
  await model.page("older")
  assert.equal(model.state.page?.items.length, 5)
  await model.page("older")
  assert.equal(model.state.pageIndex, 2)
  model.dispose()
})

test("reopening a hidden list picks up changes discovered by live and manual refreshes", async () => {
  const { data, remote } = fixture([])
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  model.back()
  data.items.unshift(comment("first"))
  model.changed()
  await new Promise(resolve => setImmediate(resolve))
  await model.openList()
  assert.deepEqual(model.state.page?.items.map(item => item.id), ["first"])
  model.back()
  data.items.unshift(comment("second"))
  await model.refresh()
  await model.openList()
  assert.deepEqual(model.state.page?.items.map(item => item.id), ["second", "first"])
  assert.equal(model.state.page?.items[model.state.selected].id, "first")
  assert.equal(model.state.listStale, false)
  model.dispose()
})

for (const operation of ["refresh", "toggle"] as const) {
  test(`a late list reply cannot hide an increase reported by ${operation}`, async () => {
    const { data, remote } = fixture()
    const model = new TeacherModel(remote)
    await model.refresh()
    await model.openList()
    const previous = model.state.page!
    const list = remote.list
    const late = deferred<CommentList>()
    remote.list = () => late.promise
    const pending = model.refreshList()
    data.items.unshift(comment("arrival"))
    await model[operation]()
    late.resolve(previous)
    await pending
    assert.equal(model.state.listStale, true)
    assert.equal(model.state.page?.items[model.state.selected].id, "newest")

    remote.list = list
    model.back()
    await model.openList()
    assert.equal(model.state.page?.total, 3)
    assert.equal(model.state.page?.items[model.state.selected].id, "newest")
    assert.equal(model.state.listStale, false)
    model.dispose()
  })
}

test("a list that overtakes a comment read updates its position without changing the selection", async () => {
  const { data, remote } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  const previous = model.state.view!
  const read = remote.view
  const late = deferred<View>()
  remote.view = () => late.promise
  const pending = model.refresh()
  data.items.unshift(comment("arrival"))
  await model.openList()
  remote.view = read
  late.resolve(previous)
  await pending
  model.back()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(model.state.view?.comment?.id, "newest")
  assert.equal(model.state.view?.position, 2)
  assert.equal(model.state.view?.total, 3)
  await model.navigate("newer")
  assert.equal(model.state.view?.comment?.id, "arrival")
  model.dispose()
})

test("an in-flight status refresh does not swallow explicit comment navigation", async () => {
  const { remote } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  const original = remote.view
  for (const action of ["page", "enter"]) {
    if (action === "enter") {
      await model.openList()
      await model.select(1)
    }
    const late = deferred<View>()
    const before = model.state.view!
    let signal!: AbortSignal
    remote.view = (_, request) => { signal = request; return late.promise }
    const updating = model.refresh()
    remote.view = original
    if (action === "page") await model.navigate("older")
    else await model.openSelected()
    assert.equal(signal.aborted, true)
    late.resolve(before)
    await updating
    assert.equal(model.state.mode, "comment")
    assert.equal(model.state.view?.comment?.id, "older")
    await model.navigate("newer")
  }
  model.dispose()
})

test("a toggle interrupts a background read, then refreshes the same selection without a second write", async () => {
  const { data, remote, status } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.navigate("older")
  const previous = model.state.view!
  const read = remote.view
  const late = deferred<View>()
  let signal!: AbortSignal
  remote.view = (_, request) => { signal = request; return late.promise }
  const refreshing = model.refresh()
  const write = deferred<ReturnType<typeof status>>()
  const writes: boolean[] = []
  remote.setEnabled = enabled => { writes.push(enabled); return write.promise }
  const changing = model.toggle()
  assert.ok(signal.aborted)
  assert.equal(model.state.loading, false)
  assert.equal(model.state.toggling, true)
  assert.equal(model.state.view?.status.enabled, true)
  await model.toggle()
  assert.deepEqual(writes, [false])

  let reads = 0
  remote.view = (input, signal) => { reads++; return read(input, signal) }
  data.enabled = false
  write.resolve(status())
  data.items.unshift(comment("arrival"))
  await changing
  late.resolve(previous)
  await refreshing
  assert.equal(reads, 1)
  assert.equal(model.state.view?.status.enabled, false)
  assert.equal(model.state.view?.comment?.id, "older")
  assert.equal(model.state.view?.position, 3)
  model.dispose()
})

test("a toggle cannot cancel an explicit navigation", async () => {
  const { remote, data, status } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  const next = deferred<View>()
  remote.view = () => next.promise
  const paging = model.navigate("older")
  await model.toggle()
  assert.equal(data.enabled, true)
  next.resolve({ status: status(), comment: data.items[1], position: 2, total: 2 })
  await paging
  assert.equal(model.state.view?.comment?.id, "older")
  model.dispose()
})

test("back/dispose cancels pending reads and prevents late state publication", async () => {
  const { remote, status } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  const page = deferred<CommentList>()
  let signal!: AbortSignal
  remote.list = (_, value) => { signal = value; return page.promise }
  const loading = model.openList()
  model.back()
  assert.equal(signal.aborted, true)
  page.resolve({ items: [comment("late")], next: null, total: 1 })
  await loading
  assert.equal(model.state.page, undefined)
  const read = deferred<View>()
  remote.view = (_, value) => { signal = value; return read.promise }
  const refresh = model.refresh()
  let updates = 0
  model.subscribe(() => updates++)
  model.dispose()
  read.resolve({ status: status(), comment: comment("disposed"), position: 1, total: 1 })
  await refresh
  assert.equal(signal.aborted, true)
  assert.equal(updates, 0)
  assert.notEqual(model.state.view?.comment?.id, "disposed")
})

test("a status-only change during a history request keeps the returned snapshot marked stale", async () => {
  const { data, remote } = fixture([])
  const model = new TeacherModel(remote)
  const pending = deferred<CommentList>()
  remote.list = () => pending.promise
  const opening = model.openList()
  data.pending = 1
  model.changed()
  pending.resolve({ items: [], total: 0, next: null })
  await opening
  assert.equal(model.state.listStale, true)
  await model.refreshList()
  assert.equal(model.state.listStale, false)
  model.dispose()
})

test("a list refresh follows the row selected while it was loading", async () => {
  const { data, remote } = fixture()
  const model = new TeacherModel(remote)
  await model.openList()
  const reply = deferred<CommentList>()
  remote.list = () => reply.promise
  const pending = model.refreshList()
  await model.select(1)
  assert.equal(model.state.selected, 1)
  reply.resolve({ items: [comment("arrival"), ...data.items], total: 3, next: null })
  await pending
  assert.equal(model.state.page?.items[model.state.selected].id, "older")
  model.dispose()
})

test("a requested page takes priority over an outstanding list refresh", async () => {
  const { remote } = fixture(Array.from({ length: 25 }, (_, i) => comment(`item-${i}`)))
  const model = new TeacherModel(remote)
  await model.openList()
  const list = remote.list
  const reply = deferred<CommentList>()
  let signal!: AbortSignal
  remote.list = (_, request) => { signal = request; return reply.promise }
  const pending = model.refreshList()
  remote.list = list
  await model.page("older")
  assert.equal(signal.aborted, true)
  reply.reject(new Error("superseded"))
  await pending
  assert.equal(model.state.pageIndex, 1)
  assert.equal(model.state.page?.items[0].id, "item-20")
  model.dispose()
})

test("reconnect forgets all anchors, queued refreshes and snapshots before fresh replies", async () => {
  const { data, remote, status } = fixture(Array.from({ length: 45 }, (_, i) => comment(`item-${i}`)))
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.navigate("older")
  await model.openList()
  await model.page("older")
  await model.select(2)
  const before = model.state
  const oldView = deferred<View>(), oldPage = deferred<CommentList>()
  const signals: AbortSignal[] = []
  remote.view = ({ id }, signal) => { assert.equal(id, "item-1"); signals.push(signal); return oldView.promise }
  remote.list = (cursor, signal) => { assert.equal(cursor, before.page!.next); signals.push(signal); return oldPage.promise }
  const refreshing = model.refresh(), paging = model.page("older")
  model.changed()
  assert.equal(signals.length, 2)

  data.items = []
  const freshView = deferred<View>(), freshPage = deferred<CommentList>()
  let reads = 0, lists = 0
  remote.view = (selection) => { reads++; assert.deepEqual(selection, {}); return freshView.promise }
  remote.list = (cursor) => { lists++; assert.equal(cursor, undefined); return freshPage.promise }
  const reconnect = model.reconnect()
  const waiting = model.state
  assert.ok(signals.every(signal => signal.aborted))
  assert.equal(waiting.mode, "list")
  assert.equal(waiting.view, undefined)
  assert.equal(waiting.page, undefined)
  assert.equal(waiting.pageIndex, 0)
  assert.equal(waiting.selected, 0)
  assert.equal(waiting.listStale, false)
  oldPage.resolve(before.page!)
  await paging
  assert.equal(model.state, waiting)
  assert.equal(waiting.listLoading, true)

  freshView.resolve({ status: status(), comment: null, position: 0, total: 0 })
  freshPage.resolve({ items: [], next: null, total: 0 })
  await reconnect
  oldView.resolve(before.view!)
  await refreshing
  assert.equal(model.state.view?.comment, null)
  assert.equal(model.state.view?.status.count, 0)
  assert.deepEqual(model.state.page, { items: [], next: null, total: 0 })
  await model.page("newer")
  await model.page("older")
  assert.equal(reads, 1)
  assert.equal(lists, 1)
  model.dispose()
})

test("a toggle from before reconnect cannot acknowledge an old setting or overwrite an outage", async () => {
  const { remote, status } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  const toggle = deferred<ReturnType<typeof status>>()
  let signal!: AbortSignal
  remote.setEnabled = (_, request) => { signal = request; return toggle.promise }
  const pending = model.toggle()
  model.changed()
  remote.list = remote.view = async () => { throw Error("offline") }
  await model.reconnect()
  assert.equal(signal.aborted, true)
  toggle.resolve({ ...status(), enabled: false })
  await pending
  assert.equal(model.state.view, undefined)
  assert.equal(model.state.page, undefined)
  assert.equal(model.state.toggling, false)
  assert.match(model.state.error!, /Could not load/)
  assert.doesNotMatch(model.state.error!, /offline/)
  model.dispose()
})

test("a missing selected comment drops even a hidden cached page before the list reopens", async () => {
  const { data, remote } = fixture()
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  await model.select(1)
  await model.openSelected()
  assert.equal(model.state.view?.comment?.id, "older")
  data.items = [comment("replacement-newest"), comment("replacement-older")]
  await model.refresh()
  const refreshed = model.state
  assert.equal(refreshed.view?.comment?.id, "replacement-newest")
  assert.equal(refreshed.page, undefined)
  await model.openList()
  assert.equal(model.state.page?.items[model.state.selected].id, "replacement-newest")
  model.dispose()
})

for (const direction of ["older", "newer"] as const) test(`a missing ${direction} anchor discards the cached list even at the same total`, async () => {
  const { data, remote } = fixture([comment("a"), comment("b")])
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  model.back()
  if (direction === "newer") await model.navigate("older")
  const anchor = model.state.view!.comment!.id
  data.items = [comment("c"), comment("d")]
  const selections: unknown[] = []
  const view = remote.view
  remote.view = (selection, signal) => { selections.push(selection); return view(selection, signal) }
  await model.navigate(direction)
  assert.deepEqual(selections, [{ id: anchor, direction }, {}])
  assert.equal(model.state.view?.comment?.id, "c")
  const reset = model.state
  assert.equal(reset.page, undefined)
  await model.openList()
  assert.deepEqual(model.state.page?.items.map(item => item.id), ["c", "d"])
  model.dispose()
})

test("directional recovery does not retry a failing latest read, or retry a transport error", async () => {
  for (const failure of [{ type: "unavailable", message: "Unavailable", data: null }, Error("offline")]) {
    const { remote } = fixture()
    const model = new TeacherModel(remote)
    await model.refresh()
    await model.openList()
    model.back()
    const selections: unknown[] = []
    remote.view = async (selection) => { selections.push(selection); throw failure }
    await model.navigate("older")
    assert.deepEqual(selections, [{ id: "newest", direction: "older" }, ...(failure instanceof Error ? [] : [{}])])
    assert.match(model.state.error!, /Could not load comments/)
    assert.equal(model.state.view, undefined)
    assert.equal(model.state.page, undefined)
    model.dispose()
  }
})

test("an expired list cursor restarts from page one; a failed read never offers cached rows", async () => {
  const { data, remote } = fixture(Array.from({ length: 45 }, (_, i) => comment(`item-${i}`)))
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.openList()
  await model.page("older")
  data.items = [comment("fresh")]
  await model.page("older")
  assert.equal(model.state.mode, "list")
  assert.equal(model.state.pageIndex, 0)
  assert.equal(model.state.page?.items[model.state.selected].id, "fresh")
  assert.equal(model.state.view?.comment?.id, "fresh")
  remote.list = async () => { throw Error("offline") }
  await model.refreshList()
  assert.equal(model.state.page, undefined)
  assert.equal(model.state.view, undefined)
  assert.match(model.state.listError!, /Could not load the comment list/)
  model.dispose()
})

test("empty, child, disabled and failed operations remain distinct", async () => {
  const { data, remote } = fixture([])
  const model = new TeacherModel(remote)
  await model.refresh()
  await model.toggle()
  assert.equal(model.state.view?.status.enabled, false)
  assert.equal(model.state.view?.comment, null)
  data.eligible = false
  await model.refresh()
  let toggles = 0
  remote.setEnabled = async () => { toggles++; throw Error("raw provider content") }
  await model.toggle()
  assert.equal(toggles, 0)
  data.eligible = true
  await model.refresh()
  await model.toggle()
  assert.match(model.state.error!, /Could not change/)
  assert.doesNotMatch(model.state.error!, /raw provider/)
  remote.view = async () => { throw Error("private body") }
  await model.refresh()
  assert.match(model.state.error!, /Could not load/)
  model.dispose()
})

test("each RPC resolves current session location and aborted lookups cannot dispatch", async () => {
  const calls: unknown[][] = []
  let directory = "project-a"
  const client = {
    session: { get: async () => ({ location: { directory } }) },
    rpc: () => ({ view: async (...args: unknown[]) => { calls.push(args); return {} }, list: async (...args: unknown[]) => { calls.push(args); return {} }, setEnabled: async (...args: unknown[]) => { calls.push(args); return {} } }),
  }
  const remote = teacherRemote({ client } as unknown as Context, "s")
  const scope = new AbortController()
  await remote.view({}, scope.signal)
  directory = "project-b"
  await remote.list("cursor", scope.signal)
  await remote.setEnabled(false, scope.signal)
  assert.deepEqual(calls.map(call => call[0]), [{ sessionID: "s" }, { sessionID: "s", limit: 20, cursor: "cursor" }, { sessionID: "s", enabled: false }])
  assert.deepEqual(calls.map(call => (call[1] as { location: unknown }).location), [{ directory: "project-a" }, { directory: "project-b" }, { directory: "project-b" }])
  scope.abort()
  await assert.rejects(remote.view({}, scope.signal))
  assert.equal(calls.length, 3)
})

test("after a client replacement the session lookup and RPC use the same current connection", async () => {
  const calls: string[] = []
  function client(name: string) {
    return {
      session: { get: async () => ({ location: { directory: name } }) },
      rpc: () => ({ view: async (_input: unknown, { location }: { location: { directory: string } }) => {
        calls.push(`${name}:${location.directory}`)
      } }),
    }
  }
  const api = { client: client("old") }
  const remote = teacherRemote(api as unknown as Context, "s")
  const { signal } = new AbortController()
  await remote.view({}, signal)
  api.client = client("new")
  await remote.view({}, signal)
  assert.deepEqual(calls, ["old:old", "new:new"])
})

test("cancelling as the session lookup resolves prevents a setting write", async () => {
  const lookup = deferred<{ location: { directory: string } }>()
  let writes = 0
  const client = {
    session: { get: () => lookup.promise },
    rpc: () => ({ setEnabled: async () => { writes++ } }),
  }
  const scope = new AbortController()
  const remote = teacherRemote({ client } as unknown as Context, "s")
  const pending = remote.setEnabled(false, scope.signal)
  lookup.resolve({ location: { directory: "project" } })
  // Let the lookup finish, then cancel before the waiting RPC resumes.
  await Promise.resolve()
  scope.abort()
  await assert.rejects(pending)
  assert.equal(writes, 0)
})

test("live cross-session toasts deduplicate, validate ownership, do not navigate or replay", async () => {
  type Listener = (event: unknown) => Promise<void> | void
  const listeners = new Map<string, Listener>()
  const toasts: unknown[] = []
  const changes: string[] = []
  const deletions: string[] = []
  const moves: string[] = []
  let connections = 0
  let parentID: string | undefined
  let homeMemoryMaintenance = false
  let directory = "project"
  const session = () => ({ parentID, location: { directory }, title: "Another session", metadata: { homeMemoryMaintenance } })
  let get = async () => session()
  const lookups = new Map<string, AbortSignal>()
  const api = {
    client: { session: { get: ({ sessionID }: { sessionID: string }, { signal }: { signal: AbortSignal }) => { lookups.set(sessionID, signal); return get() } } },
    data: { on: (name: string, callback: Listener) => { listeners.set(name, callback); return () => listeners.delete(name) } },
    ui: { toast: { show: (toast: unknown) => toasts.push(toast) }, router: { navigate: () => assert.fail("Toast must not navigate") } },
  } as unknown as Context
  const stop = watchTeacher(api, {
    changed: id => changes.push(id),
    deleted: id => deletions.push(id),
    moved: id => moves.push(id),
    reconnected: () => { connections++ },
  })
  const corrected = (id: string, sessionID = "other-session") => listeners.get("rpc.english-teacher.corrected")!({ location: { directory: "project" }, data: { sessionID, commentID: id, sessionTitle: "Fallback" } })
  await Promise.all([corrected("one"), corrected("one")])
  assert.equal(toasts.length, 1)
  assert.match(JSON.stringify(toasts), /Another session.*New comment available\..*\/english/)
  assert.doesNotMatch(JSON.stringify(toasts), /original|replacement|saved/i)
  parentID = "parent"
  await corrected("child")
  parentID = undefined
  homeMemoryMaintenance = true
  await corrected("maintenance")
  homeMemoryMaintenance = false
  directory = "moved"
  await corrected("moved")
  assert.equal(toasts.length, 1)
  directory = "project"
  listeners.get("rpc.english-teacher.changed")!({ data: { sessionID: "other-session" } })
  assert.deepEqual(changes, ["other-session"])
  const late = deferred<ReturnType<typeof session>>()
  get = () => late.promise
  const pending = corrected("late")
  listeners.get("server.connected")!({})
  assert.deepEqual(changes, ["other-session"])
  assert.equal(connections, 1)
  late.resolve(session())
  await pending
  assert.equal(toasts.length, 1)
  get = async () => session()
  await corrected("one")
  assert.equal(toasts.length, 1)
  await corrected("late")
  await corrected("moved")
  assert.equal(toasts.length, 3, "Only displayed notifications should be remembered across reconnects")
  const stale = deferred<ReturnType<typeof session>>()
  get = () => stale.promise
  const moving = corrected("during-move")
  listeners.get("session.moved")!({ data: { sessionID: "other-session", location: { directory: "destination" } } })
  assert.deepEqual(moves, ["other-session"])
  assert.equal(lookups.get("other-session")?.aborted, true)
  stale.resolve(session())
  await moving
  get = async () => session()
  await corrected("one")
  assert.equal(toasts.length, 3, "Moving cancels old lookups but retains the displayed IDs")
  const lookup = deferred<ReturnType<typeof session>>()
  get = () => lookup.promise
  const both = [corrected("new", "deleted-session"), corrected("new", "other-session")]
  listeners.get("session.deleted")!({ data: { sessionID: "deleted-session" } })
  assert.deepEqual(deletions, ["deleted-session"])
  assert.equal(lookups.get("deleted-session")?.aborted, true)
  assert.equal(lookups.get("other-session")?.aborted, false)
  lookup.resolve(session())
  await Promise.all(both)
  assert.equal(toasts.length, 4)
  assert.match(JSON.stringify(toasts.at(-1)), /"sessionID":"other-session"/)
  const final = corrected("disposed")
  stop()
  await final
  assert.equal(toasts.length, 4)
  assert.equal(listeners.size, 0)
})
