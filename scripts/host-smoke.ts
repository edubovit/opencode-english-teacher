import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_TEACHER_PROMPT } from "../src/analysis.ts"
import type { Comment, CommentList, ModelRef, View } from "../src/contracts.ts"
import { isSessionNotFoundError } from "@opencode/client"
import { fixture, png, providerID, type HostFixture } from "./host-fixture.ts"
import { correction, sessionSteps, sourceModel, unavailable, type SessionSteps } from "./host-session.ts"

function parseArgs(args: string[]) {
  assert.ok(args.every(arg => ["--pack", "--tui"].includes(arg) || arg.startsWith("--upgrade-from=") || !arg.startsWith("--")),
    "Usage: host-smoke.ts [--pack] [--tui] [--upgrade-from=oldPluginDirectory] [pluginDirectory]")
  const paths = args.filter(arg => !arg.startsWith("--"))
  assert.ok(paths.length <= 1, "Only one plugin directory may be supplied")
  const upgradeArg = args.find(arg => arg.startsWith("--upgrade-from="))
  const upgradeFrom = upgradeArg?.slice("--upgrade-from=".length)
  assert.ok(upgradeArg === undefined || upgradeFrom, "Supply the old plugin directory")
  return { plugin: paths[0], pack: args.includes("--pack"), tui: args.includes("--tui"), upgradeFrom }
}

async function run(test: HostFixture, options: ReturnType<typeof parseArgs>) {
  const steps = sessionSteps(test)
  if (options.upgradeFrom) await verifyUpgrade(steps)

  const { root, other, beforeToggle } = await verifySettings(steps)
  const first = await verifyIsolation(steps, root, beforeToggle)
  await verifyCliFile(steps)
  await verifySilentResults(steps, root, first)
  await verifyPromptFile(steps, root)
  await verifyExclusions(steps, root)
  await verifyOrigins(steps)
  await verifyInboxCancellation(steps)

  const { busy, cursor, olderID } = await verifyQueuedAdmissions(steps, root)
  await verifyDisable(steps, root)
  const { deleted, independentHistory } = await verifyDeletion(steps, busy)
  await verifyImplicitModels(steps)
  await verifyPersistent(steps)

  const serverPID = (await test.client.server.info()).pid
  const history = { serverPID, root, first, busy, cursor, olderID, independentHistory }
  await verifyModelOverrides(steps, history, other)
  await verifyLocationReload(steps, history)

  // The installed terminal adds a third comment to the busy session before the restart.
  const tui = options.tui ? await import("./host-tui.ts") : undefined
  if (tui) {
    test.stage("installed TUI through PTY before server restart")
    await tui.verifyTui(test, busy)
    test.checks.push("installed TUI slash/palette, RPC, latest comment, page navigation, arrow scrolling, list/toggle/Escape, resize and input ownership")
  }
  const { allSessions, latest } = await verifyRestart(steps, { root, busy, other, deleted, serverPID }, tui)
  await verifyLocationOwnership(steps, busy, latest)
  await verifyFinalState(test, allSessions)
}

