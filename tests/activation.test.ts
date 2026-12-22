import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin/effect"
import type { RpcHandlers } from "@opencode/plugin/effect/rpc"
import { Deferred, Effect, Exit, Fiber, PubSub, Stream } from "effect"
import type { ModelRef } from "../src/contracts.ts"
import { EnglishTeacher } from "../src/rpc.ts"
import { createTeacher, type Teacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import server from "../server.ts"
import { admission, availableModel, clean, corrected, eventually, fakeHost, memoryStorage, model } from "./server-fixtures.ts"

test.before(async () => {
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const home = await mkdtemp(join(base, "teacher-activation-"))
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = home
  test.after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
})

const hostEvents = Effect.fnUntraced(function* () {
  const bus = yield* PubSub.unbounded<{ type: string }>()
  const location = { directory: "project", workspaceID: "workspace" }
  const event = {
    subscribe: ({ types }: { types: string[] }) => Stream.fromPubSub(bus).pipe(Stream.filter(item => types.includes(item.type))),
  }
  let order = 0
  const publish = (type: string, data: object, source: { directory: string; workspaceID?: string } | null = location) => {
    const item = { id: `evt_${++order}`, type, data, created: Date.now(), location: source ?? undefined, durable: { seq: order } }
    return PubSub.publish(bus, item)
  }
  const admit = (id: number) => publish("session.inbox.enqueued", {
    sessionID: "one", inboxID: `message-${id}`, item: { type: "user", delivery: "steer", payload: { text: "This gives advices." } },
  })
  return { location, event, publish, admit }
})

test("the first admission uses the cold default; only prior local steps influence later implicit selections", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { location, event, publish, admit } = yield* hostEvents()
    const fallback = { providerID: "test", id: "default" }
    const selected: ModelRef[] = []
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const sent = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>())
    let hold = false
    const ctx = {
      app: {}, location, event, storage: memoryStorage().storage,
      rpc: { register: () => Effect.succeed({ events: { emit: () => Effect.void } }) },
      session: { get: () => Effect.gen(function* () {
        if (hold) {
          hold = false
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }
        return { id: "one", location }
      }) },
      agent: { list: () => Effect.succeed({ data: [{ id: "build" }] }) },
      model: {
        list: () => Effect.succeed({ data: [{ ...fallback, capabilities: availableModel.capabilities }, availableModel] }),
        default: () => Effect.succeed({ data: { ...fallback, package: "fixture" } }),
      },
      experimental: { generate: { text: (input: { model: ModelRef }) => Effect.gen(function* () {
        selected.push({ ...input.model })
        yield* Deferred.succeed(sent[selected.length - 1], undefined)
        return { text: clean }
      }) } },
    }
    yield* server.effect(ctx as unknown as Plugin.Context)
    yield* admit(1)
    yield* Deferred.await(sent[0])
    yield* publish("session.step.started", { sessionID: "one", model })
    yield* publish("session.step.started", { sessionID: "one", model: fallback }, { ...location, workspaceID: "other" })
    hold = true
    yield* admit(2)
    yield* Deferred.await(entered)
    yield* publish("session.step.started", { sessionID: "one", model: fallback })
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Deferred.await(sent[1])
    for (const [index, type] of ["session.revert.committed", "session.moved", "session.deleted"].entries()) {
      yield* publish("session.step.started", { sessionID: "one", model })
      yield* publish(type, { sessionID: "one", location })
      yield* admit(index + 3)
      yield* Deferred.await(sent[index + 2])
    }
    assert.deepEqual(selected, [fallback, model, fallback, fallback, fallback])
  })).pipe(Effect.timeout(5_000)))
})

test("global inbox cancellation interrupts the matching check and permits a fresh enqueue of the same ID", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { location, event, publish, admit } = yield* hostEvents()
    const started = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    const published = yield* Deferred.make<void>()
    let attempts = 0
    yield* server.effect({
      app: {}, location, event, storage: memoryStorage().storage,
      session: { get: () => Effect.succeed({ id: "one", location, model }) },
      model: { list: () => Effect.succeed({ data: [availableModel] }) },
      rpc: { register: () => Effect.succeed({ events: { emit: (name: string) =>
        name === "corrected" ? Deferred.succeed(published, undefined) : Effect.void } }) },
      experimental: { generate: { text: () => Effect.gen(function* () {
        if (++attempts > 1) return { text: corrected }
        yield* Deferred.succeed(started, undefined)
        return yield* Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
      }) } },
    } as unknown as Plugin.Context)
    yield* admit(1)
    yield* Deferred.await(started)
    yield* publish("session.inbox.cancelled", { sessionID: "one", inboxID: "message-1" }, null)
    yield* Deferred.await(interrupted)
    yield* admit(1)
    yield* Deferred.await(published)
    assert.equal(attempts, 2)
  })).pipe(Effect.timeout(5_000)))
})

