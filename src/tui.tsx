import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { createSignal, onCleanup, Show } from "solid-js"
import { PLUGIN_ID } from "./contracts.ts"
import { teacherRemote, watchTeacher } from "./ui/client.ts"
import { TeacherModel } from "./ui/model.ts"
import { Teacher } from "./ui/teacher.tsx"

const PANEL = `${PLUGIN_ID}.comments`

export default Plugin.define({
  id: PLUGIN_ID,
  setup(api) {
    const views = new Map<TeacherModel, string>()
    const [opening, setOpening] = createSignal(1)

    function renderTeacher(panel: PanelInput) {
      const { sessionID } = panel
      const model = new TeacherModel(teacherRemote(api, sessionID))
      views.set(model, sessionID)
      onCleanup(() => views.delete(model))

      return <Teacher
        api={api}
        panel={panel}
        model={model}
        title={api.data.session.get(sessionID)?.title || sessionID}
      />
    }

    const removePanel = api.ui.slot({
      append: "session.panel",
      render: panel => <Show keyed when={panel.name === PANEL && opening()}>
        {(_generation) => renderTeacher(panel)}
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
          // A keyboard invocation must yield to native dialogs above the panel.
          if (key && api.keymap.mode.current() !== "base") return false
          if (key?.repeated) return
          // The host keeps an already-open panel mounted. Reopen our contents at the latest comment.
          setOpening(value => value + 1)
          if (!api.ui.panel.open(PANEL, { presentation: "fullscreen" })) {
            api.ui.toast.show({ title: "English teacher", message: "Open a session first.", variant: "info" })
          }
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
      removePanel()
    }
  },
})
