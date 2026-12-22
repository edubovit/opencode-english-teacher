import assert from "node:assert/strict"
import test from "node:test"
import { admissionFromEvent, admittedText, MAX_INPUT } from "../src/admission.ts"
import { parseCorrections } from "../src/analysis.ts"
import { prepareText } from "../src/filter.ts"

const location = { directory: "project" }

function inboxEvent(payload: object, type = "user") {
  return {
    id: "evt_21", type: "session.inbox.enqueued", created: 100, location, durable: { seq: 21 },
    data: { sessionID: "one", inboxID: "message", item: { type, payload } },
  }
}

test("each enqueue requires its own event ID even when a cancelled inbox ID is reused", () => {
  const event = inboxEvent({ text: "The example gives advices." })
  const first = admissionFromEvent(event, location)
  const next = admissionFromEvent({ ...event, id: "evt_23", durable: { seq: 23 } }, location)
  assert.equal(first?.id, "evt_21")
  assert.equal(next?.id, "evt_23")
  assert.equal(first?.inboxID, "message")
  assert.equal(next?.inboxID, "message")
  for (const id of [undefined, "", 21, "a".repeat(201)]) {
    assert.equal(admissionFromEvent({ ...event, id }, location), undefined)
    assert.equal(admissionFromEvent({ ...event, data: { ...event.data, inboxID: id } }, location), undefined)
  }
})

test("admission accepts only same-location user text and excludes attachment bodies and mentions", () => {
  const payload = {
    text: "Please @agent check #skill and @file. This gives advices.",
    agents: [{ name: "agent", mention: { start: 7, end: 13, text: "@agent" } }],
    skills: [{ name: "skill", text: "SECRET_SKILL", mention: { start: 20, end: 26, text: "#skill" } }],
    files: [{ data: "SECRET_FILE", description: "SECRET_DESCRIPTION", mention: { start: 31, end: 36, text: "@file" } }],
  }
  const event = inboxEvent(payload)
  const selected = admissionFromEvent(event, location)
  assert.ok(selected)
  assert.equal(selected.text, "Please [omitted] check [omitted] and [omitted]. This gives advices.")
  assert.doesNotMatch(JSON.stringify(selected), /SECRET/)
  assert.equal(admissionFromEvent(event, { directory: "other" }), undefined)
  assert.equal(admissionFromEvent(event, { ...location, workspaceID: "different-workspace" }), undefined)
  assert.equal(admissionFromEvent({ ...event, location: undefined }, location), undefined)
  for (const type of ["synthetic", "compaction", "move", "assistant", "tool", "shell"]) {
    assert.equal(admissionFromEvent(inboxEvent(payload, type), location), undefined, type)
  }
  assert.equal(admissionFromEvent({ ...event, type: "session.message.updated" }, location), undefined)
})

test("run and Mini append text files to the prompt, outside the structured attachments", () => {
  const body = "中 @doc gives advices."
  const file = '<file name="private.md">\n@doc\n</file>\nStill private prose.\n</file>'
  const text = `${body}\n\n${file}\n\n<file name="other.txt">\nMore private prose.\n</file>`
  assert.equal(admittedText({ text }), body)
  const files = [{ mention: { start: 3, end: 7, text: "@doc" } }]
  const selected = admissionFromEvent(inboxEvent({ text, files }), location)
  assert.equal(selected?.text, "中 [omitted] gives advices.")
  assert.equal(selected?.sourceLength, text.length)
  assert.equal(admissionFromEvent(inboxEvent({ text: `\n\n${file}` }), location), undefined)
  const report = "## Rewind (800×640 pt, frames 12..30, 0.30s)"
  assert.equal(admittedText({ text: `${body}\n\n<file name="trace.md">\n\n${report}\n</file>` }), body)
  const example = 'How do I use <file name="example"> in this document?'
  assert.equal(admittedText({ text: example }), example)
})

