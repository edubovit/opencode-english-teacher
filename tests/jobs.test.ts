import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { MAX_INPUT } from "../src/admission.ts"
import { CONCURRENCY, DEADLINE_MS, MAX_QUEUED } from "../src/jobs.ts"
import { PromptFileError } from "../src/prompt-file.ts"
import { createTeacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, clean, corrected, eventually, model, serverFixture, serverTest, settled } from "./server-fixtures.ts"

serverTest("children, foreign sessions, empty/code-only messages and disabled sessions never generate", function* (f) {
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1, "child"))
  yield* teacher.admit(admission(1, "foreign"))
  yield* teacher.admit(admission(1, "one", "```ts\nconst x = 1\n```"))
  yield* teacher.admit(admission(2, "one", ""))
  yield* teacher.setEnabled("two", false)
  yield* teacher.admit(admission(1, "two"))
  yield* teacher.admit(admission(2, "two", "x".repeat(MAX_INPUT + 1)))
  for (const id of ["one", "child", "two"]) yield* settled(teacher, id)
  assert.equal(f.calls.length, 0)
  assert.equal((yield* teacher.status("two")).error, null)
  assert.equal((yield* teacher.status("child")).eligible, false)
  assert.ok(Exit.isFailure(yield* Effect.exit(teacher.setEnabled("child", true))))
  assert.ok(Exit.isFailure(yield* Effect.exit(teacher.status("foreign"))))
})

serverTest("disabled, ineligible and locally filtered messages do not invalidate terminal views", function* (f) {
  const teacher = yield* f.start()
  yield* teacher.setEnabled("two", false)
  const before = [...f.changes]
  yield* teacher.admit(admission(1, "two"))
  yield* teacher.admit(admission(2, "child"))
  yield* teacher.admit(admission(3, "one", "```\njust code\n```"))
  for (const id of ["one", "two", "child"]) yield* settled(teacher, id)
  assert.deepEqual(f.changes, before)
  assert.deepEqual(f.calls, [])
})

serverTest("a status read ahead of an excluded message cannot leave a phantom pending check", function* (f) {
  const teacher = yield* f.start()
  const hold = f.store.reserveSession("one")
  const read = yield* Effect.forkChild(teacher.status("one"), { startImmediately: true })
  yield* teacher.admit(admission(1, "one", "`code only`"))
  hold.release()
  assert.equal((yield* Fiber.join(read)).pending, 0)
  yield* settled(teacher)
  assert.deepEqual(f.changes, [])
  assert.deepEqual(f.calls, [])
})

serverTest("only a newer session sequence can start work after a disabled or clean admission", function* (f) {
  const teacher = yield* f.start({ enabledByDefault: false })
  yield* teacher.admit(admission(0))
  yield* teacher.setEnabled("one", true)
  yield* f.analyze(teacher, 8, clean)
  yield* teacher.admit(admission(0))
  yield* teacher.admit(admission(8))
  yield* settled(teacher)
  assert.equal(f.calls.length, 1)
  yield* teacher.setEnabled("two", true)
  yield* teacher.admit(admission(0, "two"))
  yield* eventually(() => f.calls.length === 2)
  yield* Deferred.succeed(f.calls[1].result, corrected)
  yield* settled(teacher, "two")
  assert.equal((yield* teacher.status("two")).count, 1)
})

serverTest("teacher guidance is loaded per request and file failures never call the provider", function* (f) {
  let instructions: string | undefined
  f.host.instructions = () => instructions === undefined ? Effect.fail(new PromptFileError()) : Effect.succeed(instructions)
  const teacher = yield* f.start()
  for (const [index, guidance] of ["Focus on articles.", "Focus on tenses."].entries()) {
    instructions = guidance
    const call = yield* f.request(teacher, index + 1)
    assert.ok(call.prompt.startsWith(guidance))
    yield* Deferred.succeed(call.result, clean)
    yield* settled(teacher)
  }
  instructions = undefined
  yield* teacher.admit(admission(3))
  yield* settled(teacher)
  assert.equal(f.calls.length, 2)
  assert.match((yield* teacher.status("one")).error!, /prompt/i)
})

