import { Plugin } from "@opencode/plugin/effect"
import type { RpcCallContext, RpcHandlers, RpcRegistration } from "@opencode/plugin/effect/rpc"
import { Rpc } from "@opencode/plugin/rpc"
import { Cause, Effect, Exit, Scope, Stream } from "effect"
import { admissionFromEvent, sameLocation } from "./admission.ts"
import { ConfigError, parseOptions } from "./config.ts"
import { PLUGIN_ID, type ModelRef } from "./contracts.ts"
import { History } from "./history.ts"
import { makeHost } from "./host.ts"
import { EnglishTeacher } from "./rpc.ts"
import { serverState } from "./server-state.ts"
import { createTeacher, Unavailable, type Teacher } from "./service.ts"
import { createStore, StoreError, type Store } from "./storage.ts"

const configure = Effect.fnUntraced(function* (store: Store, raw: unknown) {
  if (!(yield* store.migrate().pipe(Effect.isSuccess))) {
    const error = "Could not clean up old English teacher storage. Check plugin storage and reload to retry."
    yield* Effect.logWarning(error)
    return { error }
  }
  try {
    return parseOptions(raw)
  } catch (cause) {
    const error = cause instanceof ConfigError ? cause.message : "Invalid English teacher options."
    return { error }
  }
})

type Contract = typeof EnglishTeacher

// All four methods expose the same declared failure. Only plugin-owned errors
// have messages suitable for display on the client.
function reply<A>(call: RpcCallContext<Contract["methods"]["status"]>, operation: Effect.Effect<A, unknown>) {
  return operation.pipe(Effect.catchCause(cause => {
    const error = Cause.squash(cause)
    const message = error instanceof Unavailable || error instanceof StoreError
      ? error.message
      : "English teacher is unavailable. Check the session location and plugin storage."
    return Effect.fail(call.error("unavailable", message, null))
  }))
}

function handlers(teacher: Teacher): RpcHandlers<Contract> {
  return {
    status: ({ sessionID }, call) => reply(call, teacher.status(sessionID)),
    view: ({ sessionID, id, direction }, call) => reply(call, teacher.view(sessionID, id, direction)),
    list: ({ sessionID, cursor, limit }, call) => reply(call, teacher.list(sessionID, cursor, limit)),
    setEnabled: ({ sessionID, enabled }, call) => reply(call, teacher.setEnabled(sessionID, enabled)),
  }
}

function observeSessions(ctx: Plugin.Context, teacher: Teacher, workers: Scope.Scope) {
  // Only live local step references are available. Never search the transcript.
  const lastModels = new Map<string, ModelRef>()
  return ctx.event.subscribe({ types: [
    "session.inbox.enqueued", "session.inbox.cancelled", "session.step.started",
    "session.deleted", "session.moved", "session.revert.committed",
  ] }).pipe(
    Stream.runForEach(event => {
      const id = event.data.sessionID
      switch (event.type) {
        case "session.step.started":
          if (sameLocation(ctx.location, event.location)) lastModels.set(id, { ...event.data.model })
          return Effect.void
        case "session.inbox.enqueued": {
          const admission = admissionFromEvent(event, ctx.location)
          return admission ? teacher.admit({ ...admission, previousModel: lastModels.get(id) }) : Effect.void
        }
        case "session.inbox.cancelled":
          // The 2.6.0 inbox API can publish cancellation without a location.
          // Only a matching earlier submission in this activation can be revoked.
          if (event.location && !sameLocation(ctx.location, event.location)) return Effect.void
          return teacher.cancelInbox(id, event.data.inboxID, event.durable.seq)
        case "session.moved":
          lastModels.delete(id)
          return teacher.moved(id)
        case "session.deleted":
          lastModels.delete(id)
          return teacher.deleted(id).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(workers, { startImmediately: true }),
            Effect.asVoid,
          )
        case "session.revert.committed":
          lastModels.delete(id)
          return Effect.void
      }
    }),
  )
}

const startWorkers = Effect.fnUntraced(function* (ctx: Plugin.Context, teacher: Teacher, locations: Map<string, Scope.Closeable>) {
  // Revoke analysis without waiting for unrelated deletion cleanup to drain.
  const workers = yield* Scope.fork(yield* Effect.scope, "parallel")
  // A new activation may arrive before the previous location's finalizers.
  const key = JSON.stringify([ctx.location.directory, ctx.location.workspaceID])
  const previous = locations.get(key)
  locations.set(key, workers)
  yield* Scope.addFinalizer(workers, Effect.sync(() => {
    if (locations.get(key) === workers) locations.delete(key)
  }))
  yield* Scope.addFinalizer(workers, teacher.stop())
  if (previous) yield* Scope.close(previous, Exit.void)

  const observe = (stream: Effect.Effect<void, unknown>) => stream.pipe(
    Effect.andThen(teacher.observationLost),
    Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.void : teacher.observationLost),
  )
  yield* observe(observeSessions(ctx, teacher, workers)).pipe(Effect.forkIn(workers, { startImmediately: true }))
  yield* Effect.gen(function* () {
    while (true) {
      yield* teacher.maintain.pipe(Effect.catchCause(() => Effect.void))
      yield* Effect.sleep("1 minute")
    }
  }).pipe(Effect.forkIn(workers))

  // An in-flight coding request can keep a detached location alive. Shutdown
  // must be independent of both that request and the session event queue.
  const shutdown = ctx.event.subscribe({ types: ["location.shutdown"] }).pipe(
    Stream.filter(event => sameLocation(ctx.location, event.location)),
    Stream.take(1),
    Stream.runForEach(() => Scope.close(workers, Exit.void)),
  )
  yield* observe(shutdown).pipe(Effect.forkScoped({ startImmediately: true }))
})

export default Plugin.define({
  id: PLUGIN_ID,
  effect: ctx => Effect.gen(function* () {
    const host = makeHost(ctx)
    yield* host.instructions().pipe(Effect.catch(error => Effect.logWarning(error.message)))
    const { sessions, queues, workers } = serverState(ctx.app)
    const store = createStore(ctx.storage, queues)
    const configuration = yield* configure(store, ctx.options)
    const teacher = yield* createTeacher({
      ...host,
      changed: sessionID => rpc.events.emit("changed", { sessionID }),
      corrected: (sessionID, commentID, sessionTitle) => rpc.events.emit("corrected", { sessionID, commentID, sessionTitle }),
    }, store, configuration, { history: new History(sessions) })
    const rpc: RpcRegistration<Contract> = yield* ctx.rpc.register(Rpc.define(EnglishTeacher), handlers(teacher))
    yield* startWorkers(ctx, teacher, workers)
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
    ? Effect.interrupt
    : Effect.die(new Error("English teacher could not register its server interface.")))),
})
