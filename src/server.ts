import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import { Brand, Cause, Effect, Exit, Scope, Stream } from "effect"
import { z } from "zod"
import { parseOptions, ConfigError, type Options } from "./config.ts"
import { PLUGIN_ID, type ModelRef } from "./contracts.ts"
import { History } from "./history.ts"
import { serverState } from "./server-state.ts"
import { EnglishTeacher } from "./rpc.ts"
import { createTeacher, MAX_INPUT, ModelUnavailable, Unavailable, type Admission, type SessionSnapshot, type TeacherHost } from "./service.ts"
import { createStore, StoreError } from "./storage.ts"
import { readTeacherPrompt, PromptFileError } from "./prompt-file.ts"

interface AgentSelection {
  id: string
  hidden?: boolean
  mode?: string
  model?: ModelRef
}

interface CatalogModel extends ModelRef {
  package?: string
  capabilities: { input: readonly string[]; output: readonly string[] }
  variants: readonly { id: string }[]
}

export interface Catalog {
  agents: () => Effect.Effect<readonly AgentSelection[], unknown>
  models: () => Effect.Effect<readonly CatalogModel[], unknown>
  defaultModel: () => Effect.Effect<CatalogModel | undefined, unknown>
}

function catalogEntry(models: readonly CatalogModel[], ref: ModelRef) {
  return models.find((model) => model.providerID === ref.providerID && model.id === ref.id)
}

const checkModel = Effect.fnUntraced(function* (ref: ModelRef, catalog: Catalog) {
  const model = catalogEntry(yield* catalog.models(), ref)
  if (!model) return yield* Effect.fail(new ModelUnavailable())
  // OpenCode treats "default" as no variant overlay, even if the catalog has no variants.
  if (ref.variant !== undefined && ref.variant !== "default" && !model.variants.some((v) => v.id === ref.variant))
    return yield* Effect.fail(new ModelUnavailable())
})

export const resolveSourceModel = Effect.fnUntraced(function* (session: SessionSnapshot, catalog: Catalog, previous?: ModelRef) {
  const available = yield* catalog.models()
  if (session.model) {
    if (!catalogEntry(available, session.model)) return yield* Effect.fail(new ModelUnavailable())
    return { ...session.model }
  }
  const agents = yield* catalog.agents()
  const agent = session.agent
    ? agents.find((agent) => agent.id === session.agent)
    : agents.find((agent) => !agent.hidden && agent.mode !== "subagent")
  if (agent?.model && catalogEntry(available, agent.model)) return { ...agent.model }
  if (previous && catalogEntry(available, previous)) return { ...previous }
  const selected = yield* catalog.defaultModel()
  if (selected?.package) return { providerID: selected.providerID, id: selected.id }
  const fallback = available.find((model) => model.package && [model.capabilities.input, model.capabilities.output]
    .every((types) => types.length === 0 || types.some((type) => type.startsWith("text"))))
  if (!fallback) return yield* Effect.fail(new ModelUnavailable())
  return { providerID: fallback.providerID, id: fallback.id }
})

interface Mention { start: number; end: number; text: string }
interface TextPayload {
  text: string
  files?: readonly { mention?: Mention }[]
  agents?: readonly { mention?: Mention }[]
  skills?: readonly { mention?: Mention }[]
}

const MAX_ATTACHMENTS = 128

export function admittedText(payload: TextPayload): string {
  const { text } = payload
  const groups = [payload.files ?? [], payload.agents ?? [], payload.skills ?? []]
  if (text.length > MAX_INPUT || groups.reduce((count, group) => count + group.length, 0) > MAX_ATTACHMENTS) return ""
  const ranges: [number, number][] = []
  for (const group of groups) for (const { mention } of group) {
    if (!mention) continue
    const label = mention.text
    if (!label || label.length > text.length) return ""
    let at = mention.start
    if (!Number.isSafeInteger(at) || at < 0 || mention.end !== at + label.length || !text.startsWith(label, at)) {
      at = text.indexOf(label)
      if (at === -1 || text.indexOf(label, at + 1) !== -1) return ""
    }
    ranges.push([at, at + label.length])
  }
  let result = ""
  let end = 0
  for (const [start, stop] of ranges.sort(([a], [b]) => a - b)) {
    if (start >= end) result += text.slice(end, start) + "[omitted]"
    end = Math.max(end, stop)
  }
  return result + text.slice(end)
}

const MentionSchema = z.object({ mention: z.object({ start: z.number(), end: z.number(), text: z.string() }).optional() })
const AttachmentsSchema = z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= MAX_ATTACHMENTS)
  .pipe(z.array(MentionSchema)).optional()
