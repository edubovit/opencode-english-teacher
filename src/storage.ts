import type { Plugin } from "@opencode/plugin/effect"
import { Deferred, Effect } from "effect"
import { z } from "zod"
import { legacySetting, legacyStateKey, migrateLegacy } from "./legacy-storage.ts"

export type Storage = Plugin.Context["storage"]

const settingsPrefix = "v2/settings/"
const settingsKey = (sessionID: string) => settingsPrefix + encodeURIComponent(sessionID)
const Setting = z.strictObject({
  sessionID: z.string().min(1).refine((id) => !/[\uD800-\uDFFF]/u.test(id)),
  enabled: z.boolean(),
  setting: z.strictObject({ previous: z.boolean().optional() }).optional(),
})
export type SessionState = { sessionID: string; enabled?: boolean; setting?: { previous?: boolean } }

export class StoreError extends Error {
  constructor() { super("English teacher storage is unavailable or contains unsupported data.") }
}

interface Ticket { ready: Deferred.Deferred<void>; released: boolean }
export type SessionQueues = Map<string, Ticket[]>

function settingAt(key: string, value: unknown) {
  const parsed = Setting.safeParse(value)
  if (parsed.success && key === settingsKey(parsed.data.sessionID)) return parsed.data
}

function checked<A>(action: Effect.Effect<A, unknown>): Effect.Effect<A, StoreError> {
  return action.pipe(Effect.catchCause(() => Effect.fail(new StoreError())))
}

export function createStore(storage: Storage, queues: SessionQueues = new Map()) {
  function reserveSession(sessionID: string) {
    const queue = queues.get(sessionID) ?? []
    const ticket: Ticket = { ready: Deferred.makeUnsafe<void>(), released: false }
    queues.set(sessionID, queue)
    queue.push(ticket)
    if (queue.length === 1) Deferred.doneUnsafe(ticket.ready, Effect.void)
    const release = () => {
      if (ticket.released) return
      ticket.released = true
      while (queue[0]?.released) queue.shift()
      if (queue.length) Deferred.doneUnsafe(queue[0].ready, Effect.void)
      else queues.delete(sessionID)
    }
    return {
      release,
      run: <A, E, R>(action: Effect.Effect<A, E, R>) => Effect.suspend(() => ticket.released
        ? Effect.interrupt
        : Deferred.await(ticket.ready).pipe(Effect.andThen(action))).pipe(Effect.ensuring(Effect.sync(release))),
    }
  }

  function serialized<A, E, R>(sessionID: string, action: Effect.Effect<A, E, R>) {
    return Effect.suspend(() => reserveSession(sessionID).run(action))
  }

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
    const prepared: z.infer<typeof Setting> = {
      sessionID, enabled, setting: current.enabled === undefined ? {} : { previous: current.enabled },
    }
    yield* storage.set(settingsKey(sessionID), prepared)
    if (!valid()) {
      yield* state(sessionID)
      return null
    }
    return prepared
  })

  const commit = Effect.fnUntraced(function* (prepared: SessionState) {
    const record = Setting.parse(prepared)
    if (!record.setting) throw new StoreError()
    yield* write(record.sessionID, record.enabled)
  })

  const setEnabled = Effect.fnUntraced(function* (sessionID: string, enabled: boolean) {
    const prepared = yield* prepareEnabled(sessionID, enabled, () => true)
    if (prepared) yield* commit(prepared)
  })

  const migrateState = Effect.fnUntraced(function* (sessionID: string) {
    const key = legacyStateKey(sessionID)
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
    migrate: () => checked(migrateLegacy(storage, (id) => serialized(id, Effect.uninterruptible(migrateState(id))))),
    state: (sessionID: string) => checked(state(sessionID)).pipe(Effect.uninterruptible),
    setEnabled: (sessionID: string, enabled: boolean) => serialized(sessionID, checked(setEnabled(sessionID, enabled)).pipe(Effect.uninterruptible)),
    prepareEnabled: (sessionID: string, enabled: boolean, valid: () => boolean) => checked(prepareEnabled(sessionID, enabled, valid)).pipe(Effect.uninterruptible),
    commit: (prepared: SessionState) => checked(commit(prepared)).pipe(Effect.uninterruptible),
    rollback: (sessionID: string) => checked(state(sessionID)).pipe(Effect.asVoid, Effect.uninterruptible),
    purge: (sessionID: string) => checked(purge(sessionID)).pipe(Effect.uninterruptible),
    owners: (after?: string) => checked(owners(after)),
  }
}

export type Store = ReturnType<typeof createStore>