test("location shutdown revokes a borrowed activation despite slow events and preserves shared history", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { location, event, publish, admit } = yield* hostEvents()
    const { storage } = memoryStorage()
    const app = {}
    const rpc: RpcHandlers<typeof EnglishTeacher>[] = []
    const call = { error() { throw new Error("RPC unavailable") } }
    const sent: string[] = []
    const first = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    const notificationInterrupted = yield* Deferred.make<void>()
    const last = yield* Deferred.make<void>()
    const activate = (owner: "old" | "new") => server.effect({
      app, location, event, storage,
      session: { get: () => Effect.succeed({ id: "one", location, model }) },
      model: { list: () => Effect.succeed({ data: [availableModel] }) },
      rpc: { register: (_definition: unknown, handlers: RpcHandlers<typeof EnglishTeacher>) => Effect.sync(() => {
        rpc.push(handlers)
        return { events: { emit: (name: string) => {
          if (name === "corrected") return Deferred.succeed(owner === "old" ? first : last, undefined)
          if (owner === "old") return Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(notificationInterrupted, undefined)))
          return Effect.void
        } } }
      }) },
      experimental: { generate: { text: () => Effect.gen(function* () {
        sent.push(owner)
        if (sent.length === 2) {
          yield* Deferred.succeed(started, undefined)
          return yield* Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
        }
        return { text: corrected }
      }) } },
    } as unknown as Plugin.Context)
    yield* activate("old")
    yield* publish("location.shutdown", {}, null)
    yield* publish("location.shutdown", {}, { ...location, directory: "other" })
    yield* publish("location.shutdown", {}, { ...location, workspaceID: "other" })
    yield* publish("location.shutdown", {}, { directory: location.directory })
    yield* rpc[0].setEnabled({ sessionID: "one", enabled: true }, call)
    yield* admit(1)
    yield* Deferred.await(first)
    yield* admit(2)
    yield* Deferred.await(started)
    yield* publish("location.shutdown", {})
    yield* Deferred.await(interrupted)
    yield* Deferred.await(notificationInterrupted)
    yield* publish("session.moved", { sessionID: "one", location })
    yield* publish("session.deleted", { sessionID: "one" })
    assert.ok(Exit.isFailure(yield* Effect.exit(rpc[0].setEnabled({ sessionID: "one", enabled: false }, call))))
    yield* activate("new")
    const status = yield* rpc[1].status({ sessionID: "one" }, call)
    assert.equal(status.enabled, true)
    assert.equal(status.overridden, true)
    assert.equal(status.count, 1)
    yield* admit(3)
    yield* Deferred.await(last)
    assert.deepEqual(sent, ["old", "old", "new"])
    assert.equal((yield* rpc[1].status({ sessionID: "one" }, call)).count, 2)
  })).pipe(Effect.timeout(5_000)))
})

test("failed RPC registration fails activation without exposing the underlying error", async () => {
  const ctx = {
    app: {}, location: { directory: "project" }, storage: memoryStorage().storage,
    rpc: { register: () => Effect.fail(new Error("PRIVATE_RPC_ERROR")) },
  }
  await assert.rejects(Effect.runPromise(Effect.scoped(server.effect(ctx as unknown as Plugin.Context))), error => {
    assert.match(String(error), /could not register/)
    assert.doesNotMatch(String(error), /PRIVATE_RPC_ERROR/)
    return true
  })
})

for (const duringShutdown of [false, true]) {
  const timing = duringShutdown ? "while deletion blocks shutdown" : "before shutdown"
  test(`a replacement ${timing} retires the previous observer and its pending request`, () => checkReplacement(duringShutdown))
}

async function checkReplacement(duringShutdown: boolean) {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { location, event, admit, publish } = yield* hostEvents()
    const app = {}
    const { storage } = memoryStorage()
    const deleting = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const calls: string[] = []
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    let interrupted = false
    const activate = (name: string) => server.effect({
      app, location, event,
      storage: { ...storage, get: (key: string) => key.includes("unrelated")
        ? Deferred.succeed(deleting, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(storage.get(key)))
        : storage.get(key) },
      session: { get: () => Effect.succeed({ id: "one", location, model }) },
      model: { list: () => Effect.succeed({ data: [availableModel] }) },
      rpc: { register: () => Effect.succeed({ events: { emit: () => Effect.void } }) },
      experimental: { generate: { text: () => Effect.gen(function* () {
        calls.push(name)
        if (name === "old") {
          yield* Deferred.succeed(first, undefined)
          return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true })))
        }
        yield* Deferred.succeed(second, undefined)
        return { text: clean }
      }) } },
    } as unknown as Plugin.Context)
    yield* activate("old")
    yield* admit(1)
    yield* Deferred.await(first)
    yield* Effect.gen(function* () {
      if (duringShutdown) {
        yield* publish("session.deleted", { sessionID: "unrelated" })
        yield* Deferred.await(deleting)
        yield* publish("location.shutdown", {})
      }
      yield* activate("new")
      assert.ok(interrupted)
      yield* admit(2)
      yield* Deferred.await(second)
      assert.deepEqual(calls, ["old", "new"])
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  })).pipe(Effect.timeout(5_000)))
}

