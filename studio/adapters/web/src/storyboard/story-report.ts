import { toast } from 'sonner'
import type { StoryboardString } from '@frameleaf/host/storyboard-strings'
import { removeItems } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import type { StoryRefusal, StoryResult } from './story-edit'
import { storyText } from './story-store'

const REFUSED: Record<Exclude<StoryRefusal, 'missing'>, StoryboardString> = {
  locked: 'storyLocked',
  'before-start': 'storyBeforeStart',
  speed: 'storySpeedRefused',
  unsynchronized: 'storyUnsynchronized',
  outside: 'storySplitHint',
  frame: 'storyFreezeRefused',
}
const TOLD = [
  ['removedCaptions', 'storyCaptionsCut'],
  ['cutSound', 'storySoundCut'],
  ['left', 'storyLeft'],
  ['removedTransitions', 'storyTransitionRemoved'],
  ['movedTransitions', 'storyTransitionMoved'],
  ['shortenedTransitions', 'storyTransitionShorter'],
  ['removedKeyframes', 'storyKeyframesLost'],
] as const

/** Why an edit was refused, to say where it was asked for. */
export const refusalText = (result: StoryResult): string | null =>
  result.status === 'refused' && result.reason !== 'missing' ? storyText(REFUSED[result.reason]) : null

/** Say why an edit was refused, or what else it changed, with Undo. True when the film changed. */
export function reportStory(result: StoryResult): boolean {
  const why = refusalText(result)
  if (why) {
    toast.warning(why, { id: 'story-refused' })
  }
  if (result.status !== 'done') {
    return false
  }
  const told = TOLD.filter(([name]) => result[name]).map(([name, text]) => storyText(text, { count: result[name]!.length }))
  if (told.length > 0) {
    const history = useTimelineCommandStore
    const step = history.getState().undoStack.at(-1)
    const { left } = result
    const shown = toast.info(told[0]!, {
      duration: 10_000,
      description: told.slice(1).join(' ') || undefined,
      action: { label: storyText('storyUndo'), onClick: () => history.getState().undo() },
      cancel: left && { label: storyText('storyRemoveLeft'), onClick: () => removeLeft(left) },
    })
    // Undo is for this edit only, so the offer goes with the next change.
    const stop = history.subscribe(({ undoStack }) => {
      if (undoStack.at(-1) !== step) {
        stop()
        toast.dismiss(shown)
      }
    })
  }
  return true
}

/** Remove the titles left over from an edit, except what is gone or locked by now. */
const removeLeft = (left: readonly string[]): void => {
  const { itemById, tracks } = useItemsStore.getState()
  const locked = getEffectivelyLockedTrackIds(tracks)
  removeItems(left.filter((id) => itemById[id] && !locked.has(itemById[id].trackId)))
}
