import { Model, Provider, type Plugin } from "@opencode/plugin/effect"
import { Brand, Effect } from "effect"
import { z } from "zod"
import type { Location, SessionSnapshot } from "./admission.ts"
import { ModelUnavailable } from "./config.ts"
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
  if (!model) return yield* Effect.fail(new ModelUnavailable())
  // OpenCode treats "default" as no variant overlay, even for models without variants.
  if (ref.variant === undefined || ref.variant === "default") return
  if (!model.variants.some(variant => variant.id === ref.variant)) return yield* Effect.fail(new ModelUnavailable())
})

function supportsText(types: readonly string[]) {
  return types.length === 0 || types.some(type => type.startsWith("text"))
}

export const resolveSourceModel = Effect.fnUntraced(function* (session: SessionSnapshot, catalog: Catalog, previous?: ModelRef) {
  const available = yield* catalog.models()
  if (session.model) {
    if (!catalogEntry(available, session.model)) return yield* Effect.fail(new ModelUnavailable())
    return session.model
  }
  const agents = yield* catalog.agents()
  const agent = session.agent
    ? agents.find(agent => agent.id === session.agent)
    : agents.find(agent => !agent.hidden && agent.mode !== "subagent")
  if (agent?.model && catalogEntry(available, agent.model)) return agent.model
  if (previous && catalogEntry(available, previous)) return previous

  const selected = yield* catalog.defaultModel()
  const fallback = selected?.package ? selected : available.find(({ package: pkg, capabilities }) =>
    pkg && supportsText(capabilities.input) && supportsText(capabilities.output))
  if (!fallback) return yield* Effect.fail(new ModelUnavailable())
  return { providerID: fallback.providerID, id: fallback.id }
})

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
      .pipe(Effect.map(result => result.text)),
  }
}
