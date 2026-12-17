import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Fiber, Scheduler, type Schema } from "effect"
import type { SessionQueues } from "../src/session-queue.ts"
import { createStore, StoreError } from "../src/storage.ts"
import { memoryStorage, writeSetting } from "./server-fixtures.ts"

const key = (id: string) => `v2/settings/${encodeURIComponent(id)}`
const off = (id: string) => `${key(id)}/off`

test("only explicit overrides get durable settings; reads and forks do not initialize settings", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    assert.deepEqual(yield* store.state("one"), { sessionID: "one" })
    assert.deepEqual(yield* store.owners(), { ids: [], next: undefined })
    assert.equal(memory.data.size, 0)
    const child = "one/fork %🦉"
    yield* writeSetting(store, "one", false)
    assert.deepEqual(yield* store.state(child), { sessionID: child })
    yield* writeSetting(store, child, false)
    yield* writeSetting(store, child, true)
    const reload = createStore(memory.storage)
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one", enabled: false })
    assert.deepEqual([...memory.data.keys()], [key("one"), off("one"), key(child)])
    yield* reload.purge("one")
    assert.deepEqual(yield* reload.state("one"), { sessionID: "one" })
    assert.deepEqual(yield* reload.state(child), { sessionID: child, enabled: true })
    assert.deepEqual([...memory.data.values()], [{ sessionID: child, enabled: true }])
    assert.deepEqual((yield* reload.owners()).ids, [child])
  }))
})

test("a missing or hidden primary is restored after reload and can be explicitly re-enabled", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const id = "one/fork %🦉"
    const disabled = { sessionID: id, enabled: false }
    yield* writeSetting(createStore(memory.storage), id, false)
    assert.deepEqual(memory.data.get(off(id)), disabled)

    // The host returns undefined and omits the row from scans until it is rewritten.
    let hidden = true
    memory.onSet(name => { if (name === key(id)) hidden = false })
    const reload = createStore({
      ...memory.storage,
      get: name => hidden && name === key(id) ? Effect.succeed(undefined) : memory.storage.get(name),
      scan: options => memory.storage.scan(options).pipe(
        Effect.map(page => ({ ...page, entries: page.entries.filter(entry => !hidden || entry.key !== key(id)) })),
      ),
    })
    assert.deepEqual((yield* reload.owners()).ids, [id])
    assert.deepEqual(yield* reload.state(id), disabled)
    assert.equal(hidden, false)
    assert.deepEqual(memory.data.get(key(id)), disabled)
    memory.data.delete(key(id))
    const next = createStore(memory.storage)
    assert.deepEqual(yield* next.state(id), disabled)
    yield* writeSetting(next, id, true)
    assert.deepEqual([...memory.data], [[key(id), { sessionID: id, enabled: true }]])
    assert.equal((yield* createStore(memory.storage).state(id)).enabled, true)
  }))
})

test("a pre-marker opt-out is protected on its first read and an orphaned marker can be purged", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const disabled = { sessionID: "one", enabled: false }
    memory.data.set(key("one"), disabled)
    const store = createStore(memory.storage)
    assert.deepEqual(yield* store.state("one"), disabled)
    assert.deepEqual(yield* store.state("one"), disabled)
    assert.deepEqual(memory.writes, [{ key: off("one"), value: disabled }])
    memory.data.delete(key("one"))
    assert.deepEqual((yield* store.owners()).ids, ["one"])
    yield* store.purge("one")
    assert.equal(memory.data.size, 0)
    assert.deepEqual(yield* store.state("one"), { sessionID: "one" })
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

test("partial commits preserve the previous choice across reload, including the implicit default", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    for (const previous of [undefined, true]) {
      if (previous) yield* writeSetting(store, "one", previous)
      const prepared = yield* store.prepareEnabled("one", false, () => true)
      assert.ok(prepared)
      memory.onSet(name => { if (name === key("one")) throw new Error("primary write failed") })
      assert.ok((yield* Effect.flip(store.commit(prepared))) instanceof StoreError)
      memory.onSet()
      assert.ok(memory.data.has(off("one")))
      assert.equal((yield* createStore(memory.storage).state("one")).enabled, previous)
      assert.equal(memory.data.has(off("one")), false)
      assert.equal(memory.data.has(key("one")), previous !== undefined)
    }

    yield* writeSetting(store, "one", false)
    const failing = createStore({ ...memory.storage, remove: name =>
      name === off("one") ? Effect.die(new Error("marker removal failed")) : memory.storage.remove(name),
    })
    assert.ok((yield* Effect.flip(writeSetting(failing, "one", true))) instanceof StoreError)
    assert.equal((yield* createStore(memory.storage).state("one")).enabled, false)
    assert.deepEqual(memory.data.get(key("one")), { sessionID: "one", enabled: false })
    yield* writeSetting(store, "one", true)
    assert.equal(memory.data.has(off("one")), false)
  }))
})

