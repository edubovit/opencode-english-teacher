import { Cause, Effect, type Exit, Fiber, type Scope, Semaphore } from "effect"
import { isEligible, MAX_INPUT, type Admission, type SessionSnapshot } from "./admission.ts"
import { AnalysisError, makePrompt, parseCorrections, previewText } from "./analysis.ts"
import { ConfigError, selectModel, type Options } from "./config.ts"
import type { ModelRef } from "./contracts.ts"
import { prepareText } from "./filter.ts"
import type { History } from "./history.ts"
import type { TeacherHost } from "./host.ts"
import { PromptFileError } from "./prompt-file.ts"
import { StoreError, type Store } from "./storage.ts"

export const CONCURRENCY = 2
export const MAX_QUEUED = 100
export const DEADLINE_MS = 120_000
const timedOut = "English analysis timed out. Future messages will still be checked."

export interface JobLimits {
  concurrency?: number
  queued?: number
}

interface JobContext extends JobLimits {
  host: TeacherHost
  store: Store
  history: History
  scope: Scope.Scope
  now: () => number
  changed: (id: string) => Effect.Effect<void>
}

interface Work {
  admission: Admission
  valid: boolean
  fiber?: Fiber.Fiber<void>
}

interface Job extends Work {
  options: Options
  owner: Effect.Effect<SessionSnapshot, unknown>
  decision: ReturnType<Store["reserveSession"]>
  deadline: number
  phase: "reserved" | "checking" | "pending" | "settled"
}

function failureMessage(error: unknown) {
  if (Cause.isTimeoutError(error)) return timedOut
  if (error instanceof StoreError || error instanceof AnalysisError ||
      error instanceof ConfigError || error instanceof PromptFileError) return error.message
  return "English analysis failed. Check the model, credentials, and provider status."
}

