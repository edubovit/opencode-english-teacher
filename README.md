# opencode-english-teacher

Quiet English feedback for the OpenCode V2 terminal UI. Checks new user messages in the background and notifies you only when it finds useful corrections.

- Grammar, tenses, word choice, and noticeably unnatural phrasing.
- Up to five short corrections, in English. No praise, scores, or whole-message rewrites.
- A single correction is unnumbered; multiple corrections form a numbered list.
- One isolated message per request. No conversation history, repository instructions, tools, or attachments.
- Per-session corrections kept in server memory. Only the session's on/off setting survives a server restart.

Analysis consumes additional model usage, including when no correction is returned. Text is sent to your selected model provider under its usual billing and retention policies.

## Install from a checkout

Use OpenCode 2.5.1. Later V2 versions need their own compatibility check. Building from a checkout needs Node 24 or newer.

**Upgrading from a version that saved corrections?** This version removes old correction records and previews when it loads, without importing them. It keeps explicit session on/off choices. Update any other registration on the same server that still runs the old plugin; it can still write corrections.

In this repository:

```sh
npm ci --ignore-scripts
npm run build
```

Add the plugin **directory** to your global `opencode.json(c)` for all projects, or a project's `opencode.json(c)` for that project only. Replace the example directory with your checkout path. Do not point to an individual `.ts` file.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-english-teacher",
      "options": {
        "model": "openai/gpt-6.1-terra",
        "variant": "low"
      }
    }
  ]
}
```

This example selects GPT-6.1 Terra with low reasoning. The model must be in the location's enabled chat model list and support the requested variant. A stale override fails instead of sending text to a disabled model or falling back. The plugin reuses host authentication; it requires no separate API key.

OpenCode watches configuration changes. Use `/reload` if necessary. The package includes both server and TUI entrypoints; do not register its TUI a second time in `cli.json`.

This repository does not publish or install a registry release automatically. To distribute a local package, use `npm pack`; the package exports the same server and TUI entrypoints.

If installing the tarball as a dependency, check the [dependency advisories](docs/contributing/DEVELOPMENT.md#dependency-audit). npm does not apply this checkout's `glob` override to a consuming project.

## Use

Send a message normally. When corrections are ready, an in-app notification identifies the session. Open `/english`, or Ctrl+P → **English teacher**.

The view opens on the latest **commented** message, even if a newer message has no corrections.

| Key | Action |
| --- | --- |
| Page Up | Older commented message |
| Page Down | Newer commented message |
| Up / Down | Scroll the current comment |
| L | Open the commented-message list |
| T | Turn analysis on/off for this session |
| R | Refresh comments and status; does not rerun analysis |
| Escape | Close, or return from the message list |

In the list, Up/Down select a message and Enter opens it. Only commented messages appear, newest first. Opening menus never submits a prompt or changes the conversation.

Restarting the **OpenCode server** clears all teacher comments. Closing `/english`, restarting the terminal client, or turning analysis off does not clear comments on the running server. Disabling cancels pending analyses; re-enabling checks only new messages. Your session's on/off choice survives a server restart.

## Configuration

All options are optional. Omitting `options` enables analysis by default and inherits the session's model and reasoning variant.

| Option | Default | Meaning |
| --- | --- | --- |
| `enabledByDefault` | `true` | Analysis state for sessions without an explicit on/off override |
| `model` | Session model | Model in `provider/model` format |
| `variant` | See below | Host-defined reasoning variant |

Model selection:

- No overrides: session model and variant.
- Model only: configured model with its default variant.
- Variant only: session model with the configured variant.
- Both: configured model and variant.

If the session has no explicit model, the teacher uses the agent's available model, then the last model it observed running in that session, then the location default. It never searches the transcript for an earlier model. After a reload, move, or committed revert, the default can therefore differ from the coding assistant's choice. Set `model` to always use a specific provider and model.

Set `"enabledByDefault": false` to require enabling analysis in each session. Explicit session choices survive changes to this default. Unknown or invalid options suspend analysis and display an error; they do not silently fall back.

## Customize the teacher

The server plugin creates `~/.config/opencode/english-teacher.md` with its default teaching instructions when the file is missing. If `XDG_CONFIG_HOME` is an absolute path, it uses `$XDG_CONFIG_HOME/opencode/english-teacher.md` instead. This is one global file shared across projects and sessions, on the machine running the OpenCode server—not necessarily the terminal client.

Edit the file to change the teacher's focus, strictness, wording, or explanation style. It is read before each analysis request; no restart is required. In-flight requests keep the instructions already sent, and earlier comments are not reanalyzed. Existing files are never overwritten, including empty files. Delete the file to restore defaults on the next load or analysis.

Use nonblank UTF-8 text, at most 64 KiB. Invalid/unreadable files produce an analysis error in `/english`, not a silent fallback. The plugin still enforces isolated English input, its JSON response contract, at most five corrections, length limits, and UI numbering. Changing the file cannot enable tools or add conversation history. Do not put secrets in it: its contents are sent to the selected model provider. Project configuration and `OPENCODE_CONFIG_DIR` do not select a different teacher file.

## Boundaries

- Only new messages observed while the plugin is active and enabled are checked. No history backfill or replay of interrupted jobs.
- Child sessions and OpenCode's memory maintenance sessions are excluded. The teacher also skips recognized automations, goal kickoffs, and built-in command templates such as `/review` and `/init`. Other generated prompts in root sessions may be indistinguishable from human input.
- Other languages and obvious copied text, code, logs, and quotations are not correction targets. Unmarked pasted prose cannot reliably be distinguished from original writing.
- Comments describe the submitted text. Native undo does not rewrite teaching history. Forks start with their own settings and no copied teacher history.
- Analysis failures appear in `/english`, not as corrections. A failed request does not mean the English is correct.
- Each location runs at most two analyses at once, with 100 waiting jobs and a two-minute analysis deadline including queue time. Messages over 64,000 UTF-16 characters are skipped with a visible status rather than silently truncated.
- Stateless generation is an experimental OpenCode API. Providers requiring session-specific request hooks may be incompatible. Unsupported models, variants, or authentication paths fail without model fallback or conversation-context leakage.
- The teacher samples the session's model choice when it observes the message. A simultaneous model change, or a plugin that rewrites only the coding assistant's model, can make the two requests use different models.
- The plugin does not write new corrections or source previews to disk. This does not delete the original messages from OpenCode, erase old backups, or change the provider's retention policy.

See [development and testing](docs/contributing/DEVELOPMENT.md) for test commands and implementation boundaries.
