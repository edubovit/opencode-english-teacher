import { Clock, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { isEligible, sameLocation, type Admission, type SessionSnapshot } from "./admission.ts"
import type { Options } from "./config.ts"
import { PROTOCOL_VERSION, type Status } from "./contracts.ts"
import { History } from "./history.ts"
import type { TeacherHost } from "./host.ts"
import { createJobs, type JobLimits } from "./jobs.ts"
import type { Store } from "./storage.ts"

export class Unavailable extends Error {
  constructor(message = "English teacher is unavailable for this session.") { super(message) }
}

interface Control {
  sessionID: string
  committing: boolean
  fiber?: Fiber.Fiber<Status, unknown>
}

interface Runtime extends JobLimits {
  history?: History
}

export const createTeacher = Effect.fnUntraced(function* (
  host: TeacherHost,
  store: Store,
  configuration: Options | { error: string },
  runtime: Runtime = {},
) {
  const options = "error" in configuration ? null : configuration
  const configError = "error" in configuration ? configuration.error : null
  const scope = yield* Scope.make("parallel")
  const clock = yield* Clock.Clock
  const history = runtime.history ?? new History()
  const now = () => clock.currentTimeMillisUnsafe()
  const controls = new Set<Control>()
  const owners = new Map<string, symbol>()
  let active = true
  let observationError: string | null = null

  // Invalidation carries no data: while delivery is blocked, one follow-up
  // suffices for all intervening changes in the same session.
  const notices = new Map<string, { dirty: boolean }>()
  const changed = Effect.fnUntraced(function* (id: string) {
    if (!active) return
    const pending = notices.get(id)
    if (pending) {
      pending.dirty = true
      return
    }
    const notice = { dirty: false }
    notices.set(id, notice)
    yield* Effect.gen(function* () {
      do {
        notice.dirty = false
        yield* host.changed(id).pipe(Effect.timeout(15_000), Effect.catchCause(() => Effect.void))
      } while (active && notice.dirty)
    }).pipe(
      Effect.ensuring(Effect.sync(() => notices.delete(id))),
      Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
    )
  }, Effect.uninterruptible)

  const jobs = createJobs({ ...runtime, host, store, history, scope, now, changed })
  const interrupt = (fibers: Fiber.Fiber<unknown, unknown>[]) =>
    fibers.length ? Fiber.interruptAll(fibers).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid) : Effect.void

  function revoke(id?: string) {
    if (id !== undefined) owners.delete(id)
    const fibers = jobs.cancel(id)
    for (const control of controls) {
      if (id !== undefined && control.sessionID !== id) continue
      if (!control.committing && control.fiber) fibers.push(control.fiber)
    }
    return interrupt(fibers)
  }

  const forget = Effect.fnUntraced(function* (id: string) {
    const hadComments = history.count(id) > 0
    history.clear(id)
    jobs.forget(id)
    if (hadComments) yield* changed(id)
    yield* store.purge(id)
  })

  // Capture before entering the FIFO. Moving away and back invalidates earlier
  // work, even if a later location lookup would return the same directory.
  function claim(id: string) {
    const token = owners.get(id) ?? Symbol()
    owners.set(id, token)
    const current = () => active && owners.get(id) === token
    const owner = Effect.gen(function* () {
      if (!current()) return yield* Effect.fail(new Unavailable())
      const session = yield* host.session(id)
      if (!current()) return yield* Effect.fail(new Unavailable())
      if (!session) {
        // The discovering job may itself be one of the interrupted fibers.
        yield* Effect.uninterruptible(revoke(id).pipe(Effect.andThen(() => forget(id))))
        return yield* Effect.fail(new Unavailable("The source session was deleted."))
      }
      if (!sameLocation(host, session)) {
        yield* revoke(id)
        return yield* Effect.fail(new Unavailable("The session moved. Reopen English teacher at its current location."))
      }
      return session
    })
    return { current, owner }
  }

  function status(session: SessionSnapshot, override?: boolean): Status {
    const eligible = isEligible(session)
    return {
      protocol: PROTOCOL_VERSION,
      sessionID: session.id,
      enabled: eligible && options !== null && !observationError && (override ?? options.enabledByDefault),
      eligible,
      overridden: override !== undefined,
      pending: jobs.pending(session.id),
      count: history.count(session.id),
      error: configError ?? observationError ?? jobs.error(session.id),
    }
  }

  const readStatus = (session: SessionSnapshot) =>
    store.state(session.id).pipe(Effect.map(state => status(session, state.enabled)))

  function readSession<A>(id: string, read: (session: SessionSnapshot) => Effect.Effect<A, unknown>) {
    return Effect.suspend(() => {
      const { owner } = claim(id)
      return store.serialized(id, owner.pipe(Effect.flatMap(read), Effect.tap(() => owner)))
    })
  }

  const writeSetting = (control: Control, enabled: boolean, access: ReturnType<typeof claim>) =>
    Effect.uninterruptibleMask(restore => Effect.gen(function* () {
      const { sessionID } = control
      const valid = () => access.current() && !observationError
      const session = yield* restore(access.owner)
      if (!isEligible(session)) {
        return yield* Effect.fail(new Unavailable("English analysis is unavailable in child or memory maintenance sessions."))
      }
      if (!options || observationError) return yield* Effect.fail(new Unavailable(configError ?? observationError ?? undefined))

      const prepared = yield* store.prepareEnabled(sessionID, enabled, valid)
      if (!prepared) return yield* Effect.fail(new Unavailable())
      return yield* Effect.gen(function* () {
        const current = yield* restore(access.owner)
        if (!valid() || !isEligible(current)) return yield* Effect.fail(new Unavailable())
        // Drain an authorized write on shutdown, but never acknowledge the old owner.
        control.committing = true
        yield* store.commit(prepared)
        yield* changed(sessionID)
        const owner = yield* restore(access.owner)
        if (!valid()) return yield* Effect.fail(new Unavailable())
        return status(owner, enabled)
      }).pipe(Effect.ensuring(Effect.suspend(() => control.committing
        ? Effect.void
        : store.rollback(sessionID).pipe(Effect.orDie))))
    }))

  const setEnabled = (sessionID: string, enabled: boolean) =>
    Effect.uninterruptibleMask(restore => Effect.gen(function* () {
      if (!active) return yield* Effect.fail(new Unavailable())
      const control: Control = { sessionID, committing: false }
      const reservation = store.reserveSession(sessionID)
      controls.add(control)
      const interrupted = enabled ? [] : jobs.cancel(sessionID)
      const work = reservation.run(writeSetting(control, enabled, claim(sessionID)))
      // The FIFO ticket already fixes order. Register the fiber with its scope
      // before a storage callback can cause reentrant shutdown.
      const fiber = yield* work.pipe(Effect.forkIn(scope, { uninterruptible: false }))
      control.fiber = fiber
      // A closing scope may return an interrupted fiber without starting work.
      fiber.addObserver(() => {
        controls.delete(control)
        reservation.release()
      })
      yield* interrupt(interrupted)
      return yield* restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
    }))

  const deleted = Effect.fnUntraced(function* (id: string) {
    if (!active) return
    yield* revoke(id)
    yield* store.serialized(id, Effect.suspend(() => active ? forget(id) : Effect.void))
  })

  const moved = Effect.fnUntraced(function* (id: string) {
    if (!active) return
    yield* revoke(id)
    yield* changed(id)
  })

  let maintenanceCursor: string | undefined
  let historyOwners: IterableIterator<string> | undefined
  const maintain = Effect.gen(function* () {
    if (!active) return
    const page = yield* store.owners(maintenanceCursor).pipe(
      Effect.catch(() => Effect.succeed({ ids: [] as string[], next: maintenanceCursor })),
    )
    const ids = new Set(page.ids)
    historyOwners ??= history.sessionIDs()
    for (let i = 0; i < 25; i++) {
      const next = historyOwners.next()
      if (next.done) {
        historyOwners = undefined
        break
      }
      ids.add(next.value)
    }
    for (const id of ids) {
      yield* store.serialized(id, Effect.gen(function* () {
        if (!active) return
        const { current } = claim(id)
        if ((yield* host.session(id)) || !current()) return
        yield* revoke(id)
        yield* forget(id)
      })).pipe(Effect.catchCause(() => Effect.void))
    }
    maintenanceCursor = page.next
  })

  const observationLost = Effect.gen(function* () {
    if (!active || observationError) return
    observationError = "English analysis stopped receiving messages. Reload the plugin."
    const affected = jobs.sessionIDs()
    yield* revoke()
    for (const id of affected) yield* changed(id)
  })

  const stopped = yield* Deferred.make<void>()
  const stop = Effect.fnUntraced(function* () {
    if (!active) return yield* Deferred.await(stopped)
    active = false
    yield* revoke()
    yield* Scope.close(scope, Exit.void).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)))
  }, Effect.uninterruptible)
  yield* Effect.addFinalizer(stop)

  return {
    admit: (admission: Admission) => Effect.suspend(() => {
      if (!active || !options || observationError || !sameLocation(host, admission)) return Effect.void
      return jobs.admit(admission, options, claim(admission.sessionID).owner)
    }),
    cancelInbox: (sessionID: string, inboxID: string, order: number) => Effect.suspend(() =>
      active ? interrupt(jobs.cancel(sessionID, { inboxID, order })) : Effect.void),
    deleted,
    moved,
    stop,
    maintain,
    observationLost,
    status: (id: string) => readSession(id, readStatus),
    view: (id: string, commentID?: string, direction?: "older" | "newer") => readSession(id, session => Effect.gen(function* () {
      const status = yield* readStatus(session)
      if (direction && commentID && !history.has(id, commentID))
        return yield* Effect.fail(new Unavailable("This comment has expired. Refresh the view."))
      return { ...history.view(id, commentID, direction), status }
    })),
    list: (id: string, cursor?: string, limit?: number) => readSession(id, () => {
      const page = history.list(id, cursor, limit)
      return page ? Effect.succeed(page) : Effect.fail(new Unavailable("This history page has expired. Refresh the list."))
    }),
    setEnabled,
  }
})

export type Teacher = Effect.Success<ReturnType<typeof createTeacher>>
