import { z } from "zod"
import { RequestID, type ModelRef } from "./contracts.ts"
import { omitted } from "./filter.ts"

export const MAX_INPUT = 64_000
const MAX_ATTACHMENTS = 128

const LocationSchema = z.object({ directory: z.string(), workspaceID: z.string().optional() })
export type Location = z.infer<typeof LocationSchema>

export function sameLocation(owner: Location, source?: Location) {
  return source?.directory === owner.directory && source.workspaceID === owner.workspaceID
}

export interface SessionSnapshot extends Location {
  id: string
  title?: string
  parentID?: string
  homeMemoryMaintenance?: boolean
  agent?: string
  model?: ModelRef
}

export function isEligible(session: SessionSnapshot) {
  return !session.parentID && !session.homeMemoryMaintenance
}

export interface Admission extends Location {
  sessionID: string
  id: string
  order: number
  sourceTime: number
  text: string
  sourceLength?: number
  previousModel?: ModelRef
}

const Attachment = z.object({
  mention: z.object({ start: z.number(), end: z.number(), text: z.string() }).optional(),
})
const Attachments = z.custom<unknown[]>(value => Array.isArray(value) && value.length <= MAX_ATTACHMENTS)
  .pipe(z.array(Attachment)).optional()
const AutomationMarker = z.object({ id: z.string(), run: z.number() })
const UserText = z.object({
  text: z.string(),
  metadata: z.object({
    automation: z.unknown().optional(),
    source: z.unknown().optional(),
    goalID: z.unknown().optional(),
  }).optional(),
  files: Attachments,
  agents: Attachments,
  skills: Attachments,
})
const AdmissionEvent = z.object({
  type: z.literal("session.inbox.enqueued"),
  created: z.number().finite(),
  location: LocationSchema,
  durable: z.object({ seq: z.number().int().nonnegative() }),
  data: z.object({
    sessionID: RequestID,
    inboxID: RequestID,
    item: z.object({ type: z.literal("user"), payload: UserText }),
  }),
})

// Native templates without a reliable admission-level origin marker.
const generatedOpenings = [
  "Daily memory maintenance. Nobody is watching; don't ask questions.\n",
  "Daily maintenance of your personal workspace. Nobody is watching; don't ask questions.\n",
  "Create or update `AGENTS.md` for this repository.\n\nThe goal is a compact instruction file that helps future OpenCode sessions",
  "You are a code reviewer. Your job is to review code changes and provide actionable feedback.\n\n---\n\nInput:",
  "Manage this project's automations.\n\nRequest:",
]

function generated({ text, metadata }: z.infer<typeof UserText>) {
  if (metadata?.automation && AutomationMarker.safeParse(metadata.automation).success) return true
  if (metadata?.source === "goal" && typeof metadata.goalID === "string") return true
  const opening = text.slice(0, 256).replaceAll("\r\n", "\n")
  return generatedOpenings.some(prefix => opening.startsWith(prefix))
}

type Mention = NonNullable<z.infer<typeof Attachment>["mention"]>

function mentionOffset(text: string, { text: label, start, end }: Mention) {
  if (!label || label.length > text.length) return -1
  if (Number.isSafeInteger(start) && start >= 0 && end === start + label.length && text.startsWith(label, start)) {
    return start
  }
  // Editor offsets can differ from JS indices after wide characters.
  const at = text.indexOf(label)
  return at !== -1 && text.indexOf(label, at + 1) === -1 ? at : -1
}

export function admittedText({ text, files = [], agents = [], skills = [] }: z.infer<typeof UserText>): string {
  const count = files.length + agents.length + skills.length
  if (text.length > MAX_INPUT || count > MAX_ATTACHMENTS) return ""
  if (!count) return text

  const ranges: [number, number][] = []
  for (const { mention } of [...files, ...agents, ...skills]) {
    if (!mention) continue
    const at = mentionOffset(text, mention)
    if (at === -1) return ""
    ranges.push([at, at + mention.text.length])
  }

  let result = ""
  let end = 0
  for (const [start, stop] of ranges.sort(([a], [b]) => a - b)) {
    if (start >= end) result += text.slice(end, start) + omitted
    end = Math.max(end, stop)
  }
  return result + text.slice(end)
}

export function admissionFromEvent(raw: unknown, owner: Location): Admission | undefined {
  const parsed = AdmissionEvent.safeParse(raw)
  if (!parsed.success || !sameLocation(owner, parsed.data.location)) return
  const { location, data, durable, created } = parsed.data
  const { payload } = data.item
  if (generated(payload)) return
  return {
    ...location,
    sessionID: data.sessionID,
    id: data.inboxID,
    order: durable.seq,
    sourceTime: created,
    text: admittedText(payload),
    sourceLength: payload.text.length,
  }
}
