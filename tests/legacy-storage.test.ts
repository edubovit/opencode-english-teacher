import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Fiber, type Schema } from "effect"
import type { SessionQueues } from "../src/session-queue.ts"
import { createStore, StoreError } from "../src/storage.ts"
import { memoryStorage, writeSetting } from "./server-fixtures.ts"

const settings = (id: string) => `v2/settings/${encodeURIComponent(id)}`
const off = (id: string) => `${settings(id)}/off`
const legacy = (id: string, suffix = "state") => `v1/session/${encodeURIComponent(id)}/${suffix}`
const owner = (id: string) => `v1/owners/${encodeURIComponent(id)}`
const state = (sessionID: string, extra = {}) => ({ version: 1, sessionID, count: 10, ...extra })
const index = (order: number, id: string) =>
  `index/${String(Number.MAX_SAFE_INTEGER - order).padStart(16, "0")}/${encodeURIComponent(id)}`

test("a late opt-out from a legacy registration is respected until a current choice supersedes it", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const queues: SessionQueues = new Map()
    const first = createStore(memory.storage, queues)
    const second = createStore(memory.storage, queues)
    memory.data.set(legacy("old"), state("old", { enabled: false }))
    yield* first.migrate()
    yield* second.migrate()
    assert.deepEqual(yield* first.state("new"), { sessionID: "new" })
    memory.data.set(legacy("new"), state("new", { enabled: false }))
    assert.equal((yield* first.state("new")).enabled, false)
    assert.deepEqual(memory.data.get(off("new")), { sessionID: "new", enabled: false })
    yield* writeSetting(second, "new", true)
    assert.equal(memory.data.has(off("new")), false)
    assert.equal((yield* first.state("new")).enabled, true)
    assert.equal((yield* first.state("old")).enabled, false)
  }))
})

test("a migrated opt-out survives a missing primary and a stale legacy enable", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const disabled = { sessionID: "old", enabled: false }
    memory.data.set(legacy("old"), state("old", { enabled: false }))
    yield* createStore(memory.storage).migrate()
    assert.deepEqual(memory.data.get(off("old")), disabled)
    memory.data.delete(settings("old"))
    memory.data.set(legacy("old"), state("old", { enabled: true }))
    const reload = createStore(memory.storage)
    yield* reload.migrate()
    assert.deepEqual(yield* reload.state("old"), disabled)
    assert.deepEqual(memory.data.get(settings("old")), disabled)
    assert.equal(memory.data.has(legacy("old")), false)
    yield* writeSetting(reload, "old", true)
    assert.deepEqual([...memory.data], [[settings("old"), { sessionID: "old", enabled: true }]])
  }))
})

test("activation sweeps bounded pages of unopened and ownerless v1 feedback by key, never inspecting or importing its value", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const encodedID = "unopened/🦉 %"
    const ids = ["off", encodedID, "count-only", "pending-off", "pending-on", "pending-default", "newer"]
    const feedback = new Set<string>()
    for (const id of ids) memory.data.set(owner(id), { sessionID: id })
    memory.data.set(owner("no-state"), { sessionID: "no-state" })
    memory.data.set(legacy("off"), state("off", { enabled: false }))
    memory.data.set(legacy(encodedID), state(encodedID, { enabled: true }))
    memory.data.set(legacy("count-only"), state("count-only"))
    memory.data.set(legacy("pending-off"), state("pending-off", {
      enabled: true, setting: { previous: false }, pending: { id: "incomplete", order: 9, count: 9 },
    }))
    memory.data.set(legacy("pending-on"), state("pending-on", { enabled: false, setting: { previous: true } }))
    memory.data.set(legacy("pending-default"), state("pending-default", { enabled: false, setting: {} }))
    memory.data.set(legacy("newer"), state("newer", { enabled: false }))
    memory.data.set(settings("newer"), { sessionID: "newer", enabled: true })
    const pendingBody = legacy("pending-off", "comment/incomplete")
    const pendingIndex = legacy("pending-off", index(9, "incomplete"))
    feedback.add(pendingBody)
    feedback.add(pendingIndex)
    memory.data.set(pendingBody, {
      id: "incomplete", sessionID: "pending-off", preview: "Old advices.", sourceTime: 10, completedAt: 12,
      model: { providerID: "test", id: "teacher" }, corrections: [{ original: "advices", replacement: "advice" }],
    })
    memory.data.set(pendingIndex, { id: "incomplete", order: 9 })
    for (let i = 0; i < 220; i++) {
      const session = i % 2 ? encodedID : "no-owner-or-state"
      const id = `old/advice ${i}`
      const key = legacy(session, i % 3 ? `comment/${encodeURIComponent(id)}` : index(i, id))
      feedback.add(key)
      memory.data.set(key, { corrupt: "PRIVATE OLD FEEDBACK" })
    }

    const store = createStore({ ...memory.storage, scan: (options) => memory.storage.scan(options).pipe(
      Effect.map((page) => ({ ...page, entries: page.entries.map((entry) => !feedback.has(entry.key) ? entry : {
        key: entry.key, get value(): Schema.Json { throw new Error("Feedback values must not be inspected") },
      }) })),
    ) })
    yield* store.migrate()
    assert.deepEqual(memory.data, new Map([
      [settings("off"), { sessionID: "off", enabled: false }],
      [off("off"), { sessionID: "off", enabled: false }],
      [settings(encodedID), { sessionID: encodedID, enabled: true }],
      [settings("pending-off"), { sessionID: "pending-off", enabled: false }],
      [off("pending-off"), { sessionID: "pending-off", enabled: false }],
      [settings("pending-on"), { sessionID: "pending-on", enabled: true }],
      [settings("newer"), { sessionID: "newer", enabled: true }],
    ]))
    assert.equal(memory.writes.length, 6)
    assert.ok(memory.reads.every((key) => !feedback.has(key)))
    assert.ok(memory.scans.filter((scan) => scan.prefix === "v1/session/").length > 1)
    assert.ok(memory.scans.every((scan) => scan.limit !== undefined && scan.limit <= 100))
    yield* store.migrate()
    assert.equal(memory.writes.length, 6)
  }))
})

