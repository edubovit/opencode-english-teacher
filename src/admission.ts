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
  // The enqueue event is unique. Cancellation frees its inbox ID for reuse.
  id: string
  inboxID: string
  order: number
  sourceTime: number
  text: string
  sourceLength?: number
  previousModel?: ModelRef
}

const ContextText = z.string().max(MAX_INPUT)
const Mention = z.object({ start: z.number(), end: z.number(), text: ContextText })
const List = z.custom<unknown[]>(value => Array.isArray(value) && value.length <= MAX_ATTACHMENTS)
const Attachments = List.pipe(z.array(z.object({ mention: Mention.optional() }))).optional()
const DesktopComment = z.object({
  type: z.string().optional(),
  text: ContextText.optional(),
  source: z.object({ subject: ContextText.optional() }).optional(),
  comment: ContextText.optional(),
  path: ContextText.optional(),
  subject: ContextText.optional(),
})
const PathAttachment = z.object({
  name: z.string().optional(),
  mime: z.string().optional(),
  path: ContextText.min(1),
  mentions: List.pipe(z.array(Mention)).optional(),
})
const AutomationMarker = z.object({ id: z.string(), run: z.number() })
const SessionOrigin = z.object({ sessionID: z.string() })
const UserText = z.object({
  text: z.string(),
  metadata: z.object({
    automation: z.unknown().optional(),
    source: z.unknown().optional(),
    goalID: z.unknown().optional(),
    sessionOrigin: z.unknown().optional(),
    displayText: z.unknown().optional(),
    comments: List.pipe(z.array(DesktopComment)).optional(),
    attachments: List.pipe(z.array(PathAttachment)).optional(),
  }).optional(),
  files: Attachments,
  agents: Attachments,
  skills: Attachments,
})
const AdmissionEvent = z.object({
  id: RequestID,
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
  if (metadata?.sessionOrigin && SessionOrigin.safeParse(metadata.sessionOrigin).success) return true
  if (metadata?.automation && AutomationMarker.safeParse(metadata.automation).success) return true
  if (metadata?.source === "goal" && typeof metadata.goalID === "string") return true
  const opening = text.slice(0, 256).replaceAll("\r\n", "\n")
  return generatedOpenings.some(prefix => opening.startsWith(prefix))
}

// Desktop sends session pills as inline IDs, not structured mentions. Only the
// titles can differ in displayText; verify the surrounding words in order.
const sessionMention = /(?<![\w/:@-])@session:ses_[A-Za-z0-9]+(?![\w/-])/gu

function matchesDisplay(body: string, display: string) {
  if (body === display) return true
  const [prefix, ...gaps] = body.split(sessionMention)
  const suffix = gaps.pop()
  if (suffix === undefined || !display.startsWith(prefix + "@")) return false
  let at = prefix.length + 1
  for (const gap of gaps) {
    const next = display.indexOf(gap + "@", at + 1)
    if (next === -1) return false
    at = next + gap.length + 1
  }
  return display.length > at + suffix.length && display.endsWith(suffix)
}

// Desktop's model_text puts quotes before the composer text, then path references
// and notes after it. Use displayText only to confirm a span of the actual prompt.
function composerText({ text, metadata }: z.infer<typeof UserText>) {
  const { displayText, comments = [], attachments = [] } = metadata ?? {}
  // Desktop sends both arrays even when queue edits removed every reference.
  const presentation = metadata?.comments && metadata.attachments && displayText !== undefined
  if (!presentation && !comments.length && !attachments.length) return text
  if (typeof displayText !== "string" || displayText.length > MAX_INPUT || !displayText.trim()) return ""

  // Desktop Rewind fills both text fields from the same generated bundle summary.
  if (!comments.length && attachments.length === 2 && attachments.every(a => !a.mentions?.length) &&
      attachments[0].name === "contact.png" && attachments[0].mime === "image/png" &&
      attachments[1].name === "trace.jsonl" && attachments[1].mime === "application/x-ndjson") return ""

  const notes = comments.filter(c => c.type !== "quote")
  for (const { type, text: quoted, source, comment } of comments) {
    if (type !== "quote") continue
    if (quoted === undefined || quoted.length > text.length) return ""
    const subject = source?.subject
    const from = subject === undefined ? "" : `From ${subject}:\n`
    const quote = quoted.split("\n").map(line => line ? `> ${line}` : ">").join("\n")
    const prefix = from + quote + (comment ? `\n\n${comment}` : "") + "\n\n"
    if (!text.startsWith(prefix)) return ""
    text = text.slice(prefix.length)
  }

  // Only the final context entries are generated. The same wording can be typed.
  const parts = text.split(/\n(?=Attached file(?:: | \()|The user (?:made the following comment regarding |referenced ))/u)
  const count = attachments.length + notes.length
  if (parts.length <= count) return ""
  const tail = parts.splice(parts.length - count)
  const body = parts.join("\n")
  if (!matchesDisplay(body, displayText)) return ""
  let index = 0
  for (const { path, mentions } of attachments) {
    const line = tail[index++]
    const label = mentions?.[0]?.text
    if (line !== `Attached file: \`${path}\`` && (!label || line !== `Attached file (${label}): \`${path}\``)) return ""
  }
  for (const { type, path, subject, comment } of notes) {
    const line = tail[index++]
    const annotated = line.startsWith("The user made the following comment regarding ")
    if (type === "note" && subject) {
      // Browser notes can use a live subject different from the one in metadata.
      if (comment) {
        if (!annotated || !line.endsWith(`: ${comment}`)) return ""
      } else if (!line.startsWith("The user referenced ") || !line.endsWith(".")) return ""
    } else if ((type === undefined || type === "file") && path && comment !== undefined) {
      if (!annotated || !line.endsWith(` of ${path}: ${comment}`)) return ""
    } else return ""
  }
  return body
}

function withoutInlineContext(text: string) {
  // run --file and Mini append all text files. A file can itself contain </file>.
  if (text.endsWith("\n</file>")) {
    const file = text.search(/(?:^|\r?\n\r?\n)<file name="/u)
    if (file !== -1) text = text.slice(0, file)
  }
  // ACP flattens embedded text resources into [absolute path or URI]\n<body>.
  // There is no delimiter to distinguish later input from the resource itself.
  const resource = text.search(/(?:^|\r?\n)\[(?:\/|[a-z][a-z0-9+.-]*:\S)[^\n]*\]\r?\n/iu)
  return resource === -1 ? text : text.slice(0, resource)
}

function mentionOffset(text: string, { text: label, start, end }: z.infer<typeof Mention>) {
  if (!label || label.length > text.length) return -1
  if (Number.isSafeInteger(start) && start >= 0 && end === start + label.length && text.startsWith(label, start)) {
    return start
  }
  // Editor offsets can differ from JS indices after wide characters.
  const at = text.indexOf(label)
  return at !== -1 && text.indexOf(label, at + 1) === -1 ? at : -1
}

export function admittedText(payload: z.infer<typeof UserText>): string {
  if (payload.text.length > MAX_INPUT) return ""
  const { files = [], agents = [], skills = [], metadata } = payload
  const paths = metadata?.attachments ?? []
  let count = files.length + agents.length + skills.length
  for (const path of paths) count += path.mentions?.length || 1
  if (count > MAX_ATTACHMENTS) return ""
  const text = withoutInlineContext(composerText(payload))
  // Web Rewind has no attachment metadata. An optional note precedes the frame report.
  if (!text || /(?:^|\n\n)## Rewind \(\d+×\d+ pt, frames \d+\.\.\d+, \d+\.\d{2}s\)(?:\n|$)/u.test(text)) return ""
  const ranges: [number, number][] = []
  for (const token of text.matchAll(sessionMention)) {
    if (count + ranges.length >= MAX_ATTACHMENTS) return ""
    ranges.push([token.index, token.index + token[0].length])
  }
  if (!count && !ranges.length) return text

  const mentions = paths.flatMap(path => path.mentions ?? [])
  for (const { mention } of [...files, ...agents, ...skills]) {
    if (mention) mentions.push(mention)
  }
  for (const mention of mentions) {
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
  result += text.slice(end)
  return result.replaceAll(omitted, "").trim() ? result : ""
}

export function admissionFromEvent(raw: unknown, owner: Location): Admission | undefined {
  const parsed = AdmissionEvent.safeParse(raw)
  if (!parsed.success || !sameLocation(owner, parsed.data.location)) return
  const { id, location, data, durable, created } = parsed.data
  const { payload } = data.item
  if (generated(payload)) return
  const text = admittedText(payload)
  if (!text && payload.text.length <= MAX_INPUT) return
  return {
    ...location,
    sessionID: data.sessionID,
    id,
    inboxID: data.inboxID,
    order: durable.seq,
    sourceTime: created,
    text,
    sourceLength: payload.text.length,
  }
}
