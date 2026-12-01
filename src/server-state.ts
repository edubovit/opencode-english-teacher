import { PLUGIN_ID } from "./contracts.ts"
import type { SessionHistory } from "./history.ts"
import type { SessionQueues } from "./storage.ts"

interface ServerState {
  sessions: Map<string, SessionHistory>
  queues: SessionQueues
}

const key = Symbol.for(`${PLUGIN_ID}/server-state/1`)

export function serverState(app: object): ServerState {
  const runtime = globalThis as typeof globalThis & { [key]?: WeakMap<object, ServerState> }
  const servers = runtime[key] ??= new WeakMap()
  let state = servers.get(app)
  if (!state) {
    state = { sessions: new Map(), queues: new Map() }
    servers.set(app, state)
  }
  return state
}