test("ACP embedded text resources have no end marker; keep only the preceding user prose", () => {
  const body = "This example gives advices."
  for (const label of ["/src/a.ts:12", "C:/my notes.txt", "untitled:notes", "mcp://context/report"]) {
    const resource = `[${label}]\nPrivate resource.\n\nStill private.`
    assert.equal(admissionFromEvent(inboxEvent({ text: resource }), location), undefined)
    assert.equal(admittedText({ text: `${body}\n${resource}` }), body)
  }
  const prose = `[My example]\n[Note: this is mine]\n[the guide](https://example.com)\n${body}`
  assert.equal(admittedText({ text: prose }), prose)
})

test("agent prompts to a root are excluded even from itself or a child; sibling user prompts remain eligible", () => {
  const text = "This example gives advices."
  for (const sessionID of ["one", "child", "other-root"]) {
    const event = inboxEvent({ text, metadata: { sessionOrigin: { sessionID } } })
    assert.equal(admissionFromEvent(event, location), undefined, sessionID)
  }
  const sibling = inboxEvent({ text })
  assert.equal(admissionFromEvent({ ...sibling, id: "evt_22" }, location)?.text, text)
})

test("unrelated metadata cannot replace canonical text or suppress ordinary prose", () => {
  const text = "The user referenced this example.\nThis gives advices."
  const metadata = { editor: "tui", sessionOrigin: { name: "unrelated" }, displayText: "SECRET_TITLE", sessionID: "one" }
  const selected = admissionFromEvent(inboxEvent({ text, metadata }), location)
  assert.equal(selected?.text, text)
  assert.doesNotMatch(JSON.stringify(selected), /SECRET/)
})

test("Desktop quotes, path references and note context stay out of the verified composer text", () => {
  const displayText = "Please check @draft. The desktop example gives advices."
  const text = `> Private quote.\n\n${displayText}\nAttached file (@draft): \`/fixture/private.txt\`\nThe user referenced the private page.`
  const metadata = {
    displayText,
    comments: [
      { type: "quote", text: "Private quote." },
      { type: "note", origin: "browser", label: "Private", subject: "the private page", comment: "" },
    ],
    attachments: [{
      name: "private.txt", mime: "text/plain", path: "/fixture/private.txt",
      mentions: [{ start: 13, end: 19, text: "@draft" }],
    }],
  }
  const selected = admissionFromEvent(inboxEvent({ text, metadata }), location)
  assert.equal(selected?.text, "Please check [omitted]. The desktop example gives advices.")
  assert.equal(selected?.sourceLength, text.length)
  assert.doesNotMatch(JSON.stringify(selected), /private|draft|fixture|Attached file|The user referenced/i)
  for (const value of [undefined, "", "Private quote.", "Please check", "Unrelated prose.", text]) {
    assert.equal(admissionFromEvent(inboxEvent({ text, metadata: { ...metadata, displayText: value } }), location), undefined)
  }
})

test("Desktop mention offsets apply to the typed body even when quotes repeat the label", () => {
  const displayText = "Please check @doc and @doc (@doc).\nThis gives advices."
  const text = [
    "From private chat:\n> First @doc\n>\n> Second\n\nPrivate response.",
    "> Another quote.",
    `${displayText}\nAttached file: \`/private/doc\`\n` +
      "The user made the following comment regarding lines 2 through 5 of src/private.ts: Private comment.\n" +
      "The user made the following comment regarding button @e2: Private note.",
  ].join("\n\n")
  const metadata = {
    displayText,
    comments: [
      { path: "src/private.ts", selection: { startLine: 2, endLine: 5 }, comment: "Private comment.", preview: "SECRET" },
      { type: "quote", text: "First @doc\n\nSecond", source: { subject: "private chat" }, comment: "Private response." },
      { type: "quote", text: "Another quote." },
      { type: "note", origin: "browser", label: "Private", subject: "button", comment: "Private note." },
    ],
    attachments: [{ path: "/private/doc", mentions: [{ start: 22, end: 26, text: "@doc" }, { start: 28, end: 32, text: "@doc" }] }],
  }
  const files = [{ data: "SECRET", mention: { start: 13, end: 17, text: "@doc" } }]
  const selected = admissionFromEvent(inboxEvent({ text, metadata, files }), location)
  assert.equal(selected?.text, "Please check [omitted] and [omitted] ([omitted]).\nThis gives advices.")
  assert.doesNotMatch(JSON.stringify(selected), /private|SECRET|@doc|quote/i)
})