test("unknown state versions and noncanonical or unrelated paths survive migration and do not authorize a default", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const keep = new Map<string, Schema.Json>([
      [legacy("unknown"), { version: 3, sessionID: "unknown", count: 1 }],
      [legacy("corrupt"), state("corrupt", { enabled: "false" })],
      [legacy("unknown-field"), state("unknown-field", { extra: true })],
      [legacy("wrong-owner"), state("other", { enabled: false })],
      [legacy("has-switch"), { version: 3, sessionID: "has-switch" }],
      [settings("has-switch"), { sessionID: "has-switch", enabled: false }],
      [legacy("unreadable-target"), state("unreadable-target", { enabled: false })],
      [settings("unreadable-target"), { version: 3, sessionID: "unreadable-target", enabled: true }],
      [legacy("unknown-marker"), state("unknown-marker", { enabled: true })],
      [off("unknown-marker"), { version: 3, sessionID: "unknown-marker", enabled: false }],
      [owner("wrong-owner"), { sessionID: "other" }],
      [owner("nested"), { version: 3, sessionID: "nested" }],
    ])
    for (const key of ["other", "v3/session/one/comment/id", "v1/tools/id", "v1/session/%XX/comment/id",
      "v1/session/%6Fne/comment/id", "v1/session/one/comment/id/nested", "v1/session/one/comment/",
      "v1/session/one/comment/%xx", "v1/session/one/index/1/id", "v1/session/one/index/9999999999999999/id",
      "v1/session/one/index/0000000000000001/%2f", "v1/session/one/future/id", "v1/owners/nested/path"])
      keep.set(key, "untouched")
    for (const [key, value] of keep) memory.data.set(key, value)
    memory.data.set(legacy("unknown", "comment/id"), "corrupt-but-owned feedback")
    memory.data.set(legacy("supported"), state("supported", { enabled: false }))
    const store = createStore(memory.storage)
    yield* store.migrate()
    const disabled = { sessionID: "supported", enabled: false }
    assert.deepEqual(memory.data, new Map([...keep, [settings("supported"), disabled], [off("supported"), disabled]]))
    for (const id of ["unknown", "corrupt", "unknown-field", "wrong-owner", "unreadable-target", "unknown-marker"]) {
      assert.ok((yield* Effect.flip(store.state(id))) instanceof StoreError)
      assert.ok((yield* Effect.flip(writeSetting(store, id, true))) instanceof StoreError)
    }
    assert.deepEqual(yield* store.state("new"), { sessionID: "new" })
    assert.equal((yield* store.state("has-switch")).enabled, false)
    assert.equal((yield* store.state("supported")).enabled, false)
    yield* store.purge("unknown")
    yield* store.migrate()
    assert.deepEqual(memory.data.get(legacy("unknown")), keep.get(legacy("unknown")))
  }))
})

test("mixed v1 and interrupted v2 toggles keep the latest acknowledged override, never the provisional value", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    const expected = new Map<string, Schema.Json>()
    for (const enabled of [false, true]) {
      const old = `use-v1-${enabled}`
      memory.data.set(legacy(old), state(old, { enabled }))
      memory.data.set(settings(old), { sessionID: old, enabled: !enabled, setting: {} })
      expected.set(settings(old), { sessionID: old, enabled })
      if (!enabled) expected.set(off(old), { sessionID: old, enabled })
      const newer = `use-v2-${enabled}`
      memory.data.set(legacy(newer), state(newer, { enabled: !enabled }))
      memory.data.set(settings(newer), { sessionID: newer, enabled: !enabled, setting: { previous: enabled } })
      expected.set(settings(newer), { sessionID: newer, enabled })
      if (!enabled) expected.set(off(newer), { sessionID: newer, enabled })
    }
    memory.data.set(legacy("no-override"), state("no-override", { enabled: false, setting: {} }))
    memory.data.set(settings("no-override"), { sessionID: "no-override", enabled: true, setting: {} })
    yield* store.migrate()
    assert.deepEqual(memory.data, expected)
    assert.deepEqual(yield* store.state("use-v1-false"), { sessionID: "use-v1-false", enabled: false })
    const writes = memory.writes.length
    yield* createStore(memory.storage).migrate()
    assert.deepEqual(memory.data, expected)
    assert.equal(memory.writes.length, writes)
  }))
})

