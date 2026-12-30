/**
 * Which tool the panel of Advanced Studio shows in 2.0 (FL-2496). The editor already keeps that: its
 * workspace, and the inspector's tab. So the tool is read from there, and whatever in the editor
 * moves them (a shortcut, Edit in Color, opening a composition) moves the tool column too.
 */
import { findGradeTargetAtFrame } from '@/features/editor/hooks/use-color-playhead-auto-select'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useMarkersStore } from '@/features/timeline/stores/markers-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import type { TimelineItem } from '@/types/timeline'
import { ownLayout } from '../own-layout'

export type ProTool = 'edit' | 'color' | 'audio' | 'motion' | 'captions' | 'transcript'

type EditorNow = Pick<ReturnType<typeof useEditorStore.getState>, 'workspace' | 'clipInspectorTab'>

export const toolOf = ({ workspace, clipInspectorTab }: EditorNow): ProTool =>
  workspace !== 'edit' ? workspace : clipInspectorTab === 'motion' ? 'motion' : 'edit'

const hasSound = (item: TimelineItem) => ['video', 'audio', 'composition'].includes(item.type)
const isSound = (item: TimelineItem) => item.type === 'audio'

/** Whether a tool has something for what is chosen. With nothing chosen, each shows what it has for the film. */
export const toolHas = (tool: ProTool, chosen: readonly TimelineItem[], joinOrMarker: boolean): boolean => {
  if (joinOrMarker) return tool === 'edit'
  if (chosen.length === 0 || tool === 'captions' || tool === 'transcript') return true
  return tool === 'audio' ? chosen.some(hasSound) : !chosen.every(isSound)
}

/** What is chosen and still there: the editor keeps the id of a clip that was deleted. */
function choiceNow(): { items: TimelineItem[]; joinOrMarker: boolean } {
  const { selectedItemIds, selectedTransitionId, selectedMarkerId } = useSelectionStore.getState()
  const { itemById } = useItemsStore.getState()
  return {
    items: selectedItemIds.flatMap((id) => itemById[id] ?? []),
    joinOrMarker:
      useTransitionsStore.getState().transitions.some(({ id }) => id === selectedTransitionId) ||
      useMarkersStore.getState().markers.some(({ id }) => id === selectedMarkerId),
  }
}

/** The choice Color made itself. A click on that same clip changes nothing in the selection, but it is the person's then. */
let made: readonly string[] | null = null

/** The editor's own actions; while Advanced is on the screen, its tools stand in for them. */
const { setWorkspace: enterWorkspace, setClipInspectorTab: openTab } = useEditorStore.getState()

/** Go to a motion composition or back. The editor gives each of its workspaces a layout; here there is one. */
function move(workspace: 'edit' | 'motion'): void {
  const { activeTab, propertiesFullColumn, colorScopesOpen, leftSidebarOpen, leftSidebarReopenedByWorkspace } = useEditorStore.getState()
  enterWorkspace(workspace)
  useEditorStore.setState({ activeTab, propertiesFullColumn, colorScopesOpen, leftSidebarOpen, leftSidebarReopenedByWorkspace })
}

/** Whether the selection opened the tool in use; one the person pressed stays. */
let led = false

function show(tool: ProTool): void {
  const { workspace, clipInspectorTab } = useEditorStore.getState()
  // A motion composition has its own preview and timeline; the editor closes it on the way out.
  if (workspace === 'motion' && tool !== 'motion') move('edit')
  useEditorStore.setState(
    tool === 'motion'
      ? { workspace: workspace === 'motion' ? 'motion' : 'edit', clipInspectorTab: 'motion' }
      : tool === 'audio'
        ? { workspace: 'audio', clipInspectorTab: 'audio' }
        : { workspace: tool, clipInspectorTab: clipInspectorTab === 'effects' ? 'effects' : 'video' },
  )
}

