import assert from "node:assert/strict"
import { Deferred, Effect, Exit, Fiber } from "effect"
import type { SessionSnapshot } from "../src/admission.ts"
import type { TeacherHost } from "../src/host.ts"
import { createTeacher, type Teacher } from "../src/service.ts"
import { createStore } from "../src/storage.ts"
import { admission, clean, corrected, eventually, serverTest, settled, writeSetting } from "./server-fixtures.ts"

const gate = Effect.fnUntraced(function* () {
  const entered = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  return {
    block: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    entered: Deferred.await(entered),
    release: Deferred.succeed(release, undefined),
  }
})

// Pause just one read: subsequent controls must be able to take their own snapshots.
const pauseNextRead = Effect.fnUntraced(function* (host: TeacherHost, when: "before" | "after") {
  const pause = yield* gate()
  const { session } = host
  host.session = id => {
    host.session = session
    if (when === "before") return pause.block.pipe(Effect.andThen(() => session(id)))
    return session(id).pipe(Effect.tap(() => pause.block))
  }
  return pause
})

serverTest("a replacement activation can opt out while the old owner is still reading instructions", function* (f) {
  const instructions = yield* gate()
  let sent = false
  const old = yield* createTeacher({
    ...f.host,
    instructions: () => instructions.block.pipe(Effect.as("Private teacher instructions.")),
    generate: () => Effect.sync(() => { sent = true; return clean }),
  }, f.store, { enabledByDefault: true })
  yield* old.admit(admission(1))
  yield* instructions.entered
  const replacement = yield* f.start()
  assert.equal((yield* replacement.setEnabled("one", false)).enabled, false)
  yield* instructions.release
  yield* settled(old)
  assert.equal(sent, false)
})

serverTest("a move missed while reading instructions must not send source prose from the old location", function* (f) {
  f.host.instructions = () => Effect.sync(() => {
    f.sessions.get("one")!.directory = "new-location"
    return "Private teacher instructions."
  })
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  yield* eventually(() => f.calls.length > 0 || f.changes.length >= 2)
  assert.equal(f.calls.length, 0)
})

serverTest("disable during the first session read cannot start generation after that read is released", function* (f) {
  const read = yield* pauseNextRead(f.host, "before")
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  yield* read.entered
  yield* teacher.setEnabled("one", false)
  yield* read.release
  yield* teacher.setEnabled("one", true)
  yield* settled(teacher)
  assert.equal(f.calls.length, 0)
})

serverTest("an enable cannot authorize an earlier disabled admission held in its first snapshot", function* (f) {
  yield* writeSetting(f.store, "one", false)
  const read = yield* pauseNextRead(f.host, "after")
  const teacher = yield* f.start()
  yield* teacher.admit(admission(1))
  yield* read.entered
  const enabling = yield* teacher.setEnabled("one", true).pipe(Effect.forkScoped({ startImmediately: true }))
  assert.equal(enabling.pollUnsafe(), undefined, "the admission decision must precede this control")
  yield* read.release
  yield* Fiber.join(enabling)
  yield* settled(teacher)
  assert.equal(f.calls.length, 0)
})

const actions = ["move", "delete", "observation loss", "stop"] as const

function revoke(action: typeof actions[number], teacher: Teacher, sessions: Map<string, SessionSnapshot>) {
  switch (action) {
    case "move":
      sessions.get("one")!.directory = "elsewhere"
      return teacher.moved("one")
    case "delete":
      sessions.delete("one")
      return teacher.deleted("one")
    case "observation loss":
      return teacher.observationLost
    case "stop":
      return teacher.stop()
  }
}