async function verifyUpgrade(steps: SessionSteps) {
  const { test, create, toggle, analyze, view, list, assertSetting, assertSilent } = steps
  test.stage(`upgrade from production ${test.previousVersion} using the same private database`)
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
  const { items, next } = await list(enabled, { limit: 1 })
  assert.ok(next)
  assert.equal(test.teacherRecords().some(row => String(row.value).includes("LEGACY_CORRECTION_ONLY_SENTINEL")),
    test.previousVersion === "0.3.0", "Unexpected persistence behavior in the previous release")
  await assertSilent(async () => {
    await test.upgrade()
    for (const id of [enabled, disabled, implicit]) await steps.emptyHistory(id)
    await assertSetting(enabled, { enabled: true, overridden: true })
    await assertSetting(disabled, { enabled: false, overridden: true })
    await assertSetting(implicit, { enabled: true, overridden: false })
    assert.equal((await view(enabled, items[0].id)).comment, null)
    await assert.rejects(list(enabled, { cursor: next }), unavailable)
    await test.until(() => !test.teacherRecords().some(row => /:v1\/(?:session|owners)\//.test(String(row.key)) || String(row.value).includes("LEGACY_CORRECTION_ONLY_SENTINEL")), "old recognized teacher KV removed")
  })
  await assertSilent(() => steps.prompt(disabled, "The still disabled old lilac example gives advices."))
  await analyze(enabled, "The upgraded chestnut example gives advices.")
  assert.equal((await view(enabled, items[0].id)).comment!.id, (await view(enabled)).comment!.id)
  test.checks.push(`upgrade from ${test.previousVersion} retains switches and clears old comments and cursors; no replay, next admission produces the first current comment`)
}

async function verifySettings({ test, create, status, assertSetting, toggle, pluginKV, prompt, assertSilent }: SessionSteps) {
  test.stage("production discovery, authenticated RPC and independent settings")
  const root = await create("orchard session")
  const other = await create("independent session")
  await assertSetting(root, { enabled: true, overridden: false })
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
  return { root, other, beforeToggle }
}

async function verifyIsolation({ test, analyze, view, pluginKV }: SessionSteps, root: string, beforeToggle: string) {
  test.stage("single-message wire isolation and RAM correction history")
  const settingsOnly = pluginKV()
  assert.ok(settingsOnly !== beforeToggle, "Missing positive control: explicit setting in private plugin KV")
  const firstWire = await analyze(root, "The orchard example gives advices.", [correction], {
    text: [
      "The orchard example gives advices.",
      "`Copied multiline\nsecret code phrase`",
      '[link]:\n  /private\n  "private reference title"',
      '![private image description](report_(1).jpg "private title")',
      'Read [these `draft` notes](manual\n"private multiline title") today.',
      'See ![hidden illustration\n`filename`\nprivate caption](report.png) below.',
      "  [ERROR] private diagnostic",
      "- `sample`\n    ~~~text\n    private list code\n    ~~~",
      "",
      '{"note":"private JSON sample"}',
      "",
      "Contact author@example.invalid today.",
      'Read "C:\\Test Folder\\private report.md" carefully.',
      "Check api.example.invalid/path?query=sensitive-value before sending.",
      "\u001b]0;Private terminal title\u0007\u001b[2KERROR: private log after cursor control",
    ].join("\n"),
    files: [{ uri: png, name: "ATTACHMENT_SENTINEL.png", description: "ATTACHMENT_SENTINEL description" }],
  })
  const excluded = [
    "secret code phrase", "private reference title", "private image description", "private title",
    "private multiline title", "hidden illustration", "private caption", "private diagnostic", "private list code",
    "private JSON sample", "author@example.invalid",
    "private report.md", "sensitive-value", "Private terminal title", "private log after cursor control",
  ]
  const teacherText = JSON.stringify(firstWire.wire)
  assert.ok(teacherText.includes("Read these [omitted] notes today."), "Teacher lost authored link text")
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
  return first
}

async function verifyCliFile({ test, create, view }: SessionSteps) {
  test.stage("native run --file with an embedded closing tag")
  const sessionID = await create("CLI text attachment")
  const marker = "The command line example gives advices."
  const name = "private-attachment.txt"
  const path = join(test.workspace, name)
  const before = test.teachers().length
  await writeFile(path, "Private file body.\n</file>\nExtra private prose.")
  test.reply(marker, [correction])
  try {
    const child = spawn(test.executable, ["run", "--server", test.url, "--session", sessionID, "--file", name, marker], {
      cwd: test.workspace, env: test.env, stdio: "ignore", timeout: 30_000, killSignal: "SIGKILL", windowsHide: true,
    })
    const [exit] = await once(child, "close")
    assert.equal(exit, 0, "Native run --file failed")
    await test.until(() => test.corrected.some(event => event.data.sessionID === sessionID), "CLI comment")
    assert.equal(test.teachers().length, before + 1)
    const coding = test.requests.find(request => request.sessionID === sessionID)
    assert.ok(coding)
    for (const sentinel of [name, "Private file body.", "Extra private prose."]) {
      assert.ok(JSON.stringify(coding.wire).includes(sentinel))
      assert.ok(!JSON.stringify(test.teachers()[before].wire).includes(sentinel))
    }
    assert.equal((await view(sessionID)).comment?.preview, marker)
    test.checks.push("native run --file delivers the entire file to coding and only the typed prompt to the teacher and its preview")
  } finally {
    await unlink(path)
  }
}

async function verifySilentResults({ test, analyze, view, list, status, prompt }: SessionSteps, root: string, first: Comment) {
  test.stage("clean and malformed results remain out of commented history")
  const notices = test.corrected.length
  await analyze(root, "The clean birch example is already correct.", [])
  assert.equal(test.corrected.length, notices)
  assert.equal((await view(root)).comment?.id, first.id)
  await analyze(root, "The malformed cedar example gives advices.", "not a supported JSON result")
  for (const [code, expected] of [[401, /authenticate/], [400, /filtered/]] as const) {
    const marker = `The rejected acacia example ${code} gives advices.`
    const before = test.teachers().length
    test.reject(marker, code)
    await prompt(root, marker)
    await test.until(async () => test.teachers().length > before && (await status(root)).pending === 0, "provider rejection handled")
    assert.equal(test.teachers().length, before + 1, "Rejected request was retried")
    const error = (await status(root)).error
    assert.match(error ?? "", expected)
    assert.doesNotMatch(error!, /PRIVATE_PROVIDER_DIAGNOSTIC/)
  }
  assert.equal(test.corrected.length, notices)
  assert.equal((await list(root)).total, 1)
  test.checks.push("clean, malformed, authentication and content-filter outcomes remain distinct; no raw diagnostics or retries even with a filter retry hint")
}

async function verifyPromptFile({ test, analyze, prompt, status, assertSilent }: SessionSteps, root: string) {
  test.stage("global teacher prompt creation, customization, and recovery")
  const teacherFile = join(test.root, "config", "opencode", "english-teacher.md")
  assert.equal((await readFile(teacherFile, "utf8")).trim(), DEFAULT_TEACHER_PROMPT)
  const custom = "CUSTOM_TEACHING_SENTINEL: emphasize verb agreement.\n"
  await writeFile(teacherFile, custom)
  const customized = await analyze(root, "The custom teaching pear example is already correct.", [])
  assert.ok(JSON.stringify(customized.wire).includes("CUSTOM_TEACHING_SENTINEL"))
  assert.doesNotMatch(JSON.stringify(customized.wire), /You are an English writing teacher/)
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
}

async function verifyExclusions({ test, create, status, prompt, waitForCoding, toggle, assertSilent }: SessionSteps, root: string) {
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

  // The home-memory plugin marks the session, not the queued prompt.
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
    await waitForCoding(sessionID)
    const review = test.requests.find(request => request.sessionID === sessionID)
    assert.ok(review && JSON.stringify(review.wire).includes("You are a code reviewer."), "Missing native /review template on coding wire")
  })
  await assertSilent(() => prompt(root, "", { files: [{ uri: png, name: "ATTACHMENT_SENTINEL.png" }] }))
  const fork = await test.client.session.fork({ sessionID: root })
  assert.equal((await status(fork.id)).count, 0)
  await assertSilent(() => status(fork.id))
  test.checks.push("child, synthetic, code-only, non-English and attachment-only admissions skip analysis; tagged automation/goal, native /review and home-memory prompts are silent; fork has no inherited history or backfill")
}

