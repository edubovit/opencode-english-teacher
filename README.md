# opencode-english-teacher

Get English feedback while you work in the OpenCode terminal. Send your message as usual. The teacher checks it in the background without editing the message or interrupting the coding assistant. You get a notification only when there's a useful correction.

Open `/english` or choose **English teacher** from **Ctrl+P**. For example:

> "gives advices" → "gives advice" — "Advice" is uncountable.

By default the teacher focuses on grammar, tense, word choice, and noticeably unnatural phrasing. It skips cosmetic edits. One correction stands alone; two to five appear as a numbered list.

**Model usage:** Each check sends the teaching instructions and text from one message to your selected provider. Even a check with no corrections can incur charges. The provider's usual billing and retention policies apply.

## Install

Use OpenCode **2.5.1** and Node.js **24 or newer** with npm. Other OpenCode V2 releases need their own compatibility check.

From the checkout, run:

```sh
npm ci --ignore-scripts
npm run build
```

Add the plugin **directory** to `plugins` in your global `opencode.json` or `opencode.jsonc`. To limit it to one project, use that project's configuration instead. Replace the example path with your checkout directory.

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

This selects GPT-6.1 Terra with low reasoning. Remove `options` to follow the session model and variant. OpenCode supplies authentication and loads both parts of the plugin from this entry. No second registration in `cli.json` is needed. OpenCode watches the configuration; use `/reload` if needed.

**Updating a checkout?** Run both commands again. If you used a version that saved corrections to disk, startup removes recognized old feedback and previews and keeps your explicit session switches. Update every registration on the server so an older copy can't keep saving corrections. Cleanup does not erase backups or change your original OpenCode messages.

## Read and manage comments

The view opens on the newest message **with corrections** in the current session. Newer messages without comments do not replace it. If another correction arrives while you're reading, the selection stays put. Notifications name the source session without showing the correction or switching sessions.

| Key | Comment view | Message list |
| --- | --- | --- |
| Page Up / Page Down | Older / newer comment | Older / newer page |
| ↑ / ↓ | Scroll the comment | Select a message |
| L / Enter | L opens the list | Enter opens the selection |
| T | Toggle analysis for this session | Same |
| R | Refresh without rechecking the text | Refresh the list and status |
| Escape | Close | Go back |

Turning analysis off cancels pending checks. Turning it back on checks only new messages. **Comments stay in server memory** until the session is deleted or the OpenCode server restarts. Closing the terminal, reloading the plugin on the same server, or turning analysis off keeps existing comments. The session switch survives a restart. Undo does not rewrite comments; forks start with their own settings and empty history.

## Choose a model

All options are optional.

| Option | Default | Meaning |
| --- | --- | --- |
| `enabledByDefault` | `true` | Set to `false` to opt in with T in each session. Explicit switches take precedence. |
| `model` | Session model | Use an enabled chat model in `provider/model` format. |
| `variant` | Session variant when inheriting the model; otherwise the chosen model's default | Override the reasoning variant, even when inheriting the model. |

When the session has no explicit model, the teacher tries the agent's available model, the most recent model it observed running in this session, then the location default. It never searches the transcript. A reload, move, undo, simultaneous model change, or plugin that reroutes the coding assistant can make the choices differ.

Invalid options suspend analysis. If a model, variant, or credential is unavailable, the teacher reports the problem in `/english` instead of switching providers. Providers that need session-specific hooks may not work with OpenCode's experimental stateless generation API.

## Customize the feedback

Edit `~/.config/opencode/english-teacher.md` **on the server**. If the server has an absolute `XDG_CONFIG_HOME`, the path is `$XDG_CONFIG_HOME/opencode/english-teacher.md`. One file serves all projects and sessions for that server user.

For example, add: *Focus on articles and prepositions. Explain each correction in one short sentence.*

The teacher creates the file if missing and reads it before each request. No reload is needed. Existing files are never overwritten, even if blank. Delete it to restore the defaults on the next load or check. Use nonblank UTF-8 text up to 64 KiB. Keep secrets out of the file: its contents go to the model. Custom guidance cannot add tools, conversation history, or change the five-correction limit.

## What gets checked

- Only new user messages observed while enabled. No backfill or replay of interrupted checks.
- No child sessions, memory maintenance sessions, recognized automations, goal kickoffs, or recognized command templates such as `/review` and `/init`. Other generated messages in root sessions may look like human input.
- The teacher excludes attachments, conversation history, repository instructions, and tools. It filters obvious code, logs, quotes, and pasted material and asks the model to check only English prose. Unmarked pasted text and mixed languages can be hard to identify.
- Each location allows two concurrent checks and 100 waiting. The two-minute deadline includes time in the queue. Messages over 64,000 UTF-16 code units are skipped rather than truncated. Open `/english` to see limits or failures; a failed check isn't a clean result.

See [development and testing](docs/contributing/DEVELOPMENT.md) for package builds, the [dependency audit](docs/contributing/DEVELOPMENT.md#dependency-audit), and release checks.