for (const action of actions) {
  serverTest(`${action} revokes publication authority during generation`, function* (f) {
    const teacher = yield* f.start()
    const running = yield* f.request(teacher, 1)
    yield* revoke(action, teacher, f.sessions)
    yield* eventually(() => running.interrupted)
    yield* Deferred.succeed(running.result, corrected)
    assert.equal(f.history.count("one"), 0)
    assert.equal(f.notifications.length, 0)
    assert.deepEqual(f.writes, [])
  })

  serverTest(`${action} cancels an undelivered notification after authorized publication`, function* (f) {
    const delivery = yield* gate()
    const { corrected: notify } = f.host
    f.host.corrected = (...args) => delivery.block.pipe(Effect.andThen(() => notify(...args)))
    const teacher = yield* f.start()
    yield* teacher.setEnabled("one", true)
    const settingsWrites = [...f.writes]
    const call = yield* f.request(teacher, 1)
    yield* Deferred.succeed(call.result, corrected)
    yield* delivery.entered
    assert.equal(f.history.count("one"), 1)
    assert.deepEqual(f.notifications, [])
    assert.equal((yield* teacher.view("one")).comment?.id, "message-1", "delivery must not lock history reads")

    const revoked = yield* revoke(action, teacher, f.sessions).pipe(Effect.forkScoped)
    yield* eventually(() => revoked.pollUnsafe() !== undefined)
    yield* Fiber.join(revoked)
    yield* delivery.release
    if (action === "delete") {
      assert.equal(f.history.count("one"), 0)
      assert.equal((yield* f.store.state("one")).enabled, undefined)
    } else {
      const directory = f.sessions.get("one")!.directory
      const next = yield* createTeacher({ ...f.host, directory }, f.store, { enabledByDefault: false }, { history: f.history })
      assert.equal((yield* next.view("one")).comment?.id, "message-1")
      assert.equal((yield* next.status("one")).enabled, true)
      assert.deepEqual(f.writes, settingsWrites)
    }
    assert.deepEqual(f.notifications, [], `notification delivered after ${action}`)
  })
}

for (const action of ["disable", "stop"]) {
  serverTest(`${action} during the result's ownership check prevents even an in-memory publication`, function* (f) {
    const teacher = yield* f.start()
    const call = yield* f.request(teacher, 1)
    const check = yield* pauseNextRead(f.host, "after")
    yield* Deferred.succeed(call.result, corrected)
    yield* check.entered
    assert.equal(f.history.count("one"), 0)
    assert.deepEqual(f.writes, [])

    const revoke = action === "disable" ? teacher.setEnabled("one", false).pipe(Effect.asVoid) : teacher.stop()
    const revoked = yield* revoke.pipe(Effect.forkScoped({ startImmediately: true }))
    yield* check.release
    yield* Fiber.join(revoked)
    if (action === "disable") {
      const status = yield* teacher.status("one")
      assert.equal(status.enabled, false)
      assert.equal(status.count, 0)
      assert.deepEqual((yield* teacher.list("one")).items, [])
    } else {
      assert.deepEqual(f.writes, [])
    }
    assert.equal(f.history.count("one"), 0)
    assert.deepEqual(f.notifications, [])
  })
}

serverTest("a missed move during the final setting read denies publication and produces no correction write", function* (f) {
  const { state } = f.store
  let move = false
  f.store.state = id => Effect.gen(function* () {
    const setting = yield* state(id)
    if (move) f.sessions.get(id)!.directory = "elsewhere"
    return setting
  })
  const teacher = yield* f.start()
  const call = yield* f.request(teacher, 1)
  move = true
  const before = f.changes.length
  yield* Deferred.succeed(call.result, corrected)
  yield* eventually(() => f.changes.length > before)
  assert.equal(f.sessions.get("one")!.directory, "elsewhere")
  assert.equal(f.history.count("one"), 0)
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.notifications, [])
})

