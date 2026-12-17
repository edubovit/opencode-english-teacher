import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, type Schema, type Scope } from "effect"
import type { Admission, SessionSnapshot } from "../src/admission.ts"
import { DEFAULT_TEACHER_PROMPT } from "../src/analysis.ts"
import type { ModelRef } from "../src/contracts.ts"
import { History } from "../src/history.ts"
import type { TeacherHost } from "../src/host.ts"
import type { JobLimits } from "../src/jobs.ts"
import { createTeacher, type Teacher } from "../src/service.ts"
import { createStore, type Storage, type Store } from "../src/storage.ts"

export function writeSetting(store: Store, id: string, enabled: boolean) {
  return store.serialized(id, Effect.gen(function* () {
    const prepared = yield* store.prepareEnabled(id, enabled, () => true)
    assert.ok(prepared)
    yield* store.commit(prepared)
  }))
}

export function memoryStorage() {
  const data = new Map<string, Schema.Json>()
  const reads: string[] = []
  const writes: { key: string; value: Schema.Json }[] = []
  const scans: { prefix: string; limit?: number }[] = []
  let beforeSet: ((key: string, value: Schema.Json) => void) | undefined
  const storage: Storage = {
    get: (key) => Effect.sync(() => {
      reads.push(key)
      return structuredClone(data.get(key))
    }),
    set: (key, value) => Effect.sync(() => {
      writes.push({ key, value: structuredClone(value) })
      beforeSet?.(key, value)
      data.set(key, structuredClone(value))
    }),
    remove: (key) => Effect.sync(() => { data.delete(key) }),
    scan: ({ prefix, after, limit = 100 }) => Effect.sync(() => {
      scans.push({ prefix, limit })
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const page = keys.slice(0, limit)
      return {
        entries: page.map((key) => ({ key, value: structuredClone(data.get(key)!) })),
        ...(keys.length > limit ? { next: page.at(-1)! } : {}),
      }
    }),
  }
  return { storage, data, reads, writes, scans, onSet: (callback?: typeof beforeSet) => { beforeSet = callback } }
}

export const model = { providerID: "test", id: "teacher", variant: "low" }
export const availableModel = { ...model, variants: [{ id: "low" }], capabilities: { input: ["text"], output: ["text"] } }
export const corrected = JSON.stringify({ corrections: [{ original: "gives advices", replacement: "gives advice" }] })
export const clean = JSON.stringify({ corrections: [] })

export function admission(order = 1, sessionID = "one", text = "This gives advices."): Admission {
  return { sessionID, id: `message-${order}`, inboxID: `inbox-${order}`, order, sourceTime: order * 1000, text, directory: "project" }
}

export function fakeHost() {
  const sessions = new Map<string, SessionSnapshot>([
    ["one", { id: "one", directory: "project", title: "Source session", model }],
    ["two", { id: "two", directory: "project", title: "Other session", model }],
    ["child", { id: "child", directory: "project", parentID: "one", model }],
    ["foreign", { id: "foreign", directory: "elsewhere", model }],
  ])
  const calls: { prompt: string; model: ModelRef; result: Deferred.Deferred<string>; interrupted: boolean }[] = []
  const notifications: { sessionID: string; commentID: string; sessionTitle: string }[] = []
  const selections: ModelRef[] = []
  const changes: string[] = []
  const host: TeacherHost = {
    directory: "project",
    checkModel: () => Effect.void,
    instructions: () => Effect.succeed(DEFAULT_TEACHER_PROMPT),
    session: (id) => Effect.sync(() => structuredClone(sessions.get(id) ?? null)),
    sourceModel: (session) => Effect.sync(() => {
      const selected = session.model ?? model
      selections.push(selected)
      return selected
    }),
    generate: (prompt, selected) => Effect.gen(function* () {
      const result = yield* Deferred.make<string>()
      const call = { prompt, model: selected, result, interrupted: false }
      calls.push(call)
      return yield* Deferred.await(result).pipe(Effect.onInterrupt(() => Effect.sync(() => { call.interrupted = true })))
    }),
    changed: (sessionID) => Effect.sync(() => { changes.push(sessionID) }),
    corrected: (sessionID, commentID, sessionTitle) => Effect.sync(() => { notifications.push({ sessionID, commentID, sessionTitle }) }),
  }
  return { host, sessions, calls, notifications, changes, selections }
}

export const eventually = Effect.fnUntraced(function* (condition: () => boolean) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (condition()) return
    yield* Effect.yieldNow
  }
  assert.fail("Expected deterministic fiber progress")
})

export const settled = Effect.fnUntraced(function* (teacher: Teacher, sessionID = "one") {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if ((yield* teacher.status(sessionID)).pending === 0) return
    yield* Effect.yieldNow
  }
  assert.fail("Expected teacher jobs to settle")
})

export function serverFixture() {
  const fake = fakeHost()
  const memory = memoryStorage()
  const store = createStore(memory.storage)
  const history = new History()

  function start({ enabledByDefault = true, ...limits }: JobLimits & { enabledByDefault?: boolean } = {}) {
    return createTeacher(fake.host, store, { enabledByDefault }, { ...limits, history })
  }

  // For serial submissions, capture the new call without coupling its index to the message ID.
  const request = Effect.fnUntraced(function* (teacher: Teacher, order: number) {
    const index = fake.calls.length
    yield* teacher.admit(admission(order))
    yield* eventually(() => fake.calls.length === index + 1)
    return fake.calls[index]
  })

  const analyze = Effect.fnUntraced(function* (teacher: Teacher, order: number, output: string) {
    const call = yield* request(teacher, order)
    yield* Deferred.succeed(call.result, output)
    yield* settled(teacher)
  })

  return { ...fake, ...memory, store, history, start, request, analyze }
}

export function serverTest(
  name: string,
  run: (fixture: ReturnType<typeof serverFixture>) => Effect.fn.Return<void, unknown, Scope.Scope>,
) {
  test(name, { timeout: 5_000 }, () => {
    const program = Effect.gen(() => run(serverFixture()))
    return Effect.runPromise(Effect.scoped(program))
  })
}
