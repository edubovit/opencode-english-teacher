import assert from "node:assert/strict"
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_TEACHER_PROMPT } from "../src/analysis.ts"
import { fixture, png, providerID } from "./host-fixture.ts"
import type { Correction, ModelRef } from "../src/contracts.ts"
import { isSessionNotFoundError, type SessionPromptInput } from "@opencode/client"

const args = process.argv.slice(2)
assert.ok(args.every(arg => ["--pack", "--tui"].includes(arg) || arg.startsWith("--upgrade-from=") || !arg.startsWith("--")), "Usage: host-smoke.ts [--pack] [--tui] [--upgrade-from=old030Directory] [pluginDirectory]")
const paths = args.filter(arg => !arg.startsWith("--"))
assert.ok(paths.length <= 1, "Only one plugin directory may be supplied")
const upgradeArg = args.find(arg => arg.startsWith("--upgrade-from="))
const upgradeFrom = upgradeArg?.slice("--upgrade-from=".length)
assert.ok(upgradeArg === undefined || upgradeFrom, "Supply the old 0.3.0 plugin directory")
const test = await fixture({ plugin: paths[0], pack: args.includes("--pack"), upgradeFrom })
let passed = false
let failure: unknown
const correction: Correction = { original: "gives advices", replacement: "gives advice", explanation: "Advice is uncountable. EARLIER_CORRECTION_SENTINEL." }
const sourceModel: ModelRef = { providerID, id: "source", variant: "high" }
const status = (sessionID: string) => test.rpc.status({ sessionID }, test.rpcOptions)
const view = (sessionID: string) => test.rpc.view({ sessionID }, test.rpcOptions)
const toggle = (sessionID: string, enabled: boolean) => test.rpc.setEnabled({ sessionID, enabled }, test.rpcOptions)
const pluginKV = () => JSON.stringify(test.teacherRecords())
const unavailable = (error: unknown) => Boolean(error && typeof error === "object" && "type" in error && error.type === "unavailable")
const emptyHistory = async (sessionID: string) => {
  const current = await status(sessionID)
  assert.equal(current.count, 0)
  assert.equal(current.pending, 0)
  assert.deepEqual(await view(sessionID), { status: current, comment: null, position: 0, total: 0 })
  assert.deepEqual(await test.rpc.list({ sessionID }, test.rpcOptions), { items: [], next: null, total: 0 })
}
const create = async (title: string, parentID?: string, model: ModelRef = sourceModel) => (await test.client.session.create({
  title: `Synthetic ${title}`, location: { directory: test.workspace }, model, ...(parentID ? { parentID } : {}),
  metadata: { sentinel: "SESSION_METADATA_SENTINEL" },
})).id
const prompt = async (sessionID: string, text: string, extra: Partial<SessionPromptInput> = {}) => {
  const admitted = await test.client.session.prompt({ ...extra, sessionID, text })
  await test.client.session.wait({ sessionID })
  assert.equal((await test.client.session.get({ sessionID })).outcome, "succeeded", "Coding assistant failed")
  return admitted
}
const analyze = async (sessionID: string, marker: string, result: Correction[] | string = [correction], extra: Partial<SessionPromptInput> = {}) => {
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
const assertSilent = async (action: () => Promise<unknown>) => {
  const before = test.teachers().length
  const notices = test.corrected.length
  await action()
  await test.quiet()
  assert.equal(test.teachers().length, before, "Excluded input caused analysis")
  assert.equal(test.corrected.length, notices, "Silent input caused a correction event")
}

try {
  if (upgradeFrom) {
    test.stage("upgrade from production 0.3.0 using the same private database")
    const enabled = await create("old explicit on")
    const disabled = await create("old explicit off")
    const implicit = await create("old implicit default")
    const legacyCorrection = [{ ...correction, explanation: "LEGACY_CORRECTION_ONLY_SENTINEL." }]
    await toggle(enabled, true)
    await analyze(enabled, "The old fig example gives advices.", legacyCorrection)
    await analyze(enabled, "The old melon example gives advices.", legacyCorrection)
    await analyze(disabled, "The old lily example gives advices.", legacyCorrection)
    await toggle(disabled, false)
    await analyze(implicit, "The old fern example gives advices.", legacyCorrection)
    const oldPage = await test.rpc.list({ sessionID: enabled, limit: 1 }, test.rpcOptions)
    assert.ok(oldPage.next)
    assert.ok(test.teacherRecords().some(row => String(row.value).includes("LEGACY_CORRECTION_ONLY_SENTINEL")), "Old production plugin did not write the legacy fixture")
    await assertSilent(async () => {
      await test.upgrade()
      for (const id of [enabled, disabled, implicit]) await emptyHistory(id)
      assert.equal((await status(enabled)).enabled, true)
      assert.equal((await status(enabled)).overridden, true)
      assert.equal((await status(disabled)).enabled, false)
      assert.equal((await status(disabled)).overridden, true)
      assert.equal((await status(implicit)).enabled, true)
      assert.equal((await status(implicit)).overridden, false)
      assert.equal((await test.rpc.view({ sessionID: enabled, id: oldPage.items[0].id }, test.rpcOptions)).comment, null)
      await assert.rejects(test.rpc.list({ sessionID: enabled, cursor: oldPage.next! }, test.rpcOptions), unavailable)
      await test.until(() => !test.teacherRecords().some(row => /:v1\/(?:session|owners)\//.test(String(row.key)) || String(row.value).includes("LEGACY_CORRECTION_ONLY_SENTINEL")), "old recognized teacher KV removed")
    })
    await assertSilent(() => prompt(disabled, "The still disabled old lilac example gives advices."))
    await analyze(enabled, "The upgraded chestnut example gives advices.")
    assert.equal((await test.rpc.view({ sessionID: enabled, id: oldPage.items[0].id }, test.rpcOptions)).comment!.id, (await view(enabled)).comment!.id)
    test.checks.push("real 0.3.0 records removed from logical plugin KV without restoring comments or cursor; explicit true/false settings and implicit default work after upgrade; no teacher replay, new admission produces the first current comment")
  }

  test.stage("production discovery, authenticated RPC and independent settings")
  const root = await create("orchard session")
  const other = await create("independent session")
  assert.equal((await status(root)).enabled, true)
  assert.equal((await status(root)).overridden, false)
  const beforeToggle = pluginKV()
  const unauthorized = await fetch(`${test.url}/api/rpc/english-teacher/status`, {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { sessionID: root } }), signal: AbortSignal.timeout(10_000),
  })
  assert.equal(unauthorized.status, 401)
  assert.equal((await toggle(root, false)).overridden, true)
  assert.equal((await status(other)).enabled, true)
  await assertSilent(() => prompt(root, "The prior example is a synthetic baseline. PRIOR_CONTEXT_SENTINEL."))
  await assertSilent(() => toggle(root, true))
  test.checks.push("production server/TUI discovery; native RPC authentication; independent persisted toggle; enabling does not backfill")

  test.stage("single-message wire isolation and RAM correction history")
  const settingsOnly = pluginKV()
  assert.ok(settingsOnly !== beforeToggle, "Missing positive control: explicit setting in private plugin KV")
  const firstWire = await analyze(root, "The orchard example gives advices.", [correction], {
    text: [
      "The orchard example gives advices.",
      "`Copied multiline\nsecret code phrase`",
      '[link]:\n  /private\n  "private reference title"',
      '![private image description](report_(1).jpg "private title")',
      "  [ERROR] private diagnostic",
      "- `sample`\n    ~~~text\n    private list code\n    ~~~",
    ].join("\n"),
    files: [{ uri: png, name: "ATTACHMENT_SENTINEL.png", description: "ATTACHMENT_SENTINEL description" }],
  })
  const excluded = ["secret code phrase", "private reference title", "private image description", "private title", "private diagnostic", "private list code"]
  const teacherText = JSON.stringify(firstWire.wire)
  for (const sentinel of excluded) assert.ok(!teacherText.includes(sentinel), `Teacher received excluded text: ${sentinel}`)
  assert.equal(firstWire.wire.model, "source")
  assert.equal(firstWire.wire.reasoning_effort, "high")
  const coding = test.requests.filter(request => request.sessionID === root).at(-1)!
  const codingText = JSON.stringify(coding.wire)
  assert.ok(coding.wire.tools?.length, "Isolation control missing: coding tools")
  for (const sentinel of ["PRIOR_CONTEXT_SENTINEL", "ASSISTANT_CONTEXT_SENTINEL", "REPOSITORY_INSTRUCTIONS_SENTINEL", "image_url", ...excluded]) {
    assert.ok(codingText.includes(sentinel), `Isolation control missing from coding request: ${sentinel}`)
  }
  const first = (await view(root)).comment!
  assert.deepEqual(first.model, sourceModel)
  assert.ok(pluginKV() === settingsOnly, "A completed correction changed durable plugin KV")
  assert.equal((await test.client.session.list({ parentID: root })).data.length, 0, "Teacher created helper sessions")
  const history = await test.client.session.context({ sessionID: root })
  assert.equal(history.filter(message => message.type === "user").length, 2)
  assert.ok(!JSON.stringify(history).includes("EARLIER_CORRECTION_SENTINEL"), "Teacher wrote into coding history")
  test.checks.push("captured teacher wire: one text-only message, no history/instructions/media/tools/metadata/corrections; inherited model and variant; no helper/session writes; positive-control private plugin KV unchanged by correction")

  test.stage("clean and malformed results remain out of commented history")
  const notices = test.corrected.length
  await analyze(root, "The clean birch example is already correct.", [])
  assert.equal(test.corrected.length, notices)
  assert.equal((await view(root)).comment?.id, first.id)
  await analyze(root, "The malformed cedar example gives advices.", "not a supported JSON result")
  assert.equal(test.corrected.length, notices)
  assert.equal((await test.rpc.list({ sessionID: root }, test.rpcOptions)).total, 1)
  test.checks.push("empty response is silent; malformed result exposes error without retry, notification or history row; coding prompt succeeds")

  test.stage("global teacher prompt creation, customization, and recovery")
  const teacherFile = join(test.root, "config", "opencode", "english-teacher.md")
  assert.equal((await readFile(teacherFile, "utf8")).trim(), DEFAULT_TEACHER_PROMPT)
  const custom = DEFAULT_TEACHER_PROMPT + "\nCUSTOM_TEACHING_SENTINEL: emphasize verb agreement.\n"
  await writeFile(teacherFile, custom)
  const customized = await analyze(root, "The custom teaching pear example is already correct.", [])
  assert.ok(JSON.stringify(customized.wire).includes("CUSTOM_TEACHING_SENTINEL"))
  assert.equal(await readFile(teacherFile, "utf8"), custom)
  await unlink(teacherFile)
  await analyze(root, "The restored teaching peach example is already correct.", [])
  assert.equal((await readFile(teacherFile, "utf8")).trim(), DEFAULT_TEACHER_PROMPT)
  await writeFile(teacherFile, "")
  await assertSilent(async () => {
    await prompt(root, "The empty prompt apricot example is already correct.")
    await test.until(async () => /prompt/i.test((await status(root)).error ?? ""), "prompt file failure is visible")
  })
  assert.equal(await readFile(teacherFile, "utf8"), "")
  await writeFile(teacherFile, DEFAULT_TEACHER_PROMPT + "\n")
  await analyze(root, "The recovered teaching plum example is already correct.", [])
  test.checks.push("global prompt initialized once, edits reach isolated requests without reload, deletion recreates defaults, empty file fails visibly without overwrite or provider call")

  test.stage("root-only eligibility and locally excluded inputs")
  const child = await create("child session", root)
  assert.equal((await status(child)).eligible, false)
  await assertSilent(() => prompt(child, "The child example gives advices."))
  await assertSilent(async () => {
    await test.client.session.synthetic({ sessionID: root, text: "The synthetic notification gives advices.", resume: false })
  })
  for (const text of ["```ts\nconst copied = 'gives advices';\n```", "Это синтетический пример без английского текста."]) {
    await assertSilent(() => prompt(root, text))
  }
  await assertSilent(() => prompt(root, "The synthetic automation task gives advices.", { metadata: { automation: { id: "fixture", run: 1 } } }))
  await assertSilent(() => prompt(root, "The synthetic goal kickoff gives advices.", { metadata: { source: "goal", goalID: "fixture" } }))
  await assertSilent(() => prompt(root, "Daily memory maintenance. Nobody is watching; don't ask questions.\n\nSynthetic transcript with English prose."))

  // OpenCode 2.5.1's home-memory plugin marks the session, not the queued prompt.
  const maintenance = await test.client.session.create({
    title: "Memory maintenance", location: { directory: test.workspace }, metadata: { homeMemoryMaintenance: true },
  })
  await test.client.session.update({ sessionID: maintenance.id, archived: true })
  const transcript = "The synthetic private transcript gives advices."
  const maintenancePrompt = "Daily maintenance of your personal workspace. Nobody is watching; don't ask questions.\n\n" +
    `<conversations>\n<conversation title="Synthetic">\nuser: ${transcript}\n</conversation>\n</conversations>`
  await assertSilent(() => prompt(maintenance.id, maintenancePrompt, { delivery: "queue" }))
  assert.ok(test.requests.some(request => request.sessionID === maintenance.id && JSON.stringify(request.wire).includes(transcript)),
    "Missing positive control: maintenance transcript did not reach the coding assistant")
  assert.equal((await status(maintenance.id)).eligible, false)
  await assert.rejects(toggle(maintenance.id, true), unavailable)

  await assertSilent(async () => {
    const sessionID = await create("native review command")
    await test.client.session.command({ sessionID, name: "review", text: "Synthetic command argument." })
    await test.client.session.wait({ sessionID })
    assert.equal((await test.client.session.get({ sessionID })).outcome, "succeeded")
    const review = test.requests.find(request => request.sessionID === sessionID)
    assert.ok(review && JSON.stringify(review.wire).includes("You are a code reviewer."), "Missing native /review template on coding wire")
  })
  await assertSilent(() => prompt(root, "", { files: [{ uri: png, name: "ATTACHMENT_SENTINEL.png" }] }))
  const fork = await test.client.session.fork({ sessionID: root })
  assert.equal((await status(fork.id)).count, 0)
  await assertSilent(() => status(fork.id))
  test.checks.push("child, synthetic, code-only, non-English and attachment-only admissions skip analysis; tagged automation/goal, native /review, legacy and 2.5.1 home-memory prompts are silent; fork has no inherited history or backfill")

  test.stage("admissions during active assistant work and source-order navigation")
  const busy = await create("busy session")
  const busyMarker = "The coding hold example gives advices."
  const queuedMarker = "The queued maple example gives advices."
  test.reply(busyMarker, [correction])
  test.reply(queuedMarker, [correction])
  await test.client.session.prompt({ sessionID: busy, text: busyMarker })
  await test.until(() => test.held(`coding:${busy}`), "held coding assistant request")
  await test.client.session.prompt({ sessionID: busy, text: queuedMarker, delivery: "queue" })
  await test.until(async () => (await status(busy)).count === 2, "queued admission analyzed while assistant is busy")
  test.release(`coding:${busy}`)
  await test.client.session.wait({ sessionID: busy })
  assert.equal((await test.client.session.get({ sessionID: busy })).outcome, "succeeded")
  const newest = await view(busy)
  assert.equal(newest.total, 2)
  assert.ok(newest.comment?.preview.includes("queued maple"))
  const older = await test.rpc.view({ sessionID: busy, id: newest.comment!.id, direction: "older" }, test.rpcOptions)
  assert.ok(older.comment?.preview.includes("coding hold"))
  assert.equal((await test.rpc.view({ sessionID: busy, id: older.comment!.id, direction: "older" }, test.rpcOptions)).comment?.id, older.comment?.id)
  assert.equal((await test.rpc.view({ sessionID: busy, id: older.comment!.id, direction: "newer" }, test.rpcOptions)).comment?.id, newest.comment?.id)
  const page = await test.rpc.list({ sessionID: busy, limit: 1 }, test.rpcOptions)
  assert.equal(page.items[0].id, newest.comment!.id)
  assert.ok(page.next)
  assert.equal((await test.rpc.list({ sessionID: busy, cursor: page.next!, limit: 1 }, test.rpcOptions)).items[0].id, older.comment!.id)
  await assert.rejects(test.rpc.list({ sessionID: root, cursor: page.next! }, test.rpcOptions), unavailable)
  test.checks.push("busy/queued admissions analyzed independently; source ordering, older/newer boundaries and paginated corrected-only list")

  test.stage("disable held analysis: cancellation and no late publication")
  const heldMarker = "The delayed willow example gives advices."
  const count = (await status(root)).count
  test.reply(heldMarker, [correction], true)
  await prompt(root, heldMarker)
  await test.until(() => test.held(heldMarker), "held teacher request")
  assert.ok((await status(root)).pending > 0)
  await toggle(root, false)
  await test.until(() => test.held(heldMarker)?.closed, "Effect cancellation closes the teacher transport")
  test.release(heldMarker)
  await test.quiet()
  assert.equal((await status(root)).count, count)
  assert.equal((await status(root)).pending, 0)
  await assertSilent(() => toggle(root, true))
  test.checks.push("disabling interrupts held teacher transport, preserves comments, prevents late publication and re-enable replay without interrupting coding")

  test.stage("delete source session while its teacher request is held")
  const independentHistory = await test.rpc.list({ sessionID: busy }, test.rpcOptions)
  const independentTranscript = await test.client.session.context({ sessionID: busy })
  const deleted = await create("deletion session")
  await analyze(deleted, "The earlier hazel example gives advices.")
  const deletedMarker = "The deleted juniper example gives advices."
  test.reply(deletedMarker, [correction], true)
  await prompt(deleted, deletedMarker)
  await test.until(() => test.held(deletedMarker), "teacher request held before session deletion")
  assert.ok((await status(deleted)).pending > 0)
  const deletedCalls = test.teachers().length
  const deletedNotices = test.corrected.filter(event => event.data.sessionID === deleted).length
  await test.client.session.remove({ sessionID: deleted })
  await assert.rejects(test.client.session.get({ sessionID: deleted }), error => isSessionNotFoundError(error) && error.sessionID === deleted)
  assert.ok(!(await test.client.session.list({ directory: test.workspace })).data.some(session => session.id === deleted))
  await test.until(() => test.held(deletedMarker)?.closed, "session deletion interrupts teacher transport")
  await assert.rejects(view(deleted), unavailable)
  await assert.rejects(test.rpc.list({ sessionID: deleted }, test.rpcOptions), unavailable)
  test.release(deletedMarker)
  await test.quiet(1_000)
  assert.equal(test.teachers().length, deletedCalls, "Deleted analysis was retried")
  assert.equal(test.corrected.filter(event => event.data.sessionID === deleted).length, deletedNotices, "Deleted analysis published a late correction")
  await assert.rejects(view(deleted), unavailable)
  await assert.rejects(test.client.session.get({ sessionID: deleted }), error => isSessionNotFoundError(error) && error.sessionID === deleted)
  assert.deepEqual(await test.rpc.list({ sessionID: busy }, test.rpcOptions), independentHistory)
  assert.deepEqual(await test.client.session.context({ sessionID: busy }), independentTranscript)
  test.checks.push("installed session deletion interrupts held teacher work; native SessionNotFound confirms deletion; no late correction event, readable comment or retry; independent history/transcript unchanged")

  test.stage("implicit selected-agent, previous assistant and location-default models")
  for (const [agent, label, expected, initialAgent] of [
    ["fixture-agent", "selected agent", { providerID, id: "teacher", variant: "low" }],
    ["fixture-default", "previous assistant", { providerID, id: "teacher", variant: "low" }, "fixture-agent"],
    ["fixture-default", "location default", { providerID, id: "source" }],
  ] as const) {
    const agentInfo = (await test.client.agent.get({ agentID: agent, location: { directory: test.workspace } })).data
    if (agent === "fixture-agent") assert.deepEqual(agentInfo.model, expected)
    else assert.equal(agentInfo.model, undefined)
    const session = await test.client.session.create({ title: `Synthetic implicit ${label}`, agent: initialAgent ?? agent, location: { directory: test.workspace } })
    assert.equal(session.model, undefined, "Implicit-model fixture unexpectedly has an explicit session model")
    if (initialAgent) {
      await analyze(session.id, "The earlier sycamore example gives advices.")
      const previous = (await test.client.session.context({ sessionID: session.id })).findLast(message => message.type === "assistant")
      assert.deepEqual(previous?.model, expected)
      await test.client.session.switchAgent({ sessionID: session.id, agent })
      const switched = await test.client.session.get({ sessionID: session.id })
      assert.equal(switched.agent, agent)
      assert.equal(switched.model, undefined, "Agent switch unexpectedly set an explicit session model")
    }
    const request = await analyze(session.id, `The implicit ${label} example gives advices.`)
    assert.deepEqual((await view(session.id)).comment!.model, expected)
    assert.equal(request.wire.model, expected.id)
    assert.equal(request.wire.reasoning_effort, "variant" in expected ? expected.variant : undefined)
    const codingRequest = test.requests.filter(request => request.sessionID === session.id).at(-1)!
    assert.equal(codingRequest.wire.model, request.wire.model)
    assert.equal(codingRequest.wire.reasoning_effort, request.wire.reasoning_effort)
    const after = await test.client.session.get({ sessionID: session.id })
    assert.equal(after.agent, agent)
    assert.equal(after.model, undefined, "Teacher wrote an implicit model into session selection")
  }
  test.checks.push("sessions without explicit model inherit selected-agent model/variant, previous assistant after agent switch, or location default; teacher and coding wire agree; session model/agent unchanged")

  test.stage("all model/variant overrides and invalid configuration")
  const serverPID = (await test.client.server.info()).pid
  const afterReload = (condition: () => Promise<boolean>, label: string) => test.until(() => condition().catch((error: unknown) => {
    if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return false
    throw error
  }), label)
  for (const [name, options, expected] of [
    ["model", { model: `${providerID}/teacher` }, { providerID, id: "teacher" }],
    ["variant", { variant: "low" }, { ...sourceModel, variant: "low" }],
    ["both", { model: `${providerID}/teacher`, variant: "low" }, { providerID, id: "teacher", variant: "low" }],
  ] as const) {
    await test.writeOptions({ enabledByDefault: false, ...options })
    await afterReload(async () => !(await status(other)).enabled, "watched default change")
    await test.loaded()
    const selectionSession = await create(`selection ${name}`)
    await toggle(selectionSession, true)
    const request = await analyze(selectionSession, `The ${name} selection example gives advices.`)
    assert.deepEqual((await view(selectionSession)).comment!.model, expected)
    assert.equal(request.wire.model, expected.id)
    assert.equal(request.wire.reasoning_effort, "variant" in expected ? expected.variant : undefined)
    assert.deepEqual((await test.client.session.get({ sessionID: selectionSession })).model, sourceModel, "Plugin changed coding model")
    await test.writeOptions({})
    await afterReload(async () => (await status(other)).enabled, "watched default restoration")
  }
  await test.writeOptions({ enabledByDefault: "invalid" })
  await afterReload(async () => Boolean((await status(root)).error), "invalid options fail closed")
  await test.loaded()
  await assertSilent(() => prompt(root, "The invalid configuration example gives advices."))
  assert.equal((await view(root)).comment!.id, first.id)
  await test.writeOptions({ variant: "not-a-real-variant" })
  await afterReload(async () => !(await status(other)).error, "valid configuration with unavailable variant loaded")
  const unsupported = await create("unsupported selection")
  await assertSilent(async () => {
    await prompt(unsupported, "The unavailable variant example gives advices.")
    await test.until(async () => Boolean((await status(unsupported)).error), "unsupported variant status")
  })
  assert.equal((await status(unsupported)).count, 0)
  await test.writeOptions({ enabledByDefault: false, model: `${providerID}/disabled` })
  await afterReload(async () => !(await status(other)).enabled, "disabled model override loaded")
  await test.loaded()
  const disabled = await create("disabled teacher model")
  await toggle(disabled, true)
  await assertSilent(async () => {
    await prompt(disabled, "The disabled model example gives advices.")
    await test.until(async () => /unavailable/i.test((await status(disabled)).error ?? ""), "disabled teacher model status")
  })
  await test.writeOptions({})
  await afterReload(async () => (await status(other)).enabled && !(await status(disabled)).error && !(await status(root)).error, "configuration recovery")
  assert.equal((await test.client.server.info()).pid, serverPID)
  assert.deepEqual((await view(root)).comment, first)
  assert.deepEqual(await test.rpc.list({ sessionID: busy }, test.rpcOptions), independentHistory)
  assert.equal((await test.rpc.list({ sessionID: busy, cursor: page.next!, limit: 1 }, test.rpcOptions)).items[0].id, older.comment!.id)
  test.checks.push("four model/variant combinations verified on wire and in comments; same server PID across watched reloads retains comments, counts, cursor and overrides; invalid options suspend generation; unavailable variant and disabled model fail without fallback")

  test.stage("full public location reload interrupts a held teacher and reactivates the plugin in the same server")
  const reloadMarker = "The pending hemlock coding hold example gives advices."
  test.reply(reloadMarker, [correction], true)
  await test.client.session.prompt({ sessionID: root, text: reloadMarker })
  const pendingCoding = await test.until(() => test.held(`coding:${root}`), "active coding step before location reload")
  const pendingAtReload = await test.until(() => test.held(reloadMarker), "held teacher request before location reload")
  assert.equal((await status(root)).pending, 1)
  assert.equal(pendingAtReload.closed, false)
  const shutdowns = test.locationShutdowns
  await assertSilent(async () => {
    await test.client.location.reload()
    await test.until(() => test.locationShutdowns > shutdowns, "old location reported shutdown")
    await test.until(() => pendingAtReload.closed, "location shutdown interrupts held teacher transport")
    test.release(reloadMarker)
    assert.equal(pendingAtReload.finished, false, "Old location received a late teacher response")
    assert.equal(pendingCoding.closed, false, "Teacher shutdown interrupted the coding step")
    test.release(`coding:${root}`)
    await test.client.session.wait({ sessionID: root })
    assert.equal((await test.client.session.get({ sessionID: root })).outcome, "succeeded")
    await test.loaded()
    assert.equal((await test.client.server.info()).pid, serverPID)
    const restored = await status(root)
    assert.equal(restored.overridden, true)
    assert.equal(restored.enabled, true)
    assert.equal(restored.pending, 0)
    assert.equal(restored.count, 1)
    assert.deepEqual((await view(root)).comment, first)
    assert.deepEqual(await test.rpc.list({ sessionID: busy }, test.rpcOptions), independentHistory)
    assert.equal((await test.rpc.list({ sessionID: busy, cursor: page.next!, limit: 1 }, test.rpcOptions)).items[0].id, older.comment!.id)
  })
  test.checks.push("location.reload interrupted held teacher work while coding continued; same PID, comments, cursor and toggle after reactivation, no pending work, retry or late correction")

  if (args.includes("--tui")) {
    test.stage("installed TUI through PTY before server restart")
    const { verifyTui } = await import("./host-tui.ts")
    await verifyTui(test, busy)
    test.checks.push("installed TUI slash/palette, RPC, latest comment, page navigation, arrow scrolling, list/toggle/Escape, resize and input ownership")
  }

  test.stage("private server restart clears RAM history without replay")
  await toggle(root, false)
  await toggle(busy, true)
  const previous = await test.rpc.list({ sessionID: busy, limit: 1 }, test.rpcOptions)
  assert.ok(previous.next && previous.total >= 2)
  const restartMarker = "The interrupted spruce example gives advices."
  const beforeHeld = pluginKV()
  test.reply(restartMarker, [correction], true)
  await prompt(other, restartMarker)
  await test.until(() => test.held(restartMarker), "pending work before restart")
  assert.equal((await status(other)).pending, 1)
  assert.ok(pluginKV() === beforeHeld, "Held job changed durable plugin KV")
  const sessions = await test.client.session.list({ directory: test.workspace, limit: 100 })
  assert.ok(sessions.cursor.next)
  assert.equal((await test.client.session.list({ cursor: sessions.cursor.next, limit: 100 })).data.length, 0, "Session fixture exceeded the first 100 rows")
  const allSessions = sessions.data.map(session => session.id)
  for (const id of [root, busy, other, ...test.corrected.map(event => event.data.sessionID).filter(id => id !== deleted)]) assert.ok(allSessions.includes(id))
  const callsBefore = test.teachers().length
  const eventsBefore = test.corrected.length
  await test.restart()
  assert.notEqual((await test.client.server.info()).pid, serverPID)
  assert.equal((await status(root)).enabled, false)
  assert.equal((await status(root)).overridden, true)
  assert.equal((await status(busy)).enabled, true)
  assert.equal((await status(busy)).overridden, true)
  assert.equal((await status(other)).enabled, true)
  assert.equal((await status(other)).overridden, false)
  for (const id of allSessions) await emptyHistory(id)
  const staleSelection = () => test.rpc.view({ sessionID: busy, id: previous.items[0].id }, test.rpcOptions)
  const stalePage = () => test.rpc.list({ sessionID: busy, cursor: previous.next!, limit: 1 }, test.rpcOptions)
  assert.deepEqual(await staleSelection(), await view(busy))
  await assert.rejects(stalePage(), unavailable)
  if (args.includes("--tui")) {
    const { verifyEmptyTui } = await import("./host-tui.ts")
    await verifyEmptyTui(test, busy)
  }
  await test.until(() => test.held(restartMarker)?.closed, "old server's held teacher transport closed")
  test.release(restartMarker)
  await test.quiet(1_000)
  assert.equal(test.teachers().length, callsBefore)
  assert.equal(test.corrected.length, eventsBefore)
  await assertSilent(() => prompt(root, "The still disabled pine example gives advices."))
  await assertSilent(() => toggle(root, true))
  await analyze(root, "The fresh poplar example gives advices.")
  await analyze(busy, "The fresh pinecone example gives advices.")
  const latest = await view(busy)
  assert.equal(latest.total, 1)
  assert.notEqual(latest.comment!.id, previous.items[0].id)
  assert.deepEqual(await staleSelection(), latest)
  await assert.rejects(stalePage(), unavailable)
  await emptyHistory(other)
  test.checks.push("new server PID on the same private DB: every fixture session starts with empty view/list and zero count/pending; explicit on/off preserved; held job closed without retry, backfill or event replay; stale cursor rejected and stale selection returns only new history")
  test.stage("authenticated RPC remains isolated across plugin locations")
  const ownerHistory = await test.rpc.list({ sessionID: busy }, test.rpcOptions)
  const directory = join(test.root, "second-workspace")
  await mkdir(directory)
  await test.loaded(directory)
  const foreignOptions = () => ({ ...test.rpcOptions, location: { directory } })
  const foreign = await test.client.session.create({ title: "Synthetic second location", location: { directory }, model: sourceModel })
  assert.equal((await test.rpc.status({ sessionID: foreign.id }, foreignOptions())).enabled, true)
  await assert.rejects(test.rpc.view({ sessionID: busy }, foreignOptions()), unavailable)
  await assert.rejects(test.rpc.list({ sessionID: busy }, foreignOptions()), unavailable)
  await assert.rejects(test.rpc.setEnabled({ sessionID: busy, enabled: false }, foreignOptions()), unavailable)
  await assert.rejects(status(foreign.id), unavailable)
  assert.equal((await status(busy)).enabled, true)
  assert.deepEqual(await test.rpc.list({ sessionID: busy }, test.rpcOptions), ownerHistory)
  test.checks.push("a second active plugin location cannot read corrected history or toggle a session owned by the first, and vice versa for status")
  test.stage("native session move transfers access to the existing RAM history")
  await assertSilent(async () => {
    await test.client.session.move({ sessionID: busy, directory })
    await test.until(async () => (await test.client.session.get({ sessionID: busy })).location.directory === directory, "native move to second location")
    await assert.rejects(view(busy), unavailable)
    await assert.rejects(test.rpc.list({ sessionID: busy }, test.rpcOptions), unavailable)
    await assert.rejects(toggle(busy, false), unavailable)
    assert.deepEqual(await test.rpc.view({ sessionID: busy }, foreignOptions()), latest)
    assert.deepEqual(await test.rpc.list({ sessionID: busy }, foreignOptions()), ownerHistory)
    await test.client.session.move({ sessionID: busy, directory: test.workspace })
    await test.until(async () => (await test.client.session.get({ sessionID: busy })).location.directory === test.workspace, "native move back to original location")
    await assert.rejects(test.rpc.view({ sessionID: busy }, foreignOptions()), unavailable)
    await assert.rejects(test.rpc.setEnabled({ sessionID: busy, enabled: false }, foreignOptions()), unavailable)
    assert.deepEqual(await view(busy), latest)
    assert.deepEqual(await test.rpc.list({ sessionID: busy }, test.rpcOptions), ownerHistory)
  })
  test.checks.push("round-trip native session.move between active private locations: unchanged RAM history and setting for its current owner only; old owner cannot view or toggle; no extra teacher requests or correction events")
  for (const event of test.corrected) {
    assert.deepEqual(Object.keys(event.data).sort(), ["commentID", "sessionID", "sessionTitle"])
    assert.equal(event.location.directory, test.workspace)
  }
  const codingIDs = new Set(test.requests
    .filter(request => request.kind === "coding")
    .flatMap(request => [request.sessionID, request.attribution]))
  const teacherIDs = test.teachers().map(request => request.attribution)
  assert.equal(new Set(teacherIDs).size, teacherIDs.length, "Teacher requests reused stateless attribution")
  assert.ok(teacherIDs.every(id => !codingIDs.has(id)), "Teacher request reused a coding session ID or affinity")
  test.checks.push("each stateless teacher call has fresh attribution, separate from coding sessions and their affinity headers")
  const rows = test.teacherRecords()
  assert.ok(rows.length > 0)
  for (const row of rows) {
    const setting = JSON.parse(String(row.value))
    assert.deepEqual(Object.keys(setting).sort(), ["enabled", "sessionID"])
    assert.equal(typeof setting.enabled, "boolean")
    assert.ok(allSessions.includes(setting.sessionID))
    assert.ok(String(row.key).endsWith(`:v2/settings/${encodeURIComponent(setting.sessionID)}`))
  }
  test.checks.push(`after new comments, only ${rows.length} explicit on/off settings remain in the private plugin KV namespace`)
  assert.deepEqual(await test.client.credential.list(), [])
  passed = true
} catch (error) {
  failure = error
  process.exitCode = 1
} finally {
  await test.close(passed, failure)
  console.log(JSON.stringify({ passed, checks: test.checks, artifacts: test.root }, null, 2))
  if (failure) console.error(failure instanceof Error ? failure.message : "Synthetic smoke failed")
}
