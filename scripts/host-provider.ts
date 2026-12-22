import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Correction } from "../src/contracts.ts"

export const providerID = "english-smoke-fixture"
const hostRevision = "e78283a2217c8c7501c5b45a4687ab1781f8e8c2"
export const headerEvidence = {
  revision: hostRevision,
  session: `https://github.com/anomalyco/opencode/blob/${hostRevision}/packages/core/src/session/model-request.ts`,
  stateless: `https://github.com/anomalyco/opencode/blob/${hostRevision}/packages/core/src/generate.ts`,
}
const teacherContract = "Required plugin contract, regardless of customized teaching guidance:"
type WireMessage = { role: string; content: unknown }
export type Wire = {
  model: string
  messages?: WireMessage[]
  input?: WireMessage[]
  reasoning?: { effort?: string }
  stream?: boolean
  tools?: unknown[]
  [key: string]: unknown
}
export type Captured = {
  kind: "teacher" | "coding"
  wire: Wire
  sessionID?: string
  attribution: string
  closed: boolean
  finished: boolean
}
type Reply = { text: string; held: boolean } | { status: 400 | 401 }
type Hold = { response: ServerResponse; finish(): void; captured: Captured }

async function capture(request: IncomingMessage): Promise<Captured> {
  assert.equal(request.method, "POST", "Unexpected fake-provider method")
  let raw = ""
  for await (const chunk of request.setEncoding("utf8")) {
    raw += chunk
    assert.ok(raw.length < 4 * 1024 * 1024, "Fake-provider request exceeded bound")
  }
  const wire = JSON.parse(raw) as Wire
  const responses = wire.model === "responses"
  assert.equal(request.url, responses ? "/v1/responses" : "/v1/chat/completions", "Unexpected fake-provider route")
  assert.ok(Array.isArray(responses ? wire.input : wire.messages), "Missing native messages")
  assert.equal(responses ? wire.messages : wire.input, undefined)
  const sessionID = request.headers["x-opencode-session-id"]?.toString()
  const attribution = request.headers["x-opencode-session"]?.toString()
  assert.ok(typeof attribution === "string" && attribution.startsWith("ses"), "Missing request attribution header")
  assert.equal(JSON.stringify(wire).includes(teacherContract), !sessionID, "Session header and fixed teacher contract disagree")
  return { wire, kind: sessionID ? "coding" : "teacher", sessionID, attribution, closed: false, finished: false }
}

function assertTeacherIsolation(request: IncomingMessage, wire: Wire) {
  for (const header of [
    "x-opencode-session-id", "x-opencode-parent-session-id", "x-opencode-project",
    "x-session-affinity", "x-session-id", "x-parent-session-id",
  ]) {
    assert.equal(request.headers[header], undefined, `Teacher received coding context in ${header}`)
  }
  const messages = wire.messages ?? wire.input!
  assert.equal(messages.length, 1, "Teacher received conversation context")
  if (wire.input) assert.equal(wire.store, false, "Responses fixture asked to store the teacher interaction")
  const { role, content } = messages[0]
  assert.equal(role, "user", "Teacher has an unexpected role")
  const type = wire.input ? "input_text" : "text"
  assert.ok(typeof content === "string" || (Array.isArray(content)
    && content.every(part => part && typeof part === "object" && part.type === type && typeof part.text === "string")), "Teacher received non-text parts")
  const prompt = typeof content === "string" ? content : content.map(part => part.text).join("")
  const [instructions, message, extra] = prompt.split("ISOLATED_MESSAGE_JSON:\n")
  assert.ok(instructions.includes(teacherContract), "Teacher request lost its fixed contract")
  assert.equal(extra, undefined, "Teacher request has an ambiguous message boundary")
  assert.equal(typeof JSON.parse(message), "string", "Teacher input must be one JSON string")
  assert.equal(wire.tools?.length ?? 0, 0, "Teacher received tools")
  for (const key of ["tool_choice", "previous_response_id", "conversation", "conversation_id", "metadata", "instructions"]) {
    assert.equal(wire[key], undefined, `Unexpected teacher request field: ${key}`)
  }
  assert.doesNotMatch(JSON.stringify(wire), /PRIOR_CONTEXT_SENTINEL|ASSISTANT_CONTEXT_SENTINEL|REPOSITORY_INSTRUCTIONS_SENTINEL|ATTACHMENT_SENTINEL|SESSION_METADATA_SENTINEL|EARLIER_CORRECTION_SENTINEL|LEGACY_CORRECTION_ONLY_SENTINEL|TOAST_CONTENT_SENTINEL|data:image|image_url|tool_calls/)
}

