/**
 * Which tool the panel of Advanced Studio shows in 2.0 (FL-2496). The editor already keeps that: its
 * workspace, and the inspector's tab. So the tool is read from there, and whatever in the editor
 * moves them (a shortcut, Edit in Color, opening a composition) moves the tool column too.
 */
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useEditorStore } from '@/shared/state/editor'
import { useSelectionStore } from '@/shared/state/selection'
import type { TimelineItem } from '@/types/timeline'

export type ProTool = 'edit' | 'color' | 'audio' | 'motion' | 'captions' | 'transcript'

type EditorNow = Pick<ReturnType<typeof useEditorStore.getState>, 'workspace' | 'clipInspectorTab'>

export const toolOf = ({ workspace, clipInspectorTab }: EditorNow): ProTool => {
  if (workspace !== 'edit' && workspace !== 'audio') return workspace
  return clipInspectorTab === 'audio' || clipInspectorTab === 'motion' ? clipInspectorTab : 'edit'
}

const hasSound = (item: TimelineItem) => ['video', 'audio', 'composition'].includes(item.type)

/** The tool for what was just chosen: the open one while it has something for it. */
export const toolFor = (tool: ProTool, chosen: readonly TimelineItem[], joinOrMarker: boolean): ProTool => {
  if (joinOrMarker) return 'edit'
  if (chosen.length === 0 || tool === 'captions' || tool === 'transcript') return tool
  if (chosen.every((item) => item.type === 'audio')) return 'audio'
  return tool === 'audio' && !chosen.some(hasSound) ? 'edit' : tool
}

let opening = false

/** Open a tool. Only the panel changes: the film keeps playing, and the media keep their place. */
export function openTool(tool: ProTool): void {
  const { workspace, clipInspectorTab, setWorkspace } = useEditorStore.getState()
  opening = true
  // A motion composition has its own preview and timeline; the editor closes it on the way out.
  if (workspace === 'motion' && tool !== 'motion') setWorkspace('edit')
  useEditorStore.setState({
    rightSidebarOpen: true,
    ...(tool === 'motion'
      ? { workspace: workspace === 'motion' ? 'motion' : 'edit', clipInspectorTab: 'motion' }
      : tool === 'audio'
        ? { workspace: 'audio', clipInspectorTab: 'audio' }
        : tool === 'edit'
          ? { workspace: 'edit', clipInspectorTab: clipInspectorTab === 'effects' ? 'effects' : 'video' }
          : { workspace: tool }),
  })
  opening = false
}

/** The preview needs its room: on a tablet either the media or the panel is open. */
const ROOMY = 1100

function makeRoom(panelFirst: boolean): void {
  const { leftSidebarOpen, rightSidebarOpen } = useEditorStore.getState()
  if (window.innerWidth >= ROOMY || !leftSidebarOpen || !rightSidebarOpen) return
  useEditorStore.setState(panelFirst ? { leftSidebarOpen: false } : { rightSidebarOpen: false })
}

/** Follow the selection and the editor's own moves, until the returned function is called. */
export function followSelection(): () => void {
  // The bin keeps its media: captions and the transcript have their tools now.
  const settle = (state: ReturnType<typeof useEditorStore.getState>) => {
    if (state.activeTab === 'captions' || state.activeTab === 'transcript') useEditorStore.setState({ activeTab: 'media' })
  }
  settle(useEditorStore.getState())
  if (useEditorStore.getState().workspace === 'audio') useEditorStore.setState({ clipInspectorTab: 'audio' })
  makeRoom(false)
  const resized = () => makeRoom(false)
  window.addEventListener('resize', resized)
  const offSelection = useSelectionStore.subscribe((state, before) => {
    const same =
      state.selectedItemIds === before.selectedItemIds &&
      state.selectedTransitionId === before.selectedTransitionId &&
      state.selectedMarkerId === before.selectedMarkerId
    const editor = useEditorStore.getState()
    if (same || editor.workspace === 'motion') return
    const { itemById } = useItemsStore.getState()
    const chosen = state.selectedItemIds.flatMap((id) => itemById[id] ?? [])
    const tool = toolOf(editor)
    const next = toolFor(tool, chosen, state.selectedTransitionId !== null || state.selectedMarkerId !== null)
    if (next !== tool) openTool(next)
  })
  const offEditor = useEditorStore.subscribe((state, before) => {
    if (state.leftSidebarOpen && state.rightSidebarOpen) makeRoom(before.leftSidebarOpen)
    // The editor moved by itself, as ⌥1 does: show that tool, not the tab the inspector was left on.
    if (state.workspace !== before.workspace && !opening) {
      const { rightSidebarOpen, clipInspectorTab, workspace } = state
      if (workspace === 'edit' && (clipInspectorTab === 'audio' || clipInspectorTab === 'motion')) openTool('edit')
      else if (workspace === 'audio' && clipInspectorTab !== 'audio') openTool('audio')
      else if (!rightSidebarOpen) useEditorStore.setState({ rightSidebarOpen: true })
      return settle(useEditorStore.getState())
    }
    settle(state)
  })
  return () => {
    window.removeEventListener('resize', resized)
    offSelection()
    offEditor()
  }
}

/** The timeline runs under the media here, unless the person has made the media full height themselves. */
export function dockMedia(): () => void {
  const before = useEditorStore.getState().mediaFullColumn
  let chosen = false
  try {
    chosen = localStorage.getItem('editor:mediaFullColumn') !== null
  } catch {
    // Without storage nothing was chosen before.
  }
  if (chosen) return () => undefined
  useEditorStore.setState({ mediaFullColumn: false })
  return () => {
    try {
      if (localStorage.getItem('editor:mediaFullColumn') !== null) return
    } catch {
      // Same as above.
    }
    useEditorStore.setState({ mediaFullColumn: before })
  }
}