test("failed migration can retry before or after writing an override without losing or overwriting a setting", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const old = legacy("one")
    memory.data.set(old, state("one", { enabled: true, setting: { previous: false } }))
    memory.data.set(legacy("one", "comment/id"), "PRIVATE OLD FEEDBACK")
    let failRemove = true
    const store = createStore({
      ...memory.storage,
      remove: (key) => key === old && failRemove ? Effect.die(new Error("PRIVATE HOST DETAIL")) : memory.storage.remove(key),
    })
    assert.equal((yield* store.state("one")).enabled, false)
    const interrupted = { sessionID: "one", enabled: true, setting: {} }
    memory.data.set(settings("one"), interrupted)
    memory.onSet(() => { throw new Error("PRIVATE WRITE FAILURE") })
    const failedWrite = yield* Effect.flip(store.migrate())
    assert.ok(failedWrite instanceof StoreError)
    assert.doesNotMatch(failedWrite.message, /PRIVATE/)
    assert.ok(memory.data.has(old))
    assert.deepEqual(memory.data.get(settings("one")), interrupted)

    memory.onSet()
    const failedRemove = yield* Effect.flip(store.migrate())
    assert.equal(failedRemove.message, failedWrite.message)
    assert.deepEqual(memory.data.get(settings("one")), { sessionID: "one", enabled: false })
    assert.ok(memory.data.has(old))
    yield* writeSetting(store, "one", true)
    failRemove = false
    yield* createStore(memory.storage).migrate()
    assert.deepEqual([...memory.data], [[settings("one"), { sessionID: "one", enabled: true }]])
  }))
})

test("concurrent activation migrations cannot overwrite a live toggle while copying the previous v1 setting", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const memory = memoryStorage()
    memory.data.set(legacy("one"), state("one", { enabled: false }))
    memory.data.set(settings("one"), { sessionID: "one", enabled: true, setting: {} })
    const writing = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const queues: SessionQueues = new Map()
    const first = createStore({ ...memory.storage, set: (key, value) =>
      Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(memory.storage.set(key, value))),
    }, queues)
    const later = createStore(memory.storage, queues)
    const migrating = yield* first.migrate().pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(writing)
    const overlapping = yield* later.migrate().pipe(Effect.forkScoped({ startImmediately: true }))
    const toggling = yield* writeSetting(later, "one", true).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(migrating)
    yield* Fiber.join(overlapping)
    yield* Fiber.join(toggling)
    assert.deepEqual([...memory.data], [[settings("one"), { sessionID: "one", enabled: true }]])
    assert.deepEqual(memory.writes.map(write => write.key), [off("one"), settings("one"), settings("one"), settings("one")])
    assert.equal(queues.size, 0)
  })))
})

test("a stale migration page cannot restore an override removed by deletion at another location", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const memory = memoryStorage()
    memory.data.set(legacy("one"), state("one", { enabled: false }))
    memory.data.set(settings("one"), { sessionID: "one", enabled: true })
    const scanned = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const queues: SessionQueues = new Map()
    const first = createStore({ ...memory.storage, scan: (options) => memory.storage.scan(options).pipe(
      Effect.tap(() => Deferred.succeed(scanned, undefined).pipe(Effect.andThen(Deferred.await(release)))),
    ) }, queues)
    const second = createStore(memory.storage, queues)
    const migration = yield* first.migrate().pipe(Effect.forkScoped)
    yield* Deferred.await(scanned)
    yield* second.serialized("one", second.purge("one"))
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(migration)
    assert.equal(memory.data.size, 0)
    assert.equal(memory.writes.length, 0)
  })))
})

test("unloading an activation drains an issued settings copy before yielding its reservation to the next activation", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const memory = memoryStorage()
    memory.data.set(legacy("one"), state("one", { enabled: false }))
    const writing = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const queues: SessionQueues = new Map()
    const first = createStore({ ...memory.storage, set: (key, value) =>
      Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(memory.storage.set(key, value))),
    }, queues)
    const migration = yield* first.migrate().pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(writing)
    const unloading = yield* Fiber.interrupt(migration).pipe(Effect.forkScoped({ startImmediately: true }))
    const later = createStore(memory.storage, queues)
    const toggling = yield* writeSetting(later, "one", true).pipe(Effect.forkScoped({ startImmediately: true }))
    try {
      assert.equal(memory.writes.length, 0)
    } finally {
      yield* Deferred.succeed(release, undefined)
    }
    yield* Fiber.join(unloading)
    yield* Fiber.join(toggling)
    assert.deepEqual([...memory.data], [[settings("one"), { sessionID: "one", enabled: true }]])
  })))
})
