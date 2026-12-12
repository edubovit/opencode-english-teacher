import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { z } from "zod"
import { legacySetting, legacyStateKey, migrateLegacy } from "./legacy-storage.ts"
import { sessionQueue, type SessionQueues } from "./session-queue.ts"

export type Storage = Plugin.Context["storage"]

const settingsPrefix = "v2/settings/"
const settingsKey = (sessionID: string) => settingsPrefix + encodeURIComponent(sessionID)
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
  const parsed = Setting.safeParse(value)
  if (parsed.success && key === settingsKey(parsed.data.sessionID)) return parsed.data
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
    if (raw === undefined) return
    const record = settingAt(key, raw)
    if (!record) throw new StoreError()
    return record
  })

  const write = (sessionID: string, enabled: boolean) => storage.set(settingsKey(sessionID), { sessionID, enabled })

  const state = Effect.fnUntraced(function* (sessionID: string): Effect.fn.Return<SessionState> {
    const current = yield* read(sessionID)
    if (current) {
      if (!current.setting) return current
      const enabled = current.setting.previous
      if (enabled !== undefined) {
        yield* write(sessionID, enabled)
        return { sessionID, enabled }
      }
      yield* storage.remove(settingsKey(sessionID))
    }
    // Older registrations can still write an opt-out after the startup sweep.
    const raw = yield* storage.get(legacyStateKey(sessionID))
    if (raw === undefined) return { sessionID }
    const prior = legacySetting(sessionID, raw)
    if (!prior) throw new StoreError()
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
    if (!prepared.setting) throw new StoreError()
    yield* write(prepared.sessionID, prepared.enabled)
  })

  const migrateState = Effect.fnUntraced(function* (sessionID: string) {
    const key = legacyStateKey(sessionID)
    // Another location may have migrated or deleted this row since the scan.
    const legacy = legacySetting(sessionID, yield* storage.get(key))
    if (!legacy) return
    const target = settingsKey(sessionID)
    const raw = yield* storage.get(target)
    if (raw === undefined) {
      if (legacy.enabled !== undefined) yield* write(sessionID, legacy.enabled)
    } else {
      const current = settingAt(target, raw)
      if (!current) return
      if (current.setting) {
        const enabled = current.setting.previous ?? legacy.enabled
        if (enabled === undefined) yield* storage.remove(target)
        else yield* write(sessionID, enabled)
      }
    }
    yield* storage.remove(key)
  })

  const purge = Effect.fnUntraced(function* (sessionID: string) {
    const key = legacyStateKey(sessionID)
    if (legacySetting(sessionID, yield* storage.get(key))) yield* storage.remove(key)
    if (yield* read(sessionID)) yield* storage.remove(settingsKey(sessionID))
  })

  const owners = Effect.fnUntraced(function* (after?: string) {
    const page = yield* storage.scan({ prefix: settingsPrefix, after, limit: 25 })
    return {
      ids: page.entries.flatMap((entry) => {
        const record = settingAt(entry.key, entry.value)
        return record ? [record.sessionID] : []
      }),
      next: page.next,
    }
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
