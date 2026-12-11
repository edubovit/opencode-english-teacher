import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { displayText } from "./client.ts"
import type { TeacherModel } from "./model.ts"

export const INPUT_MODE = "english-teacher"
export type TeacherUI = Pick<Context, "theme" | "keymap">

export function sourceTime(time: number) {
  return new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

export function Teacher(props: { api: TeacherUI; model?: TeacherModel; title: string; close: () => void }) {
  const [state, setState] = createSignal(props.model?.state)
  const size = useTerminalDimensions()
  let body: ScrollBoxRenderable | undefined
  let list: ScrollBoxRenderable | undefined
  let savedScroll: { id: string; top: number } | undefined
  const release = props.api.keymap.mode.push(INPUT_MODE)
  onCleanup(release)
  if (props.model) {
    onCleanup(props.model.subscribe(setState))
    onCleanup(() => props.model?.dispose())
    onMount(() => { void props.model?.refresh() })
  }
  const status = () => state()?.view?.status
  const comment = () => state()?.view?.comment
  const isList = createMemo(() => state()?.mode === "list")
  const error = () => (isList() && state()?.listError) || state()?.error || status()?.error
  const ownsInput = () => props.api.keymap.mode.current() === INPUT_MODE
  const short = () => size().height < 14
  const tight = () => size().height < 10
  const narrow = () => size().width < 40
  const actionGap = () => narrow() ? "  " : " · "
  const page = createMemo(() => state()?.page)
  const selected = createMemo(() => state()?.selected ?? 0)
  const commentID = createMemo(() => comment()?.id)

  createEffect(() => {
    if (commentID() !== savedScroll?.id) savedScroll = undefined
    if (!isList() && body && !body.isDestroyed) body.scrollTo(savedScroll?.top ?? 0)
  })
  function revealSelected() {
    const id = page()?.items[selected()]?.id
    if (isList() && id && list && !list.isDestroyed) list.scrollChildIntoView(`english-row-${id}`)
  }
  createEffect(revealSelected)

  function openList() {
    const id = commentID()
    if (!isList() && id && body && !body.isDestroyed) savedScroll = { id, top: body.scrollTop }
    void props.model?.openList()
  }
  function refresh() {
    void props.model?.refresh()
    if (isList()) void props.model?.refreshList()
  }
  function back() {
    if (isList()) props.model?.back()
    else props.close()
  }
  function statusText() {
    if (!props.model) return "No session"
    const value = status()
    if (!value) return state()?.error ? "Status unavailable" : "Loading…"
    const parts = [!value.eligible ? "Analysis unavailable" : value.enabled ? "Analysis on" : "Analysis off"]
    if (value.pending) parts.push(`${value.pending} pending`)
    if (state()?.loading) parts.push("Refreshing…")
    if (state()?.toggling) parts.push("Updating…")
    if (value.eligible) parts.push("Comments clear on server restart")
    return parts.join(" · ")
  }
  function emptyMessage() {
    if (!props.model) return "Open a session first."
    const value = status()
    if (!value) return state()?.error ? "Comments are unavailable." : "Loading comments…"
    if (!value.eligible) return "Analysis is unavailable in child sessions and memory maintenance sessions."
    return "No comments yet."
  }
  function navigationHints() {
    const compact = narrow() || tight()
    if (isList()) return compact ? "↑↓ select  Enter open  PgUp/Dn" : "↑↓ select · Enter open · PgUp older page · PgDn newer page"
    if (compact) return "↑↓ · PgUp older · PgDn newer"
    const position = state()?.view?.position ?? 0
    return `↑↓ scroll · PgUp older · PgDn newer${position > 1 ? ` (${position - 1})` : ""}`
  }
  useKeyboard(key => {
    if (key.defaultPrevented || !ownsInput() || key.ctrl || key.meta || key.option || key.shift || key.super || key.hyper) return
    const model = props.model
    const name = key.name
    if (!["escape", "t", "l", "r", "pageup", "pagedown", "up", "down", "return"].includes(name)) return
    key.preventDefault()
    key.stopPropagation()
    if (key.repeated && (name === "escape" || name === "t" || name === "return")) return
    if (name === "escape") return back()
    if (!model) return
    if (name === "t") void model.toggle()
    if (name === "l") openList()
    if (name === "r") refresh()
    if (name === "return" && isList()) void model.openSelected()
    if (name === "pageup" || name === "pagedown") {
      const direction = name === "pageup" ? "older" : "newer"
      void (isList() ? model.page(direction) : model.navigate(direction))
    }
    if (name === "up" || name === "down") {
      const delta = name === "up" ? -1 : 1
      if (isList()) void model.select(delta)
      else if (body && !body.isDestroyed) body.scrollBy(delta)
    }
  })

  return <box id="english-teacher" width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={props.api.theme.background.base}>
    <box id="english-header" flexShrink={0} flexDirection="column">
      <text id="english-title" fg={props.api.theme.text.base} height={1} truncate><b>English teacher</b>{props.model && !state()?.deleted && !short() && props.title ? ` · ${displayText(props.title)}` : ""}</text>
      <text fg={props.api.theme.text.muted} height={1} truncate>{statusText()}</text>
      <box flexDirection="row" height={1}>
        <text fg={props.api.theme.text.action.primary.base} onMouseDown={() => { if (ownsInput()) back() }}>{narrow() ? "Esc" : isList() ? "Esc back" : "Esc close"}</text>
        <Show when={props.model && !state()?.deleted}>
          <text fg={props.api.theme.text.action.primary.base} onMouseDown={() => { if (ownsInput()) openList() }}>{actionGap()}l list</text>
          <Show when={status()?.eligible}>
            <text fg={props.api.theme.text.action.primary.base} onMouseDown={() => { if (ownsInput()) void props.model?.toggle() }}>{actionGap()}t {status()?.enabled ? "off" : "on"}</text>
          </Show>
          <text fg={props.api.theme.text.action.primary.base} onMouseDown={() => { if (ownsInput()) refresh() }}>{actionGap()}r refresh</text>
        </Show>
      </box>
    </box>
    <Show when={error()}>
      <text id="english-error" flexShrink={0} fg={props.api.theme.text.feedback.error.base} maxHeight={tight() ? 1 : short() ? 2 : 3} wrapMode="word">{error()}</text>
    </Show>
    <Show when={isList()} fallback={<>
      <Show when={comment()}>{item => <box flexShrink={0} flexDirection="column">
        <text id="english-position" fg={props.api.theme.text.muted} height={1} truncate>{`${state()!.view!.position}/${state()!.view!.total}${size().width >= 60 ? " newest first" : ""} · ${sourceTime(item().sourceTime)}`}</text>
        <text id="english-preview" fg={props.api.theme.text.muted} maxHeight={short() ? 1 : 2} wrapMode="word">{displayText(item().preview)}</text>
      </box>}</Show>
      <scrollbox id="english-body" ref={body} flexGrow={1} flexBasis={0} minHeight={0} scrollX={false} contentOptions={{ flexDirection: "column", paddingRight: 1, gap: 1 }} scrollbarOptions={{ trackOptions: { backgroundColor: props.api.theme.background.base, foregroundColor: props.api.theme.scrollbar.base } }}>
        <Show when={comment()} fallback={<text fg={props.api.theme.text.base} wrapMode="word">{emptyMessage()}</text>}>
          {item => <For each={item().corrections}>{(correction, index) => <text id={`english-correction-${index()}`} flexShrink={0} fg={props.api.theme.text.base} wrapMode="word">{`${item().corrections.length > 1 ? `${index() + 1}. ` : ""}"${displayText(correction.original)}" → "${displayText(correction.replacement)}"${correction.explanation ? ` — ${displayText(correction.explanation)}` : ""}`}</text>}</For>}
        </Show>
      </scrollbox>
    </>}>
      <text fg={props.api.theme.text.muted} height={1} flexShrink={0} truncate>{`Comments${state()?.page ? ` · page ${state()!.pageIndex + 1} · ${state()!.page!.total} in server memory` : ""}${state()?.listStale ? " · Updated: r refresh" : ""}${state()?.listLoading ? " · Loading…" : ""}`}</text>
      <scrollbox id="english-list" ref={list} onSizeChange={revealSelected} flexGrow={1} flexBasis={0} minHeight={0} scrollX={false} contentOptions={{ flexDirection: "column", paddingRight: 1 }} scrollbarOptions={{ trackOptions: { backgroundColor: props.api.theme.background.base, foregroundColor: props.api.theme.scrollbar.base } }}>
        <Show when={state()?.page?.items.length} fallback={<text fg={props.api.theme.text.muted}>{state()?.listError ? "Comments are unavailable." : !state()?.page || state()?.listLoading ? "Loading comments…" : "No comments yet."}</text>}>
          <For each={state()?.page?.items}>{(item, index) => <box id={`english-row-${item.id}`} flexShrink={0} flexDirection="column" backgroundColor={index() === state()?.selected ? props.api.theme.background.formfield.selected : props.api.theme.background.base}>
            <text fg={index() === state()?.selected ? props.api.theme.text.formfield.focused : props.api.theme.text.base} maxHeight={2} wrapMode="word">{`${index() === state()?.selected ? "›" : " "} ${displayText(item.preview)}`}</text>
            <text fg={props.api.theme.text.muted} height={1} truncate>{`#${(state()?.pageIndex ?? 0) * 20 + index() + 1} · ${sourceTime(item.sourceTime)}`}</text>
          </box>}</For>
        </Show>
      </scrollbox>
    </Show>
    <Show when={isList() ? state()?.page?.items.length : comment()}>
      <text id="english-hints" fg={props.api.theme.text.muted} flexShrink={0} wrapMode="word">{navigationHints()}</text>
    </Show>
  </box>
}
