import { Cause, Clock, Deferred, Effect, Exit, Fiber, Scope, Semaphore } from "effect"
import { AnalysisError, makePrompt, parseCorrections, prepareText, previewText } from "./analysis.ts"
import { selectModel, type Options } from "./config.ts"
import { PROTOCOL_VERSION, type ModelRef, type Status } from "./contracts.ts"
import { History } from "./history.ts"
import { StoreError, type SessionState, type Store } from "./storage.ts"
import { PromptFileError } from "./prompt-file.ts"

export const CONCURRENCY = 2
export const MAX_QUEUED = 100
export const DEADLINE_MS = 120_000
export const MAX_INPUT = 64_000

export interface SessionSnapshot {
  id: string
  directory: string
  workspaceID?: string
  title?: string
  parentID?: string
  homeMemoryMaintenance?: boolean
  agent?: string
  model?: ModelRef
}

function isEligible(session: SessionSnapshot) {
  return !session.parentID && !session.homeMemoryMaintenance
}

export interface Admission {
  sessionID: string
  id: string
  order: number
  sourceTime: number
  text: string
  sourceLength?: number
  previousModel?: ModelRef
  directory: string
  workspaceID?: string
}

export interface TeacherHost {
  directory: string
  workspaceID?: string
  session: (id: string) => Effect.Effect<SessionSnapshot | null, unknown>
  sourceModel: (session: SessionSnapshot, previous?: ModelRef) => Effect.Effect<ModelRef, unknown>
  checkModel: (model: ModelRef) => Effect.Effect<void, unknown>
  instructions: () => Effect.Effect<string, unknown>
  generate: (prompt: string, model: ModelRef) => Effect.Effect<string, unknown>
  changed: (sessionID: string) => Effect.Effect<void, unknown>
  corrected: (sessionID: string, commentID: string, sessionTitle: string) => Effect.Effect<void, unknown>
}

export class Unavailable extends Error {
  constructor(message = "English teacher is unavailable for this session.") { super(message) }
}

export class ModelUnavailable extends Error {
  constructor() { super("The selected model or variant is unavailable. Check the session and plugin model settings.") }
}

interface Job {
  admission: Admission
  deadline: number
  valid: boolean
  epoch: number
  settled: boolean
  decision: ReturnType<Store["reserveSession"]>
  fiber?: Fiber.Fiber<void, never>
}

interface Control {
  sessionID: string
  epoch: number
  valid: boolean
  settled: boolean
  fiber?: Fiber.Fiber<Status, unknown>
}

interface Runtime {
  history?: History
  concurrency?: number
  queued?: number
  deadline?: number
  now?: () => number
}