test("Desktop rewrites session titles to inline IDs before computing attachment offsets", () => {
  const token = "@session:ses_0123456789abcdefghijklmnop"
  const body = `Compare ${token} and ${token} with @doc. This gives advices.`
  const displayText = "Compare @Private first title and @Secret second title with @doc. This gives advices."
  const start = body.indexOf("@doc")
  const files = [{ mention: { start, end: start + 4, text: "@doc" } }]
  const metadata = { displayText, comments: [], attachments: [] }
  const expected = "Compare [omitted] and [omitted] with [omitted]. This gives advices."
  assert.equal(admissionFromEvent(inboxEvent({ text: body, metadata, files }), location)?.text, expected)
  const quoted = {
    text: `> Private quote.\n\n${body}`,
    metadata: { ...metadata, comments: [{ type: "quote", text: "Private quote." }] },
    files,
  }
  assert.equal(admissionFromEvent(inboxEvent(quoted), location)?.text, expected)
  assert.equal(admissionFromEvent(inboxEvent({ text: token }), location), undefined)
  for (const text of [body + "\nPrivate suffix.", `Private prefix.\n${body}`, body.replace(" and ", " or ")]) {
    assert.equal(admissionFromEvent(inboxEvent({ text, metadata, files }), location), undefined)
  }
})

test("Desktop notes do not consume matching words inside verified user prose", () => {
  const displayText = "This gives advices.\nThe user referenced my example."
  const text = `${displayText}\nThe user referenced the private page.`
  const comments = [{ type: "note", subject: "the private page", comment: "" }]
  const metadata = { displayText, comments, attachments: [] }
  assert.equal(admissionFromEvent(inboxEvent({ text, metadata }), location)?.text, displayText)
  assert.equal(admissionFromEvent(inboxEvent({ text, metadata: { ...metadata, comments: [] } }), location), undefined)
})

test("Desktop attachment-only, ambiguous or inconsistent context is skipped", () => {
  const displayText = "This gives advices."
  const attachment = { path: "/private/doc" }
  const metadata = { displayText, comments: [], attachments: [attachment] }
  const line = "Attached file: `/private/doc`"
  const text = `${displayText}\n${line}`
  const mention = { start: 0, end: 4, text: "@doc" }
  assert.equal(admissionFromEvent(inboxEvent({ text, metadata }), location)?.text, displayText)
  for (const payload of [
    { text: line, metadata: { ...metadata, displayText: "" } },
    { text: `@doc\n${line}`, metadata: { ...metadata, displayText: "@doc", attachments: [{ ...attachment, mentions: [mention] }] } },
    { text: `> Private.\n\n${displayText}`, metadata: { displayText, comments: [{ type: "quote", text: "Private.", comment: displayText }] } },
    { text: `Unverified prefix.\n${text}`, metadata },
    { text: `${text}\nUnverified suffix.`, metadata },
    { text, metadata: { ...metadata, attachments: [] } },
    { text, metadata: { ...metadata, attachments: [{ path: "/different" }] } },
    { text, metadata: { ...metadata, attachments: [{ ...attachment, mentions: [mention] }] } },
    { text, metadata: { ...metadata, attachments: [{ ...attachment, mentions: Array(129).fill(mention) }] } },
    { text: `${displayText}\nThe user referenced private data.`, metadata: { displayText, comments: [{ type: "unknown" }] } },
  ]) {
    assert.equal(admissionFromEvent(inboxEvent(payload), location), undefined)
  }
})

test("Desktop Rewind supplies its generated summary as the display text", () => {
  const displayText = "Generated diagnostics include private window titles."
  const attachments = [
    { name: "contact.png", mime: "image/png", path: "/fixture/contact.png" },
    { name: "trace.jsonl", mime: "application/x-ndjson", path: "/fixture/trace.jsonl" },
  ]
  const text = `${displayText}\nAttached file: \`/fixture/contact.png\`\nAttached file: \`/fixture/trace.jsonl\``
  assert.equal(admissionFromEvent(inboxEvent({ text, metadata: { displayText, attachments, comments: [] } }), location), undefined)
  const report = "## Rewind (800×640 pt, frames 12..30, 0.30s)\n- frame 13: Private element label"
  for (const text of [report, `Why it jumps?\n\n${report}`]) {
    assert.equal(admissionFromEvent(inboxEvent({ text }), location), undefined)
  }
  const discussion = "## Rewind\nWhy it jumps?"
  assert.equal(admissionFromEvent(inboxEvent({ text: discussion }), location)?.text, discussion)
})

