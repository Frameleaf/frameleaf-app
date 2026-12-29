import { toast } from 'sonner'
import type { StoryboardString } from '@frameleaf/host/storyboard-strings'
import { removeItems } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import type { StoryRefusal, StoryResult } from './story-edit'
import { storyText } from './story-store'

const REFUSED: Record<Exclude<StoryRefusal, 'missing'>, StoryboardString> = {
  locked: 'storyLocked',
  'before-start': 'storyBeforeStart',
  speed: 'storySpeedRefused',
  unsynchronized: 'storyUnsynchronized',
}

/** Say why an edit was refused, or what it could not keep. True when the film changed. */
export function reportStory(result: StoryResult): boolean {
  if (result.status === 'refused' && result.reason !== 'missing') {
    toast.warning(storyText(REFUSED[result.reason]))
  }
  if (result.status !== 'done') {
    return false
  }
  if (result.removedTransitions) {
    toast.info(storyText('storyTransitionRemoved'))
  }
  if (result.shortenedTransitions) {
    toast.info(storyText('storyTransitionShorter'))
  }
  const { left } = result
  if (left) {
    toast.info(storyText('storyLeft', { count: left.length }), {
      duration: 10_000,
      action: {
        label: storyText('storyRemoveLeft'),
        onClick: () => {
          // What was undone or deleted meanwhile is left alone.
          const { itemById, tracks } = useItemsStore.getState()
          const locked = getEffectivelyLockedTrackIds(tracks)
          removeItems(left.filter((id) => itemById[id] && !locked.has(itemById[id].trackId)))
        },
      },
    })
  }
  return true
}
