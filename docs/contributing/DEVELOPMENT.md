# Development and testing

## Setup

Use Node 24+ and npm. The plugin, client and theme packages target [OpenCode 2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1). Development uses the [host's runtime versions](https://github.com/anomalyco/opencode/blob/v2.5.1/package.json): Effect 4.1.0, OpenTUI 0.9.13, Solid 1.9.17 and Bun 1.4.4. Keep the lockfile in sync; do not resolve host peers with `--force`.

```sh
npm ci --ignore-scripts
npm run build
npm run check
```

The Node engine warning from OpenTUI concerns its Node renderer backend. Renderer tests run on the pinned optional Bun binary instead. OpenCode supplies its own host runtime for plugins; do not bundle a second Effect/OpenTUI instance or use private host imports.

The build compiles TUI JSX into `dist/tui.js` using the public OpenTUI Solid Bun plugin. All package imports remain external; host runtimes are not bundled. Rebuild after changing UI/shared client code. `npm pack` runs the build through `prepack`; consumer installation requires no lifecycle scripts. Server code remains TypeScript and has no JSX.

## Tests

GitHub Actions runs on pushes, pull requests, and manual dispatch. Its Linux and Windows jobs use Node 24, install locked dependencies without lifecycle scripts, and run `npm run check` plus a package dry-run. Actions are pinned to commit SHAs, repository permissions are read-only, and checkout credentials are not retained. No secrets, installed-host tests, or live model requests are used in CI. Host/provider verification remains separate.

```sh
npm run typecheck
npm test
npm run test:tui
npm run test:host
npm run test:host -- --tui
npm run test:host -- --pack --tui
```

The host harness uses a private OpenCode server, isolated user/config/data directories, generated authentication, and a loopback synthetic provider. It must not use real credentials or change the shared service. Set `OPENCODE_BIN` to the native executable when automatic discovery is unsuitable. Keep source files stable while installed-host tests are running; file watching can reload the test plugin mid-scenario. To exercise migration, pass `--upgrade-from=/absolute/path/to/built-0.3.0-checkout` after the npm script's `--` separator. Only the harness inspects its temporary fixture database; the plugin uses public APIs.

Real-provider checks consume usage and require explicit approval:

```sh
npm run test:live -- --allow-usage
```

The live script uses only `openai/gpt-6.1-terra` with `low`, fixed synthetic text, and the public stateless-generation API through the authenticated OpenCode CLI. It does not install the plugin, access session history, or change configuration. Passing these checks does not establish compatibility with other providers or deterministic linguistic accuracy.

Test package contents with `npm pack --dry-run`. Test a freshly packed install through the actual host rather than importing packaged TypeScript with Node's native type stripping.

## Architecture

- The server observes successful user admissions. It ignores children, synthetic/control input, and foreign locations. Native automations and goal kickoffs have recognizable admission metadata. OpenCode 2.5.1 marks [memory maintenance sessions](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/home-memory.ts) with `homeMemoryMaintenance: true`. Reject those sessions even if a hook rewrites the text. Match known maintenance and [command template](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/command.ts) openings as an additional heuristic.
- Local filtering removes obvious source/code material. Mention offsets must match the admitted text; a shifted offset is usable only when the label has one unambiguous match. If it cannot be located safely, skip the message. Global user-owned teacher instructions, a fixed response/isolation contract, and one filtered message form a stateless request. Language/authorship decisions that cannot be made locally remain conservative model judgments.
- Freeze the model and variant at admission. Recheck both against the enabled chat catalog before dispatch, including after a queue wait. The host treats `default` as no variant overlay. The teacher inherits the catalog selection, not a later `experimental.model.resolve` rewrite in the [session runner](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/model.ts). Session metadata is used only for routing, eligibility, and model selection; it is never analysis input.
- Server RAM owns corrections. Plugin KV stores explicit session on/off choices, not feedback. Native session history, metadata, and model state are not modified.
- Authenticated native RPC connects the server and TUI. Shared schemas validate inputs, outputs, comments, and model results.
- Corrections are rendered by the UI, not copied as arbitrary model-formatted Markdown. Page Up means older; Page Down means newer.

For an implicit session model, the host prefers an available agent model, then the latest assistant model, then the location fallback. The host's [metadata-only lookup](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/store.ts#L214) is internal. The plugin instead snapshots the last local `session.step.started` model reference observed before admission. It clears that reference on move, deletion, committed revert or activation teardown. Without an observed step, only the agent and location defaults are available. Do not load session messages to fill that gap.

The server calls [`ctx.experimental.generate.text`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/generate.ts) in a scoped Effect and rejects stale results after interruption. Do not substitute `session.generate`, which includes history and agent context.

The stateless response exposes text, not usage or finish-reason metadata. Schema validation catches malformed/truncated JSON; it cannot prove semantic completeness or that a provider stopped for the intended reason.

`src/prompt-file.ts` reads the global `english-teacher.md` under absolute `XDG_CONFIG_HOME/opencode`, or the server user's home `.config/opencode` directory. Initialization publishes a fully written UTF-8 temporary file using an exclusive hard link, so simultaneous plugin instances cannot overwrite existing edits or read a partially initialized default. Initialization requires a filesystem supporting hard links; failures are reported without fallback. Only the designated prompt is read, with a 64 KiB bound; project files and attachments remain excluded. Instructions are read at dispatch, including for queued jobs. Startup attempts initialization, and subsequent analysis retries file access; errors are sanitized. Tests use isolated directories, never the real global file. Live linguistic fixtures deliberately use the built-in default rather than user customizations.

## State and lifecycle invariants

- Each admission has one identity; event repetition must not produce another correction or notification.
- An explicit session override takes precedence over `enabledByDefault`. New sessions and forks do not inherit teacher state.
- Disable, deletion, ownership loss, unload, and timeout revoke pending work. A [location can remain alive after shutdown](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/location-services.ts#L188-L218) while the coding assistant finishes a step. Observe matching `location.shutdown` independently of the admission queue. Recheck opt-out, eligibility and ownership under the shared session reservation before dispatch and again before publishing to RAM. Notify only after insertion.
- Do not replay missed events or restart interrupted jobs. Subscriptions are live-only.
- Sort by source admission order, never completion order. Do not jump to a newly completed comment while an older one is being read.
- RPC handlers recheck the session's location after history reads and setting writes. A failed notification does not remove a comment. The TUI discards stale reads and cached pages on reconnect; it never restores history to the server.
- Error text is sanitized. Do not log prompts, corrections, credentials, or raw provider output.

Operational limits are constants: two simultaneous requests and 100 waiting jobs per location, a 120-second analysis deadline including queue/preflight time, and 64,000 UTF-16 characters of raw input. Each location checks up to 25 session settings and 25 in-memory histories per minute for missed deletions. Deletion also reconciles on access.

Corrections, previews, admission IDs, ordering and counts live in memory. Reopening a client reads the running server's history; starting a new server process starts empty, even with the same database. Cursors belong to one session's live history. Stale page cursors and relative navigation from a missing comment are rejected. A direct view with a missing selection opens the latest comment or the empty view. No jobs, comments or notifications are replayed.

The local loader can reevaluate server modules. Keep the history maps and session reservations behind a versioned symbol and a `WeakMap` keyed by the host's **`ctx.app` object**, not its name or version. Standard 2.5.1 [server routes](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/server/src/routes.ts) supply a host-wide app object to [plugin contexts](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/host.ts). Its identity is not a documented lifetime guarantee. Test full location reloads on host upgrades. Keep jobs, subscribers, settings snapshots, and handlers local to their activation.

On upgrade, remove recognized legacy correction data from plugin KV without importing it into RAM. Keep the last committed explicit setting, not a value from an interrupted toggle. Admission decisions and toggles reserve FIFO order for each session. A durable preparation marker protects setting writes; it is never used for comments. Removing KV entries is logical deletion, not secure erasure from database pages or backups.

## Dependency audit

Run `npm audit` on the checkout and separately on a clean package consumer. OpenCode 2.5.1 supplies `cross-spawn` 7.1.2. The checkout overrides `glob` under `@opencode/util` to 13.0.7 for the [cancellation backport](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4). [npm applies overrides only from the installation root](https://docs.npmjs.com/cli/v12/configuring-npm/package-json#overrides). This override does not apply to a consuming project or the OpenCode executable.

The locked tree still contains advisories for tar 7 [archive extraction](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4) and [resource usage](https://github.com/advisories/GHSA-7c32-79xj-j3jp), glob [ignore patterns](https://github.com/advisories/GHSA-qxr8-q827-836c) and [path handling](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g), and minimatch [pattern amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4). The fixed majors change APIs used by upstream dependencies; for example, [pacote](https://github.com/npm/pacote/blob/v21.5.1/lib/fetcher.js#L384-L405) needs the stream interface [removed in tar 8](https://github.com/isaacs/node-tar/blob/v8.1.7/CHANGELOG.md#L85-L88). The teacher does not pass message text to a shell, archive extractor, or filesystem glob. That is not a safety claim about the host or its package manager.

## Release gate

Verify source and package loading, isolated provider requests, real-server RPC, cancellation, deletion, multi-session/location ownership, and actual terminal input. Restart an isolated server against the same database: history, counts, cursors, and pending jobs must not survive; explicit settings must. For upgrade tests, seed an old plugin through its production write path and check both the new RPC and the plugin's KV namespace. Renderer tests alone do not prove installed TUI behavior. Synthetic provider success does not prove real authentication, correction quality, or all transport compatibility.

Do not commit, publish, activate globally, or restart the user's shared service as a side effect of testing.
