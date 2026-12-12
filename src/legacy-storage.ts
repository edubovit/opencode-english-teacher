import type { StorageEntry } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { z } from "zod"
import type { Storage } from "./storage.ts"

const sessionPrefix = "v1/session/"
const ownerPrefix = "v1/owners/"
const state = z.strictObject({
  version: z.literal(1),
  sessionID: z.string(),
  count: z.number().int().nonnegative(),
  enabled: z.boolean().optional(),
  pending: z.strictObject({
    id: z.string(), order: z.number().int().nonnegative().safe(), count: z.number().int().nonnegative().optional(),
  }).optional(),
  setting: z.strictObject({ previous: z.boolean().optional() }).optional(),
})
const owner = z.strictObject({ sessionID: z.string() })

export const legacyStateKey = (sessionID: string) => `${sessionPrefix}${encodeURIComponent(sessionID)}/state`

export function legacySetting(sessionID: string, value: unknown) {
  const parsed = state.safeParse(value)
  if (!parsed.success || parsed.data.sessionID !== sessionID) return
  const { enabled, setting } = parsed.data
  return { enabled: setting ? setting.previous : enabled }
}

function decodeID(encoded: string) {
  try {
    const id = decodeURIComponent(encoded)
    if (id && encodeURIComponent(id) === encoded) return id
  } catch {
    return undefined
  }
}

function recognized(entry: StorageEntry) {
  const [version, family, encoded, ...path] = entry.key.split("/")
  if (version !== "v1" || !encoded) return
  const sessionID = decodeID(encoded)
  if (!sessionID) return
  if (family === "owners" && path.length === 0) {
    const parsed = owner.safeParse(entry.value)
    if (parsed.success && parsed.data.sessionID === sessionID) return "discard"
  }
  if (family !== "session") return
  if (path.length === 1 && path[0] === "state") return { sessionID }
  if (path.length === 2 && path[0] === "comment" && decodeID(path[1])) return "discard"
  if (path.length === 3 && path[0] === "index" && /^\d{16}$/.test(path[1])
    && Number.isSafeInteger(Number(path[1])) && decodeID(path[2])) return "discard"
}

export const migrateLegacy = Effect.fnUntraced(function* (
  storage: Storage,
  migrateState: (sessionID: string) => Effect.Effect<void>,
) {
  for (const prefix of [sessionPrefix, ownerPrefix]) {
    let after: string | undefined
    do {
      const page = yield* storage.scan({ prefix, after, limit: 50 })
      for (const entry of page.entries) {
        const record = recognized(entry)
        if (record === "discard") yield* storage.remove(entry.key)
        else if (record) yield* migrateState(record.sessionID)
      }
      after = page.next
    } while (after !== undefined)
  }
})
