import type { CommentList, View } from "../contracts.ts"
import type { Selection, TeacherRemote } from "./client.ts"

export interface TeacherState {
  view?: View
  mode: "comment" | "list"
  loading: boolean
  toggling: boolean
  listLoading: boolean
  error?: string
  listError?: string
  page?: CommentList
  pageIndex: number
  selected: number
  listStale: boolean
  deleted?: boolean
}

const initialState: TeacherState = {
  mode: "comment",
  loading: false,
  toggling: false,
  listLoading: false,
  pageIndex: 0,
  selected: 0,
  listStale: false,
}

function knownTotal({ view, page }: TeacherState) {
  return Math.max(view?.total ?? 0, view?.status.count ?? 0, page?.total ?? 0)
}

function unavailable(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error && error.type === "unavailable"
}

export class TeacherModel {
  state = { ...initialState }
  private readonly remote: TeacherRemote
  private readonly readers = new Set<(state: TeacherState) => void>()
  private disposed = false
  private viewRequest?: { controller: AbortController; action: "refresh" | "navigate" | "toggle" }
  private listRequest?: { controller: AbortController; paging: boolean; stale: boolean }
  private refreshQueued = false
  private cursors: (string | undefined)[] = [undefined]

  constructor(remote: TeacherRemote) {
    this.remote = remote
  }

  subscribe(listener: (state: TeacherState) => void) {
    this.readers.add(listener)
    return () => { this.readers.delete(listener) }
  }

  private publish(state: TeacherState) {
    if (this.disposed) return
    this.state = state
    this.readers.forEach(listener => listener(state))
  }

  private update(patch: Partial<TeacherState>) {
    const next = { ...this.state, ...patch }
    // Either pane can finish first. A late page must not hide a newer count.
    if (next.page && next.page.total < knownTotal(next)) next.listStale = true
    this.publish(next)
  }

  private cancelList() {
    this.listRequest?.controller.abort()
    this.listRequest = undefined
  }

  private cancelRequests() {
    this.viewRequest?.controller.abort()
    this.viewRequest = undefined
    this.cancelList()
  }

  private reset(error?: string, deleted = false) {
    this.cancelRequests()
    this.cursors = [undefined]
    this.refreshQueued = false
    const mode = deleted ? "comment" : this.state.mode
    this.publish({ ...initialState, mode, error, listError: mode === "list" ? error : undefined, deleted })
  }

  deleted() {
    if (this.disposed) return
    this.reset("The source session was deleted.", true)
    this.dispose()
  }

  async reconnect(): Promise<void> {
    if (this.disposed) return
    this.reset()
    await Promise.all([this.refresh(), this.loadPage(0)])
  }

  async refresh() {
    if (this.disposed) return
    if (this.state.loading || this.state.toggling) {
      this.refreshQueued = true
      return
    }
    const id = this.state.view?.comment?.id
    await this.load(id ? { id } : {}, "refresh")
  }

  changed() {
    if (this.disposed) return
    if (this.listRequest) this.listRequest.stale = true
    if (this.state.page) this.update({ listStale: true })
    void this.refresh()
  }

  private refreshIfNeeded() {
    const { loading, toggling, mode, view } = this.state
    if (loading || toggling) return
    const behind = mode === "comment" && view && view.total < knownTotal(this.state)
    if (!this.refreshQueued && !behind) return
    this.refreshQueued = false
    void this.refresh()
  }

  private beginView(action: "refresh" | "navigate" | "toggle") {
    this.viewRequest?.controller.abort()
    const controller = new AbortController()
    this.viewRequest = { controller, action }
    const total = knownTotal(this.state)
    this.update({ loading: action !== "toggle", toggling: action === "toggle", error: undefined })
    return { signal: controller.signal, total }
  }

  private finishView(view: View) {
    this.viewRequest = undefined
    this.update({ view, loading: false, toggling: false })
    this.refreshIfNeeded()
  }

