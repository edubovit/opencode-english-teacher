import type { Context } from "@opencode/plugin/tui/context"
import { EnglishTeacher } from "../rpc.ts"
import type { CommentList, Status, View } from "../contracts.ts"

export const PAGE_SIZE = 20

export type Selection = { id?: string; direction?: "older" | "newer" }

export interface TeacherRemote {
  view(selection: Selection, signal: AbortSignal): Promise<View>
  list(cursor: string | undefined, signal: AbortSignal): Promise<CommentList>
  setEnabled(enabled: boolean, signal: AbortSignal): Promise<Status>
}

async function lookup(client: Context["client"], sessionID: string, ...signals: AbortSignal[]) {
  const signal = AbortSignal.any([...signals, AbortSignal.timeout(15_000)])
  signal.throwIfAborted()
  const session = await client.session.get({ sessionID }, { signal })
  return { session, signal }
}

export function teacherRemote(api: Pick<Context, "client">, sessionID: string): TeacherRemote {
  type Rpc = ReturnType<typeof api.client.rpc<typeof EnglishTeacher>>
  type Options = Parameters<Rpc["view"]>[1]

  async function call<T>(signal: AbortSignal, send: (rpc: Rpc, options: Options) => Promise<T>) {
    const client = api.client
    const current = await lookup(client, sessionID, signal)
    current.signal.throwIfAborted()
    return send(client.rpc(EnglishTeacher), { location: current.session.location, signal: current.signal })
  }

  return {
    view(selection, signal) {
      return call(signal, (rpc, options) => rpc.view({ sessionID, ...selection }, options))
    },
    list(cursor, signal) {
      const input = { sessionID, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) }
      return call(signal, (rpc, options) => rpc.list(input, options))
    },
    setEnabled(enabled, signal) {
      return call(signal, (rpc, options) => rpc.setEnabled({ sessionID, enabled }, options))
    },
  }
}

export function displayText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()
}

export function watchTeacher(
  api: Pick<Context, "client" | "data" | "ui">,
  events: {
    changed(sessionID: string): void
    deleted(sessionID: string): void
    moved(sessionID: string): void
    reconnected(): void
  },
): () => void {
  const notices = new Map<string, { scope: AbortController; seen: Set<string> }>()
  const subscriptions: Array<() => void> = []
  let scope = new AbortController()
  function stop() {
    scope.abort()
    notices.clear()
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
  }
  // OpenCode only receives our cleanup if setup finishes successfully.
  const on: Context["data"]["on"] = (type, handler) => {
    try {
      const unsubscribe = api.data.on(type, handler)
      subscriptions.push(unsubscribe)
      return unsubscribe
    } catch (error) {
      stop()
      throw error
    }
  }
  on("server.connected", () => {
    if (scope.signal.aborted) return
    scope.abort()
    scope = new AbortController()
    events.reconnected()
  })
  on("session.deleted", ({ data: { sessionID } }) => {
    if (scope.signal.aborted) return
    notices.get(sessionID)?.scope.abort()
    notices.delete(sessionID)
    events.deleted(sessionID)
  })
  on("session.moved", ({ data: { sessionID } }) => {
    if (scope.signal.aborted) return
    const notice = notices.get(sessionID)
    if (notice) {
      notice.scope.abort()
      notice.scope = new AbortController()
    }
    events.moved(sessionID)
  })
  on(`rpc.${EnglishTeacher.id}.changed`, event => {
    const input = EnglishTeacher.events.changed.schema.safeParse(event.data)
    if (!scope.signal.aborted && input.success) events.changed(input.data.sessionID)
  })
  on(`rpc.${EnglishTeacher.id}.corrected`, async event => {
    const input = EnglishTeacher.events.corrected.schema.safeParse(event.data)
    if (scope.signal.aborted || !input.success) return
    const { sessionID, commentID, sessionTitle } = input.data
    let notice = notices.get(sessionID)
    if (!notice) {
      notice = { scope: new AbortController(), seen: new Set() }
      notices.set(sessionID, notice)
    }
    if (notice.seen.has(commentID)) return
    const current = await lookup(api.client, sessionID, scope.signal, notice.scope.signal).catch(() => undefined)
    if (!current?.session || current.signal.aborted || notice.seen.has(commentID)) return
    const { session } = current
    if (session.parentID || session.metadata?.homeMemoryMaintenance === true || session.location.directory !== event.location.directory) return
    api.ui.toast.show({
      title: `English teacher · ${displayText(session.title || sessionTitle || sessionID).slice(0, 80)}`,
      message: "New comment available. Open this session and use /english.",
      sessionID,
      variant: "info",
      duration: 5000,
    })
    notice.seen.add(commentID)
  })
  return stop
}
