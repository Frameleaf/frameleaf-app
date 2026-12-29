/**
 * Shortcuts that mean something else on the storyboard (FL-2495). The editor's own stay live; these
 * run before them, because the editor's leave a hole where the storyboard closes up, or cut the music
 * when they close it. Each follows the person's own key bindings.
 */
import { useHotkeys } from 'react-hotkeys-hook'
import { HOTKEY_OPTIONS } from '@/config/hotkeys'
import { useMaskEditorStore } from '@/features/editor/deps/preview'
import { useResolvedHotkeys } from '@/features/editor/deps/settings'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframeSelectionStore } from '@/features/timeline/stores/keyframe-selection-store'
import { useClipboardStore } from '@/shared/state/clipboard'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { filmNow, pasteIntoFilm } from './story-add'
import { removeStoryClips, trimStoryClip } from './story-edit'
import { reportStory } from './story-report'
import { freezeStoryFrame, splitStoryClip } from './story-split'

/** The chosen clips that are in the row, first to last. */
export const chosenClips = (): string[] => {
  const chosen = new Set(useSelectionStore.getState().selectedItemIds)
  return filmNow().clips.filter((clip) => chosen.has(clip.id)).map((clip) => clip.id)
}

/** Delete what is chosen: clips close up, anything else is the editor's to delete. */
export function removeChosen(): boolean {
  const { selectedItemIds, clearSelection } = useSelectionStore.getState()
  const clips = chosenClips()
  if (clips.length === 0 || clips.length !== selectedItemIds.length) {
    return false
  }
  if (reportStory(removeStoryClips(clips))) {
    clearSelection()
  }
  return true
}

/** Split at the playhead, and choose the part that follows it. */
export const splitAt = (clipId: string, frame: number): void => {
  if (reportStory(splitStoryClip(clipId, frame))) {
    const next = filmNow().clips.find((clip) => clip.from === frame)
    if (next) {
      useSelectionStore.getState().selectItems([next.id])
    }
  }
}

export const freezeAt = (clipId: string): void =>
  void freezeStoryFrame(clipId, usePlaybackStore.getState().currentFrame).then(reportStory)

const copyChosen = (type: 'copy' | 'cut'): boolean => {
  const clips = chosenClips()
  if (clips.length === 0) {
    return false
  }
  const { items, linkedItemsByItemId } = useItemsStore.getState()
  const { selectedItemIds } = useSelectionStore.getState()
  // A clip is copied with its sound, which is not chosen apart from it here.
  const ids = new Set([...selectedItemIds, ...clips.flatMap((id) => (linkedItemsByItemId[id] ?? []).map((item) => item.id))])
  useClipboardStore.getState().copyItems(items.filter((item) => ids.has(item.id)), usePlaybackStore.getState().currentFrame, type)
  if (type === 'cut') {
    removeChosen()
  }
  return true
}

const trimToPlayhead = (edge: 'start' | 'end'): boolean => {
  const frame = usePlaybackStore.getState().currentFrame
  const clip = useItemsStore.getState().itemById[chosenClips()[0] ?? '']
  if (!clip) {
    return false
  }
  const cut = edge === 'start' ? frame - clip.from : clip.from + clip.durationInFrames - frame
  if (cut > 0 && cut < clip.durationInFrames && reportStory(trimStoryClip(clip.id, edge, -cut))) {
    // The film closes up from the left, so the moment being watched is now where the clip starts.
    usePlaybackStore.getState().setCurrentFrame(edge === 'start' ? clip.from : Math.max(clip.from, frame - 1))
  }
  return true
}

/**
 * The window comes before the document, where the editor listens. Its members are hidden because the
 * hotkeys hook compares its options member by member at each render, and the window contains itself.
 */
const ON_WINDOW = Object.defineProperties(
  {},
  {
    addEventListener: { value: window.addEventListener.bind(window) },
    removeEventListener: { value: window.removeEventListener.bind(window) },
  },
) as Document

export function useStoryShortcuts(): void {
  const keys = useResolvedHotkeys()
  const options = {
    ...HOTKEY_OPTIONS,
    document: ON_WINDOW,
    eventListenerOptions: { capture: true } as const,
  }
  const own = (binding: string, run: () => boolean) =>
    // eslint-disable-next-line react-hooks/rules-of-hooks -- the same calls in the same order each time
    useHotkeys(
      binding,
      (event) => {
        const editor = useEditorStore.getState()
        if (
          useMaskEditorStore.getState().isEditing ||
          editor.transcriptEditorShortcutScopeActive ||
          editor.keyframeEditorShortcutScopeActive ||
          useKeyframeSelectionStore.getState().selectedKeyframes.length > 0
        ) {
          return
        }
        if (run()) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
      },
      options,
    )
  own(keys.DELETE_SELECTED, removeChosen)
  own(keys.DELETE_SELECTED_ALT, removeChosen)
  own(keys.RIPPLE_DELETE, removeChosen)
  own(keys.RIPPLE_DELETE_ALT, removeChosen)
  own(keys.TRIM_BEFORE_PLAYHEAD, () => trimToPlayhead('start'))
  own(keys.TRIM_AFTER_PLAYHEAD, () => trimToPlayhead('end'))
  own(keys.RIPPLE_TRIM_BEFORE_PLAYHEAD, () => trimToPlayhead('start'))
  own(keys.RIPPLE_TRIM_AFTER_PLAYHEAD, () => trimToPlayhead('end'))
  own(keys.SPLIT_AT_PLAYHEAD_ALT, () => {
    const frame = usePlaybackStore.getState().currentFrame
    const clip = filmNow().clips.find((item) => frame > item.from && frame < item.from + item.durationInFrames)
    if (clip) {
      splitAt(clip.id, frame)
    }
    return true
  })
  own(keys.FREEZE_FRAME, () => {
    const [clip] = chosenClips()
    if (clip) {
      freezeAt(clip)
    }
    return clip !== undefined
  })
  // The storyboard has one preview; the other workspaces are Advanced's.
  own(keys.WORKSPACE_COLOR, () => true)
  own(keys.WORKSPACE_ANIMATE, () => true)
  own(keys.COPY, () => copyChosen('copy'))
  own(keys.CUT, () => copyChosen('cut'))
  own(keys.PASTE, () => {
    if (useSelectionStore.getState().selectedTransitionId) {
      return false
    }
    const result = pasteIntoFilm()
    if (result) {
      reportStory(result)
    }
    return result !== null
  })
}

