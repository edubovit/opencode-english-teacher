# opencode-english-teacher

Get English feedback while you work in the OpenCode terminal. Send your message as usual. The teacher checks it in the background without editing the message or interrupting the coding assistant. You get a notification only when there's a useful correction.

Open `/english` or choose **English teacher** from **Ctrl+P**. For example:

> "gives advices" → "gives advice" — "Advice" is uncountable.

By default the teacher focuses on grammar, tense, word choice, and noticeably unnatural phrasing. It skips cosmetic edits. One correction stands alone; two to five appear as a numbered list.

**Model usage:** Each check sends the teaching instructions and text from one message to your selected provider. Even a check with no corrections can incur charges. The provider's usual billing and retention policies apply.

## Install

Plugin **0.6.1** targets OpenCode **2.6.7**. Use Node.js **24 or newer** with npm to build a checkout. Other OpenCode V2 releases need their own compatibility check.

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

Open `/english` from a session. The teacher opens full screen in OpenCode's session panel, replacing any visible right-hand panel or terminal. Escape returns you to your draft in chat or shell mode.

The view opens on the newest message **with corrections**. Newer messages without comments do not replace it. If another correction arrives while you're reading, the selection stays put. Notifications name the source session without showing the correction or switching sessions.

| Key | Comment view | Message list |
| --- | --- | --- |
| Page Up / Page Down | Older / newer comment | Older / newer page |
| ↑ / ↓ | Scroll the comment | Select a message |
| L / Enter | L opens the list | Enter opens the selection |
| T | Toggle analysis for this session | Same |
| R | Refresh without rechecking the text | Refresh the list and status |
| Escape | Close | Go back |

Turning analysis off cancels pending checks. Turning it back on checks only new messages. **Comments stay in server memory** until the session is deleted or the OpenCode server restarts. Closing the terminal, reloading the plugin on the same server, or turning analysis off keeps existing comments. The session switch survives a restart. Undo does not rewrite comments; forks start with their own settings and empty history.

Checks start when a message enters the inbox, even while the coding assistant is busy. Cancelling queued input stops its pending check. The provider may already have received the text. Published comments stay in history, and resubmitting the message starts a new check.

## Choose a model

All options are optional.

| Option | Default | Meaning |
| --- | --- | --- |
| `enabledByDefault` | `true` | Set to `false` to opt in with T in each session. Explicit switches take precedence. |
| `model` | Session model | Use an enabled chat model in `provider/model` format. |
| `variant` | Session variant when inheriting the model; otherwise the chosen model's default | Override the reasoning variant, even when inheriting the model. |

When the session has no explicit model, the teacher tries the agent's available model, the most recent model it observed running in this session, then OpenCode's default. If the agent itself is missing, the check stops. Without a configured default, OpenCode can use a recent session from another project or an available text model. **Set `model` to pin the provider.** The teacher never searches the transcript. A reload, move, undo, simultaneous model change, or plugin that reroutes the coding assistant can make the choices differ.

Invalid options suspend analysis. An unavailable explicit model or variant fails the check. `/english` shows provider errors such as authentication failures or rate limits without displaying the provider's raw response.

The teacher uses OpenCode's stateless text generation API. It can inherit the Persistent variant while keeping the coding assistant's reminders and deadline out of your feedback. Providers that rely on session-specific routing or authentication, such as GitHub Copilot's **Auto** selection or Google AI Plan, may need a separate teacher model that supports stateless requests.

## Customize the feedback

Edit `~/.config/opencode/english-teacher.md` **on the server**. If the server has an absolute `XDG_CONFIG_HOME`, the path is `$XDG_CONFIG_HOME/opencode/english-teacher.md`. One file serves all projects and sessions for that server user.

For example, add: *Focus on articles and prepositions. Explain each correction in one short sentence.*

The teacher creates the file if missing and reads it before each request. No reload is needed. Existing files are never overwritten, even if blank. Delete it to restore the defaults on the next load or check. Use nonblank UTF-8 text up to 64 KiB. Keep secrets out of the file: its contents go to the model. Custom guidance cannot add tools, conversation history, or change the five-correction limit.

## What gets checked

- Only new user messages observed while enabled. No backfill or replay of interrupted checks.
- No child sessions, memory maintenance sessions, recognized automations, goal kickoffs, agent prompts marked by OpenCode's cross-session tools, or recognized command templates such as `/review` and `/init`. Other generated messages in root sessions may look like human input.
- The teacher excludes structured attachments, conversation history, repository instructions, and tools. It strips recognizable text files appended by `opencode run --file` and Mini. For embedded ACP resources it checks only the prose preceding the first recognized resource. Piped stdin can look like typed text.
- For recognized Desktop messages it checks the typed portion, removing session mentions, file references, quotes and notes. It skips ambiguous context and Rewind reports. The feedback view is available in the terminal.
- It filters obvious code, logs, JSON blocks, quotes, email addresses, and pasted material and asks the model to check only English prose. These filters are imperfect. Avoid including secrets or sensitive data in messages.
- Each location allows two concurrent checks and 100 waiting. The two-minute deadline includes time in the queue. Messages over 64,000 UTF-16 code units are skipped rather than truncated. Open `/english` to see limits or failures; a failed check isn't a clean result.

See [development and testing](docs/contributing/DEVELOPMENT.md) for package builds, the [dependency audit](docs/contributing/DEVELOPMENT.md#dependency-audit), and release checks.