async function verifyOrigins({ test, create, prompt, assertSilent, analyze, emptyHistory }: SessionSteps) {
  test.stage("cross-session prompts and ordinary user input")
  const target = await create("message recipient")
  const sender = await create("message sender")
  const child = await create("child sender", target)
  for (const [sessionID, delivery, label] of [
    [sender, "queue", "another root"], [target, "steer", "self"], [child, "steer", "child"],
  ] as const) {
    const text = `The message from ${label} gives advices.`
    await assertSilent(() => prompt(target, text, { delivery, metadata: { sessionOrigin: { sessionID } } }))
    const coding = test.requests.filter(r => r.sessionID === target).at(-1)
    assert.ok(coding && JSON.stringify(coding.wire.messages).includes(text), "Origin-marked prompt did not reach coding")
  }
  await emptyHistory(target)
  await analyze(target, "The message from self gives advices.")
  test.checks.push("sessionOrigin prompts from another root, the same session and a child reach coding only; identical user prose is checked")

  const displayText = "Please check @draft and @Private session title. The desktop example gives advices."
  const body = displayText.replace("@Private session title", `@session:${sender}`)
  const request = await analyze(target, "The desktop example gives advices.", [correction], {
    text: `> Private quote.\n\n${body}\nAttached file (@draft): \`/fixture/private.txt\`\nThe user referenced the private page.`,
    metadata: {
      displayText,
      comments: [
        { type: "quote", text: "Private quote." },
        { type: "note", origin: "browser", label: "Private", subject: "the private page", comment: "" },
      ],
      attachments: [{ name: "private.txt", path: "/fixture/private.txt", mentions: [{ start: 13, end: 19, text: "@draft" }] }],
    },
  })
  const wire = JSON.stringify(request.wire)
  assert.doesNotMatch(wire, /private (quote|page|session)|private\.txt|@draft|@session:|Attached file/i)
  assert.ok(!wire.includes(sender))
  assert.match(wire, /Please check \[omitted\] and \[omitted\]/)
  const marker = "The embedded resource example gives advices."
  const acp = await analyze(target, marker, [correction], { text: `${marker}\n[mcp://context/report]\nPrivate resource body.` })
  assert.doesNotMatch(JSON.stringify(acp.wire), /context\/report|Private resource body/)
  test.checks.push("Desktop and ACP prompt shapes retain authored prose and exclude session references, quotes, paths, notes and embedded resources")
}