test("native automation, goal kickoffs, maintenance transcripts and command templates are not writing samples", () => {
  const select = (text: string, metadata = {}) => admissionFromEvent(inboxEvent({ text, metadata }), location)
  const text = "The event data contains prose generated by a remote service."
  for (const metadata of [
    { automation: { id: "timer", run: 1, name: "watch", dueAt: 100, late: false } },
    { source: "goal", goalID: "goal" },
  ]) {
    assert.equal(select(text, metadata), undefined)
  }
  for (const opening of [
    "Daily memory maintenance. Nobody is watching; don't ask questions.",
    "Daily maintenance of your personal workspace. Nobody is watching; don't ask questions.",
  ]) {
    const transcript = `${opening}\n\nWork only inside the home workspace.\n\n` +
      "<conversations>\n<conversation title=\"Private\">\nuser: confidential previous message\n" +
      "assistant: confidential response\n</conversation>\n</conversations>"
    assert.equal(select(transcript), undefined)
  }
  for (const template of [
    "Create or update `AGENTS.md` for this repository.\n\nThe goal is a compact instruction file that helps future OpenCode sessions avoid mistakes and ramp up quickly.",
    "You are a code reviewer. Your job is to review code changes and provide actionable feedback.\r\n\r\n---\r\n\r\nInput: this commit",
    "Manage this project's automations.\n\nRequest: list my timers",
  ]) {
    assert.equal(select(template), undefined, template)
  }
  const prose = "Create or update `AGENTS.md` for this repository.\n\nThis gives advices."
  assert.equal(select(prose)?.text, prose)
  assert.equal(select(text, { editor: "tui", automation: false })?.text, text)
})

test("mention redaction does not mistake terminal editor offsets for UTF-16 slice indices", () => {
  const text = "中 @private-file gives advices."
  assert.equal(admittedText({ text, files: [{ mention: { start: 3, end: 16, text: "@private-file" } }] }),
    "中 [omitted] gives advices.")
  assert.equal(admittedText({ text: "@file @file gives advices.", files: [{ mention: { start: 6, end: 11, text: "@file" } }] }),
    "@file [omitted] gives advices.")
  const nested = {
    text: "中文 @home/guides/intro.md#10-20 gives advices.",
    files: [{
      uri: "file:///refs/home/guides/intro.md?start=10&end=20", name: "home/guides/intro.md#10-20",
      mention: { start: 5, end: 32, text: "@home/guides/intro.md#10-20" },
    }],
  }
  assert.equal(admissionFromEvent(inboxEvent(nested), location)?.text, "中文 [omitted] gives advices.")
})

test("unresolvable and oversized mention input is skipped without exposing detached labels", () => {
  assert.equal(admittedText({ text: "text", agents: [{ mention: { start: -1, end: 2, text: "absent" } }] }), "")
  const text = "@file @file gives advices."
  for (const label of ["@file", "@other", "", "x".repeat(MAX_INPUT + 1)]) {
    assert.equal(admittedText({ text, agents: [{ mention: { start: 2, end: 7, text: label } }] }), "")
  }
  assert.equal(admittedText({ text: "a".repeat(MAX_INPUT + 1) }), "")
  assert.equal(admittedText({ text, files: Array(1000).fill({ mention: { start: 0, end: 5, text: "@file" } }) }), "")
})

test("mention gaps cannot become contiguous correction targets", () => {
  const text = prepareText(admittedText({
    text: "This gives @file advices.",
    files: [{ mention: { start: 11, end: 16, text: "@file" } }],
  }))
  assert.equal(text, "This gives [omitted] advices.")
  for (const original of ["gives   advices", "gives [omitted] advices"]) {
    const corrections = [{ original, replacement: "gives advice" }]
    assert.throws(() => parseCorrections(JSON.stringify({ corrections }), text))
  }
})