export function createJobs(context: JobContext) {
  const { host, store, history, scope, now, changed } = context
  const { concurrency = CONCURRENCY, queued = MAX_QUEUED } = context
  const permits = Semaphore.makeUnsafe(concurrency)
  const jobs = new Set<Job>()
  const reporting = new Map<string, Work>()
  const lastAdmission = new Map<string, number>()
  const outcomes = new Map<string, { order: number; message: string | null }>()

  function record({ sessionID, order }: Admission, message: string | null) {
    // Keep the order even for successful results: older failures may arrive later.
    if ((outcomes.get(sessionID)?.order ?? -1) <= order) outcomes.set(sessionID, { order, message })
  }

  function cancel(sessionID?: string, item?: Pick<Admission, "inboxID" | "order">) {
    const fibers: Fiber.Fiber<unknown, unknown>[] = []
    for (const job of [...jobs, ...reporting.values()]) {
      if (!job.valid || (sessionID !== undefined && job.admission.sessionID !== sessionID)) continue
      // The same inbox ID can be enqueued again after cancellation.
      if (item && (job.admission.inboxID !== item.inboxID || job.admission.order >= item.order)) continue
      job.valid = false
      if (job.fiber) fibers.push(job.fiber)
    }
    return fibers
  }

  const live = (job: Job) => job.valid && now() < job.deadline

  const enabled = Effect.fnUntraced(function* (job: Job) {
    if (!live(job)) return false
    const state = yield* store.state(job.admission.sessionID)
    return live(job) && (state.enabled ?? job.options.enabledByDefault)
  })

  // The initial reservation fixes the opt-in decision and model before any
  // wait for a generation slot. Neither can be inferred from a later message.
  const prepare = Effect.fnUntraced(function* (job: Job) {
    job.phase = "checking"
    const snapshot = yield* job.owner
    const eligible = isEligible(snapshot) && (yield* enabled(job))
    const text = eligible ? prepareText(job.admission.text) : ""
    if (!text) {
      if (live(job)) job.phase = "settled"
      return
    }
    job.phase = "pending"
    yield* changed(job.admission.sessionID)
    const source = job.options.model ? undefined : yield* host.sourceModel(snapshot, job.admission.previousModel)
    return { text, model: selectModel(job.options, source) }
  })

  const dispatch = Effect.fnUntraced(function* (job: Job, text: string, model: ModelRef, instructions: string) {
    if (!(yield* enabled(job))) return
    const owner = yield* job.owner
    if (!live(job) || !isEligible(owner)) return
    yield* host.checkModel(model)
    if (!live(job)) return
    // Start the request under the opt-out lock, but release it before waiting.
    return yield* host.generate(makePrompt(text, instructions), model).pipe(Effect.forkChild({ startImmediately: true }))
  })

  const analyze = Effect.fnUntraced(function* (job: Job, text: string, model: ModelRef) {
    if (!live(job)) return
    const { admission } = job
    const instructions = yield* host.instructions()
    const request = yield* store.serialized(admission.sessionID, dispatch(job, text, model, instructions))
    if (!request) return
    const output = yield* Fiber.join(request)
    if (!live(job)) return
    const corrections = parseCorrections(output, text)
    return yield* store.serialized(admission.sessionID, Effect.gen(function* () {
      if (!(yield* enabled(job))) return
      const owner = yield* job.owner
      if (!live(job) || !isEligible(owner)) return
      const inserted = corrections.length > 0 && history.add({
        id: admission.id,
        sessionID: admission.sessionID,
        preview: previewText(text),
        sourceTime: admission.sourceTime,
        completedAt: now(),
        model,
        corrections,
      }, admission.order)
      record(admission, null)
      job.phase = "settled"
      yield* changed(admission.sessionID)
      return inserted
    }))
  })

  const run = Effect.fnUntraced(function* (job: Job) {
    const decision = yield* job.decision.run(prepare(job))
    if (!decision || !live(job)) return
    const published = yield* permits.withPermit(analyze(job, decision.text, decision.model))
    if (!published || !live(job)) return

    // A slow or failed toast must not block other analyses or history reads.
    const { sessionID, id } = job.admission
    const owner = yield* store.serialized(sessionID, job.owner)
    if (live(job) && isEligible(owner)) {
      yield* host.corrected(sessionID, id, owner.title || "Untitled session").pipe(Effect.timeout(15_000))
    }
  })

  const finish = Effect.fnUntraced(function* (job: Job, exit: Exit.Exit<void, unknown>) {
    if (job.phase === "settled") return
    const failed = exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
    if (job.valid && now() >= job.deadline) record(job.admission, timedOut)
    else if (job.valid && failed) record(job.admission, failureMessage(Cause.squash(exit.cause)))
    else if (job.phase !== "pending") return
    job.phase = "settled"
    yield* changed(job.admission.sessionID)
  })

  function pending(sessionID?: string) {
    let count = 0
    for (const job of jobs) {
      if (!job.valid || job.phase === "settled") continue
      // Reservations occupy capacity, but a status read ahead of them in the
      // session FIFO must not count input that may be silently excluded.
      if (sessionID === undefined || (job.phase !== "reserved" && job.admission.sessionID === sessionID)) count++
    }
    return count
  }

  const admit = Effect.fnUntraced(function* (admission: Admission, options: Options, owner: Job["owner"]) {
    const { sessionID, id, order } = admission
    // The host serializes durable events per session and delivers them in order.
    // One sequence number also covers skipped and cancelled checks without
    // keeping every enqueue ID for the lifetime of a busy location.
    if (order <= (lastAdmission.get(sessionID) ?? -1)) return
    lastAdmission.set(sessionID, order)
    if (history.has(sessionID, id)) return

    const oversized = (admission.sourceLength ?? admission.text.length) > MAX_INPUT
    if (oversized || pending() >= concurrency + queued) {
      // One outstanding limit report per session. A held lookup must not
      // block observation of later messages in other sessions.
      if (reporting.has(sessionID)) return
      const report: Work = { admission, valid: true }
      reporting.set(sessionID, report)
      report.fiber = yield* store.serialized(sessionID, Effect.gen(function* () {
        if (!isEligible(yield* owner)) return
        if (!((yield* store.state(sessionID)).enabled ?? options.enabledByDefault)) return
        if (!report.valid) return
        record(admission, oversized
          ? `English analysis skipped: the message exceeds ${MAX_INPUT.toLocaleString("en-US")} characters.`
          : "English analysis queue is full. This message was not checked.")
        yield* changed(sessionID)
      })).pipe(
        Effect.timeout(DEADLINE_MS),
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(scope, { startImmediately: true, uninterruptible: false }),
      )
      report.fiber.addObserver(() => reporting.delete(sessionID))
      return
    }
    const job: Job = {
      admission, options, owner, decision: store.reserveSession(sessionID),
      deadline: now() + DEADLINE_MS, valid: true, phase: "reserved",
    }
    jobs.add(job)
    job.fiber = yield* run(job).pipe(
      Effect.timeout(DEADLINE_MS),
      Effect.onExit(exit => finish(job, exit)),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(scope, { uninterruptible: false }),
    )
    // Covers shutdown between reservation and fork, even for an unstarted fiber.
    job.fiber.addObserver(() => {
      job.decision.release()
      jobs.delete(job)
    })
  }, Effect.uninterruptible)

  return {
    admit,
    cancel,
    pending,
    sessionIDs: () => new Set(Array.from(jobs, job => job.admission.sessionID)),
    error: (id: string) => outcomes.get(id)?.message ?? null,
    forget(id: string) {
      lastAdmission.delete(id)
      outcomes.delete(id)
    },
  }
}