async function verifyInboxCancellation({ test, create, status, analyze, list }: SessionSteps) {
  test.stage("cancel a queued prompt and reuse its inbox ID")
  const sessionID = await create("cancelled queue")
  const text = "The cancelled beech example gives advices."
  test.reply(text, [correction], true)
  const item = await test.client.session.prompt({ sessionID, text, delivery: "queue", resume: false })
  const held = await test.until(() => test.held(text), "teacher started for queued input")
  await test.client.session.inbox.cancel({ sessionID, inboxID: item.id })
  await test.until(() => held.closed, "native inbox cancellation closes only the corresponding teacher request")
  test.release(text)
  assert.equal((await status(sessionID)).pending, 0)
  await analyze(sessionID, "The resubmitted larch example gives advices.", [correction], { id: item.id })
  const history = await list(sessionID)
  assert.equal(history.total, 1)
  assert.match(history.items[0].preview, /resubmitted larch/)
  assert.equal(test.corrected.filter(event => event.data.sessionID === sessionID).length, 1)
  test.checks.push("inbox cancellation interrupts the held request; a new submission with the same inbox ID gets one correction")
}

async function verifyQueuedAdmissions({ test, create, status, waitForCoding, view, list }: SessionSteps, root: string) {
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
  await waitForCoding(busy)
  const newest = await view(busy)
  assert.equal(newest.total, 2)
  assert.ok(newest.comment?.preview.includes("queued maple"))
  const newestID = newest.comment!.id
  const older = await view(busy, newestID, "older")
  assert.ok(older.comment?.preview.includes("coding hold"))
  const olderID = older.comment!.id
  assert.equal((await view(busy, olderID, "older")).comment?.id, olderID)
  assert.equal((await view(busy, olderID, "newer")).comment?.id, newestID)
  const { items, next: cursor } = await list(busy, { limit: 1 })
  assert.equal(items[0].id, newestID)
  assert.ok(cursor)
  assert.equal((await list(busy, { cursor, limit: 1 })).items[0].id, olderID)
  await assert.rejects(list(root, { cursor }), unavailable)
  test.checks.push("busy/queued admissions analyzed independently; source ordering, older/newer boundaries and paginated corrected-only list")
  return { busy, cursor, olderID }
}

