/**
 * The tool, tabs and panels of 2.0 are its own (FL-2496). The editor saves a layout for each of its
 * workspaces, and those belong to the classic look: it gets them back as it left them.
 */
import { normalizeEditorWorkspaceId, normalizeEditorWorkspaceLayout, type EditorWorkspaceId, type EditorWorkspaceLayout } from '@/config/editor-workspaces'
import { useEditorStore } from '@/shared/state/editor'
import { setSavesWorkspaceLayouts } from '@/shared/state/editor/store'
import { usePlaybackStore } from '@/shared/state/playback'
import './own-layout.css'

type Layout = EditorWorkspaceLayout & { workspace: EditorWorkspaceId; mediaFullColumn: boolean }

const KEY = 'frameleaf:advanced:layout'

const sides = () => {
  const { leftSidebarOpen, rightSidebarOpen, leftSidebarReopenedByWorkspace } = useEditorStore.getState()
  return { leftSidebarOpen, rightSidebarOpen, leftSidebarReopenedByWorkspace }
}

/** Which of its two panels Advanced had open, and its layout when storage refused it: until the page is left. */
let ownSides: Partial<ReturnType<typeof sides>> = {}
let unsaved: string | null = null

const now = (): Layout => {
  const { workspace, activeTab, clipInspectorTab, colorScopesOpen, propertiesFullColumn, mediaFullColumn } = useEditorStore.getState()
  return { workspace, activeTab, clipInspectorTab, colorScopesOpen, propertiesFullColumn, mediaFullColumn }
}

const to = (layout: Partial<Layout & ReturnType<typeof sides>>) => {
  // Another workspace can bring another preview, so the film stops first, as in the editor.
  if (layout.workspace && layout.workspace !== useEditorStore.getState().workspace) {
    usePlaybackStore.getState().pause()
    usePlaybackStore.getState().setPreviewFrame(null)
  }
  useEditorStore.setState(layout)
}

// The timeline runs under the media here, until the person makes the media full height.
const read = (): Partial<Layout> => {
  try {
    const stored = JSON.parse(unsaved ?? localStorage.getItem(KEY) ?? 'null')
    if (!stored) return { mediaFullColumn: false }
    const workspace = normalizeEditorWorkspaceId(stored.workspace)
    return { workspace, ...normalizeEditorWorkspaceLayout(stored, workspace), mediaFullColumn: stored.mediaFullColumn === true }
  } catch {
    return { mediaFullColumn: false }
  }
}

/** Everyday always shows the film; Advanced opens as it was left. Until the returned function is called. */
export function ownLayout(advanced: boolean): () => void {
  const classic = { ...now(), ...sides() }
  setSavesWorkspaceLayouts(false)
  to(advanced ? { ...read(), ...ownSides } : { workspace: 'edit', clipInspectorTab: 'video' })
  let saved = ''
  const save = () => {
    const next = JSON.stringify(now())
    if (next === saved) return
    saved = next
    try {
      localStorage.setItem(KEY, next)
      unsaved = null
    } catch {
      unsaved = next
    }
  }
  const off = advanced ? useEditorStore.subscribe(save) : undefined
  return () => {
    off?.()
    if (advanced) ownSides = sides()
    to(classic)
    setSavesWorkspaceLayouts(true)
  }
}
