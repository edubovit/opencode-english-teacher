import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin/effect"
import type { RpcHandlers } from "@opencode/plugin/effect/rpc"
import { Effect, Stream } from "effect"
import { EnglishTeacher } from "../src/rpc.ts"
import server from "../src/server.ts"
import { memoryStorage } from "./server-fixtures.ts"

test("a failed legacy cleanup leaves a readable error and never enables analysis by default", async t => {
  const base = join(tmpdir(), "opencode")
  await mkdir(base, { recursive: true })
  const home = await mkdtemp(join(base, "teacher-activation-"))
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const { storage, data } = memoryStorage()
  let rpc: RpcHandlers<typeof EnglishTeacher> | undefined
  const ctx = {
    app: {}, location: { directory: "project" }, options: { enabledByDefault: true },
    storage: { ...storage, scan: () => Effect.die(new Error("PRIVATE_STORAGE_ERROR")) },
    event: { subscribe: () => Stream.never },
    session: { get: () => Effect.succeed({ id: "one", location: { directory: "project" } }) },
    rpc: {
      register: (_definition: unknown, handlers: RpcHandlers<typeof EnglishTeacher>) => Effect.sync(() => {
        rpc = handlers
        return { events: { emit: () => Effect.void } }
      }),
    },
  }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* server.effect(ctx as unknown as Plugin.Context)
    assert.ok(rpc)
    const result = yield* rpc.status({ sessionID: "one" }, { error() { throw new Error("Status should be readable") } })
    assert.equal(result.eligible, true)
    assert.equal(result.enabled, false)
    assert.equal(result.count, 0)
    assert.match(result.error!, /clean up.*reload/i)
    assert.doesNotMatch(result.error!, /PRIVATE_STORAGE_ERROR/)
    assert.equal(data.size, 0)
  })))
})
