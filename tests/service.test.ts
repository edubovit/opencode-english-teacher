import assert from "node:assert/strict"
import { Deferred, Effect, Exit } from "effect"
import { makePrompt } from "../src/analysis.ts"
import { prepareText } from "../src/filter.ts"
import { History } from "../src/history.ts"
import { createTeacher, Unavailable } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, clean, corrected, eventually, memoryStorage, serverTest, settled, writeSetting } from "./server-fixtures.ts"

serverTest("stateless jobs are isolated, duplicates are ignored, and out-of-order completions retain source order", function* (f) {
  const teacher = yield* f.start()
  const first = admission(1, "one", "This gives advices.\n```\nSECRET_CODE\n```")
  yield* teacher.admit(first)
  yield* teacher.admit(first)
  yield* teacher.admit(admission(2))
  yield* eventually(() => f.calls.length === 2)
  const [earlier, later] = f.calls
  assert.equal(earlier.prompt, makePrompt(prepareText(first.text)))
  assert.doesNotMatch(earlier.prompt, /SECRET_CODE/)
  assert.doesNotMatch(earlier.prompt, /Source session/)
  yield* Deferred.succeed(later.result, corrected)
  yield* eventually(() => f.notifications.length === 1)
  yield* Deferred.succeed(earlier.result, corrected)
  yield* settled(teacher)
  assert.deepEqual(f.notifications, [
    { sessionID: "one", commentID: "message-2", sessionTitle: "Source session" },
    { sessionID: "one", commentID: "message-1", sessionTitle: "Source session" },
  ])
  yield* teacher.admit(first)
  yield* settled(teacher)
  assert.equal(f.calls.length, 2)
  assert.equal((yield* teacher.status("one")).count, 2)

  const newest = yield* teacher.view("one")
  assert.equal(newest.comment?.id, "message-2")
  assert.equal(newest.position, 1)
  assert.equal(newest.total, 2)
  const older = yield* teacher.view("one", newest.comment!.id, "older")
  assert.equal(older.comment?.id, "message-1")
  assert.equal(older.position, 2)
  assert.deepEqual(yield* teacher.view("one", older.comment!.id, "newer"), newest)
  const page = yield* teacher.list("one", undefined, 1)
  assert.deepEqual(page.items, [newest.comment])
  assert.equal(page.total, 2)
  assert.ok(page.next)
  assert.deepEqual(yield* teacher.list("one", page.next, 1), { items: [older.comment], total: 2, next: null })
  assert.ok((yield* Effect.flip(teacher.list("two", page.next, 1))) instanceof Unavailable)

  yield* f.analyze(teacher, 3, clean)
  assert.deepEqual(yield* teacher.view("one"), newest)
  assert.equal(f.notifications.length, 2)
  assert.deepEqual(f.writes, [], "even provisional correction, count, index or dedup writes are forbidden")
  assert.equal(f.data.size, 0, "a commented session with no explicit setting has no durable state")
})

serverTest("disable interrupts running work, rejects queued work and never replays on re-enable", function* (f) {
  const teacher = yield* f.start({ concurrency: 1 })
  yield* teacher.admit(admission(1))
  yield* teacher.admit(admission(2))
  yield* eventually(() => f.calls.length === 1 && f.selections.length === 2)
  const disabled = yield* teacher.setEnabled("one", false)
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.overridden, true)
  yield* eventually(() => f.calls[0].interrupted)
  yield* Deferred.succeed(f.calls[0].result, corrected)
  yield* teacher.setEnabled("one", true)
  yield* teacher.admit(admission(2))
  assert.equal(f.calls.length, 1)
  assert.equal((yield* teacher.status("one")).count, 0)
  yield* f.analyze(teacher, 3, corrected)
  assert.equal((yield* teacher.setEnabled("one", false)).count, 1)
  assert.equal((yield* teacher.view("one")).comment?.id, "message-3")

  const settingsOnly = memoryStorage()
  const reference = createStore(settingsOnly.storage)
  for (const enabled of [false, true, false]) yield* writeSetting(reference, "one", enabled)
  assert.deepEqual(f.writes, settingsOnly.writes, "setting changes never carry analysis data into KV")
})

