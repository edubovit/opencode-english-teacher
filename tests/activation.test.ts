import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin/effect"
import type { RpcHandlers } from "@opencode/plugin/effect/rpc"
import { Deferred, Effect, Exit, PubSub, Stream } from "effect"
import type { ModelRef } from "../src/contracts.ts"
import { EnglishTeacher } from "../src/rpc.ts"
import server from "../server.ts"
import { clean, corrected, memoryStorage, model } from "./server-fixtures.ts"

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
    const item = { type, data, created: Date.now(), location: source ?? undefined, durable: { seq: ++order } }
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
      agent: { list: () => Effect.succeed({ data: [] }) },
      model: {
        list: () => Effect.succeed({ data: [fallback, { ...model, variants: [{ id: "low" }] }] }),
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
      model: { list: () => Effect.succeed({ data: [{ ...model, variants: [{ id: "low" }] }] }) },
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
