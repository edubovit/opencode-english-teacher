import { Model, Provider, type Plugin } from "@opencode/plugin/effect"
import { Brand, Effect } from "effect"
import { z } from "zod"
import type { Location, SessionSnapshot } from "./admission.ts"
import { AnalysisError } from "./analysis.ts"
import { ConfigError, ModelUnavailable } from "./config.ts"
import type { ModelRef } from "./contracts.ts"
import { PromptFileError, readTeacherPrompt } from "./prompt-file.ts"

export interface TeacherHost extends Location {
  session: (id: string) => Effect.Effect<SessionSnapshot | null, unknown>
  sourceModel: (session: SessionSnapshot, previous?: ModelRef) => Effect.Effect<ModelRef, unknown>
  checkModel: (model: ModelRef) => Effect.Effect<void, unknown>
  instructions: () => Effect.Effect<string, PromptFileError>
  generate: (prompt: string, model: ModelRef) => Effect.Effect<string, unknown>
  changed: (sessionID: string) => Effect.Effect<void, unknown>
  corrected: (sessionID: string, commentID: string, sessionTitle: string) => Effect.Effect<void, unknown>
}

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
  return models.find(model => model.providerID === ref.providerID && model.id === ref.id)
}

const checkModel = Effect.fnUntraced(function* (ref: ModelRef, catalog: Catalog) {
  const model = catalogEntry(yield* catalog.models(), ref)
  if (!model || !supportsText(model)) return yield* Effect.fail(new ModelUnavailable())
  // OpenCode treats "default" as no variant overlay, even for models without variants.
  if (ref.variant === undefined || ref.variant === "default") return
  if (!model.variants.some(variant => variant.id === ref.variant)) return yield* Effect.fail(new ModelUnavailable())
})

function supportsText({ capabilities }: CatalogModel) {
  return [capabilities.input, capabilities.output].every(types => !types.length || types.some(type => type.startsWith("text")))
}

export const resolveSourceModel = Effect.fnUntraced(function* (session: SessionSnapshot, catalog: Catalog, previous?: ModelRef) {
  const available = yield* catalog.models()
  if (session.model) {
    if (!catalogEntry(available, session.model)) return yield* Effect.fail(new ModelUnavailable())
    return session.model
  }
  const agents = yield* catalog.agents()
  const agent = session.agent !== undefined
    ? agents.find(agent => agent.id === session.agent)
    : agents.find(agent => !agent.hidden && agent.mode !== "subagent")
  // The runner stops if it cannot resolve the agent. Falling through here
  // could send this session's prose to another project's recent provider.
  if (!agent) {
    return yield* Effect.fail(new ConfigError("The session agent is unavailable. Select an agent or configure a teacher model."))
  }
  if (agent.model && catalogEntry(available, agent.model)) return agent.model
  if (previous && catalogEntry(available, previous)) return previous

  const selected = yield* catalog.defaultModel()
  const fallback = selected?.package ? selected : available.find(model => model.package && supportsText(model))
  if (!fallback) return yield* Effect.fail(new ModelUnavailable())
  return { providerID: fallback.providerID, id: fallback.id }
})

const sessionID = Brand.nominal<Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]>()
const missingSession = z.object({ _tag: z.literal("Session.NotFoundError") })

// Never pass through provider text: it can include a URL, credentials or quoted input.
function generationError(error: unknown) {
  if (!error || typeof error !== "object" || !("_tag" in error)) return error
  if (error._tag === "Generate.ModelNotFoundError" || error._tag === "Generate.UnsupportedModelError") {
    return new ModelUnavailable()
  }
  if (error._tag === "Generate.InvalidRequestError") {
    if ("field" in error && error.field === "model.variant") return new ModelUnavailable()
    return new AnalysisError("OpenCode could not prepare the English analysis request. Check the model and provider settings.")
  }
  if (error._tag === "Generate.UnavailableError") {
    return new AnalysisError("English analysis is unavailable. Check the selected model and provider sign-in.")
  }
  if (error._tag !== "Generate.ProviderRequestError" || !("reason" in error)) return error
  switch (error.reason) {
    case "authentication": return new AnalysisError("English analysis could not authenticate. Check the provider connection.")
    case "rate_limit": return new AnalysisError("English analysis reached the provider's rate or usage limit.")
    case "overloaded": return new AnalysisError("The English analysis provider is temporarily overloaded.")
    case "content_filter": return new AnalysisError("The provider filtered this English analysis request.")
    case "invalid_request": return new AnalysisError("The provider rejected the English analysis request. Check the model settings and input size.")
    default: return error
  }
}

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
    agents: () => ctx.agent.list({ location }).pipe(Effect.map(result => result.data)),
    models: () => ctx.model.list({ location }).pipe(Effect.map(result => result.data)),
    defaultModel: () => ctx.model.default({ location }).pipe(Effect.map(result => result.data)),
  }
  return {
    directory: ctx.location.directory,
    workspaceID: ctx.location.workspaceID,
    session: id => ctx.session.get({ sessionID: sessionID(id) }).pipe(
      Effect.map((session): SessionSnapshot => ({
        id: session.id,
        directory: session.location.directory,
        workspaceID: session.location.workspaceID,
        parentID: session.parentID,
        homeMemoryMaintenance: session.metadata?.homeMemoryMaintenance === true,
        title: session.title,
        agent: session.agent,
        model: session.model && { ...session.model },
      })),
      Effect.catch(error => missingSession.safeParse(error).success ? Effect.succeed(null) : Effect.fail(error)),
    ),
    sourceModel: (session, previous) => resolveSourceModel(session, catalog, previous),
    checkModel: ref => checkModel(ref, catalog),
    instructions: () => Effect.tryPromise({ try: () => readTeacherPrompt(), catch: () => new PromptFileError() }),
    generate: (prompt, model) => ctx.experimental.generate.text({ prompt, model: hostModel(model) })
      .pipe(Effect.map(result => result.text), Effect.catch(error => Effect.fail(generationError(error)))),
  }
}