function complete(response: ServerResponse, captured: Captured, text: string) {
  if (response.destroyed || response.writableEnded) return
  const envelope = { id: `fixture-${randomUUID()}`, created: 1, model: captured.wire.model }
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  const message = { role: "assistant", content: text }
  if (captured.wire.input) {
    const item = { type: "message", id: `msg_${randomUUID()}`, role: "assistant" }
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const event of [
      { type: "response.output_item.added", item },
      { type: "response.output_text.delta", item_id: item.id, delta: text.slice(0, 7) },
      { type: "response.output_text.delta", item_id: item.id, delta: text.slice(7) },
      { type: "response.output_item.done", item: { ...item, content: [{ type: "output_text", text }] } },
      { type: "response.completed", response: { id: envelope.id } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    response.end()
  } else if (captured.wire.stream) {
    const chunk = { ...envelope, object: "chat.completion.chunk" }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`)
    response.end("data: [DONE]\n\n")
  } else {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      ...envelope, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage,
    }))
  }
  captured.finished = true
}

export function syntheticProvider(apiKey: string, fail: (error: unknown) => void) {
  const requests: Captured[] = []
  const replies = new Map<string, Reply>()
  const analyzed = new Set<string>()
  const holds = new Map<string, Hold>()
  const teachers = () => requests.filter(request => request.kind === "teacher")

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(401).end()
      return
    }
    const captured = await capture(request)
    assert.ok(requests.length < 150, "Unexpected model-call loop")
    requests.push(captured)
    response.on("close", () => { captured.closed = true })
    let text = "Synthetic assistant response. ASSISTANT_CONTEXT_SENTINEL."
    let holdKey: string | undefined
    if (captured.kind === "teacher") {
      assertTeacherIsolation(request, captured.wire)
      const serialized = JSON.stringify(captured.wire)
      const matches = [...replies.keys()].filter(key => serialized.includes(key))
      assert.equal(matches.length, 1, "Teacher did not isolate exactly one submitted input")
      const marker = matches[0]
      assert.ok(!analyzed.has(marker), "Teacher replayed an already analyzed fixture input")
      analyzed.add(marker)
      const reply = replies.get(marker)!
      if ("status" in reply) {
        // Content filters must win over the provider's generic retry hint.
        if (reply.status === 400) response.setHeader("x-should-retry", "true")
        const code = reply.status === 400 ? "content_filter" : "authentication_error"
        response.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: code, code, message: "PRIVATE_PROVIDER_DIAGNOSTIC" },
        }))
        captured.finished = true
        return
      }
      text = reply.text
      if (reply.held) holdKey = marker
    } else if (JSON.stringify(captured.wire.messages?.at(-1) ?? "").includes("coding hold")) {
      holdKey = `coding:${captured.sessionID}`
    }
    const finish = () => complete(response, captured, text)
    if (holdKey === undefined) return finish()
    assert.ok(!holds.has(holdKey), "Duplicate held request")
    holds.set(holdKey, { response, finish, captured })
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      fail(error)
      if (!response.headersSent) response.writeHead(500)
      response.end("Synthetic provider contract failed")
    })
  })
  server.on("error", fail)
  server.requestTimeout = 45_000
  server.headersTimeout = 10_000

  return {
    async listen(signal: AbortSignal) {
      signal.throwIfAborted()
      server.listen(0, "127.0.0.1")
      try { await once(server, "listening", { signal }) }
      catch (error) {
        // Aborting once() only removes the listener; the pending bind can still succeed.
        server.close()
        throw error
      }
      const address = server.address()
      assert.ok(address && typeof address === "object")
      const model = {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, limit: { context: 100_000, output: 4096 },
        variants: [{ id: "low", settings: { reasoningEffort: "low" } }, { id: "high", settings: { reasoningEffort: "high" } }],
      }
      return {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey, encoding: "none", transport: "http" },
        models: {
          source: model, teacher: model, disabled: { ...model, disabled: true },
          responses: {
            ...model, package: "@opencode/ai/providers/openai-compatible/responses",
            variants: [...model.variants, { id: "persistent", settings: { reasoningEffort: "disabled" } }],
          },
        },
      }
    },
    async close() {
      if (!server.listening) return
      const closed = new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
      for (const hold of holds.values()) hold.response.destroy()
      server.closeAllConnections()
      await closed
    },
    controls: {
      requests, teachers,
      reject(marker: string, status: 400 | 401) { replies.set(marker, { status }) },
      reply(marker: string, corrections: Correction[] | string, held = false) {
        assert.ok(!replies.has(marker), "Fixture markers must be unique")
        replies.set(marker, { text: typeof corrections === "string" ? corrections : JSON.stringify({ corrections }), held })
      },
      held(marker: string) { return holds.get(marker)?.captured },
      release(marker: string) {
        const hold = holds.get(marker)
        assert.ok(hold, "No held request")
        hold.finish()
      },
      assertAttribution() {
        const codingIDs = new Set(requests.filter(request => request.kind === "coding")
          .flatMap(request => [request.sessionID, request.attribution]))
        const teacherIDs = teachers().map(request => request.attribution)
        assert.equal(new Set(teacherIDs).size, teacherIDs.length, "Teacher requests reused stateless attribution")
        assert.ok(teacherIDs.every(id => !codingIDs.has(id)), "Teacher request reused a coding session ID or affinity")
      },
    },
  }
}
