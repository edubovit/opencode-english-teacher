import assert from "node:assert/strict"
import { Deferred, Effect, Exit } from "effect"
import type { ModelRef } from "../src/contracts.ts"
import { makeHost, resolveSourceModel, type Catalog } from "../src/host.ts"
import { createTeacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, clean, memoryStorage, model, serverTest, settled } from "./server-fixtures.ts"

const location = { directory: "project" }

function adapter(services: object) {
  const context = { location, ...services }
  return makeHost(context as unknown as Parameters<typeof makeHost>[0])
}

serverTest("a maintenance session remains excluded if a prompt hook changes the generated text", function* (f) {
  f.host.session = adapter({
    session: { get: () => Effect.succeed({ id: "one", location, model, metadata: { homeMemoryMaintenance: true } }) },
  }).session
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  const status = yield* teacher.status("one")
  assert.equal(status.eligible, false)
  assert.equal(status.enabled, false)
  assert.deepEqual(f.calls, [])
  assert.ok(Exit.isFailure(yield* Effect.exit(teacher.setEnabled("one", true))))
})

serverTest("source-model adapter follows explicit session, agent, last step and location default precedence", function* () {
  const standard = {
    providerID: "test", id: "default", package: "test", variants: [],
    capabilities: { input: ["text"], output: ["text"] },
  }
  const agentModel = { providerID: "test", id: "agent", variant: "high" }
  const catalog: Catalog = {
    agents: () => Effect.succeed([{ id: "configured-default", model: agentModel }, { id: "other" }]),
    models: () => Effect.succeed([standard, { ...standard, ...agentModel }, { ...standard, ...model }]),
    defaultModel: () => Effect.succeed(standard),
  }
  const session = { id: "one", ...location }
  const fallback = { providerID: "test", id: "default" }
  assert.deepEqual(yield* resolveSourceModel({ ...session, model }, catalog, agentModel), model)
  assert.deepEqual(yield* resolveSourceModel(session, catalog, model), agentModel)
  assert.deepEqual(yield* resolveSourceModel({ ...session, agent: "other" }, catalog, model), model)
  assert.deepEqual(yield* resolveSourceModel({ ...session, agent: "other" }, catalog), fallback)
  const absentAgent = { ...catalog, models: () => Effect.succeed([standard]) }
  assert.deepEqual(yield* resolveSourceModel(session, absentAgent, model), fallback)
  const missing = {
    agents: () => Effect.succeed([]),
    models: () => Effect.succeed([]),
    defaultModel: () => Effect.succeed(undefined),
  }
  assert.ok(Exit.isFailure(yield* Effect.exit(resolveSourceModel(session, missing))))
})

serverTest("inherited and configured models must be in the enabled chat catalog; neither falls back", function* (f) {
  const sent: ModelRef[] = []
  let lists = 0
  const { sourceModel, checkModel, generate } = adapter({
    model: { list: () => Effect.sync(() => {
      lists++
      return { data: [{ providerID: "other", id: "source-fast" }, { ...model, variants: [{ id: "low" }] }] }
    }) },
    experimental: { generate: { text: (input: { model: ModelRef }) => Effect.sync(() => {
      sent.push({ ...input.model })
      return { text: clean }
    }) } },
  })
  Object.assign(f.host, { sourceModel, checkModel, generate })
  const teacher = yield* f.start()
  const session = f.sessions.get("one")!
  const hidden = { providerID: "test", id: "source-fast" }
  session.model = hidden
  yield* teacher.admit(admission(1))
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /model.*unavailable/)
  assert.deepEqual(sent, [])

  session.model = { ...model, variant: "default" }
  yield* teacher.admit(admission(2))
  yield* settled(teacher)
  assert.deepEqual(sent, [{ ...model, variant: "default" }])

  const explicit = yield* createTeacher(f.host, createStore(memoryStorage().storage), { enabledByDefault: true, model: hidden })
  yield* explicit.admit(admission(3))
  yield* settled(explicit)
  assert.match((yield* explicit.status("one")).error!, /model.*unavailable/)
  assert.deepEqual(sent, [{ ...model, variant: "default" }])
  assert.equal(lists, 4, "an enabled inherited selection is checked again at dispatch")

  session.model = { ...model, variant: "removed" }
  yield* teacher.admit(admission(4))
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /variant.*unavailable/)
  assert.equal(sent.length, 1)

  const override = yield* createTeacher(f.host, createStore(memoryStorage().storage), { enabledByDefault: true, variant: "low" })
  yield* override.admit(admission(5))
  yield* settled(override)
  assert.deepEqual(sent.at(-1), model, "validate the selected variant, not the one the teacher overrides")
})

for (const disabled of ["model", "variant"]) {
  serverTest(`a frozen inherited ${disabled} disabled during the queue wait cannot receive prose`, function* (f) {
    let available = [{ ...model, variants: [{ id: "low" }] }]
    const { sourceModel, checkModel } = adapter({ model: { list: () => Effect.succeed({ data: available }) } })
    Object.assign(f.host, { sourceModel, checkModel })
    const teacher = yield* f.start({ concurrency: 1 })
    const running = yield* f.request(teacher, 1)
    yield* teacher.admit(admission(2, "two"))
    assert.equal((yield* teacher.status("two")).pending, 1)

    available = disabled === "model" ? [] : [{ ...model, variants: [] }]
    yield* Deferred.succeed(running.result, clean)
    yield* settled(teacher, "two")
    assert.equal(f.calls.length, 1)
    assert.match((yield* teacher.status("two")).error!, /model or variant is unavailable/)
  })
}
