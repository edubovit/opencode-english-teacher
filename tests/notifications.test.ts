import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Exit } from "effect"
import { TestClock } from "effect/testing"
import { createTeacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, corrected, eventually, fakeHost, memoryStorage } from "./server-fixtures.ts"

test("a slow invalidation coalesces updates per session without delaying settings or hiding the last change", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { host, changes } = fakeHost()
    const release = yield* Deferred.make<void>()
    const teacher = yield* createTeacher({
      ...host,
      changed: id => Effect.gen(function* () {
        yield* host.changed(id)
        if (changes.length === 1) yield* Deferred.await(release)
      }),
    }, createStore(memoryStorage().storage), { enabledByDefault: true })
    for (const enabled of [false, true, false]) yield* teacher.setEnabled("one", enabled)
    yield* teacher.setEnabled("two", false)
    assert.deepEqual(changes, ["one", "two"])
    yield* Deferred.succeed(release, undefined)
    yield* eventually(() => changes.length === 3)
    assert.deepEqual(changes, ["one", "two", "one"])
    assert.equal((yield* teacher.status("one")).enabled, false)
  })).pipe(Effect.timeout(5_000)))
})

test("a stalled status notification expires and a blocked toast cannot delay the published view", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { host, calls, changes } = fakeHost()
    const sending = yield* Deferred.make<void>()
    const teacher = yield* createTeacher({
      ...host,
      changed: id => Effect.gen(function* () {
        yield* host.changed(id)
        if (changes.length === 1) yield* Effect.never
      }),
      corrected: () => Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never)),
    }, createStore(memoryStorage().storage), { enabledByDefault: true })
    yield* teacher.admit(admission())
    yield* eventually(() => calls.length === 1)
    yield* Deferred.succeed(calls[0].result, corrected)
    yield* Deferred.await(sending)
    yield* TestClock.adjust(15_000)
    yield* eventually(() => changes.length === 2)
    const view = yield* teacher.view("one")
    assert.equal(view.status.pending, 0)
    assert.equal(view.status.error, null)
    assert.equal(view.comment?.id, "message-1")
  })).pipe(Effect.provide(TestClock.layer())))
})

test("a committed switch invalidates other clients even if the final owner lookup fails", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { host, changes } = fakeHost()
    const memory = memoryStorage()
    const store = createStore(memory.storage)
    let committed = false
    memory.onSet((_, value) => {
      committed = typeof value === "object" && value !== null && !("setting" in value)
    })
    const teacher = yield* createTeacher({
      ...host,
      session: id => committed ? Effect.fail(new Error("session unavailable")) : host.session(id),
    }, store, { enabledByDefault: false })
    assert.ok(Exit.isFailure(yield* Effect.exit(teacher.setEnabled("one", true))))
    assert.equal((yield* store.state("one")).enabled, true)
    assert.deepEqual(changes, ["one"])
  })))
})

test("a held toast consumes no analysis slot", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { host, calls } = fakeHost()
    const sending = yield* Deferred.make<void>()
    const teacher = yield* createTeacher({
      ...host,
      corrected: () => Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never)),
    }, createStore(memoryStorage().storage), { enabledByDefault: true }, { concurrency: 1, queued: 0 })
    yield* teacher.admit(admission())
    yield* eventually(() => calls.length === 1)
    yield* Deferred.succeed(calls[0].result, corrected)
    yield* Deferred.await(sending)
    yield* teacher.admit(admission(2, "two"))
    const next = yield* teacher.status("two")
    assert.equal(next.error, null)
    assert.equal(next.pending, 1)
    yield* eventually(() => calls.length === 2)
  })).pipe(Effect.timeout(5_000)))
})