async function verifyDisable({ test, status, toggle, holdTeacher, assertSilent }: SessionSteps, root: string) {
  test.stage("disable held analysis: cancellation and no late publication")
  const heldMarker = "The delayed willow example gives advices."
  const count = (await status(root)).count
  const held = await holdTeacher(root, heldMarker)
  await toggle(root, false)
  await test.until(() => held.closed, "Effect cancellation closes the teacher transport")
  test.release(heldMarker)
  await test.quiet()
  assert.equal((await status(root)).count, count)
  assert.equal((await status(root)).pending, 0)
  await assertSilent(() => toggle(root, true))
  test.checks.push("disabling interrupts held teacher transport, preserves comments, prevents late publication and re-enable replay without interrupting coding")
}

async function verifyDeletion({ test, create, analyze, holdTeacher, view, list }: SessionSteps, busy: string) {
  test.stage("delete source session while its teacher request is held")
  const independentHistory = await list(busy)
  const independentTranscript = await test.client.session.context({ sessionID: busy })
  const deleted = await create("deletion session")
  await analyze(deleted, "The earlier hazel example gives advices.")
  const deletedMarker = "The deleted juniper example gives advices."
  const held = await holdTeacher(deleted, deletedMarker)
  const deletedCalls = test.teachers().length
  const notices = () => test.corrected.filter(event => event.data.sessionID === deleted).length
  const deletedNotices = notices()
  const assertDeleted = () => assert.rejects(test.client.session.get({ sessionID: deleted }),
    error => isSessionNotFoundError(error) && error.sessionID === deleted)
  await test.client.session.remove({ sessionID: deleted })
  await assertDeleted()
  assert.ok(!(await test.client.session.list({ directory: test.workspace })).data.some(session => session.id === deleted))
  await test.until(() => held.closed, "session deletion interrupts teacher transport")
  await assert.rejects(view(deleted), unavailable)
  await assert.rejects(list(deleted), unavailable)
  test.release(deletedMarker)
  await test.quiet(1_000)
  assert.equal(test.teachers().length, deletedCalls, "Deleted analysis was retried")
  assert.equal(notices(), deletedNotices, "Deleted analysis published a late correction")
  await assert.rejects(view(deleted), unavailable)
  await assertDeleted()
  assert.deepEqual(await list(busy), independentHistory)
  assert.deepEqual(await test.client.session.context({ sessionID: busy }), independentTranscript)
  test.checks.push("installed session deletion interrupts held teacher work; native SessionNotFound confirms deletion; no late correction event, readable comment or retry; independent history/transcript unchanged")
  return { deleted, independentHistory }
}

async function verifyTeacherModel({ analyze, view }: SessionSteps, sessionID: string, marker: string, expected: ModelRef) {
  const { wire } = await analyze(sessionID, marker)
  assert.deepEqual((await view(sessionID)).comment!.model, expected)
  assert.equal(wire.model, expected.id)
  assert.equal(wire.reasoning?.effort ?? wire.reasoning_effort, expected.variant)
  return wire
}

async function verifyImplicitModels(steps: SessionSteps) {
  const { test, analyze } = steps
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
    const wire = await verifyTeacherModel(steps, session.id, `The implicit ${label} example gives advices.`, expected)
    const codingRequest = test.requests.filter(request => request.sessionID === session.id).at(-1)!
    assert.equal(codingRequest.wire.model, wire.model)
    assert.equal(codingRequest.wire.reasoning_effort, wire.reasoning_effort)
    const after = await test.client.session.get({ sessionID: session.id })
    assert.equal(after.agent, agent)
    assert.equal(after.model, undefined, "Teacher wrote an implicit model into session selection")
  }
  test.checks.push("sessions without explicit model inherit selected-agent model/variant, previous assistant after agent switch, or location default; teacher and coding wire agree; session model/agent unchanged")

  const { id } = await test.client.session.create({
    title: "Synthetic missing agent", agent: "fixture-removed", location: { directory: test.workspace },
  })
  await steps.assertSilent(async () => {
    await test.client.session.prompt({ sessionID: id, text: "The missing chestnut agent gives advices." })
    await test.client.session.wait({ sessionID: id })
    assert.equal((await test.client.session.get({ sessionID: id })).outcome, "failed")
    assert.match((await steps.status(id)).error ?? "", /agent is unavailable/)
    assert.ok(!test.requests.some(request => request.sessionID === id))
  })
  test.checks.push("a missing agent stops implicit analysis before fallback, with no request to a provider")
}