export const createTeacher = Effect.fnUntraced(function* (
  host: TeacherHost,
  store: Store,
  options: Options | null,
  configError: string | null = null,
  runtime: Runtime = {},
) {
  const scope = yield* Scope.make("parallel")
  const clock = yield* Clock.Clock
  const history = runtime.history ?? new History()
  const { reserveSession, serialized } = store
  const concurrency = runtime.concurrency ?? CONCURRENCY
  const queued = runtime.queued ?? MAX_QUEUED
  const deadline = runtime.deadline ?? DEADLINE_MS
  const now = runtime.now ?? (() => clock.currentTimeMillisUnsafe())
  const permits = Semaphore.makeUnsafe(concurrency)
  const jobs = new Set<Job>()
  const controls = new Set<Control>()
  const epochs = new Map<string, number>()
  const seen = new Map<string, Set<string>>()
  const errors = new Map<string, { order: number; message: string | null }>()
  let active = true
  let observationError: string | null = null
  let maintenanceCursor: string | undefined
  let historyOwners: IterableIterator<string> | undefined

  const changed = Effect.fnUntraced(function* (id: string) {
    if (!active) return
    // A slow client must not hold a session reservation or a job's uninterruptible finalizer.
    yield* host.changed(id).pipe(
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
    )
  })
  const sameLocation = (location: { directory: string; workspaceID?: string }) =>
    location.directory === host.directory && location.workspaceID === host.workspaceID
  const epoch = (id: string) => epochs.get(id) ?? 0
  const authorized = (id: string, captured: number) => active && epoch(id) === captured
  const live = (job: Job) => authorized(job.admission.sessionID, job.epoch) && job.valid && now() < job.deadline
  const controlLive = (control: Control) => authorized(control.sessionID, control.epoch) && control.valid && !observationError
  const pending = (id: string) => [...jobs].filter((job) => job.valid && !job.settled && job.admission.sessionID === id).length
  const setError = (admission: Admission, message: string | null) => {
    if ((errors.get(admission.sessionID)?.order ?? -1) <= admission.order)
      errors.set(admission.sessionID, { order: admission.order, message })
  }
  const forget = Effect.fnUntraced(function* (id: string) {
    const hadComments = history.count(id) > 0
    history.clear(id)
    seen.delete(id)
    errors.delete(id)
    if (hadComments) yield* changed(id)
    yield* store.purge(id)
  })

  const revoke = (sessionID?: string, ownership = false) => {
    if (ownership && sessionID !== undefined) epochs.set(sessionID, epoch(sessionID) + 1)
    const fibers: Fiber.Fiber<unknown, unknown>[] = []
    for (const job of jobs) {
      if (sessionID !== undefined && job.admission.sessionID !== sessionID) continue
      job.valid = false
      if (job.fiber) fibers.push(job.fiber)
    }
    if (ownership) for (const control of controls) {
      if (sessionID !== undefined && control.sessionID !== sessionID) continue
      if (control.settled) continue
      control.valid = false
      if (control.fiber) fibers.push(control.fiber)
    }
    return fibers
  }

  const interrupt = (fibers: Fiber.Fiber<unknown, unknown>[]) =>
    fibers.length ? Fiber.interruptAll(fibers).pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid) : Effect.void

  const owned = Effect.fnUntraced(function* (id: string, captured: number) {
    if (!authorized(id, captured)) return yield* Effect.fail(new Unavailable())
    const session = yield* host.session(id)
    if (!authorized(id, captured)) return yield* Effect.fail(new Unavailable())
    if (!session) {
      yield* Effect.uninterruptible(interrupt(revoke(id, true)).pipe(Effect.andThen(() => forget(id))))
      return yield* Effect.fail(new Unavailable("The source session was deleted."))
    }
    if (!sameLocation(session)) {
      yield* interrupt(revoke(id, true))
      return yield* Effect.fail(new Unavailable("The session moved. Reopen English teacher at its current location."))
    }
    return session
  })

  const statusInside = Effect.fnUntraced(function* (session: SessionSnapshot): Effect.fn.Return<Status, StoreError> {
    const state = yield* store.state(session.id)
    const eligible = isEligible(session)
    return {
      protocol: PROTOCOL_VERSION,
      sessionID: session.id,
      enabled: eligible && options !== null && observationError === null && (state.enabled ?? options.enabledByDefault),
      eligible,
      overridden: state.enabled !== undefined,
      pending: pending(session.id),
      count: history.count(session.id),
      error: configError ?? observationError ?? errors.get(session.id)?.message ?? null,
    }
  })

  const withSession = <A>(id: string, action: (session: SessionSnapshot, captured: number) => Effect.Effect<A, unknown>) =>
    Effect.suspend(() => {
      const captured = epoch(id)
      return serialized(id, owned(id, captured).pipe(Effect.flatMap((session) => action(session, captured))))
    })

  const readSession = <A>(id: string, read: (session: SessionSnapshot) => Effect.Effect<A, unknown>) =>
    withSession(id, (session, captured) => read(session).pipe(Effect.tap(() => owned(id, captured))))

  const failJob = Effect.fnUntraced(function* (job: Job, error: unknown) {
    if (!active || !job.valid) return
    if (job.settled && Cause.isTimeoutError(error)) return
    const message = Cause.isTimeoutError(error) || now() >= job.deadline
      ? "English analysis timed out. Future messages will still be checked."
      : error instanceof StoreError || error instanceof AnalysisError || error instanceof ModelUnavailable || error instanceof PromptFileError
        ? error.message
        : "English analysis failed. Check model availability, credentials, and provider status."
    if (!(error instanceof Unavailable)) setError(job.admission, message)
    yield* changed(job.admission.sessionID)
  })

  const rejectAdmission = Effect.fnUntraced(function* (admission: Admission, message: string) {
    yield* withSession(admission.sessionID, (session) => Effect.gen(function* () {
      const status = yield* statusInside(session)
      if (!status.enabled) return
      setError(admission, message)
      yield* changed(admission.sessionID)
    })).pipe(Effect.catchCause(() => Effect.void))
  })

  const revalidate = Effect.fnUntraced(function* (job: Job, session: SessionSnapshot, model?: ModelRef) {
    if (!options || !live(job) || !isEligible(session)) return false
    const state = yield* store.state(job.admission.sessionID)
    if (!live(job) || !(state.enabled ?? options.enabledByDefault)) return false
    if (model) yield* host.checkModel(model)
    const owner = yield* owned(job.admission.sessionID, job.epoch)
    return live(job) && isEligible(owner)
  })

  const run = Effect.fnUntraced(function* (job: Job) {
    const { admission } = job
    const decision = yield* job.decision.run(Effect.gen(function* () {
      const snapshot = yield* owned(admission.sessionID, job.epoch)
      if (!live(job) || !isEligible(snapshot)) return null
      const state = yield* store.state(admission.sessionID)
      if (!live(job) || !options || !(state.enabled ?? options.enabledByDefault)) return null
      const text = prepareText(admission.text)
      if (!text) return null
      const source = options.model ? undefined : yield* host.sourceModel(snapshot, admission.previousModel)
      if (!live(job)) return null
      return { text, model: selectModel(options, source) }
    }))
    if (!decision || !live(job) || !options) return
    const { text, model } = decision
    const published = yield* permits.withPermit(Effect.gen(function* () {
      if (!live(job)) return
      const instructions = yield* host.instructions()
      if (!live(job)) return
      const request = yield* withSession(admission.sessionID, (session) => Effect.gen(function* () {
        if (!(yield* revalidate(job, session, model))) return
        // Start under the same reservation as the opt-out check, then release it for the provider wait.
        return yield* host.generate(makePrompt(text, instructions), model).pipe(Effect.forkChild({ startImmediately: true }))
      }))
      if (!request) return
      const output = yield* Fiber.join(request)
      if (!live(job)) return
      const corrections = parseCorrections(output, text)
      return yield* withSession(admission.sessionID, (session) => Effect.gen(function* () {
        if (!(yield* revalidate(job, session))) return
        job.settled = true
        setError(admission, null)
        if (!corrections.length) return
        return history.add({
          id: admission.id,
          sessionID: admission.sessionID,
          preview: previewText(text),
          sourceTime: admission.sourceTime,
          completedAt: now(),
          model,
          corrections,
        }, admission.order)
      }))
    }))
    if (published && live(job)) {
      yield* withSession(admission.sessionID, Effect.succeed).pipe(
        Effect.flatMap(owner => live(job) && isEligible(owner)
          ? host.corrected(admission.sessionID, admission.id, owner.title || "Untitled session")
          : Effect.void),
        Effect.catchCause(() => Effect.void),
      )
    }
  })

  const admit = Effect.fnUntraced(function* (admission: Admission) {
    if (!active || !options || observationError || !sameLocation(admission)) return
    let admissions = seen.get(admission.sessionID)
    if (!admissions) {
      admissions = new Set()
      seen.set(admission.sessionID, admissions)
    }
    if (admissions.has(admission.id) || history.has(admission.sessionID, admission.id)) return
    admissions.add(admission.id)
    if ((admission.sourceLength ?? admission.text.length) > MAX_INPUT) {
      yield* rejectAdmission(admission, `English analysis skipped: the message exceeds ${MAX_INPUT.toLocaleString("en-US")} characters.`)
      return
    }
    if (jobs.size >= concurrency + queued) {
      yield* rejectAdmission(admission, "English analysis queue is full. This message was not checked.")
      return
    }
    const job: Job = {
      admission, deadline: now() + deadline, valid: true, epoch: epoch(admission.sessionID), settled: false,
      decision: reserveSession(admission.sessionID),
    }
    jobs.add(job)
    job.fiber = yield* run(job).pipe(
      Effect.timeout(deadline),
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : failJob(job, Cause.squash(cause))),
      Effect.ensuring(Effect.gen(function* () {
        if (active && job.valid && !job.settled && now() >= job.deadline)
          setError(admission, "English analysis timed out. Future messages will still be checked.")
        job.valid = false
        job.decision.release()
        jobs.delete(job)
        if (active) yield* changed(admission.sessionID)
      })),
      Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
    )
    yield* changed(admission.sessionID)
  })

  const setEnabled = Effect.fnUntraced(function* (sessionID: string, enabled: boolean) {
    return yield* Effect.uninterruptibleMask((restoreCaller) => Effect.gen(function* () {
      if (!active) return yield* Effect.fail(new Unavailable())
      const control: Control = { sessionID, epoch: epoch(sessionID), valid: true, settled: false }
      const reservation = reserveSession(sessionID)
      controls.add(control)
      const interrupted = enabled ? [] : revoke(sessionID)
      const work = reservation.run(Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
        const session = yield* restore(owned(sessionID, control.epoch))
        if (!controlLive(control)) return yield* Effect.fail(new Unavailable())
        if (!isEligible(session)) return yield* Effect.fail(new Unavailable("English analysis is unavailable in child or memory maintenance sessions."))
        if (!options || observationError) return yield* Effect.fail(new Unavailable(configError ?? observationError ?? undefined))
        let prepared: SessionState | null = null
        return yield* Effect.gen(function* () {
          prepared = yield* store.prepareEnabled(sessionID, enabled, () => controlLive(control))
          if (!prepared || !controlLive(control)) return yield* Effect.fail(new Unavailable())
          const current = yield* restore(owned(sessionID, control.epoch))
          if (!controlLive(control) || !isEligible(current)) return yield* Effect.fail(new Unavailable())
          control.settled = true
          yield* store.commit(prepared)
          if (!controlLive(control)) return yield* Effect.fail(new Unavailable())
          yield* changed(sessionID)
          const status = yield* statusInside(current)
          yield* restore(owned(sessionID, control.epoch))
          if (!controlLive(control)) return yield* Effect.fail(new Unavailable())
          return status
        }).pipe(Effect.ensuring(Effect.suspend(() => prepared && !control.settled
          ? store.rollback(sessionID).pipe(Effect.orDie)
          : Effect.void)))
      }))).pipe(Effect.ensuring(Effect.sync(() => {
        controls.delete(control)
        reservation.release()
      })))
      control.fiber = yield* work.pipe(Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }))
      yield* interrupt(interrupted)
      return yield* restoreCaller(Fiber.join(control.fiber)).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(control.fiber!)),
        Effect.ensuring(Effect.sync(() => {
          controls.delete(control)
          reservation.release()
        })),
      )
    }))
  })

  const deleted = Effect.fnUntraced(function* (sessionID: string) {
    if (!active) return
    yield* interrupt(revoke(sessionID, true))
    yield* serialized(sessionID, Effect.suspend(() => active ? forget(sessionID) : Effect.void))
  })

  const moved = Effect.fnUntraced(function* (sessionID: string) {
    if (!active) return
    yield* interrupt(revoke(sessionID, true))
    yield* changed(sessionID)
  })

  const stopped = yield* Deferred.make<void>()
  const stop = Effect.fnUntraced(function* () {
    if (!active) return yield* Deferred.await(stopped)
    active = false
    revoke(undefined, true)
    yield* Scope.close(scope, Exit.void).pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)))
  }, Effect.uninterruptible)
  yield* Effect.addFinalizer(stop)

  return {
    admit,
    deleted,
    moved,
    stop,
    maintain: Effect.gen(function* () {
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
        yield* serialized(id, Effect.gen(function* () {
          if (!active) return
          const captured = epoch(id)
          if ((yield* host.session(id)) || !authorized(id, captured)) return
          yield* interrupt(revoke(id, true))
          yield* forget(id)
        })).pipe(Effect.catchCause(() => Effect.void))
      }
      maintenanceCursor = page.next
    }),
    observationLost: Effect.gen(function* () {
      if (!active) return
      observationError = "English analysis is suspended because event observation stopped. Reload the plugin."
      const affected = [...new Set([...jobs].map((job) => job.admission.sessionID))]
      yield* interrupt(revoke(undefined, true))
      for (const id of affected) yield* changed(id)
    }),
    status: (id: string) => readSession(id, statusInside),
    view: (id: string, commentID?: string, direction?: "older" | "newer") => readSession(id, (session) => Effect.gen(function* () {
      const status = yield* statusInside(session)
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
