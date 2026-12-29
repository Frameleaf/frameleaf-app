/**
 * Shortcuts that mean something else on the storyboard (FL-2495). The editor's own stay live; these
 * run before them, because the editor's leave a hole where the storyboard closes up, or cut the music
 * when they close it. Each follows the person's own key bindings.
 */
import { useHotkeys } from 'react-hotkeys-hook'
import { HOTKEY_OPTIONS } from '@/config/hotkeys'
import { useMaskEditorStore } from '@/features/editor/deps/preview'
import { useResolvedHotkeys } from '@/features/editor/deps/settings'
import { removeItems } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframeSelectionStore } from '@/features/timeline/stores/keyframe-selection-store'
import { useClipboardStore } from '@/shared/state/clipboard'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { filmNow, pasteIntoFilm } from './story-add'
import { clipWithParts, isLocked, refused, removeStoryClips, trimStoryClip } from './story-edit'
import { reportStory } from './story-report'
import { freezeStoryFrame, splitStoryClip } from './story-split'
import { say, storyText, useStory } from './story-store'

/** The chosen clips that are in the row, first to last. */
export const chosenClips = (): string[] => {
  const chosen = new Set(useSelectionStore.getState().selectedItemIds)
  return filmNow().clips.filter((clip) => chosen.has(clip.id)).map((clip) => clip.id)
}

/** What else is chosen: titles, overlays and music, with what is linked to them. */
const chosenOthers = (clips: readonly string[]): string[] => {
  const { itemById, linkedItemsByItemId } = useItemsStore.getState()
  const film = new Set(filmNow().clips.map((clip) => clip.id))
  const own = new Set(clips)
  const ids = new Set<string>()
  for (const id of useSelectionStore.getState().selectedItemIds) {
    const linked = linkedItemsByItemId[id] ?? []
    // A clip's own sound goes with the clip.
    if (!itemById[id] || own.has(id) || linked.some((item) => own.has(item.id))) {
      continue
    }
    ids.add(id)
    if (!linked.some((item) => film.has(item.id))) {
      for (const item of linked) {
        ids.add(item.id)
      }
    }
  }
  return [...ids]
}

/** After a change took the focused button away, the keyboard goes on from the card that is there now. */
export const focusCard = (index: number): void => {
  setTimeout(() => {
    const now = document.activeElement
    if (now && now !== document.body) return
    const cards = document.querySelectorAll<HTMLElement>('.fl-story-card, .fl-story-end > button')
    cards[Math.min(Math.max(0, index), cards.length - 1)]?.focus({ preventScroll: true })
  }, 50)
}

/** Delete what is chosen: clips close up. False without a clip, which the editor then deletes itself. */
export function removeChosen(): boolean {
  return remove() !== null
}

/** The same for a button, which has no editor behind it: whatever is chosen goes, or it says why not. */
export function removePicked(): void {
  if (remove()) {
    return
  }
  const { itemById } = useItemsStore.getState()
  const ids = useSelectionStore.getState().selectedItemIds.filter((id) => itemById[id])
  if (isLocked(ids.map((id) => itemById[id]!))) {
    reportStory(refused('locked'))
  } else {
    removeItems(ids)
  }
}

const remove = (): { done: boolean } | null => {
  const clips = chosenClips()
  if (clips.length === 0) {
    return null
  }
  const at = filmNow().clips.findIndex((clip) => clip.id === clips[0])
  const done = reportStory(removeStoryClips(clips, chosenOthers(clips)))
  if (done) {
    useSelectionStore.getState().clearSelection()
    say(storyText('storyDeleted', { total: filmNow().clips.length }))
    focusCard(at)
  }
  return { done }
}

/** Split at the playhead, and choose the part that follows it. */
export const splitAt = (clipId: string, frame: number): void => {
  if (reportStory(splitStoryClip(clipId, frame))) {
    const next = filmNow().clips.find((clip) => clip.from === frame)
    if (next) {
      useSelectionStore.getState().selectItems([next.id])
    }
    say(storyText('storySplitDone', { total: filmNow().clips.length }))
  }
}

export const freezeAt = (clipId: string): void =>
  void freezeStoryFrame(clipId, usePlaybackStore.getState().currentFrame).then(reportStory)

const copyChosen = (type: 'copy' | 'cut'): boolean => {
  const clips = chosenClips()
  if (clips.length === 0) {
    return false
  }
  // A clip is copied with its sound and captions, which are not chosen apart from it here.
  const ids = new Set([...chosenOthers(clips), ...clips.flatMap((id) => clipWithParts(id)?.parts.map((part) => part.id) ?? [])])
  const items = useItemsStore.getState().items.filter((item) => ids.has(item.id))
  const { currentFrame } = usePlaybackStore.getState()
  // Refused, the clips are still there: nothing was cut, and the clipboard keeps what it had.
  if (type === 'copy' || remove()?.done) {
    useClipboardStore.getState().copyItems(items, currentFrame, type)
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
  if (cut <= 0 || cut >= clip.durationInFrames) {
    reportStory(refused('outside'))
  } else if (reportStory(trimStoryClip(clip.id, edge, -cut))) {
    // The film closes up from the left, so the moment being watched is now where the clip starts.
    usePlaybackStore.getState().setCurrentFrame(edge === 'start' ? clip.from : Math.max(clip.from, frame - 1))
  }
  return true
}

/**
 * The window comes before the document, where the editor listens. Its members are hidden because the
 * hotkeys hook compares its options member by member at each render, and the window contains itself.
 */
const OPEN = ['dialog', 'alertdialog', 'menu', 'listbox'].map((role) => `[role="${role}"][data-state="open"]`).join()

/** A dialog or a menu has the keyboard: no key reaches the film behind it. */
const behind = (): boolean => useStory.getState().on && document.querySelector(OPEN) !== null

// The editor's own shortcuts all start from these options, and would answer a key that is left alone here.
Object.assign(HOTKEY_OPTIONS, { ignoreEventWhen: behind })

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
    } else {
      reportStory(refused('outside'))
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