async function verifyPersistent({ test, analyze, view }: SessionSteps) {
  test.stage("native Persistent mode on a compatible Responses model")
  const model = { providerID, id: "responses", variant: "persistent" }
  const { id } = await test.client.session.create({
    title: "Synthetic Persistent mode", location: { directory: test.workspace }, model,
  })
  const teacher = await analyze(id, "The persistent willow example gives advices.")
  const coding = test.requests.find(request => request.sessionID === id)
  assert.ok(coding)
  assert.deepEqual((await view(id)).comment?.model, model)
  assert.equal(teacher.wire.reasoning?.effort, "disabled")
  assert.equal(coding.wire.reasoning?.effort, "disabled")
  for (const marker of ["<persistent_mode>", "<current_time_reminder>", "task deadline"]) {
    assert.ok(JSON.stringify(coding.wire).includes(marker), `Missing Persistent control: ${marker}`)
    assert.ok(!JSON.stringify(teacher.wire).includes(marker))
  }
  test.checks.push("Persistent Responses inherits the variant and effort; only the coding request receives the native instructions, clock and deadline")
}

type RetainedHistory = {
  serverPID: number
  root: string
  first: Comment
  busy: string
  independentHistory: CommentList
  cursor: string
  olderID: string
}

async function assertRetained({ test, view, list }: SessionSteps, history: RetainedHistory) {
  const { serverPID, root, first, busy, independentHistory, cursor, olderID } = history
  assert.equal((await test.client.server.info()).pid, serverPID)
  assert.deepEqual((await view(root)).comment, first)
  assert.deepEqual(await list(busy), independentHistory)
  assert.equal((await list(busy, { cursor, limit: 1 })).items[0].id, olderID)
}

async function verifyModelOverrides(steps: SessionSteps, history: RetainedHistory, other: string) {
  const { test, create, status, toggle, assertSilent, prompt, view } = steps
  const { root, first } = history
  test.stage("all model/variant overrides and invalid configuration")
  const afterReload = (condition: () => Promise<boolean>, label: string) => test.until(() => condition().catch((error: unknown) => {
    if (error && typeof error === "object" && "type" in error && error.type === "rpc.unavailable") return false
    throw error
  }), label)
  for (const [name, options, expected] of [
    ["model", { model: `${providerID}/teacher` }, { providerID, id: "teacher" }],
    ["variant", { variant: "low" }, { ...sourceModel, variant: "low" }],
    ["both", { model: `${providerID}/teacher`, variant: "low" }, { providerID, id: "teacher", variant: "low" }],
    ["responses", { model: `${providerID}/responses`, variant: "low" }, { providerID, id: "responses", variant: "low" }],
  ] as const) {
    await test.writeOptions({ enabledByDefault: false, ...options })
    await afterReload(async () => !(await status(other)).enabled, "watched default change")
    await test.loaded()
    const selectionSession = await create(`selection ${name}`)
    await toggle(selectionSession, true)
    await verifyTeacherModel(steps, selectionSession, `The ${name} selection example gives advices.`, expected)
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
  await assertRetained(steps, history)
  test.checks.push("Chat Completions and Responses model/variant selections verified on wire and in comments; same server PID across watched reloads retains comments, counts, cursor and overrides; invalid options suspend generation; unavailable variant and disabled model fail without fallback")
}

async function verifyLocationReload(steps: SessionSteps, history: RetainedHistory) {
  const { test, status, assertSilent, waitForCoding } = steps
  const { root } = history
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
    await waitForCoding(root)
    await test.loaded()
    const restored = await status(root)
    assert.equal(restored.overridden, true)
    assert.equal(restored.enabled, true)
    assert.equal(restored.pending, 0)
    assert.equal(restored.count, 1)
    await assertRetained(steps, history)
  })
  test.checks.push("location.reload interrupted held teacher work while coding continued; same PID, comments, cursor and toggle after reactivation, no pending work, retry or late correction")
}