  private async load(selection: Selection, action: "navigate" | "refresh" = "navigate") {
    if (this.disposed || this.state.toggling) return
    const { signal, total } = this.beginView(action)
    let view: View
    try {
      view = await this.remote.view(selection, signal)
    } catch (error) {
      if (signal.aborted) return
      if (selection.direction && unavailable(error)) return this.reconnect()
      this.reset("Could not load comments. Press r to retry. Check the connection and server plugin.")
      return
    }
    if (signal.aborted) return
    const lostSelection = selection.id !== undefined && !selection.direction && view.comment?.id !== selection.id
    if (view.total < total || lostSelection) return this.reconnect()
    this.finishView(view)
  }

  async navigate(direction: "older" | "newer") {
    const view = this.state.view
    if (!view?.comment || this.state.mode !== "comment") return
    if ((direction === "older" && view.position >= view.total) || (direction === "newer" && view.position <= 1)) return
    await this.load({ id: view.comment.id, direction })
  }

  async toggle() {
    const view = this.state.view
    if (this.disposed || !view?.status.eligible) return
    // Supersede a status refresh, not a pending selection or another write.
    if (this.viewRequest && this.viewRequest.action !== "refresh") return
    if (this.viewRequest) this.refreshQueued = true
    const { signal, total } = this.beginView("toggle")
    let status: View["status"]
    try {
      status = await this.remote.setEnabled(!view.status.enabled, signal)
    } catch {
      if (!signal.aborted) this.reset("Could not change analysis. Press r to check the current setting.")
      return
    }
    if (signal.aborted) return
    if (status.count < total) return this.reconnect()
    this.finishView({ ...view, status })
  }

  async openList() {
    if (this.disposed || this.state.listLoading) return
    const { page, pageIndex, listStale } = this.state
    this.update({ mode: "list" })
    if (!page || listStale) await this.loadPage(pageIndex)
  }

  private leaveList() {
    this.cancelList()
    this.update({ mode: "comment", listLoading: false })
  }

  back() {
    this.leaveList()
    this.refreshIfNeeded()
  }

  refreshList() {
    return this.loadPage(0)
  }

  private async loadPage(index: number, focus: "preserve" | "first" | "last" = "preserve") {
    if (this.disposed || this.state.mode !== "list") return
    this.cancelList()
    const request = { controller: new AbortController(), paging: focus !== "preserve", stale: false }
    this.listRequest = request
    const { signal } = request.controller
    const total = knownTotal(this.state)
    this.update({ listLoading: true, listError: undefined })
    let page: CommentList
    try {
      page = await this.remote.list(this.cursors[index], signal)
    } catch (error) {
      if (signal.aborted) return
      if (index > 0 && unavailable(error)) return this.reconnect()
      this.reset("Could not load the comment list. Press r to retry.")
      return
    }
    if (signal.aborted) return
    if (page.total < total) return this.reconnect()

    let selected = 0
    if (focus === "last") selected = Math.max(0, page.items.length - 1)
    if (focus === "preserve") {
      const id = this.state.page?.items[this.state.selected]?.id
      selected = Math.max(0, page.items.findIndex(item => item.id === id))
    }
    this.listRequest = undefined
    this.cursors.length = index + 1
    if (page.next) this.cursors.push(page.next)
    this.update({ page, pageIndex: index, selected, listLoading: false, listStale: request.stale })
  }

  private selectablePage() {
    // Keep visible rows interactive during refresh, but wait for an explicit page turn.
    if (this.state.mode === "list" && !this.listRequest?.paging) return this.state.page
  }

  async page(direction: "older" | "newer") {
    const page = this.selectablePage()
    if (!page) return
    const { pageIndex } = this.state
    if (direction === "newer") {
      if (pageIndex > 0) await this.loadPage(pageIndex - 1, "last")
    } else if (page.next) {
      await this.loadPage(pageIndex + 1, "first")
    }
  }

  async select(delta: number) {
    const page = this.selectablePage()
    if (!page) return
    const selected = this.state.selected + delta
    if (selected < 0) await this.page("newer")
    else if (selected >= page.items.length) await this.page("older")
    else this.update({ selected })
  }

  async openSelected() {
    const item = this.selectablePage()?.items[this.state.selected]
    if (!item || this.state.toggling) return
    this.leaveList()
    await this.load({ id: item.id })
  }

  dispose() {
    this.disposed = true
    this.cancelRequests()
    this.readers.clear()
  }
}
