import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { z } from "zod"
import { legacySetting, legacyStateKey, migrateLegacy } from "./legacy-storage.ts"
import { sessionQueue, type SessionQueues } from "./session-queue.ts"

export type Storage = Plugin.Context["storage"]

const settingsPrefix = "v2/settings/"
const settingsKey = (sessionID: string) => settingsPrefix + encodeURIComponent(sessionID)
const offKey = (sessionID: string) => `${settingsKey(sessionID)}/off`
const Setting = z.strictObject({
  sessionID: z.string().min(1).refine((id) => !/[\uD800-\uDFFF]/u.test(id)),
  enabled: z.boolean(),
  setting: z.strictObject({ previous: z.boolean().optional() }).optional(),
})
type SessionState = { sessionID: string; enabled?: boolean }
type SettingRecord = z.infer<typeof Setting>

export class StoreError extends Error {
  constructor() { super("English teacher storage is unavailable or contains unsupported data.") }
}

function settingAt(key: string, value: unknown) {
  if (value === undefined) return
  const parsed = Setting.safeParse(value)
  if (!parsed.success) return
  const record = parsed.data
  if (key === settingsKey(record.sessionID)) return record
  if (!record.enabled && !record.setting && key === offKey(record.sessionID)) return record
}

function checked<A>(action: Effect.Effect<A, unknown>): Effect.Effect<A, StoreError> {
  return action.pipe(Effect.catchCause(() => Effect.fail(new StoreError())))
}

// Reads can repair an interrupted toggle. Drain any resulting write before
// releasing the session reservation to another caller.
function drain<A>(action: Effect.Effect<A>) {
  return checked(action).pipe(Effect.uninterruptible)
}

export function createStore(storage: Storage, queues: SessionQueues = new Map()) {
  const { reserveSession, serialized } = sessionQueue(queues)

  const read = Effect.fnUntraced(function* (sessionID: string) {
    const key = settingsKey(sessionID)
    const raw = yield* storage.get(key)
    const current = settingAt(key, raw)
    if (raw !== undefined && !current) return
    const marker = yield* storage.get(offKey(sessionID))
    if (marker !== undefined && !settingAt(offKey(sessionID), marker)) return
    return { current, marked: marker !== undefined }
  })

  const mark = (sessionID: string) => storage.set(offKey(sessionID), { sessionID, enabled: false })
  const write = (sessionID: string, enabled: boolean) => storage.set(settingsKey(sessionID), { sessionID, enabled })

  // KV reports malformed JSON as absent. Keep a second copy of known opt-outs,
  // including switches from before markers existed. A pending toggle still
  // carries the last acknowledged choice, even if its marker write succeeded.
  const restore = Effect.fnUntraced(function* (sessionID: string, legacy?: boolean): Effect.fn.Return<SessionState | undefined> {
    const records = yield* read(sessionID)
    if (!records) return
    const { current, marked } = records
    const previous = current?.setting ? current.setting.previous : marked ? false : current?.enabled
    const enabled = previous ?? legacy
    if (enabled === false && !marked) yield* mark(sessionID)
    if (enabled !== false && marked) yield* storage.remove(offKey(sessionID))
    if (enabled === undefined) {
      if (current) yield* storage.remove(settingsKey(sessionID))
      return { sessionID }
    }
    if (current?.setting || current?.enabled !== enabled) yield* write(sessionID, enabled)
    return { sessionID, enabled }
  })

  const state = Effect.fnUntraced(function* (sessionID: string): Effect.fn.Return<SessionState> {
    const current = yield* restore(sessionID)
    if (!current) throw new StoreError()
    if (current.enabled !== undefined) return current
    // Older registrations can still write an opt-out after the startup sweep.
    const raw = yield* storage.get(legacyStateKey(sessionID))
    if (raw === undefined) return { sessionID }
    const prior = legacySetting(sessionID, raw)
    if (!prior) throw new StoreError()
    if (prior.enabled === false) yield* mark(sessionID)
    return prior.enabled === undefined ? { sessionID } : { sessionID, enabled: prior.enabled }
  })

  const prepareEnabled = Effect.fnUntraced(function* (sessionID: string, enabled: boolean, valid: () => boolean) {
    if (!sessionID) throw new StoreError()
    const current = yield* state(sessionID)
    if (!valid()) return null
    const prepared: SettingRecord = {
      sessionID, enabled, setting: current.enabled === undefined ? {} : { previous: current.enabled },
    }
    yield* storage.set(settingsKey(sessionID), prepared)
    if (!valid()) {
      yield* state(sessionID)
      return null
    }
    return prepared
  })

  const commit = Effect.fnUntraced(function* (prepared: SettingRecord) {
    const { sessionID, enabled, setting } = prepared
    if (!setting) throw new StoreError()
    // Keep the opt-out until the final step of an enable. If removal fails,
    // restore() will still see the marker and recover the disabled switch.
    if (!enabled && setting.previous !== false) yield* mark(sessionID)
    yield* write(sessionID, enabled)
    if (enabled && setting.previous === false) yield* storage.remove(offKey(sessionID))
  })

  const migrateState = Effect.fnUntraced(function* (sessionID: string) {
    const key = legacyStateKey(sessionID)
    // Another location may have migrated or deleted this row since the scan.
    const legacy = legacySetting(sessionID, yield* storage.get(key))
    if (legacy && (yield* restore(sessionID, legacy.enabled))) yield* storage.remove(key)
  })

  const purge = Effect.fnUntraced(function* (sessionID: string) {
    const records = yield* read(sessionID)
    if (!records) throw new StoreError()
    const key = legacyStateKey(sessionID)
    if (legacySetting(sessionID, yield* storage.get(key))) yield* storage.remove(key)
    if (records.current || records.marked) yield* storage.remove(settingsKey(sessionID))
    if (records.marked) yield* storage.remove(offKey(sessionID))
  })

  const owners = Effect.fnUntraced(function* (after?: string) {
    // Up to two rows per owner, but still reconcile at most 25 sessions.
    const page = yield* storage.scan({ prefix: settingsPrefix, after, limit: 50 })
    const ids = new Set<string>()
    for (let i = 0; i < page.entries.length; i++) {
      const { key, value } = page.entries[i]
      const record = settingAt(key, value)
      if (!record || ids.has(record.sessionID)) continue
      const primary = settingsKey(record.sessionID)
      // A marker can follow its primary on another page or survive it entirely.
      if (key !== primary && (yield* storage.get(primary)) !== undefined) continue
      if (ids.size === 25) return { ids: [...ids], next: page.entries[i - 1].key }
      ids.add(record.sessionID)
    }
    return { ids: [...ids], next: page.next }
  })

  return {
    reserveSession,
    serialized,
    migrate: () => checked(migrateLegacy(storage, id => serialized(id, Effect.uninterruptible(migrateState(id))))),
    state: (sessionID: string) => drain(state(sessionID)),
    prepareEnabled: (sessionID: string, enabled: boolean, valid: () => boolean) => drain(prepareEnabled(sessionID, enabled, valid)),
    commit: (prepared: SettingRecord) => drain(commit(prepared)),
    rollback: (sessionID: string) => drain(state(sessionID)).pipe(Effect.asVoid),
    purge: (sessionID: string) => drain(purge(sessionID)),
    owners: (after?: string) => checked(owners(after)),
  }
}

export type Store = ReturnType<typeof createStore>