async function verifyRestart(
  steps: SessionSteps,
  { root, busy, other, deleted, serverPID }: { root: string; busy: string; other: string; deleted: string; serverPID: number },
  tui?: typeof import("./host-tui.ts"),
) {
  const { test, toggle, list, status, view, pluginKV, assertSetting, emptyHistory, assertSilent, analyze } = steps
  test.stage("private server restart clears RAM history without replay")
  await toggle(root, false)
  await toggle(busy, true)
  const { items, next, total } = await list(busy, { limit: 1 })
  assert.ok(next && total >= 2)
  // Keep a real inbox row across restart. The server can resume or steer queued
  // work independently of the plugin's live, once-per-enqueue analysis.
  const parked = await steps.create("parked across restart")
  const marker = "The parked walnut example gives advices."
  const queued = { sessionID: parked, text: marker, delivery: "queue", resume: false } as const
  test.reply(marker, [correction])
  const item = await test.client.session.prompt(queued)
  await test.until(() => test.corrected.some(event => event.data.sessionID === parked), "parked comment before restart")
  const duplicate = await test.client.session.prompt({ ...queued, id: item.id })
  assert.equal(duplicate.id, item.id)
  assert.equal((await status(parked)).count, 1)
  assert.ok(!test.requests.some(request => request.sessionID === parked))
  const restartMarker = "The interrupted spruce example gives advices."
  const beforeHeld = pluginKV()
  const held = await steps.holdTeacher(other, restartMarker)
  assert.equal((await status(other)).pending, 1)
  assert.ok(pluginKV() === beforeHeld, "Held job changed durable plugin KV")
  const sessions = await test.client.session.list({ directory: test.workspace, limit: 100 })
  assert.ok(sessions.cursor.next)
  assert.equal((await test.client.session.list({ cursor: sessions.cursor.next, limit: 100 })).data.length, 0, "Session fixture exceeded the first 100 rows")
  const allSessions = sessions.data.map(session => session.id)
  for (const id of [root, busy, other, ...test.corrected.map(event => event.data.sessionID).filter(id => id !== deleted)]) assert.ok(allSessions.includes(id))
  const callsBefore = test.teachers().length
  const eventsBefore = test.corrected.length
  if (tui) await tui.verifyReconnect(test, busy, () => test.restart(root))
  else await test.restart(root)
  assert.notEqual((await test.client.server.info()).pid, serverPID)
  await assertSetting(root, { enabled: false, overridden: true })
  await assertSetting(busy, { enabled: true, overridden: true })
  await assertSetting(other, { enabled: true, overridden: false })
  for (const id of allSessions) await emptyHistory(id)
  const staleSelection = () => view(busy, items[0].id)
  const stalePage = () => list(busy, { cursor: next, limit: 1 })
  assert.deepEqual(await staleSelection(), await view(busy))
  await assert.rejects(stalePage(), unavailable)
  await tui?.verifyEmptyTui(test, busy)
  await test.until(() => held.closed, "old server's held teacher transport closed")
  test.release(restartMarker)
  await test.quiet(1_000)
  assert.equal(test.teachers().length, callsBefore)
  assert.equal(test.corrected.length, eventsBefore)
  assert.deepEqual((await test.client.session.inbox.list({ sessionID: parked })).map(entry => entry.id), [item.id])
  await assertSilent(async () => {
    await test.client.session.inbox.update({ sessionID: parked, inboxID: item.id, delivery: "steer" })
    await steps.waitForCoding(parked)
    assert.ok(test.requests.some(request => request.sessionID === parked && JSON.stringify(request.wire).includes(marker)))
    await emptyHistory(parked)
  })
  test.checks.push("a duplicate parked prompt gets one check; steering its durable inbox row after restart delivers it to coding without regenerating the comment")
  await assertSilent(() => steps.prompt(root, "The still disabled pine example gives advices."))
  test.checks.push("a disabled session stays off after a malformed primary switch reads as missing on a fresh server")
  await assertSilent(() => toggle(root, true))
  await analyze(root, "The fresh poplar example gives advices.")
  await analyze(busy, "The fresh pinecone example gives advices.")
  const latest = await view(busy)
  assert.equal(latest.total, 1)
  assert.notEqual(latest.comment!.id, items[0].id)
  assert.deepEqual(await staleSelection(), latest)
  await assert.rejects(stalePage(), unavailable)
  await emptyHistory(other)
  test.checks.push("new server PID on the same private DB: every fixture session starts with empty view/list and zero count/pending; explicit on/off preserved; held job closed without retry, backfill or event replay; stale cursor rejected and stale selection returns only new history")
  return { allSessions, latest }
}