serverTest("model and variant are frozen before queue wait; explicit override requires no source model", function* (f) {
  const teacher = yield* f.start({ concurrency: 1 })
  yield* teacher.admit(admission(1))
  yield* teacher.admit(admission(2))
  yield* eventually(() => f.calls.length === 1 && f.selections.length === 2)
  f.sessions.get("one")!.model = { providerID: "changed", id: "new" }
  yield* Deferred.succeed(f.calls[0].result, clean)
  yield* eventually(() => f.calls.length === 2)
  assert.deepEqual(f.calls[1].model, model)
  yield* Deferred.succeed(f.calls[1].result, clean)
  yield* settled(teacher)

  const checked: string[] = []
  const override = yield* createTeacher({
    ...f.host,
    sourceModel: () => Effect.fail("must not read"),
    checkModel: ref => Effect.sync(() => { checked.push(`${ref.providerID}/${ref.id}`) }),
  }, f.store, { enabledByDefault: true, model: { providerID: "explicit", id: "teacher" } })
  const call = yield* f.request(override, 3)
  assert.deepEqual(checked, ["explicit/teacher"])
  assert.deepEqual(call.model, { providerID: "explicit", id: "teacher" })
})

serverTest("concurrency and location queue are bounded and overflow/oversized input are visible", function* (f) {
  const teacher = yield* f.start()
  const capacity = CONCURRENCY + MAX_QUEUED
  for (let i = 1; i <= capacity + 1; i++) yield* teacher.admit(admission(i))
  yield* eventually(() => f.calls.length === CONCURRENCY)
  const status = yield* teacher.status("one")
  assert.equal(status.pending, capacity)
  assert.match(status.error!, /queue is full/)
  yield* teacher.admit(admission(1000, "two", "x".repeat(MAX_INPUT + 1)))
  assert.match((yield* teacher.status("two")).error!, /64,000/)
  assert.equal(f.calls.length, CONCURRENCY)
})

test("the total deadline includes queued time and interrupts only teacher requests", () => {
  const program = Effect.gen(function* () {
    const f = serverFixture()
    const teacher = yield* f.start({ concurrency: 1 })
    yield* teacher.admit(admission(1))
    yield* teacher.admit(admission(2))
    yield* eventually(() => f.calls.length === 1 && f.selections.length === 2)
    yield* TestClock.adjust(DEADLINE_MS)
    yield* settled(teacher)
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].interrupted, true)
    const status = yield* teacher.status("one")
    assert.match(status.error!, /timed out/)
    assert.equal(status.count, 0)
  })
  return Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})

serverTest("older successes cannot hide a newer resource-limit error", function* (f) {
  const teacher = yield* f.start({ concurrency: 1, queued: 0 })
  const running = yield* f.request(teacher, 1)
  yield* teacher.admit(admission(2))
  yield* Deferred.succeed(running.result, clean)
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /queue is full/)
  yield* f.analyze(teacher, 3, clean)
  assert.equal((yield* teacher.status("one")).error, null)
})

serverTest("inbox cancellation targets one attempt, including queued jobs; re-enqueue is a new admission", function* (f) {
  const teacher = yield* f.start({ concurrency: 1 })
  const running = yield* f.request(teacher, 1)
  yield* teacher.admit(admission(2))
  yield* teacher.admit({ ...admission(3, "two"), inboxID: "inbox-1" })
  yield* eventually(() => f.selections.length === 3)
  yield* teacher.cancelInbox("one", "inbox-2", 4)
  assert.equal((yield* teacher.status("one")).pending, 1)
  assert.equal(running.interrupted, false)
  yield* teacher.cancelInbox("one", "inbox-1", 5)
  yield* eventually(() => running.interrupted && f.calls.length === 2)
  assert.equal((yield* teacher.status("two")).pending, 1)
  yield* Deferred.succeed(f.calls[1].result, clean)
  yield* settled(teacher, "two")
  assert.equal((yield* teacher.status("one")).error, null)

  const retry = { ...admission(6), inboxID: "inbox-1" }
  yield* teacher.admit(retry)
  yield* teacher.admit(retry)
  yield* teacher.admit(admission(1))
  yield* teacher.cancelInbox("one", "inbox-1", 5)
  yield* eventually(() => f.calls.length === 3)
  yield* Deferred.succeed(f.calls[2].result, corrected)
  yield* settled(teacher)
  assert.deepEqual(f.notifications.map(n => n.commentID), [retry.id])
  assert.equal(f.calls.length, 3)
})

