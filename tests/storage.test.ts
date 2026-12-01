import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Fiber } from "effect"
import { createStore, StoreError, type SessionQueues } from "../src/storage.ts"
import { memoryStorage } from "./server-fixtures.ts"

const key = (id: string) => `v2/settings/${encodeURIComponent(id)}`

test("only explicit overrides get a durable key; reads and forks do not initialize settings", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    assert.deepEqual(yield* store.state("one"), { sessionID: "one" })
    assert.deepEqual(yield* store.owners(), { ids: [], next: undefined })
    assert.equal(memory.data.size, 0)
    const child = "one/fork %🦉"
    yield* store.setEnabled("one", false)
    assert.deepEqual(yield* store.state(child), { sessionID: child })
    yield* store.setEnabled(child, false)
    yield* store.setEnabled(child, true)
    const reload = createStore(memory.storage)
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one", enabled: false })
    assert.deepEqual([...memory.data.keys()], [key("one"), key(child)])
    yield* reload.purge("one")
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one" })
    assert.deepEqual(yield* reload.state(child), { sessionID: child, enabled: true })
    assert.deepEqual([...memory.data.values()], [{ sessionID: child, enabled: true }])
    assert.deepEqual((yield* reload.owners()).ids, [child])
  }))
})

test("rolled back or abandoned toggles restore the acknowledged override, including no override", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    const reload = createStore(memory.storage)
    assert.equal(yield* store.prepareEnabled("one", true, () => false), null)
    assert.equal(memory.data.size, 0)
    assert.ok(yield* store.prepareEnabled("one", false, () => true))
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one" })
    assert.equal(memory.data.size, 0)
    const prepared = yield* store.prepareEnabled("one", false, () => true)
    assert.ok(prepared)
    yield* store.commit(prepared)
    assert.ok(yield* store.prepareEnabled("one", true, () => true))
    yield* store.rollback("one")
    assert.equal((yield* reload.state("one")).enabled, false)

    let valid = true
    memory.onSet(() => { valid = false })
    assert.equal(yield* store.prepareEnabled("one", true, () => valid), null)
    assert.deepEqual(memory.data.get(key("one")), { sessionID: "one", enabled: false })
    memory.onSet()
    const failed = yield* store.prepareEnabled("one", true, () => true)
    assert.ok(failed)
    memory.onSet(() => { throw new Error("PRIVATE HOST DIAGNOSTIC") })
    const error = yield* Effect.flip(store.commit(failed))
    assert.ok(error instanceof StoreError)
    assert.doesNotMatch(error.message, /PRIVATE/)
    memory.onSet()
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one", enabled: false })
  }))
})

test("deletion reconciliation pages settings directly and skips unknown records without blocking later owners", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    memory.data.set(key("000"), { version: 3, enabled: false })
    memory.data.set(key("001"), { sessionID: "\ud800", enabled: false })
    memory.data.set(key("002"), { sessionID: "other", enabled: false })
    for (let i = 0; i < 30; i++) yield* store.setEnabled(`session-${i}`, false)
    const first = yield* store.owners()
    assert.ok(first.next)
    const second = yield* store.owners(first.next)
    assert.equal(second.next, undefined)
    const owners = [...first.ids, ...second.ids]
    assert.equal(new Set(owners).size, 30)
    assert.ok(owners.every((id) => id.startsWith("session-")))
    assert.ok(memory.scans.every((scan) => scan.prefix === "v2/settings/" && scan.limit === 25))
    assert.ok((yield* Effect.flip(store.purge("000"))) instanceof StoreError)
    assert.deepEqual(memory.data.get(key("000")), { version: 3, enabled: false })
  }))
})

test("a canceled middle reservation cannot bypass its holder; reservations are shared only across the supplied host queues", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const memory = memoryStorage()
    const queues: SessionQueues = new Map()
    const first = createStore(memory.storage, queues).reserveSession("reserved")
    const other = createStore(memory.storage, queues)
    const middle = other.reserveSession("reserved")
    const last = other.reserveSession("reserved")
    const release = yield* Deferred.make<void>()
    const holder = yield* first.run(Deferred.await(release)).pipe(Effect.forkScoped({ startImmediately: true }))
    const canceled = yield* middle.run(Effect.void).pipe(Effect.forkScoped({ startImmediately: true }))
    let entered = false
    const follower = yield* last.run(Effect.sync(() => { entered = true })).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Fiber.interrupt(canceled)
    const independent = createStore(memoryStorage().storage)
    assert.equal(yield* independent.serialized("reserved", Effect.succeed("other host")), "other host")
    assert.equal(yield* other.serialized("second session", Effect.succeed("other session")), "other session")
    assert.equal(entered, false)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(holder)
    yield* Fiber.join(follower)
    assert.equal(entered, true)
    assert.equal(queues.size, 0)
  })))
})