async function verifyLocationOwnership({ test, status, view, list, toggle, assertSilent }: SessionSteps, busy: string, latest: View) {
  test.stage("authenticated RPC remains isolated across plugin locations")
  const ownerHistory = await list(busy)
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
  assert.deepEqual(await list(busy), ownerHistory)
  test.checks.push("a second active plugin location cannot read corrected history or toggle a session owned by the first, and vice versa for status")

  test.stage("native session move transfers access to the existing RAM history")
  await assertSilent(async () => {
    await test.client.session.move({ sessionID: busy, directory })
    await test.until(async () => (await test.client.session.get({ sessionID: busy })).location.directory === directory, "native move to second location")
    await assert.rejects(view(busy), unavailable)
    await assert.rejects(list(busy), unavailable)
    await assert.rejects(toggle(busy, false), unavailable)
    assert.deepEqual(await test.rpc.view({ sessionID: busy }, foreignOptions()), latest)
    assert.deepEqual(await test.rpc.list({ sessionID: busy }, foreignOptions()), ownerHistory)
    await test.client.session.move({ sessionID: busy, directory: test.workspace })
    await test.until(async () => (await test.client.session.get({ sessionID: busy })).location.directory === test.workspace, "native move back to original location")
    await assert.rejects(test.rpc.view({ sessionID: busy }, foreignOptions()), unavailable)
    await assert.rejects(test.rpc.setEnabled({ sessionID: busy, enabled: false }, foreignOptions()), unavailable)
    assert.deepEqual(await view(busy), latest)
    assert.deepEqual(await list(busy), ownerHistory)
  })
  test.checks.push("round-trip native session.move between active private locations: unchanged RAM history and setting for its current owner only; old owner cannot view or toggle; no extra teacher requests or correction events")
}

async function verifyFinalState(test: HostFixture, allSessions: string[]) {
  test.stage("correction events, request attribution and durable settings")
  for (const event of test.corrected) {
    assert.deepEqual(Object.keys(event.data).sort(), ["commentID", "sessionID", "sessionTitle"])
    assert.equal(event.location.directory, test.workspace)
  }
  test.assertAttribution()
  test.checks.push("each stateless teacher call has fresh attribution, separate from coding sessions and their affinity headers")
  const rows = test.teacherRecords()
  assert.ok(rows.length > 0)
  for (const row of rows) {
    const setting = JSON.parse(String(row.value))
    assert.deepEqual(Object.keys(setting).sort(), ["enabled", "sessionID"])
    assert.equal(typeof setting.enabled, "boolean")
    assert.ok(allSessions.includes(setting.sessionID))
    const suffix = `:v2/settings/${encodeURIComponent(setting.sessionID)}`
    if (String(row.key).endsWith(`${suffix}/off`)) {
      assert.equal(setting.enabled, false)
      assert.ok(rows.some(entry => String(entry.key).endsWith(suffix) && JSON.parse(String(entry.value)).enabled === false))
    } else {
      assert.ok(String(row.key).endsWith(suffix))
    }
  }
  test.checks.push("only explicit switch records and opt-out markers remain in the private plugin KV namespace")
  assert.deepEqual(await test.client.credential.list(), [])
}

const options = parseArgs(process.argv.slice(2))
const test = await fixture(options)
let passed = false
let failure: unknown
try {
  await run(test, options)
  passed = true
} catch (error) {
  failure = error
  process.exitCode = 1
} finally {
  try { await test.close(passed, failure) }
  catch (error) {
    passed = false
    process.exitCode = 1
    console.error(test.sanitize(String(error)))
  }
  console.log(JSON.stringify({ passed, checks: test.checks, artifacts: test.root }, null, 2))
  if (failure) console.error(test.sanitize(failure instanceof Error ? failure.message : "Synthetic smoke failed"))
}
