import assert from "node:assert/strict"
import type { SessionPromptInput } from "@opencode/client"
import type { Correction, ModelRef, Status } from "../src/contracts.ts"
import { providerID, type HostFixture } from "./host-fixture.ts"

export const correction: Correction = { original: "gives advices", replacement: "gives advice", explanation: "Advice is uncountable. EARLIER_CORRECTION_SENTINEL." }
export const sourceModel: ModelRef = { providerID, id: "source", variant: "high" }
export const unavailable = (error: unknown) => Boolean(error && typeof error === "object" && "type" in error && error.type === "unavailable")

// Resolve the client and RPC options per call: upgrade and restart replace the private server.
export function sessionSteps(test: HostFixture) {
  const status = (sessionID: string) => test.rpc.status({ sessionID }, test.rpcOptions)
  const view = (sessionID: string, id?: string, direction?: "older" | "newer") =>
    test.rpc.view({ sessionID, id, direction }, test.rpcOptions)
  const list = (sessionID: string, page: { cursor?: string; limit?: number } = {}) =>
    test.rpc.list({ sessionID, ...page }, test.rpcOptions)
  const toggle = (sessionID: string, enabled: boolean) => test.rpc.setEnabled({ sessionID, enabled }, test.rpcOptions)
  const pluginKV = () => JSON.stringify(test.teacherRecords())

  async function assertSetting(sessionID: string, expected: Pick<Status, "enabled" | "overridden">) {
    const { enabled, overridden } = await status(sessionID)
    assert.deepEqual({ enabled, overridden }, expected)
  }

  async function emptyHistory(sessionID: string) {
    const current = await status(sessionID)
    assert.equal(current.count, 0)
    assert.equal(current.pending, 0)
    assert.deepEqual(await view(sessionID), { status: current, comment: null, position: 0, total: 0 })
    assert.deepEqual(await list(sessionID), { items: [], next: null, total: 0 })
  }

  async function create(title: string, parentID?: string) {
    const session = await test.client.session.create({
      title: `Synthetic ${title}`, location: { directory: test.workspace }, model: sourceModel, parentID,
      metadata: { sentinel: "SESSION_METADATA_SENTINEL" },
    })
    return session.id
  }

  async function waitForCoding(sessionID: string) {
    await test.client.session.wait({ sessionID })
    assert.equal((await test.client.session.get({ sessionID })).outcome, "succeeded", "Coding assistant failed")
  }

  async function prompt(sessionID: string, text: string, extra: Partial<SessionPromptInput> = {}) {
    await test.client.session.prompt({ ...extra, sessionID, text })
    await waitForCoding(sessionID)
  }

  async function analyze(sessionID: string, marker: string, result: Correction[] | string = [correction], extra: Partial<SessionPromptInput> = {}) {
    const before = test.teachers().length
    const count = (await status(sessionID)).count
    test.reply(marker, result)
    await prompt(sessionID, extra.text ?? marker, extra)
    await test.until(() => test.teachers().length > before, "isolated teacher request")
    await test.until(async () => (await status(sessionID)).pending === 0, "teacher job completion")
    assert.equal(test.teachers().length, before + 1, "One admission must cause exactly one analysis")
    const current = await status(sessionID)
    const expected = Array.isArray(result) && result.length > 0 ? 1 : 0
    assert.equal(current.count, count + expected)
    assert.equal(Boolean(current.error), typeof result === "string", "Malformed results must differ from clean English")
    const request = test.teachers().at(-1)!
    assert.doesNotMatch(JSON.stringify(request.wire), /EARLIER_CORRECTION_SENTINEL/)
    if (expected) {
      const latest = (await view(sessionID)).comment!
      assert.deepEqual(latest.corrections, result)
      await test.until(() => test.corrected.some(event => event.data.commentID === latest.id), "correction event after publication")
      assert.equal(test.corrected.filter(event => event.data.commentID === latest.id).length, 1)
    }
    return request
  }

  async function holdTeacher(sessionID: string, marker: string) {
    test.reply(marker, [correction], true)
    await prompt(sessionID, marker)
    const request = await test.until(() => test.held(marker), "held teacher request")
    assert.ok((await status(sessionID)).pending > 0)
    return request
  }

  async function assertSilent(action: () => Promise<unknown>) {
    const before = test.teachers().length
    const notices = test.corrected.length
    await action()
    await test.quiet()
    assert.equal(test.teachers().length, before, "Excluded input caused analysis")
    assert.equal(test.corrected.length, notices, "Silent input caused a correction event")
  }

  return {
    test, status, view, list, toggle, pluginKV, assertSetting, emptyHistory,
    create, waitForCoding, prompt, analyze, holdTeacher, assertSilent,
  }
}

export type SessionSteps = ReturnType<typeof sessionSteps>
