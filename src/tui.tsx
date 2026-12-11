import { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup, Show } from "solid-js"
import { PLUGIN_ID } from "./contracts.ts"
import { teacherRemote, watchTeacher } from "./ui/client.ts"
import { TeacherModel } from "./ui/model.ts"
import { INPUT_MODE, Teacher } from "./ui/teacher.tsx"

const PAGE = "english"

export default Plugin.define({
  id: PLUGIN_ID,
  setup(api) {
    const views = new Map<TeacherModel, string>()
    const [opening, setOpening] = createSignal(1)
    let disposed = false
    const routeOff = api.ui.router.register({
      name: PAGE,
      render: ({ data }) => <Show keyed when={opening()}>{(_generation) => {
        const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined
        const model = sessionID ? new TeacherModel(teacherRemote(api, sessionID)) : undefined
        if (model && sessionID) {
          views.set(model, sessionID)
          onCleanup(() => { views.delete(model); model.dispose() })
        }
        return <Teacher api={api} model={model} title={sessionID ? api.data.session.get(sessionID)?.title || sessionID : ""} close={() => {
          if (!disposed) api.ui.router.navigate(sessionID && !model?.state.deleted ? { type: "session", sessionID } : { type: "home" })
        }} />
      }}</Show>,
    })
    api.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "english-teacher.open",
        title: "English teacher",
        group: "Session",
        palette: true,
        slash: { name: "english" },
        run(_input, key) {
          if (disposed) return
          // The global layer also receives user-configured bindings in native dialogs.
          if (key) {
            const mode = api.keymap.mode.current()
            if (mode !== "base" && mode !== INPUT_MODE) return false
            if (key.repeated) return
          }
          const route = api.ui.router.current()
          if (route.type === "plugin" && route.id === PLUGIN_ID && route.name === PAGE) {
            setOpening(value => value + 1)
            return
          }
          const sessionID = route.type === "session" ? route.sessionID : undefined
          api.ui.router.navigate({ type: "plugin", name: PAGE, data: { ...(sessionID ? { sessionID } : {}) } })
        },
      }],
    }))
    const stopWatching = watchTeacher(api, {
      changed(sessionID) { for (const [model, id] of views) if (id === sessionID) model.changed() },
      deleted(sessionID) { for (const [model, id] of views) if (id === sessionID) model.deleted() },
      moved(sessionID) { for (const [model, id] of views) if (id === sessionID) void model.reconnect() },
      reconnected() { for (const model of views.keys()) void model.reconnect() },
    })
    return () => {
      disposed = true
      stopWatching()
      setOpening(0)
      routeOff()
    }
  },
})
