# Development and testing

## Setup

Use Node.js 24+ and npm. The plugin, client, and theme target [OpenCode 2.5.1](https://github.com/anomalyco/opencode/releases/tag/v2.5.1). Development matches the [host runtime](https://github.com/anomalyco/opencode/blob/v2.5.1/package.json): Effect 4.1.0, OpenTUI 0.9.13, Solid 1.9.17, and Bun 1.4.4.

```sh
npm ci --ignore-scripts
npm run check
npm pack --dry-run --ignore-scripts
```

`check` builds the terminal entry point, typechecks the project, runs Node tests, then runs the Bun renderer suite. Run individual stages with `npm run build`, `npm run typecheck`, `npm test`, and `npm run test:tui`. Build before running the renderer suite separately: it tests both the source and the shipped entry point. For a focused test, use `node --test tests/history.test.ts`.

Node runs the checkout's `.ts` files directly. Use explicit extensions, type-only imports, and erasable TypeScript syntax. `scripts/bun.mjs` finds the local platform binary for both JSX compilation and renderer tests. Keep optional and development dependencies installed. On Node 24, OpenTUI's engine warning concerns its Node renderer; these tests use Bun.

The build produces `dist/tui.js` and `dist/tui.d.ts` from `src/tui.tsx`. Keep package imports external so OpenCode supplies the runtime. Rebuild after changing the TUI or its imports. `npm pack` builds through `prepack`; consumer installs need no hooks. The server stays in TypeScript. Test the installed directory in OpenCode: Node's type stripping does not load TypeScript under `node_modules`.

CI runs the three setup commands on Windows and Ubuntu with Node 24. Installed-host and live-provider checks are separate.

## Follow a message

1. `server.ts` loads `src/server.ts`. Activation reads the global instructions, runs storage cleanup, registers the [RPC contract](../../src/rpc.ts), and subscribes to live events. A separate `location.shutdown` subscription stops the plugin even when [an in-flight coding request keeps the old location alive](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/location-services.ts#L188-L218).
2. `src/admission.ts` projects `session.inbox.enqueued` to a user message with identity, ordering, and routing data. It rejects foreign locations, native automation and goal markers, and known [command templates](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/command.ts). Editor offsets can differ from string indices. A shifted attachment mention must have a unique literal match or the message is skipped. Also check the session for a parent and the [memory maintenance flag](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/home-memory.ts).
3. `src/service.ts` owns session access, switches, and teardown. `src/session-queue.ts` reserves FIFO order **before** asynchronous work, so enabling cannot authorize an earlier submission. A move or deletion invalidates outstanding claims even if the session returns to the same directory.
4. `src/jobs.ts` deduplicates admissions, checks eligibility, filters prose, and freezes the model before waiting. Each location allows two concurrent analyses plus 100 queued jobs. The 120-second deadline includes preflight and queue time. The input bound is 64,000 UTF-16 code units. Local exclusions do not trigger terminal refreshes.
5. `src/host.ts` adapts public OpenCode APIs. Recheck the switch, model and variant, and owner before sending text. Start the request under the session reservation, then release it while waiting. Recheck the switch and owner before publishing. Disable, deletion, movement, observation loss, and teardown revoke outstanding work. Never interrupt the coding assistant.
6. `src/filter.ts` selects likely authored prose. `src/analysis.ts` combines teaching guidance, a fixed contract, and one JSON-encoded message. Validate the response against `src/contracts.ts` and the selected prose. Empty corrections mean silence. Invalid output is a failure; never retry to repair formatting or log raw text. The response exposes no finish reason or usage.
7. Publish valid corrections in `src/history.ts` by source order, independent of completion order. Send a best-effort toast event only after insertion. A slow notification must not hold the session lock. Clients refetch state on changes; they never send cached history back to the server.

### Provider and prompt boundaries

Use [`ctx.experimental.generate.text`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/generate.ts) with an explicit model. `session.generate` would include history and agent context. Do not fetch a transcript to reproduce the [runner's](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/runner/model.ts) internal [last-model lookup](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/store.ts#L214). For implicit selections, prefer the agent, then the last local `session.step.started` model, then the location fallback. Move, deletion, committed revert, or teardown clears the observed reference. Session-only `experimental.model.resolve` hooks can reroute coding independently.

`src/prompt-file.ts` reads the [server user's prompt](../../README.md#customize-the-feedback) at dispatch, including for queued jobs. `OPENCODE_CONFIG_DIR` and project config do not change this path. First use publishes a complete temporary file with an exclusive hard link; the filesystem must support hard links. Invalid files stop the affected check. Isolate `XDG_CONFIG_HOME` in tests.

### State and terminal behavior

| Lifetime | Owner and invariant |
| --- | --- |
| Activation | Workers, observed models, errors, deduplication, and subscriptions stop together. A replacement closes the prior worker scope for the same directory and workspace. Revoke analysis in parallel with deletion cleanup. No backfill or replay. |
| Running server | `src/server-state.ts` shares history and session reservations across location reloads via a versioned symbol and a weak map keyed by `ctx.app`. The [2.5.1 router](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/server/src/routes.ts) and [plugin host](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/host.ts) share this object. Its identity is not a public guarantee; retest reloads when upgrading. |
| Durable storage | `src/storage.ts` writes only explicit switches. Preparation records protect the last committed choice if a write is interrupted. `src/legacy-storage.ts` removes recognized old feedback without importing it. Keep unknown data and fail closed on unreadable choices. If a current setting is absent, check for opt-outs written by older registrations even after cleanup. |
| Terminal view | `tui.ts` loads the compiled UI. `src/ui/client.ts` connects through authenticated RPC. `src/ui/model.ts` coordinates selection, paging, cancellation and refresh. Reconnect clears stale snapshots; deletion invalidates that session. `src/ui/teacher.tsx` owns keyboard input and presentation. |

Every minute each location checks up to 25 durable settings and 25 histories for missed deletions. RPC also checks ownership on access. Cursors identify an anchor within one live history. Reject expired pages and missing directional anchors. A direct view of an expired selection opens the latest comment or empty view. Page Up selects older messages; Page Down selects newer ones.

## Test against OpenCode

Use the native 2.5.1 executable. Set `OPENCODE_BIN` to its absolute path if automatic discovery fails. On Windows use the `.exe`, not the npm shim. The package check also needs npm; `NPM_CLI` can point to `npm-cli.js`.

```sh
npm run test:host
npm run test:host -- --tui
npm run test:host -- --pack --tui
```

The first command exercises the private server; `--tui` adds an actual terminal. `--pack` installs a fresh tarball with normal peer resolution and registers the installed directory. Keep production files stable during each run. The harness verifies a private PID, isolated home and database, generated authentication, and a loopback provider. Only the harness inspects its fixture database. Do not change the shared service, global configuration, or live sessions.

For a release, run both checkout and packaged terminal tests. Verify the one-message request on the wire, cancellation while coding continues, settings, location moves, and terminal input. A same-process reload must keep history and cursors. A new process on the same database must keep only explicit switches, with no pending work or replay.

To test the transition from disk-backed history, build an isolated checkout of plugin 0.3.0 (commit `a16176e`) with its own locked dependencies. Supply its absolute path:

```sh
npm run test:host -- --pack --tui --upgrade-from=/absolute/path/to/built-0.3.0-checkout
```

The harness seeds records through the old plugin, then checks the new RPC and logical storage. Logical removal does not erase old database pages or backups.

**Live checks consume provider usage and need explicit approval.** `npm run test:live -- --allow-usage` sends fixed synthetic cases and built-in guidance through the authenticated CLI to `openai/gpt-6.1-terra` with `low`. It checks language feedback, not plugin loading. Synthetic HTTP tests do not establish provider authentication or linguistic quality.

## Dependency audit

Run `npm audit` and `npm audit --omit=dev` on the checkout. Also audit a clean tarball installation. The checkout overrides `glob` under `@opencode/util` to 13.0.7 for the [cancellation fix](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4). [npm applies overrides only at the installation root](https://docs.npmjs.com/cli/v12/configuring-npm/package-json#overrides), so a consumer can resolve an older version. Overrides do not patch OpenCode itself.

The OpenCode 2.5.1 dependency tree still has findings for [tar](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4), [glob](https://github.com/advisories/GHSA-qxr8-q827-836c), and [minimatch](https://github.com/advisories/GHSA-g3hv-75wg-m249). Avoid forced major upgrades: for example, [pacote](https://github.com/npm/pacote/blob/v21.5.1/lib/fetcher.js#L384-L405) depends on the [stream interface removed in tar 8](https://github.com/isaacs/node-tar/blob/v8.1.7/CHANGELOG.md#L85-L88). Recheck the tree and installed package when updating the host.