serverTest("same-server reload keeps comments and explicit settings; new defaults and invalid config do not reanalyze", function* (f) {
  const teacher = yield* f.start({ enabledByDefault: false })
  yield* teacher.admit(admission(1))
  yield* settled(teacher)
  assert.equal(f.calls.length, 0)
  assert.equal((yield* teacher.status("two")).enabled, false)
  yield* teacher.setEnabled("one", true)
  const settingsWrites = [...f.writes]
  yield* f.analyze(teacher, 2, corrected)
  yield* teacher.stop()

  const next = yield* createTeacher(f.host, createStore(f.storage), { enabledByDefault: true }, { history: f.history })
  const explicit = yield* next.status("one")
  assert.equal(explicit.enabled, true)
  assert.equal(explicit.overridden, true)
  const inherited = yield* next.status("two")
  assert.equal(inherited.enabled, true)
  assert.equal(inherited.overridden, false)
  assert.equal((yield* next.view("one")).total, 1)
  yield* next.admit(admission(2))
  yield* settled(next)
  assert.equal(f.calls.length, 1)
  assert.equal(f.notifications.length, 1)
  yield* next.stop()

  const invalid = yield* createTeacher(f.host, f.store, { error: "Fix invalid teacher options." }, { history: f.history })
  yield* invalid.admit(admission(3))
  const status = yield* invalid.status("one")
  assert.equal(status.enabled, false)
  assert.match(status.error!, /invalid/)
  assert.equal((yield* invalid.view("one")).comment?.id, "message-2")
  assert.deepEqual((yield* invalid.list("one")).items.map(item => item.id), ["message-2"])
  assert.equal(f.calls.length, 1)
  assert.ok(Exit.isFailure(yield* Effect.exit(invalid.setEnabled("one", true))))
  assert.deepEqual(f.writes, settingsWrites)
})

serverTest("a new server with the same durable KV starts empty, preserves overrides and never backfills old jobs or counts", function* (f) {
  const teacher = yield* f.start({ enabledByDefault: false })
  yield* teacher.setEnabled("one", true)
  yield* teacher.setEnabled("two", false)
  const settingsWrites = [...f.writes]
  yield* teacher.admit(admission(1))
  yield* teacher.admit(admission(2))
  yield* eventually(() => f.calls.length === 2)
  yield* Deferred.succeed(f.calls[0].result, corrected)
  yield* Deferred.succeed(f.calls[1].result, corrected)
  yield* settled(teacher)
  const oldPage = yield* teacher.list("one", undefined, 1)
  assert.equal(oldPage.total, 2)
  assert.ok(oldPage.next)
  const running = yield* f.request(teacher, 3)
  yield* teacher.stop()
  assert.ok(running.interrupted)

  const restarted = yield* createTeacher(f.host, createStore(f.storage), { enabledByDefault: true }, { history: new History() })
  yield* Deferred.succeed(running.result, corrected)
  yield* restarted.maintain
  const empty = yield* restarted.view("one", "message-2")
  assert.equal(empty.comment, null)
  assert.equal(empty.position, 0)
  assert.equal(empty.total, 0)
  assert.equal(empty.status.count, 0)
  assert.equal(empty.status.pending, 0)
  assert.equal(empty.status.enabled, true)
  assert.equal(empty.status.overridden, true)
  assert.deepEqual(yield* restarted.list("one"), { items: [], total: 0, next: null })
  assert.ok((yield* Effect.flip(restarted.list("one", oldPage.next, 1))) instanceof Unavailable)
  assert.ok((yield* Effect.flip(restarted.view("one", "message-2", "older"))) instanceof Unavailable)
  const disabled = yield* restarted.status("two")
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.overridden, true)
  yield* restarted.admit(admission(4, "two"))
  yield* settled(restarted, "two")
  assert.equal(f.calls.length, 3)
  assert.equal(f.notifications.length, 2)

  yield* f.analyze(restarted, 4, corrected)
  const current = yield* restarted.view("one", "message-2")
  assert.equal(current.comment?.id, "message-4", "a stale view selection falls back to the latest live comment")
  assert.equal(current.status.count, 1)
  assert.equal(current.total, 1)
  assert.ok((yield* Effect.flip(restarted.view("one", "message-2", "newer"))) instanceof Unavailable)
  assert.deepEqual(f.writes, settingsWrites)
})