test("unrecognized markers cannot authorize analysis or be overwritten or deleted", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    const invalid: Schema.Json[] = [
      { sessionID: "one", enabled: true }, { sessionID: "other", enabled: false },
      { sessionID: "one", enabled: false, setting: {} }, { sessionID: "one", enabled: false, version: 3 },
    ]
    for (const value of invalid) {
      memory.data.set(off("one"), value)
      assert.ok((yield* Effect.flip(store.state("one"))) instanceof StoreError)
      assert.ok((yield* Effect.flip(writeSetting(store, "one", false))) instanceof StoreError)
      assert.ok((yield* Effect.flip(store.purge("one"))) instanceof StoreError)
      assert.deepEqual((yield* store.owners()).ids, [])
      assert.deepEqual([...memory.data], [[off("one"), value]])
    }
  }))
})

test("deletion reconciliation bounds sessions and rows and skips unknown records without blocking later owners", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    memory.data.set(key("000"), { version: 3, enabled: false })
    memory.data.set(key("001"), { sessionID: "\ud800", enabled: false })
    memory.data.set(key("002"), { sessionID: "other", enabled: false })
    const expected = new Set<string>()
    for (let i = 0; i < 60; i++) {
      const id = `session-${String(i).padStart(2, "0")}`
      expected.add(id)
      yield* writeSetting(store, id, i >= 30)
    }
    memory.data.delete(key("session-29"))
    const owners: string[] = []
    let after: string | undefined
    do {
      const page = yield* store.owners(after)
      assert.ok(page.ids.length <= 25)
      assert.ok(!page.next || page.next > (after ?? ""))
      owners.push(...page.ids)
      after = page.next
    } while (after)
    assert.deepEqual(owners, [...expected])
    assert.equal(memory.scans.length, 3)
    assert.ok(memory.scans.every((scan) => scan.prefix === "v2/settings/" && scan.limit === 50))
    assert.ok((yield* Effect.flip(store.purge("000"))) instanceof StoreError)
    assert.deepEqual(memory.data.get(key("000")), { version: 3, enabled: false })
  }))
})

test("interrupting serialized immediately after reservation releases the session before the action starts", async () => {
  const queues: SessionQueues = new Map()
  const store = createStore(memoryStorage().storage, queues)
  const scheduler = new Scheduler.MixedScheduler()
  // Yield at the first opportunity after enqueueing, independent of the runtime's operation budget.
  scheduler.shouldYield = () => queues.has("one")
  let entered = false
  const fiber = Effect.runFork(store.serialized("one", Effect.sync(() => { entered = true })), { scheduler })
  scheduler.shouldYield = () => false
  assert.equal(queues.get("one")?.length, 1)
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(entered, false)
  assert.equal(queues.size, 0)
  assert.equal(await Effect.runPromise(store.serialized("one", Effect.succeed("next"))), "next")
})

test("a stalled session discards canceled waiters without reordering live reservations", async () => {
  const queues: SessionQueues = new Map()
  const store = createStore(memoryStorage().storage, queues)
  const holder = store.reserveSession("one")
  const canceled = Array.from({ length: 1_000 }, () => store.reserveSession("one"))
  const first = store.reserveSession("one")
  const last = store.reserveSession("one")
  const order: string[] = []
  const follower = Effect.runFork(last.run(Effect.sync(() => order.push("last"))))
  for (const waiter of canceled) waiter.release()
  assert.ok(queues.get("one")!.length <= 6, "three live tickets should retain at most three canceled waiters")
  assert.equal(order.length, 0)
  holder.release()
  await Effect.runPromise(first.run(Effect.sync(() => order.push("first"))))
  await Effect.runPromise(Fiber.join(follower))
  assert.deepEqual(order, ["first", "last"])
  assert.equal(queues.size, 0)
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
