import { randomUUID } from "node:crypto"
import { CommentSchema, type Comment, type CommentList } from "./contracts.ts"

interface Entry {
  order: number
  comment: Comment
}

export interface SessionHistory {
  cursorPrefix: string
  rows: Entry[]
  byID: Map<string, Entry>
}

function position(rows: Entry[], entry: Entry) {
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const other = rows[mid]
    if (other.order < entry.order || (other.order === entry.order && other.comment.id < entry.comment.id)) low = mid + 1
    else high = mid
  }
  return low
}

export class History {
  private readonly sessions: Map<string, SessionHistory>

  constructor(sessions = new Map<string, SessionHistory>()) {
    this.sessions = sessions
  }

  sessionIDs() {
    return this.sessions.keys()
  }

  clear(sessionID: string) {
    this.sessions.delete(sessionID)
  }

  count(sessionID: string) {
    return this.sessions.get(sessionID)?.rows.length ?? 0
  }

  has(sessionID: string, id: string) {
    return this.sessions.get(sessionID)?.byID.has(id) ?? false
  }

  add(comment: Comment, order: number): boolean {
    let session = this.sessions.get(comment.sessionID)
    if (session?.byID.has(comment.id)) return false
    const entry = { order, comment: CommentSchema.parse(comment) }
    if (!session) {
      session = { cursorPrefix: `${randomUUID()}/`, rows: [], byID: new Map() }
      this.sessions.set(comment.sessionID, session)
    }
    const last = session.rows.at(-1)
    if (!last || order > last.order) session.rows.push(entry)
    else session.rows.splice(position(session.rows, entry), 0, entry)
    session.byID.set(comment.id, entry)
    return true
  }

  view(sessionID: string, id?: string, direction?: "older" | "newer") {
    const session = this.sessions.get(sessionID)
    if (!session) return { comment: null, position: 0, total: 0 }
    const { rows, byID } = session
    const anchor = id === undefined ? undefined : byID.get(id)
    let index = rows.length - 1
    if (anchor) {
      index = position(rows, anchor)
      if (direction === "older") index = Math.max(0, index - 1)
      if (direction === "newer") index = Math.min(rows.length - 1, index + 1)
    }
    return { comment: rows[index].comment, position: rows.length - index, total: rows.length }
  }

  list(sessionID: string, cursor?: string, limit = 25): CommentList | null {
    const session = this.sessions.get(sessionID)
    if (!session) return cursor === undefined ? { items: [], next: null, total: 0 } : null
    const { rows, byID, cursorPrefix } = session
    let end = rows.length
    if (cursor !== undefined) {
      const anchor = cursor.startsWith(cursorPrefix) && byID.get(cursor.slice(cursorPrefix.length))
      if (!anchor) return null
      end = position(rows, anchor)
    }
    const start = Math.max(0, end - limit)
    const items = rows.slice(start, end).reverse().map(entry => entry.comment)
    return { items, next: start ? cursorPrefix + rows[start].comment.id : null, total: rows.length }
  }
}