serverTest("history reads do not return data to the old workspace when it moves after the initial snapshot", function* (f) {
  const { session } = f.host
  let moveOnRead = false
  f.host.session = id => Effect.gen(function* () {
    const snapshot = yield* session(id)
    if (moveOnRead) f.sessions.get(id)!.workspaceID = "other-workspace"
    return snapshot
  })
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, corrected)
  assert.equal((yield* teacher.status("one")).count, 1)
  moveOnRead = true
  for (const method of ["list", "view", "status"] as const) {
    delete f.sessions.get("one")!.workspaceID
    const reading: Effect.Effect<unknown, unknown> = teacher[method]("one")
    assert.ok(Exit.isFailure(yield* Effect.exit(reading)), method)
  }
})

for (const action of ["stop", "move"] as const) {
  serverTest(`${action} revokes a toggle already holding an old session snapshot`, function* (f) {
    yield* writeSetting(f.store, "one", false)
    const read = yield* pauseNextRead(f.host, "after")
    const teacher = yield* f.start()
    const toggle = yield* teacher.setEnabled("one", true).pipe(Effect.forkScoped)
    yield* read.entered
    yield* revoke(action, teacher, f.sessions)
    yield* read.release
    assert.ok(Exit.isFailure(yield* Fiber.await(toggle)))
    assert.equal((yield* f.store.state("one")).enabled, false)
    assert.equal(f.calls.length, 0)
  })
}

serverTest("a toggle cannot acknowledge the old owner if the session moved during the authorized write", function* (f) {
  const { commit } = f.store
  f.store.commit = setting => Effect.gen(function* () {
    yield* commit(setting)
    f.sessions.get("one")!.directory = "elsewhere"
  })
  const teacher = yield* f.start()
  assert.ok(Exit.isFailure(yield* Effect.exit(teacher.setEnabled("one", false))))
  assert.equal((yield* f.store.state("one")).enabled, false)
})

for (const startImmediately of [false, true]) {
  const timing = startImmediately ? "after the write suspends" : "as the write starts"
  serverTest(`teardown ${timing} drains a provisional toggle and restores the prior override`, function* (f) {
    yield* writeSetting(f.store, "one", false)
    const writing = yield* gate()
    const { prepareEnabled } = f.store
    f.store.prepareEnabled = (...args) => prepareEnabled(...args).pipe(Effect.tap(() => writing.block))
    const teacher = yield* f.start()
    const toggle = yield* teacher.setEnabled("one", true).pipe(Effect.forkScoped({ startImmediately }))
    yield* writing.entered
    let stopped = 0
    const stop = teacher.stop().pipe(
      Effect.tap(() => Effect.sync(() => { stopped++ })),
      Effect.forkScoped({ startImmediately: true }),
    )
    const shutdown = yield* stop
    const unload = yield* stop
    const stoppedDuringWrite = stopped
    yield* writing.release
    yield* Fiber.join(shutdown)
    yield* Fiber.join(unload)
    assert.equal(stoppedDuringWrite, 0, "both shutdowns must drain in-flight settings writes")
    assert.equal(stopped, 2)
    assert.ok(Exit.isFailure(yield* Fiber.await(toggle)))
    assert.equal((yield* createStore(f.storage).state("one")).enabled, false)
    assert.equal(f.calls.length, 0)
  })
}

serverTest("a stopped activation cannot purge or signal via late event and maintenance callbacks", function* (f) {
  const teacher = yield* f.start()
  yield* f.analyze(teacher, 1, corrected)
  yield* teacher.setEnabled("one", false)
  yield* teacher.stop()
  const before = [...f.changes]

  const read = yield* gate()
  f.host.session = () => read.block.pipe(Effect.as(null))
  const next = yield* f.start()
  const maintenance = yield* next.maintain.pipe(Effect.forkScoped)
  yield* read.entered
  yield* next.stop()
  yield* read.release
  yield* Fiber.join(maintenance)
  yield* next.deleted("one")
  yield* next.moved("one")
  assert.equal((yield* f.store.state("one")).enabled, false)
  assert.equal(f.history.count("one"), 1)
  assert.deepEqual(f.changes, before)
})
