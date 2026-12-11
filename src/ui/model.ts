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

const initialState: TeacherState = { mode: "comment", loading: false, toggling: false, listLoading: false, pageIndex: 0, selected: 0, listStale: false }

function unavailable(error: unknown) {
  return typeof error === "object" && error !== null && "type" in error && error.type === "unavailable"
}

export class TeacherModel {
  state = { ...initialState }
  private scope = new AbortController()
  private readers = new Set<(state: TeacherState) => void>()
  private refreshQueued = false
  private changes = 0
  private cursors: (string | undefined)[] = [undefined]
  private viewRequest?: AbortController
  private pageRequest?: AbortController

  constructor(private remote: TeacherRemote) {}

  subscribe(listener: (state: TeacherState) => void) {
    this.readers.add(listener)
    return () => { this.readers.delete(listener) }
  }

  private publish(state: TeacherState) {
    if (this.scope.signal.aborted) return
    this.state = state
    this.readers.forEach(listener => listener(state))
  }

  private update(patch: Partial<TeacherState>) {
    this.publish({ ...this.state, ...patch })
  }

  private reset(error?: string, deleted = false) {
    this.scope.abort()
    this.scope = new AbortController()
    this.viewRequest = undefined
    this.pageRequest = undefined
    this.cursors = [undefined]
    this.refreshQueued = false
    this.changes = 0
    const mode = deleted ? "comment" : this.state.mode
    this.publish({ ...initialState, mode, error, listError: mode === "list" ? error : undefined, deleted })
  }

  deleted() {
    if (this.scope.signal.aborted) return
    this.reset("The source session was deleted.", true)
    this.dispose()
  }

  async reconnect(): Promise<void> {
    if (this.scope.signal.aborted) return
    this.reset()
    await Promise.all([this.refresh(), this.loadPage(0)])
  }

  private knownTotal() {
    return Math.max(this.state.view?.total ?? 0, this.state.page?.total ?? 0)
  }

  async refresh() {
    if (this.scope.signal.aborted) return
    if (this.state.loading || this.state.toggling) {
      this.refreshQueued = true
      return
    }
    const id = this.state.view?.comment?.id
    await this.load(id ? { id } : {})
  }

  changed() {
    this.changes++
    this.update({ listStale: !!this.state.page })
    void this.refresh()
  }

  private flush() {
    if (!this.refreshQueued || this.scope.signal.aborted) return
    this.refreshQueued = false
    void this.refresh()
  }

  private async load(selection: Selection) {
    if (this.scope.signal.aborted || this.state.toggling) return
    // Refreshes queue while loading, but explicit navigation supersedes a pending read.
    this.viewRequest?.abort()
    const request = new AbortController()
    this.viewRequest = request
    const signal = AbortSignal.any([request.signal, this.scope.signal])
    const total = this.knownTotal()
    this.update({ loading: true, error: undefined })
    let view: View
    try {
      view = await this.remote.view(selection, signal)
    } catch (error) {
      if (signal.aborted) return
      if (selection.direction && unavailable(error)) return this.reconnect()
      this.reset("Could not load comments. Press r to retry; check the server plugin and connection.")
      return
    } finally {
      if (this.viewRequest === request) this.viewRequest = undefined
    }
    if (signal.aborted) return
    const lostSelection = selection.id !== undefined && !selection.direction && view.comment?.id !== selection.id
    if (view.total < total || lostSelection) return this.reconnect()
    const page = this.state.page
    this.update({ view, loading: false, listStale: this.state.listStale || !!page && view.total > page.total })
    this.flush()
  }

  async navigate(direction: "older" | "newer") {
    const view = this.state.view
    if (!view?.comment || this.state.mode !== "comment") return
    if ((direction === "older" && view.position >= view.total) || (direction === "newer" && view.position <= 1)) return
    await this.load({ id: view.comment.id, direction })
  }

  async toggle() {
    const { signal } = this.scope
    const view = this.state.view
    if (!view?.status.eligible || this.state.loading || this.state.toggling || signal.aborted) return
    const total = this.knownTotal()
    this.update({ toggling: true, error: undefined })
    let status: View["status"]
    try {
      status = await this.remote.setEnabled(!view.status.enabled, signal)
    } catch {
      if (!signal.aborted) this.reset("Could not change analysis. Press r to reload the server-owned setting.")
      return
    }
    if (signal.aborted) return
    if (status.count < total) return this.reconnect()
    this.update({ view: { ...view, status }, toggling: false })
    this.flush()
  }

  async openList() {
    if (this.scope.signal.aborted || this.state.listLoading) return
    const { page, pageIndex, selected, listStale } = this.state
    this.update({ mode: "list" })
    if (!page || listStale) await this.loadPage(pageIndex, false, page?.items[selected]?.id)
  }

  back() {
    this.pageRequest?.abort()
    this.pageRequest = undefined
    this.update({ mode: "comment", listLoading: false })
  }

  async refreshList() {
    await this.loadPage(0, false, this.state.page?.items[this.state.selected]?.id)
  }

  private async loadPage(index: number, last = false, selectedID?: string) {
    if (this.scope.signal.aborted || this.state.mode !== "list") return
    this.pageRequest?.abort()
    const request = new AbortController()
    this.pageRequest = request
    const signal = AbortSignal.any([request.signal, this.scope.signal])
    const changes = this.changes
    const total = this.knownTotal()
    this.update({ listLoading: true, listError: undefined })
    try {
      const page = await this.remote.list(this.cursors[index], signal)
      if (signal.aborted) return
      if (page.total < total) return this.reconnect()
      const preserved = selectedID ? page.items.findIndex(item => item.id === selectedID) : -1
      this.cursors.length = index + 1
      this.update({ page, pageIndex: index, selected: preserved >= 0 ? preserved : last ? Math.max(0, page.items.length - 1) : 0, listStale: this.changes !== changes })
    } catch (error) {
      if (signal.aborted) return
      if (index > 0 && unavailable(error)) return this.reconnect()
      this.reset("Could not load the comment list. Press r to retry.")
    } finally {
      if (this.pageRequest === request) {
        this.pageRequest = undefined
        this.update({ listLoading: false })
      }
    }
  }

  async page(direction: "older" | "newer") {
    if (this.state.listLoading) return
    if (direction === "newer") {
      if (this.state.pageIndex > 0) await this.loadPage(this.state.pageIndex - 1, true)
    } else if (this.state.page?.next) {
      this.cursors[this.state.pageIndex + 1] = this.state.page.next
      await this.loadPage(this.state.pageIndex + 1)
    }
  }

  async select(delta: number) {
    if (this.state.listLoading || !this.state.page) return
    const selected = this.state.selected + delta
    if (selected < 0) await this.page("newer")
    else if (selected >= this.state.page.items.length) await this.page("older")
    else this.update({ selected })
  }

  async openSelected() {
    const item = this.state.page?.items[this.state.selected]
    if (!item || this.state.mode !== "list" || this.state.listLoading || this.state.toggling) return
    this.back()
    await this.load({ id: item.id })
  }

  dispose() {
    this.scope.abort()
    this.pageRequest?.abort()
    this.readers.clear()
  }
}
