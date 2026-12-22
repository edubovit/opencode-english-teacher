# Development and testing

## Setup

Use Node.js 24+ and npm. The plugin, client, and theme target [OpenCode 2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7). Development matches the [host runtime](https://github.com/anomalyco/opencode/blob/v2.6.7/package.json): Effect 4.1.0, OpenTUI 0.9.18, Solid 1.9.17, and Bun 1.4.4.

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run --ignore-scripts
```

`check` builds the terminal entry point, typechecks the project, runs Node tests, then runs the Bun renderer suite. Run individual stages with `npm run build`, `npm run typecheck`, `npm test`, and `npm run test:tui`. Build before running the renderer suite separately: it tests both the source and the shipped entry point. For a focused test, use `node --test tests/history.test.ts`.

Node runs the checkout's `.ts` files directly. Use explicit extensions, type-only imports, and erasable TypeScript syntax. `scripts/bun.mjs` finds the local platform binary for both JSX compilation and renderer tests. Keep optional and development dependencies installed. On Node 24, OpenTUI's engine warning concerns its Node renderer; these tests use Bun.

The build produces `dist/tui.js` and `dist/tui.d.ts` from `src/tui.tsx`. Keep package imports external so OpenCode supplies the runtime. Rebuild after changing the TUI or its imports. `npm pack` builds through `prepack`; consumer installs need no hooks. The server stays in TypeScript. Test the installed directory in OpenCode: Node's type stripping does not load TypeScript under `node_modules`.

OpenCode [supplies the SDK and Effect](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/plugin/src/runtime.ts) and loads the terminal runtimes. They are optional peers with exact development pins. Keep `src/rpc.ts` usable with Zod alone: the server calls `Rpc.define` during registration and the typed client checks the contract.

CI runs the three setup commands on Windows and Ubuntu with Node 24 and audits production dependencies on Ubuntu. Installed-host and live-provider checks are separate.

## Follow a message

1. `server.ts` loads `src/server.ts`. Activation reads the global instructions, runs storage cleanup, registers the [RPC contract](../../src/rpc.ts), and subscribes to live events. A separate `location.shutdown` subscription stops the plugin even when [an in-flight coding request keeps the old location alive](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/location-services.ts#L188-L218).
2. `src/admission.ts` projects `session.inbox.enqueued` to a user message. The event ID identifies the admission and comment; [the inbox ID can be reused after cancellation](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/test/session-prompt.test.ts#L1510-L1545). Match `session.inbox.cancelled` by session, inbox ID and earlier sequence. Cancellation can arrive without a location. Enqueues must always match the local directory and workspace.
3. `src/service.ts` owns session access, switches, and teardown. `src/session-queue.ts` reserves FIFO order **before** asynchronous work, so enabling cannot authorize an earlier submission. A move or deletion invalidates outstanding claims even if the session returns to the same directory.
4. `src/jobs.ts` keeps the last enqueue sequence per session. The [bus serializes durable publications](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/bus.ts#L492-L501) and [delivers the selected types in order](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/bus.ts#L762-L775). The host's [durable wake state](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/doorbell.ts) can resume coding after a restart. Steering, retrying an accepted ID or resuming that work must never repeat an analysis.
   Each location allows two concurrent analyses plus 100 waiting. The 120-second deadline includes preflight and queue time. The input bound is 64,000 UTF-16 code units. Reservations occupy capacity immediately. The UI only counts a check once its turn has arrived, so silent exclusions cannot leave a stale pending count.
5. `src/host.ts` adapts public OpenCode APIs. Recheck the switch and owner, then the enabled model's text capabilities and variant immediately before dispatch. Start the request under the session reservation, then release it while waiting. Recheck the switch and owner before publishing. Cancellation, disabling, deletion, movement, observation loss and teardown revoke outstanding work. Never interrupt the coding assistant.
6. `src/filter.ts` selects likely authored prose. `src/analysis.ts` combines teaching guidance, a fixed contract, and one JSON-encoded message. Validate the response against `src/contracts.ts` and the selected prose. `src/display.ts` normalizes previews, titles and correction text so identical-looking edits are rejected. Empty corrections mean silence. Invalid output is a failure; never retry to repair formatting or log raw text.
7. Publish valid corrections in `src/history.ts` by source order, independent of completion order. Send a best-effort toast event only after insertion. A slow notification must not hold the session lock. Clients refetch state on changes; they never send cached history back to the server.

### Provider and prompt boundaries

Reject child and [memory maintenance](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/home-memory.ts) sessions, automation and goal markers, and known [command templates](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/command.ts). The [cross-session tools](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/cross-session.ts) deliver user-shaped prompts with `metadata.sessionOrigin.sessionID`, including self-delivery. Ignore them. The `experimental.step` hook injects messages outside the inbox; it is unsuitable as an authorship signal.

Some clients put attachments directly in the text:

- [CLI](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/run/run.ts#L128-L135) and [Mini](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/mini/stream-v2.transport.ts#L1815-L1832) append `<file name="…">` blocks. Cut from the first block; a file can contain its own closing tags. [ACP](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/acp/content.ts#L37-L51) has no resource end marker, so keep only the text before a recognizable path or URI header.
- For [Desktop prompts](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/desktop/crates/opencode-kit/src/quote.rs#L505-L537), verify the typed body against `displayText`, allowing [inline session references](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/desktop/features/mentions/src/wire.rs#L112-L170) in place of titles. Redact those references, attachment mentions, quotes and notes. A shifted mention needs a unique literal match. Rewind detection uses the [native contact sheet and trace pair](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/desktop/apps/desktop/src/surfaces/glitch/mod.rs#L338-L339) or the [web report heading](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/desktop/apps/desktop/src/surfaces/glitch/split.rs#L335-L358). These signatures can also match hand-written input.

Use [`ctx.experimental.generate.text`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/generate.ts#L234-L253) with an explicit model. Code Mode shares its [internal generator](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/generate.ts#L168-L215). The public API returns text without a schema option, finish reason or usage. `session.generate` would include history and agent context. Keep [Persistent reminders](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/persistent.ts) on the coding side. Map known provider errors to fixed messages. Provider configuration and [transport retries](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/model-retry.ts#L113-L145) remain under host control.

Freeze the model before waiting for a slot. For an implicit selection, [require a resolvable agent](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/context.ts#L197-L206). Prefer its available model, then the last local `session.step.started` model, then the [host fallback](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/model.ts#L361-L382). Never fetch a transcript to reproduce the [runner's](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/model.ts#L96-L145) internal [last-model lookup](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/store.ts#L249). Move, deletion, committed revert, or teardown clears the observed reference. Session-only hooks can change [Copilot routing](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/github-copilot.ts#L367-L380) or [Google AI Plan authentication](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/provider/google-ai-plan.ts#L174-L193).

`src/prompt-file.ts` reads the [server user's prompt](../../README.md#customize-the-feedback) at dispatch, including for queued jobs. `OPENCODE_CONFIG_DIR` and project config do not change this path. First use publishes a complete temporary file with an exclusive hard link; the filesystem must support hard links. Invalid files stop the affected check. Isolate `XDG_CONFIG_HOME` in tests.

### State and terminal behavior

| Lifetime | Owner and invariant |
| --- | --- |
| Activation | Workers, observed models, errors, deduplication, and subscriptions stop together. A replacement closes the prior worker scope for the same directory and workspace. Revoke analysis in parallel with deletion cleanup. No backfill or replay. |
| Running server | `src/server-state.ts` shares history and session reservations across location reloads via a versioned symbol and a weak map keyed by `ctx.app`. The [plugin host](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/host.ts#L59) supplies this object. Its identity is not a public guarantee; retest reloads when upgrading. |
| Durable storage | `src/storage.ts` writes only explicit switches. Preparation records protect the last committed choice during a toggle. A separate `/off` marker protects a committed opt-out if the primary record disappears. Enabling or deleting the session removes the marker. `src/legacy-storage.ts` removes recognized old feedback without importing it. |
| Terminal view | `tui.ts` loads the compiled UI. The host's [session panel](https://opencode.ai/docs/build/plugins/cli#session-panels) keeps the composer mounted, including shell mode. `src/ui/client.ts` connects through authenticated RPC. `src/ui/model.ts` coordinates selection, paging, cancellation and refresh. Reconnect clears stale snapshots; deletion invalidates that session. |

[OpenCode KV](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/kv.ts#L48-L105) hides malformed JSON from plugin reads and scans. Existing readable opt-outs gain a marker on migration or first access. A previously corrupted setting without a marker, or simultaneous loss of both records, is indistinguishable from an unset switch. Use `enabledByDefault: false` when explicit consent is required. Preserve unrecognized records and reject invalid decoded choices.

Every minute each location checks up to 25 durable settings (50 rows) and 25 histories for missed deletions. RPC also checks ownership on access. Cursors identify an anchor within one live history. Reject expired pages and missing directional anchors. A direct view of an expired selection opens the latest comment or empty view. Page Up selects older messages; Page Down selects newer ones.

## Test against OpenCode

Use the native 2.6.7 executable. Set `OPENCODE_BIN` to its absolute path if automatic discovery fails. On Windows use the `.exe`. The package check also needs npm; `NPM_CLI` can point to `npm-cli.js`.

```sh
npm run test:host
npm run test:host -- --tui
npm run test:host -- --pack --tui
```

The first command exercises the private server; `--tui` adds an actual terminal. `--pack` installs a fresh tarball, checks its dependency tree, typechecks the RPC entry point independently and registers the installed directory. Keep production files stable during each run. The harness checks for system-managed configuration before startup and verifies a private PID, isolated home and database, generated authentication and a loopback provider. Only the harness inspects its fixture database. It deliberately damages a synthetic opt-out record with its private server stopped to test recovery. Do not change the shared service, global configuration, or live sessions.

For a release, run both checkout and packaged terminal tests. Check one-message isolation on both provider protocols, native `run --file`, Persistent mode, cancellation while coding continues, location moves and chat/shell drafts. A same-process reload must keep history and cursors. A new process on the same database must keep only explicit switches, with no pending analysis or replay. Test an open terminal across restart at the same endpoint and credentials. A managed service can also change endpoints; the [TUI plugin API](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/plugin/api.tsx#L184) captures its client at setup, so retest that case separately.

To test an upgrade, build a separate checkout with its own locked dependencies. Use 0.6.0 (`a976f4a`) for the last release, 0.5.0 (`5eecfb8`) for switches without opt-out markers, or 0.3.0 (`a16176e`) for disk-backed history. Set `OPENCODE_PREVIOUS_BIN` to the corresponding 2.6.0, 2.5.1 or 2.4.3 native executable to upgrade the host and plugin together. Otherwise both phases use 2.6.7.

```sh
npm run test:host -- --pack --tui --upgrade-from=/absolute/path/to/built-0.6.0-checkout
```

The harness seeds records through the old plugin, then checks the new RPC and logical storage. Logical removal does not erase old database pages or backups.

**Live checks consume provider usage and need explicit approval.** `npm run test:live -- --allow-usage` sends fixed synthetic cases and built-in guidance through the authenticated CLI to `openai/gpt-6.1-terra` with `low`. It checks language feedback, not plugin loading. Synthetic HTTP tests do not establish provider authentication or linguistic quality.

## Dependency audit

Run `npm audit` and `npm audit --omit=dev` on the checkout. After a successful `--pack` run, also run `npm audit --prefix <artifacts>/install`. A clean installation of 0.6.1 pulls in only Zod. Root overrides affect development only. OpenCode supplies its own runtime.

The JSX compiler uses a scoped [parse5 fix](https://github.com/advisories/GHSA-wp8c-jm64-5g84) (8.1.1). Recheck the build and renderer when updating it because [parse5 8 is ESM-only](https://github.com/inikulin/parse5/releases/tag/v8.0.0).

The 2.6.7 development SDK pins `@opencode/util`. Even with `glob` and `minimatch` patched within their major versions, npm flags [glob](https://github.com/advisories/GHSA-qxr8-q827-836c), [minimatch](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [tar](https://github.com/advisories/GHSA-7c32-79xj-j3jp). Avoid forced upgrades across the SDK tree: [glob 14 changes matching semantics](https://github.com/isaacs/node-glob/blob/v14.0.9/changelog.md#14) and [pacote](https://github.com/npm/pacote/blob/v21.5.1/lib/fetcher.js#L384-L405) depends on the [stream interface removed in tar 8](https://github.com/isaacs/node-tar/blob/v8.1.7/CHANGELOG.md#L85-L88). Recheck the tree and installed package when updating the host.
