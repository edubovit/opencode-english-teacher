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

    function renderTeacher(sessionID?: string) {
      const model = sessionID ? new TeacherModel(teacherRemote(api, sessionID)) : undefined
      if (model && sessionID) {
        views.set(model, sessionID)
        onCleanup(() => views.delete(model))
      }

      function close() {
        if (!opening()) return
        if (sessionID && !model?.state.deleted) api.ui.router.navigate({ type: "session", sessionID })
        else api.ui.router.navigate({ type: "home" })
      }

      return <Teacher
        api={api}
        model={model}
        title={sessionID ? api.data.session.get(sessionID)?.title || sessionID : ""}
        close={close}
      />
    }

    const routeOff = api.ui.router.register({
      name: PAGE,
      render: ({ data }) => <Show keyed when={opening()}>
        {(_generation) => renderTeacher(typeof data?.sessionID === "string" ? data.sessionID : undefined)}
      </Show>,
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
          if (!opening()) return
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
          const data = route.type === "session" && route.sessionID ? { sessionID: route.sessionID } : {}
          api.ui.router.navigate({ type: "plugin", name: PAGE, data })
        },
      }],
    }))

    function forViews(sessionID: string | undefined, run: (model: TeacherModel) => void) {
      for (const [model, id] of views) {
        if (sessionID === undefined || id === sessionID) run(model)
      }
    }
    function reconnect(sessionID?: string) {
      forViews(sessionID, model => model.reconnect())
    }

    const stopWatching = watchTeacher(api, {
      changed: id => forViews(id, model => model.changed()),
      deleted: id => forViews(id, model => model.deleted()),
      moved: reconnect,
      reconnected: reconnect,
    })
    return () => {
      setOpening(0)
      stopWatching()
      routeOff()
    }
  },
})
