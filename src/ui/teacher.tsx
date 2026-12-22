import type { Context, KeymapCommand, PanelInput } from "@opencode/plugin/tui/context"
import { MouseButton, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { Correction } from "../contracts.ts"
import { displayText } from "../display.ts"
import { PAGE_SIZE } from "./client.ts"
import type { TeacherModel, TeacherState } from "./model.ts"

export type TeacherUI = Pick<Context, "theme" | "keymap">

export function sourceTime(time: number) {
  return new Date(time).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  })
}

function correctionText({ original, replacement, explanation }: Correction, index: number, count: number) {
  const number = count > 1 ? `${index + 1}. ` : ""
  const note = explanation ? ` — ${displayText(explanation)}` : ""
  return `${number}"${displayText(original)}" → "${displayText(replacement)}"${note}`
}

function statusText(state: TeacherState) {
  const status = state.view?.status
  if (!status) return state.error ? "Status unavailable" : "Loading…"
  const parts = [!status.eligible ? "Analysis unavailable" : status.enabled ? "Analysis on" : "Analysis off"]
  if (status.pending) parts.push(`${status.pending} pending`)
  if (state.loading) parts.push("Refreshing…")
  if (state.toggling) parts.push("Updating…")
  if (status.eligible) parts.push("Comments clear on server restart")
  return parts.join(" · ")
}

function emptyMessage(state: TeacherState) {
  if (state.mode === "list") {
    if (state.listError) return "Comments are unavailable."
    if (!state.page || state.listLoading) return "Loading comments…"
  } else {
    if (!state.view) return state.error ? "Comments are unavailable." : "Loading comments…"
    if (!state.view.status.eligible) return "Analysis is unavailable in child sessions and memory maintenance sessions."
  }
  return "No comments yet."
}

function listTitle({ page, pageIndex, listStale, listLoading }: TeacherState) {
  const parts = ["Comments"]
  if (page) parts.push(`page ${pageIndex + 1}`, `${page.total} in server memory`)
  if (listStale) parts.push("Press r to refresh")
  if (listLoading) parts.push("Loading…")
  return parts.join(" · ")
}

function navigationHints(state: TeacherState, compact: boolean) {
  if (state.mode === "list") {
    if (!state.page?.items.length) return ""
    return compact ? "↑↓ select  Enter open  PgUp/Dn" : "↑↓ select · Enter open · PgUp older page · PgDn newer page"
  }
  if (!state.view?.comment) return ""
  if (compact) return "↑↓ · PgUp older · PgDn newer"
  const newer = state.view.position - 1
  return `↑↓ scroll · PgUp older · PgDn newer${newer > 0 ? ` (${newer})` : ""}`
}

function scrollbars(theme: TeacherUI["theme"]) {
  return { trackOptions: { backgroundColor: theme.background.base, foregroundColor: theme.scrollbar.base } }
}

function HistoryPane(props: { state: TeacherState; theme: TeacherUI["theme"] }) {
  let list: ScrollBoxRenderable | undefined
  const page = createMemo(() => props.state.page)
  const selected = createMemo(() => props.state.selected)

  function revealSelected() {
    const id = page()?.items[selected()]?.id
    if (id && list && !list.isDestroyed) list.scrollChildIntoView(`english-row-${id}`)
  }
  createEffect(revealSelected)

  return <>
    <text fg={props.theme.text.muted} height={1} flexShrink={0} truncate>
      {listTitle(props.state)}
    </text>
    <scrollbox
      id="english-list"
      ref={list}
      onSizeChange={revealSelected}
      flexGrow={1}
      flexBasis={0}
      minHeight={0}
      scrollX={false}
      contentOptions={{ flexDirection: "column", paddingRight: 1 }}
      scrollbarOptions={scrollbars(props.theme)}
    >
      <Show when={page()?.items.length} fallback={<text fg={props.theme.text.muted}>{emptyMessage(props.state)}</text>}>
        <For each={page()?.items}>{(item, index) => {
          const active = () => index() === selected()
          const number = () => props.state.pageIndex * PAGE_SIZE + index() + 1
          return <box
            id={`english-row-${item.id}`}
            flexShrink={0}
            flexDirection="column"
            backgroundColor={active() ? props.theme.background.formfield.selected : props.theme.background.base}
          >
            <text fg={active() ? props.theme.text.formfield.focused : props.theme.text.base} maxHeight={2} wrapMode="word">
              {`${active() ? "›" : " "} ${displayText(item.preview)}`}
            </text>
            <text fg={props.theme.text.muted} height={1} truncate>
              {`#${number()} · ${sourceTime(item.sourceTime)}`}
            </text>
          </box>
        }}</For>
      </Show>
    </scrollbox>
  </>
}

function once(run: () => void): KeymapCommand["run"] {
  return (_input, key) => {
    if (!key?.repeated) run()
  }
}

