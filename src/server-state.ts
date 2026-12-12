import type { Scope } from "effect"
import { PLUGIN_ID } from "./contracts.ts"
import type { SessionHistory } from "./history.ts"
import type { SessionQueues } from "./session-queue.ts"

interface ServerState {
  sessions: Map<string, SessionHistory>
  queues: SessionQueues
  workers?: Map<string, Scope.Closeable>
}

const key = Symbol.for(`${PLUGIN_ID}/server-state/1`)

export function serverState(app: object) {
  const runtime = globalThis as typeof globalThis & { [key]?: WeakMap<object, ServerState> }
  const servers = runtime[key] ??= new WeakMap()
  let state = servers.get(app)
  if (!state) {
    state = { sessions: new Map(), queues: new Map() }
    servers.set(app, state)
  }
  // A local reload can reuse the history registry created by an earlier build.
  const workers = state.workers ??= new Map()
  return { sessions: state.sessions, queues: state.queues, workers }
}