serverTest("a missed move transfers only published comments and settings; a missed deletion purges both on access", function* (f) {
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, corrected)
  yield* teacher.setEnabled("one", true)
  const running = yield* f.request(teacher, 2)
  f.sessions.get("one")!.directory = "elsewhere"
  const before = f.changes.length
  yield* Deferred.succeed(running.result, corrected)
  yield* eventually(() => f.changes.length > before)

  const other = yield* createTeacher({ ...f.host, directory: "elsewhere" }, f.store, { enabledByDefault: false }, { history: f.history })
  assert.ok(Exit.isFailure(yield* Effect.exit(teacher.view("one"))))
  assert.equal((yield* other.view("one")).comment?.id, "message-1")
  assert.deepEqual((yield* other.list("one")).items.map(item => item.id), ["message-1"])
  const status = yield* other.status("one")
  assert.equal(status.enabled, true)
  assert.equal(status.overridden, true)
  yield* other.admit({ ...admission(1), directory: "elsewhere" })
  yield* settled(other)
  assert.equal(f.calls.length, 2)
  assert.equal(f.notifications.length, 1)

  f.sessions.delete("one")
  assert.ok(Exit.isFailure(yield* Effect.exit(other.status("one"))))
  assert.equal((yield* f.store.state("one")).enabled, undefined)
  assert.equal(f.history.count("one"), 0)
})

serverTest("a job discovering a missed deletion clears older history even when it interrupts itself", function* (f) {
  const teacher = yield* f.start()
  yield* teacher.setEnabled("one", true)
  yield* f.analyze(teacher, 1, corrected)
  assert.equal(f.history.count("one"), 1)
  const running = yield* f.request(teacher, 2)
  f.sessions.delete("one")
  yield* Deferred.succeed(running.result, corrected)
  yield* eventually(() => f.history.count("one") === 0 && f.data.size === 0)
  assert.equal(f.notifications.length, 1)
})

for (const action of ["deleted", "maintain"]) {
  serverTest(`forgetting the last history via ${action} invalidates open views exactly once`, function* (f) {
    const teacher = yield* f.start()
    const call = yield* f.request(teacher, 1)
    yield* Deferred.succeed(call.result, corrected)
    yield* eventually(() => f.notifications.length > 0 && f.changes.length >= 2)
    const before = f.changes.length
    f.sessions.delete("one")
    if (action === "deleted") yield* teacher.deleted("one")
    else yield* teacher.maintain
    yield* eventually(() => f.changes.length > before)
    assert.ok((yield* Effect.flip(teacher.view("one"))) instanceof Unavailable)
    yield* teacher.deleted("one")
    yield* teacher.maintain
    yield* Effect.yieldNow
    assert.deepEqual(f.changes.slice(before), ["one"])
  })
}

serverTest("bounded maintenance removes settings for deleted sessions and keeps a moved owner's override", function* (f) {
  const teacher = yield* f.start()
  for (let i = 0; i < 30; i++) yield* writeSetting(f.store, `deleted-${i}`, false)
  yield* writeSetting(f.store, "foreign", true)
  yield* teacher.maintain
  assert.equal((yield* f.store.owners()).ids.length, 6)
  yield* teacher.maintain
  assert.deepEqual((yield* f.store.owners()).ids, ["foreign"])
  assert.equal((yield* f.store.state("foreign")).enabled, true)
  assert.equal(f.calls.length, 0)
})

serverTest("maintenance clears a deleted session's memory-only comments but keeps another session's moved history", function* (f) {
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1, "one"))
  yield* teacher.admit(admission(2, "two"))
  yield* eventually(() => f.calls.length === 2)
  yield* Deferred.succeed(f.calls[0].result, corrected)
  yield* Deferred.succeed(f.calls[1].result, corrected)
  yield* settled(teacher, "one")
  yield* settled(teacher, "two")
  assert.equal(f.history.count("one"), 1)
  assert.equal(f.history.count("two"), 1)
  f.sessions.delete("one")
  f.sessions.get("two")!.directory = "elsewhere"
  yield* teacher.maintain
  assert.equal(f.history.count("one"), 0)
  assert.equal(f.history.count("two"), 1)
  yield* teacher.stop()
  assert.deepEqual(f.writes, [])
})