const AutomationMarker = z.object({ id: z.string(), run: z.number() })
// Native templates without a reliable admission-level origin marker.
const generatedOpenings = [
  "Daily memory maintenance. Nobody is watching; don't ask questions.\n",
  "Daily maintenance of your personal workspace. Nobody is watching; don't ask questions.\n",
  "Create or update `AGENTS.md` for this repository.\n\nThe goal is a compact instruction file that helps future OpenCode sessions",
  "You are a code reviewer. Your job is to review code changes and provide actionable feedback.\n\n---\n\nInput:",
  "Manage this project's automations.\n\nRequest:",
]
const AdmissionEventSchema = z.object({
  type: z.literal("session.inbox.enqueued"),
  created: z.number().finite(),
  location: z.object({ directory: z.string(), workspaceID: z.string().optional() }),
  durable: z.object({ seq: z.number().int().nonnegative().safe() }),
  data: z.object({
    sessionID: z.string().min(1).max(200),
    inboxID: z.string().min(1).max(200),
    item: z.object({
      type: z.literal("user"),
      payload: z.object({
        text: z.string(),
        metadata: z.object({ automation: z.unknown().optional(), source: z.unknown().optional(), goalID: z.unknown().optional() }).optional(),
        files: AttachmentsSchema,
        agents: AttachmentsSchema,
        skills: AttachmentsSchema,
      }),
    }),
  }),
})

export function admissionFromEvent(raw: unknown, directory: string, workspaceID?: string): Admission | undefined {
  const parsed = AdmissionEventSchema.safeParse(raw)
  if (!parsed.success || parsed.data.location.directory !== directory || parsed.data.location.workspaceID !== workspaceID) return
  const event = parsed.data
  const payload = event.data.item.payload
  const metadata = payload.metadata
  if (metadata?.automation && AutomationMarker.safeParse(metadata.automation).success) return
  if (metadata?.source === "goal" && typeof metadata.goalID === "string") return
  const opening = payload.text.slice(0, 256).replaceAll("\r\n", "\n")
  if (generatedOpenings.some((prefix) => opening.startsWith(prefix))) return
  return {
    sessionID: event.data.sessionID,
    id: event.data.inboxID,
    order: event.durable.seq,
    sourceTime: event.created,
    directory,
    ...(workspaceID === undefined ? {} : { workspaceID }),
    text: admittedText(payload),
    sourceLength: payload.text.length,
  }
}

const sessionID = Brand.nominal<Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]>()
const missingSession = z.object({ _tag: z.literal("Session.NotFoundError") })

function hostModel(model: ModelRef): Model.Ref {
  return Model.Ref.make({
    providerID: Provider.ID.make(model.providerID),
    id: Model.ID.make(model.id),
    ...(model.variant === undefined ? {} : { variant: Model.VariantID.make(model.variant) }),
  })
}