/** Open a tool. Only the panel changes: the film keeps playing, and the media keep their place. */
export function openTool(tool: ProTool): void {
  led = false
  // Nothing was chosen before Color chose for itself: Audio opens on the film's sound again, and on its review.
  if (tool === 'audio' && useSelectionStore.getState().selectedItemIds === made) useSelectionStore.getState().clearSelection()
  show(tool)
  useEditorStore.setState({ rightSidebarOpen: true })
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
  const giveBack = ownLayout(true)
  made = null
  // The bin keeps its media: captions and the transcript have their tools now.
  const settle = (state: ReturnType<typeof useEditorStore.getState>) => {
    if (state.activeTab === 'captions' || state.activeTab === 'transcript') useEditorStore.setState({ activeTab: 'media' })
  }
  settle(useEditorStore.getState())
  led = false
  const { workspace, clipInspectorTab } = useEditorStore.getState()
  if (workspace === 'audio' || clipInspectorTab === 'audio')
    useEditorStore.setState({ clipInspectorTab: workspace === 'audio' ? 'audio' : 'video' })
  // Whatever in the editor asks for a workspace or a tab (⌥2, Edit in Color, a clip's animation badge)
  // gets the same as a press on that tool.
  useEditorStore.setState({
    setWorkspace: (next) => (next === 'motion' ? move(next) : openTool(next)),
    setClipInspectorTab: (tab) => {
      const editor = useEditorStore.getState()
      const tool = toolOf(editor)
      if (editor.workspace === 'motion') openTab(tab)
      else if (tab === 'motion') openTool('motion')
      // The inspector itself leaves a tab that has nothing for the selection; the tool in use stays.
      else if (tab !== 'audio' && tool !== 'motion' && tool !== 'audio') openTab(tab)
    },
  })
  makeRoom(false)
  const resized = () => makeRoom(false)
  window.addEventListener('resize', resized)
  const pressed = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest('[data-item-id], .fl-pro-fold button')) made = null
  }
  window.addEventListener('pointerdown', pressed, true)
  const offSelection = useSelectionStore.subscribe((state, before) => {
    const same =
      state.selectedItemIds === before.selectedItemIds &&
      state.selectedTransitionId === before.selectedTransitionId &&
      state.selectedMarkerId === before.selectedMarkerId
    const editor = useEditorStore.getState()
    const tool = toolOf(editor)
    if (same || editor.workspace === 'motion' || (tool !== 'edit' && !led)) return
    const { items: chosen, joinOrMarker } = choiceNow()
    if (chosen.length === 0 && !joinOrMarker) return
    const next = !joinOrMarker && chosen.every(isSound) ? 'audio' : 'edit'
    if (next !== tool) show(next)
    led = next !== 'edit'
  })
  const offEditor = useEditorStore.subscribe((state, before) => {
    if (state.leftSidebarOpen && state.rightSidebarOpen) makeRoom(before.leftSidebarOpen)
    settle(state)
  })
  return () => {
    window.removeEventListener('resize', resized)
    window.removeEventListener('pointerdown', pressed, true)
    offSelection()
    offEditor()
    useEditorStore.setState({ setWorkspace: enterWorkspace, setClipInspectorTab: openTab })
    giveBack()
  }
}

/**
 * Color works on the clip under the playhead: it is chosen when Color opens and when the playhead moves,
 * but only while nothing is chosen or the choice was made here. What the person chose is never replaced.
 */
export function gradeUnderPlayhead(): () => void {
  /** The other way round for a clip the person chose (FL-2511): the preview shows the one being graded. */
  const showChosen = () => {
    const { currentFrame, isPlaying, setCurrentFrame } = usePlaybackStore.getState()
    const pictures = choiceNow().items.filter((item) => !isSound(item))
    const covers = ({ from, durationInFrames }: TimelineItem) => currentFrame >= from && currentFrame < from + durationInFrames
    const mine = useSelectionStore.getState().selectedItemIds === made
    if (mine || isPlaying || pictures.length === 0 || pictures.some(covers)) return
    const clip = pictures[0]!
    // Past the transition into it, where it stands alone.
    const into = useTransitionsStore.getState().transitions.find(({ rightClipId }) => rightClipId === clip.id)
    setCurrentFrame(clip.from + Math.min(into?.durationInFrames ?? 0, clip.durationInFrames - 1))
  }
  const follow = () => {
    const { currentFrame, previewFrame } = usePlaybackStore.getState()
    const { selectedItemIds } = useSelectionStore.getState()
    const { items, joinOrMarker } = choiceNow()
    if (previewFrame !== null || joinOrMarker) return
    if (items.length > 0 && selectedItemIds !== made) return
    const target = findGradeTargetAtFrame(currentFrame)
    if (!target || selectedItemIds.includes(target.id)) return
    useSelectionStore.getState().selectItems([target.id])
    made = useSelectionStore.getState().selectedItemIds
  }
  showChosen()
  follow()
  const offPlayback = usePlaybackStore.subscribe((state, before) => {
    if (state.currentFrame !== before.currentFrame || state.previewFrame !== before.previewFrame) follow()
  })
  const offSelection = useSelectionStore.subscribe((state, before) => {
    // Several at once are still being gathered: the playhead stays.
    if (state.selectedItemIds !== before.selectedItemIds && choiceNow().items.filter((item) => !isSound(item)).length === 1) showChosen()
  })
  return () => {
    offPlayback()
    offSelection()
  }
}