serverTest("reusing a cancelled inbox ID keeps published comments distinct and in source order", function* (f) {
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, corrected)
  yield* teacher.cancelInbox("one", "inbox-1", 2)
  yield* teacher.admit({ ...admission(3), inboxID: "inbox-1" })
  yield* eventually(() => f.calls.length === 2)
  yield* Deferred.succeed(f.calls[1].result, corrected)
  yield* settled(teacher)
  assert.deepEqual((yield* teacher.list("one")).items.map(c => c.id), ["message-3", "message-1"])
})

serverTest("an older failure cannot replace the status of a newer completed analysis", function* (f) {
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  yield* teacher.admit(admission(2))
  yield* eventually(() => f.calls.length === 2)
  yield* Deferred.succeed(f.calls[1].result, corrected)
  yield* eventually(() => f.notifications.length === 1)
  yield* Deferred.succeed(f.calls[0].result, "invalid")
  yield* settled(teacher)
  assert.equal((yield* teacher.status("one")).error, null)
})

serverTest("a failed analysis publishes a single final status change after pending work ends", function* (f) {
  const teacher = yield* f.start()
  const call = yield* f.request(teacher, 1)
  assert.equal((yield* teacher.status("one")).pending, 1)
  const before = f.changes.length
  yield* Deferred.succeed(call.result, "invalid response")
  yield* settled(teacher)
  assert.match((yield* teacher.status("one")).error!, /invalid correction/)
  assert.deepEqual(f.changes.slice(before), ["one"])
})

serverTest("clean and malformed results remain outside history; failures expose no raw output", function* (f) {
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, clean)
  assert.equal((yield* teacher.status("one")).error, null)
  yield* f.analyze(teacher, 2, "SECRET invalid model output")
  const status = yield* teacher.status("one")
  assert.match(status.error!, /invalid correction/)
  assert.doesNotMatch(status.error!, /SECRET/)
  assert.equal(status.count, 0)
  assert.equal(f.notifications.length, 0)
  assert.deepEqual((yield* teacher.list("one")).items, [])
  assert.deepEqual(f.writes, [])
})

serverTest("a failed setting read denies generation; setting and provider failures expose no raw data or corrections", function* (f) {
  let failNextRead = false
  const store = createStore({
    ...f.storage,
    get: key => Effect.suspend(() => {
      if (!failNextRead) return f.storage.get(key)
      failNextRead = false
      return Effect.die(new Error("SECRET_STORAGE"))
    }),
  })
  let calls = 0
  f.host.generate = () => Effect.suspend(() => {
    calls++
    return Effect.fail(new Error("SECRET_PROVIDER"))
  })
  const teacher = yield* createTeacher(f.host, store, { enabledByDefault: true })
  failNextRead = true
  yield* teacher.admit(admission(1))
  yield* settled(teacher)
  const storedStatus = yield* teacher.status("one")
  assert.match(storedStatus.error!, /storage/)
  assert.doesNotMatch(storedStatus.error!, /SECRET/)
  assert.equal(storedStatus.count, 0)
  assert.equal(calls, 0)

  yield* teacher.admit(admission(2))
  yield* settled(teacher)
  const providerStatus = yield* teacher.status("one")
  assert.match(providerStatus.error!, /provider/)
  assert.doesNotMatch(providerStatus.error!, /SECRET/)
  assert.equal(providerStatus.count, 0)
  assert.equal(calls, 1)
  assert.equal(f.notifications.length, 0)
  assert.deepEqual(f.writes, [])
})

serverTest("notification failure leaves the published correction readable and is not a model failure", function* (f) {
  f.host.corrected = () => Effect.fail(new Error("notification unavailable"))
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, corrected)
  const status = yield* teacher.status("one")
  assert.equal(status.count, 1)
  assert.equal(status.error, null)
  assert.equal((yield* teacher.view("one")).comment?.id, "message-1")
})
