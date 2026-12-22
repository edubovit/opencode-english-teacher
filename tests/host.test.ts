import assert from "node:assert/strict"
import { Deferred, Effect, Exit } from "effect"
import type { ModelRef } from "../src/contracts.ts"
import { makeHost, resolveSourceModel, type Catalog } from "../src/host.ts"
import { createTeacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, availableModel, clean, memoryStorage, model, serverTest, settled } from "./server-fixtures.ts"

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
  const unavailablePreference = { ...catalog, models: () => Effect.succeed([standard]) }
  assert.deepEqual(yield* resolveSourceModel(session, unavailablePreference, model), fallback)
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
      return { data: [{ providerID: "other", id: "source-fast" }, availableModel] }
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

serverTest("a model must accept and produce text before receiving prose", function* (f) {
  let capabilities = availableModel.capabilities
  const { checkModel } = adapter({ model: { list: () => Effect.sync(() => ({ data: [{ ...availableModel, capabilities }] })) } })
  f.host.checkModel = checkModel
  const teacher = yield* f.start()
  for (const [order, value] of [
    { input: ["audio"], output: ["text"] },
    { input: ["text"], output: ["image"] },
  ].entries()) {
    capabilities = value
    yield* teacher.admit(admission(order))
    yield* settled(teacher)
    assert.match((yield* teacher.status("one")).error!, /unavailable/)
    assert.equal(f.calls.length, 0)
  }
  capabilities = { input: ["image", "text/plain"], output: [] }
  yield* f.analyze(teacher, 3, clean)
  assert.equal((yield* teacher.status("one")).error, null)
})

serverTest("a missing agent cannot reroute implicit checks to a previous or default provider", function* (f) {
  const fallback = { ...availableModel, providerID: "different", package: "fixture" }
  let defaults = 0
  f.host.sourceModel = (session, previous) => resolveSourceModel(session, {
    agents: () => Effect.succeed([{ id: "child", mode: "subagent" }, { id: "internal", hidden: true }]),
    models: () => Effect.succeed([availableModel, fallback]),
    defaultModel: () => Effect.sync(() => { defaults++; return fallback }),
  }, previous)
  const teacher = yield* f.start()
  const session = f.sessions.get("one")!
  delete session.model
  session.agent = "removed"
  yield* teacher.admit({ ...admission(1), previousModel: model })
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /agent is unavailable/)
  delete session.agent
  yield* teacher.admit(admission(2))
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /agent is unavailable/)
  assert.equal(defaults, 0)
  assert.equal(f.calls.length, 0)
})

serverTest("generation errors identify the provider failure without disclosing the response", function* (f) {
  let failure: object
  const { generate } = adapter({ experimental: { generate: { text: () => Effect.fail(failure) } } })
  f.host.generate = generate
  const teacher = yield* f.start()
  let order = 0
  for (const [reason, expected] of [
    ["authentication", /authenticate/], ["rate_limit", /rate or usage/], ["content_filter", /filtered/],
    ["invalid_request", /rejected/], ["overloaded", /overloaded/], ["SECRET_UNKNOWN", /provider status/],
  ] as const) {
    failure = { _tag: "Generate.ProviderRequestError", reason, message: "SECRET_BODY", providerID: "SECRET_ID" }
    yield* teacher.admit(admission(++order))
    yield* settled(teacher)
    const status = yield* teacher.status("one")
    assert.match(status.error!, expected)
    assert.doesNotMatch(status.error!, /SECRET/)
    assert.equal(status.count, 0)
  }
  for (const [error, expected] of [
    [{ _tag: "Generate.InvalidRequestError", field: "model.variant" }, /variant is unavailable/],
    [{ _tag: "Generate.InvalidRequestError", field: "model" }, /model and provider settings/],
    [{ _tag: "Generate.UnavailableError" }, /provider sign-in/],
    [{ _tag: "SECRET_UNKNOWN" }, /provider status/],
  ] as const) {
    failure = { ...error, message: "SECRET_BODY", service: "SECRET_PROVIDER" }
    yield* teacher.admit(admission(++order))
    yield* settled(teacher)
    const status = yield* teacher.status("one")
    assert.match(status.error!, expected)
    assert.doesNotMatch(status.error!, /SECRET/)
  }
  assert.deepEqual(f.notifications, [])
})

serverTest("a catalog change during the dispatch ownership lookup prevents transmission", function* (f) {
  let available = [availableModel]
  const { sourceModel, checkModel } = adapter({ model: { list: () => Effect.succeed({ data: available }) } })
  const session = f.host.session
  let dispatching = false
  Object.assign(f.host, { sourceModel, checkModel })
  f.host.instructions = () => Effect.sync(() => {
    dispatching = true
    return "Check grammar."
  })
  f.host.session = id => session(id).pipe(Effect.tap(() => Effect.sync(() => {
    if (dispatching) available = []
  })))
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  yield* settled(teacher)
  assert.equal(f.calls.length, 0)
  assert.match((yield* teacher.status("one")).error!, /model or variant is unavailable/)
})

for (const disabled of ["model", "variant"]) {
  serverTest(`a frozen inherited ${disabled} disabled during the queue wait cannot receive prose`, function* (f) {
    let available = [availableModel]
    const { sourceModel, checkModel } = adapter({ model: { list: () => Effect.succeed({ data: available }) } })
    Object.assign(f.host, { sourceModel, checkModel })
    const teacher = yield* f.start({ concurrency: 1 })
    const running = yield* f.request(teacher, 1)
    yield* teacher.admit(admission(2, "two"))
    assert.equal((yield* teacher.status("two")).pending, 1)

    available = disabled === "model" ? [] : [{ ...availableModel, variants: [] }]
    yield* Deferred.succeed(running.result, clean)
    yield* settled(teacher, "two")
    assert.equal(f.calls.length, 1)
    assert.match((yield* teacher.status("two")).error!, /model or variant is unavailable/)
  })
}