export function makeHost(ctx: Plugin.Context): Omit<TeacherHost, "changed" | "corrected"> {
  const location = { directory: ctx.location.directory }
  const catalog: Catalog = {
    agents: () => ctx.agent.list({ location }).pipe(Effect.map((result) => result.data)),
    models: () => ctx.model.list({ location }).pipe(Effect.map((result) => result.data)),
    defaultModel: () => ctx.model.default({ location }).pipe(Effect.map((result) => result.data)),
  }
  return {
    directory: ctx.location.directory,
    ...(ctx.location.workspaceID === undefined ? {} : { workspaceID: ctx.location.workspaceID }),
    session: (id) => ctx.session.get({ sessionID: sessionID(id) }).pipe(
      Effect.map((session): SessionSnapshot | null => ({
        id: session.id,
        directory: session.location.directory,
        ...(session.location.workspaceID === undefined ? {} : { workspaceID: session.location.workspaceID }),
        ...(session.parentID ? { parentID: session.parentID } : {}),
        ...(session.metadata?.homeMemoryMaintenance === true ? { homeMemoryMaintenance: true } : {}),
        ...(session.title ? { title: session.title } : {}),
        ...(session.agent ? { agent: session.agent } : {}),
        ...(session.model ? { model: { ...session.model } } : {}),
      })),
      Effect.catch((error) => missingSession.safeParse(error).success ? Effect.succeed(null) : Effect.fail(error)),
    ),
    sourceModel: (session, previous) => resolveSourceModel(session, catalog, previous),
    checkModel: (ref) => checkModel(ref, catalog),
    instructions: () => Effect.tryPromise({ try: () => readTeacherPrompt(), catch: () => new PromptFileError() }),
    generate: (prompt, model) => ctx.experimental.generate.text({ prompt, model: hostModel(model) })
      .pipe(Effect.map((result) => result.text)),
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) => Effect.gen(function* () {
    yield* Effect.tryPromise({ try: () => readTeacherPrompt(), catch: () => new PromptFileError() })
      .pipe(Effect.catch((error) => Effect.logWarning(error.message)))
    let options: Options | null = null
    let configError: string | null = null
    try {
      options = parseOptions(ctx.options)
    } catch (error) {
      configError = error instanceof ConfigError ? error.message : "Invalid English teacher options."
    }
    const { sessions, queues } = serverState(ctx.app)
    const store = createStore(ctx.storage, queues)
    const migrated = yield* store.migrate().pipe(Effect.isSuccess)
    if (!migrated) {
      options = null
      configError = "Could not clean up old English teacher storage. Check plugin storage and reload to retry."
      yield* Effect.logWarning(configError)
    }
    let emitChanged: TeacherHost["changed"] = () => Effect.void
    let emitCorrected: TeacherHost["corrected"] = () => Effect.void
    const teacher = yield* createTeacher({
      ...makeHost(ctx),
      changed: (id) => emitChanged(id),
      corrected: (id, commentID, title) => emitCorrected(id, commentID, title),
    }, store, options, configError, { history: new History(sessions) })
    const rpc = yield* ctx.rpc.register(EnglishTeacher, {
      status: ({ sessionID }, call) => teacher.status(sessionID).pipe(Effect.catchCause((cause) =>
        Effect.fail(call.error("unavailable", unavailableMessage(cause), null)))),
      view: ({ sessionID, id, direction }, call) => teacher.view(sessionID, id, direction).pipe(Effect.catchCause((cause) =>
        Effect.fail(call.error("unavailable", unavailableMessage(cause), null)))),
      list: ({ sessionID, cursor, limit }, call) => teacher.list(sessionID, cursor, limit).pipe(Effect.catchCause((cause) =>
        Effect.fail(call.error("unavailable", unavailableMessage(cause), null)))),
      setEnabled: ({ sessionID, enabled }, call) => teacher.setEnabled(sessionID, enabled).pipe(Effect.catchCause((cause) =>
        Effect.fail(call.error("unavailable", unavailableMessage(cause), null)))),
    })
    emitChanged = (sessionID) => rpc.events.emit("changed", { sessionID })
    emitCorrected = (sessionID, commentID, sessionTitle) => rpc.events.emit("corrected", { sessionID, commentID, sessionTitle })
    const workers = yield* Scope.fork(yield* Effect.scope)
    // The runner prefers the last step over a drifting default. Observe only live model refs, never the transcript.
    const lastModels = new Map<string, ModelRef>()
    const local = (location?: { directory: string; workspaceID?: string }) =>
      location?.directory === ctx.location.directory && location.workspaceID === ctx.location.workspaceID
    yield* ctx.event.subscribe({ types: [
      "session.inbox.enqueued", "session.step.started", "session.deleted", "session.moved", "session.revert.committed",
    ] }).pipe(
      Stream.runForEach((event) => {
        const id = event.data.sessionID
        if (event.type === "session.step.started") {
          if (local(event.location)) lastModels.set(id, { ...event.data.model })
          return Effect.void
        }
        if (event.type === "session.inbox.enqueued") {
          const admission = admissionFromEvent(event, ctx.location.directory, ctx.location.workspaceID)
          return admission ? teacher.admit({ ...admission, previousModel: lastModels.get(id) }) : Effect.void
        }
        lastModels.delete(id)
        if (event.type === "session.moved") return teacher.moved(id)
        if (event.type === "session.deleted") return teacher.deleted(id).pipe(Effect.catchCause(() => Effect.void))
        return Effect.void
      }),
      Effect.andThen(teacher.observationLost),
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : teacher.observationLost),
      Effect.forkIn(workers, { startImmediately: true }),
    )
    yield* Effect.gen(function* () {
      while (true) {
        yield* teacher.maintain.pipe(Effect.catchCause(() => Effect.void))
        yield* Effect.sleep("1 minute")
      }
    }).pipe(Effect.forkIn(workers))
    yield* Scope.addFinalizer(workers, teacher.stop())
    // A borrowed location can outlive its routing and RPC. Do not queue shutdown behind a busy session.
    yield* ctx.event.subscribe({ types: ["location.shutdown"] }).pipe(
      Stream.filter((event) => local(event.location)),
      Stream.take(1),
      Stream.runForEach(() => Scope.close(workers, Exit.void)),
      Effect.andThen(teacher.observationLost),
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : teacher.observationLost),
      Effect.forkScoped({ startImmediately: true }),
    )
  }).pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.interrupt
    : Effect.die(new Error("English teacher could not register its server interface.")))),
})

function unavailableMessage(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  return error instanceof Unavailable || error instanceof StoreError
    ? error.message
    : "English teacher is unavailable. Check session location and plugin storage."
}