export function Teacher(props: {
  api: TeacherUI
  panel: Pick<PanelInput, "width" | "focused" | "close">
  model: TeacherModel
  title: string
}) {
  const model = props.model
  const [state, setState] = createSignal(model.state)
  const size = useTerminalDimensions()
  let body: ScrollBoxRenderable | undefined
  let savedScroll: { id: string; top: number } | undefined
  model.subscribe(setState)
  onCleanup(() => model.dispose())
  onMount(() => { void model.refresh() })

  const theme = () => props.api.theme
  const status = () => state().view?.status
  const comment = () => state().view?.comment
  const isList = createMemo(() => state().mode === "list")
  const commentID = createMemo(() => comment()?.id)
  const error = () => (isList() && state().listError) || state().error || status()?.error
  const short = () => size().height < 14
  const tight = () => size().height < 10
  const narrow = () => props.panel.width < 40
  const hints = createMemo(() => navigationHints(state(), narrow() || tight()))

  createEffect(() => {
    if (commentID() !== savedScroll?.id) savedScroll = undefined
    if (!isList() && body && !body.isDestroyed) body.scrollTo(savedScroll?.top ?? 0)
  })

  function openList() {
    const id = commentID()
    if (!isList() && id && body && !body.isDestroyed) savedScroll = { id, top: body.scrollTop }
    void model.openList()
  }
  function refresh() {
    void model.refresh()
    if (isList()) void model.refreshList()
  }
  function back() {
    if (isList()) model.back()
    else props.panel.close()
  }
  function move(delta: number) {
    if (isList()) void model.select(delta)
    else if (body && !body.isDestroyed) body.scrollBy(delta)
  }
  function page(direction: "older" | "newer") {
    if (isList()) void model.page(direction)
    else void model.navigate(direction)
  }

  const toggle = () => model.toggle()
  props.api.keymap.layer(() => ({
    commands: [
      { id: "english-teacher.back", bind: "escape", run: once(back) },
      { id: "english-teacher.list", bind: "l", run: once(openList) },
      { id: "english-teacher.toggle", bind: "t", run: once(toggle) },
      { id: "english-teacher.refresh", bind: "r", run: once(refresh) },
      { id: "english-teacher.select", bind: "return", run: once(() => model.openSelected()) },
      { id: "english-teacher.up", bind: "up", run: () => move(-1) },
      { id: "english-teacher.down", bind: "down", run: () => move(1) },
      { id: "english-teacher.older", bind: "pageup", run: () => page("older") },
      { id: "english-teacher.newer", bind: "pagedown", run: () => page("newer") },
    ],
  }))

  function Action(action: { run: () => void; children: string }) {
    let pressed = false
    function primary(event: MouseEvent) {
      const { alt, ctrl, shift } = event.modifiers
      return event.button === MouseButton.LEFT && !alt && !ctrl && !shift && !event.isDragging
        && props.panel.focused && props.api.keymap.mode.current() === "base"
    }
    return <text
      fg={theme().text.action.primary.base}
      selectable={false}
      onMouseDown={event => { pressed = primary(event) }}
      onMouseDrag={() => { pressed = false }}
      onMouseUp={event => {
        const click = pressed && primary(event)
        pressed = false
        if (click) action.run()
      }}
    >{action.children}</text>
  }

  function Header() {
    const hasSession = () => !state().deleted
    const Gap = () => <text fg={theme().text.action.primary.base} selectable={false}>{narrow() ? "  " : " · "}</text>
    const title = () => hasSession() && !short() && props.title ? ` · ${displayText(props.title)}` : ""
    return <box id="english-header" flexShrink={0} flexDirection="column">
      <text id="english-title" fg={theme().text.base} height={1} truncate>
        <b>English teacher</b>{title()}
      </text>
      <text fg={theme().text.muted} height={1} truncate>{statusText(state())}</text>
      <box flexDirection="row" height={1}>
        <Action run={back}>{narrow() ? "Esc" : isList() ? "Esc back" : "Esc close"}</Action>
        <Show when={hasSession()}>
          <Gap />
          <Action run={openList}>l list</Action>
          <Show when={status()?.eligible}>
            <Gap />
            <Action run={toggle}>{`t ${status()?.enabled ? "off" : "on"}`}</Action>
          </Show>
          <Gap />
          <Action run={refresh}>r refresh</Action>
        </Show>
      </box>
    </box>
  }

  function CommentPane() {
    function position() {
      const view = state().view
      if (!view?.comment) return ""
      const order = props.panel.width >= 60 ? " newest first" : ""
      return `${view.position}/${view.total}${order} · ${sourceTime(view.comment.sourceTime)}`
    }
    return <>
      <Show when={comment()}>{item =>
        <box flexShrink={0} flexDirection="column">
          <text id="english-position" fg={theme().text.muted} height={1} truncate>{position()}</text>
          <text id="english-preview" fg={theme().text.muted} maxHeight={short() ? 1 : 2} wrapMode="word">
            {displayText(item().preview)}
          </text>
        </box>
      }</Show>
      <scrollbox
        id="english-body"
        ref={body}
        flexGrow={1}
        flexBasis={0}
        minHeight={0}
        scrollX={false}
        contentOptions={{ flexDirection: "column", paddingRight: 1, gap: 1 }}
        scrollbarOptions={scrollbars(theme())}
      >
        <Show when={comment()} fallback={<text fg={theme().text.base} wrapMode="word">{emptyMessage(state())}</text>}>
          {item => <For each={item().corrections}>{(correction, index) =>
            <text id={`english-correction-${index()}`} flexShrink={0} fg={theme().text.base} wrapMode="word">
              {correctionText(correction, index(), item().corrections.length)}
            </text>
          }</For>}
        </Show>
      </scrollbox>
    </>
  }

  return <box
    id="english-teacher"
    width="100%"
    height="100%"
    flexDirection="column"
    paddingLeft={1}
    paddingRight={1}
    backgroundColor={theme().background.base}
  >
    <Header />
    <Show when={error()}>
      <text
        id="english-error"
        flexShrink={0}
        fg={theme().text.feedback.error.base}
        maxHeight={tight() ? 1 : short() ? 2 : 3}
        wrapMode="word"
      >
        {error()}
      </text>
    </Show>
    <Show when={isList() && state()} fallback={<CommentPane />}>
      {current => <HistoryPane state={current()} theme={theme()} />}
    </Show>
    <Show when={hints()}>
      <text id="english-hints" fg={theme().text.muted} flexShrink={0} wrapMode="word">{hints()}</text>
    </Show>
  </box>
}
