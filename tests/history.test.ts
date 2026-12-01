import assert from "node:assert/strict"
import test from "node:test"
import type { Comment } from "../src/contracts.ts"
import { History } from "../src/history.ts"
import { serverState } from "../src/server-state.ts"

function comment(id: string, sessionID = "one"): Comment {
  return {
    id, sessionID, preview: "This gives advices.", sourceTime: 1, completedAt: 1,
    model: { providerID: "test", id: "teacher" },
    corrections: [{ original: "gives advices", replacement: "gives advice" }],
  }
}

test("comments are ordered by admission, paged by anchor and counted once per admission", () => {
  const history = new History()
  for (const order of [2, 4, 1, 3]) assert.ok(history.add(comment(String(order)), order))
  assert.equal(history.add(comment("3"), 100), false)
  assert.equal(history.count("one"), 4)
  assert.equal(history.view("one").comment?.id, "4")
  const older = history.view("one", "3", "older")
  assert.equal(older.comment?.id, "2")
  assert.equal(older.position, 3)
  assert.equal(history.view("one", "2", "newer").comment?.id, "3")
  assert.equal(history.view("one", "1", "older").comment?.id, "1")
  assert.equal(history.view("one", "4", "newer").comment?.id, "4")

  const first = history.list("one", undefined, 2)!
  assert.deepEqual(first.items.map(item => item.id), ["4", "3"])
  assert.ok(first.next)
  history.add(comment("5"), 5)
  const next = history.list("one", first.next, 2)!
  assert.deepEqual(next.items.map(item => item.id), ["2", "1"])
  assert.equal(next.total, 5)
  assert.equal(next.next, null)
  assert.equal(history.view("one", "3").position, 3)
})

test("empty histories do not allocate session entries; cursors belong to one live session history", () => {
  const history = new History()
  assert.deepEqual(history.view("one", "expired"), { comment: null, position: 0, total: 0 })
  assert.deepEqual(history.list("one"), { items: [], next: null, total: 0 })
  assert.equal(history.count("one"), 0)
  assert.deepEqual([...history.sessionIDs()], [])
  for (const session of ["one", "one/fork"]) {
    history.add(comment("c/1", session), 1)
    history.add(comment("c/2", session), 2)
  }
  const cursor = history.list("one", undefined, 1)!.next!
  assert.equal(history.list("one/fork", cursor), null)
  assert.equal(history.list("one", "v1/session/one/index/old"), null)
  history.clear("one")
  assert.deepEqual(history.list("one"), { items: [], next: null, total: 0 })
  assert.equal(history.view("one/fork").total, 2)
  assert.equal(history.list("one", cursor), null)
  history.add(comment("c/2"), 2)
  assert.equal(history.list("one", cursor), null)
  assert.equal(history.view("one", "expired").comment?.id, "c/2")
  const restarted = new History()
  restarted.add(comment("c/2"), 2)
  assert.equal(restarted.list("one", cursor), null)
})

test("reloaded plugin modules share history and reservations only within the same host", async () => {
  const app = { name: "opencode", version: "2.4.3", channel: "stable" }
  const { sessions, queues } = serverState(app)
  const first = new History(sessions)
  first.add(comment("c"), 1)
  const reloaded = await import(new URL("../src/server-state.ts?reload", import.meta.url).href) as typeof import("../src/server-state.ts")
  assert.notEqual(reloaded.serverState, serverState)
  assert.equal(new History(reloaded.serverState(app).sessions).view("one").comment?.id, "c")
  assert.equal(reloaded.serverState(app).queues, queues)
  const other = reloaded.serverState({ ...app })
  assert.notEqual(other.queues, queues)
  const separate = new History(other.sessions)
  assert.equal(separate.count("one"), 0)
  separate.clear("one")
  assert.equal(first.count("one"), 1)
})