test("shutdown between reserving a session and starting a worker cannot strand the next activation", async () => {
  for (const action of ["admit", "toggle"]) {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { host } = fakeHost()
      const store = createStore(memoryStorage().storage)
      let teacher: Teacher
      let shutdown: Fiber.Fiber<void> | undefined
      teacher = yield* createTeacher(host, {
        ...store,
        reserveSession(id) {
          const reservation = store.reserveSession(id)
          shutdown = Effect.runFork(teacher.stop())
          return reservation
        },
      }, { enabledByDefault: true })
      if (action === "admit") yield* teacher.admit(admission())
      else assert.ok(Exit.isFailure(yield* Effect.exit(teacher.setEnabled("one", false))))
      assert.ok(shutdown)
      yield* Fiber.join(shutdown)
      const replacement = yield* createTeacher(host, store, { enabledByDefault: true })
      assert.equal((yield* replacement.status("one")).enabled, true)
    })).pipe(Effect.timeout(5_000)))
  }
})

test("an oversized message or slow deletion cannot postpone another session's opt-in decision", async () => {
  for (const reason of ["oversize", "deletion"]) {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { location, event, publish } = yield* hostEvents()
      const { storage } = memoryStorage()
      const blocked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wait = Deferred.succeed(blocked, undefined).pipe(Effect.andThen(Deferred.await(release)))
      let rpc: RpcHandlers<typeof EnglishTeacher> | undefined
      let checked = false
      const calls: string[] = []
      const ctx = {
        app: {}, location, event, options: { enabledByDefault: false },
        storage: { ...storage, get: (key: string) => key.includes("slow")
          ? wait.pipe(Effect.andThen(storage.get(key))) : storage.get(key) },
        session: { get: ({ sessionID }: { sessionID: string }) => Effect.sync(() => {
          if (sessionID === "one") checked = true
          return { id: sessionID, location, model }
        }) },
        model: { list: () => Effect.succeed({ data: [availableModel] }) },
        rpc: { register: (_: unknown, handlers: RpcHandlers<typeof EnglishTeacher>) => Effect.sync(() => {
          rpc = handlers
          return { events: { emit: () => Effect.void } }
        }) },
        experimental: { generate: { text: ({ prompt }: { prompt: string }) => Effect.sync(() => {
          calls.push(prompt)
          return { text: clean }
        }) } },
      }
      yield* server.effect(ctx as unknown as Plugin.Context)
      const prompt = (sessionID: string, text: string) => publish("session.inbox.enqueued", {
        sessionID, inboxID: `message-${sessionID}`, item: { type: "user", payload: { text } },
      })
      if (reason === "oversize") yield* prompt("slow", "x".repeat(64_001))
      else yield* publish("session.deleted", { sessionID: "slow" })
      yield* Deferred.await(blocked)
      yield* prompt("one", "Do not send this message.")
      const observed = yield* Effect.exit(eventually(() => checked))
      yield* rpc!.setEnabled({ sessionID: "one", enabled: true }, { error() { throw new Error("RPC failed") } })
      yield* Deferred.succeed(release, undefined)
      assert.ok(Exit.isSuccess(observed), `${reason} blocked another session`)
      assert.deepEqual(calls, [])
    })).pipe(Effect.timeout(5_000)))
  }
})

test("a failed legacy cleanup leaves a readable error and never enables analysis by default", async () => {
  const { storage, data } = memoryStorage()
  let rpc: RpcHandlers<typeof EnglishTeacher> | undefined
  const ctx = {
    app: {}, location: { directory: "project" }, options: { enabledByDefault: true },
    storage: { ...storage, scan: () => Effect.die(new Error("PRIVATE_STORAGE_ERROR")) },
    event: { subscribe: () => Stream.never },
    session: { get: () => Effect.succeed({ id: "one", location: { directory: "project" } }) },
    rpc: {
      register: (_definition: unknown, handlers: RpcHandlers<typeof EnglishTeacher>) => Effect.sync(() => {
        rpc = handlers
        return { events: { emit: () => Effect.void } }
      }),
    },
  }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* server.effect(ctx as unknown as Plugin.Context)
    assert.ok(rpc)
    const result = yield* rpc.status({ sessionID: "one" }, { error() { throw new Error("Status should be readable") } })
    assert.equal(result.eligible, true)
    assert.equal(result.enabled, false)
    assert.equal(result.count, 0)
    assert.match(result.error!, /clean up.*reload/i)
    assert.doesNotMatch(result.error!, /PRIVATE_STORAGE_ERROR/)
    assert.equal(data.size, 0)
  })))
})
