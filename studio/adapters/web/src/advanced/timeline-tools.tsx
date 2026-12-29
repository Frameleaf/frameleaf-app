/** Split and delete in the timeline's toolbar (FL-2496): what ⌥C, Delete and ⌘Delete do, for a finger. */
import { BetweenHorizontalStart, SquareSplitHorizontal, Trash2, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { splitAllItemsAtFrame } from '@/features/timeline/stores/actions/item-actions'
import { hasLockedEditParticipants } from '@/features/timeline/stores/actions/linked-edit'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineStore } from '@/features/timeline/stores/timeline-store'
import { getLinkedItems } from '@/features/timeline/utils/linked-items'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import type { TimelineItem } from '@/types/timeline'
import { useStoryText } from '../storyboard/story-store'

function deleteChosen(): void {
  const { selectedItemIds, selectedMarkerId, selectedTransitionId, clearSelection } = useSelectionStore.getState()
  const { removeItems, removeMarker, removeTransition } = useTimelineStore.getState()
  if (selectedTransitionId) removeTransition(selectedTransitionId)
  else if (selectedMarkerId) removeMarker(selectedMarkerId)
  else return removeItems(selectedItemIds)
  clearSelection()
}

/** An edit answers with why it was not made. A locked track refuses the whole edit, and then the choice stays. */
type Refused = 'proTrackLocked' | 'proSplitBlocked' | undefined

function deleteAndClose(): Refused {
  const { selectedItemIds, clearSelection } = useSelectionStore.getState()
  const before = useItemsStore.getState().items
  useTimelineStore.getState().rippleDeleteItems(selectedItemIds)
  if (useItemsStore.getState().items === before) return 'proTrackLocked'
  clearSelection()
}

function splitHere(): Refused {
  const { previewFrame, currentFrame } = usePlaybackStore.getState()
  const frame = previewFrame ?? currentFrame
  if (splitAllItemsAtFrame(frame) > 0) return
  const { items } = useItemsStore.getState()
  const inside = (item: TimelineItem) => frame > item.from && frame < item.from + item.durationInFrames
  const parts = items.filter(inside).flatMap((item) => getLinkedItems(items, item.id))
  if (hasLockedEditParticipants(parts)) return 'proTrackLocked'
  // Its picture or its sound is not there at this moment. Inside a transition the editor says so itself.
  return parts.every(inside) ? undefined : 'proSplitBlocked'
}

export function TimelineTools() {
  const text = useStoryText()
  const items = useItemsStore((state) => state.items)
  const inside = usePlaybackStore((state) => {
    const frame = state.previewFrame ?? state.currentFrame
    return items.some((item) => frame > item.from && frame < item.from + item.durationInFrames)
  })
  const clips = useSelectionStore((state) => state.selectedItemIds.length > 0)
  const chosen = useSelectionStore((state) => clips || !!state.selectedTransitionId || !!state.selectedMarkerId)
  // A blocked button still answers, with its reason: a finger sees no tooltip.
  const button = (Icon: LucideIcon, name: string, blocked: string | false, run: () => Refused | void) => (
    <button
      type="button"
      className="fl-pro-icon"
      aria-label={blocked ? `${name}. ${blocked}` : name}
      aria-disabled={blocked ? true : undefined}
      data-tooltip={blocked || name}
      onClick={() => {
        const refused = blocked ? undefined : run()
        if (blocked || refused) toast.info(blocked || text(refused!))
      }}
    >
      <Icon />
    </button>
  )
  return (
    <>
      {button(SquareSplitHorizontal, text('proSplit'), !inside && text('proSplitBlocked'), splitHere)}
      {button(Trash2, text('proDelete'), !chosen && text('proDeleteBlocked'), deleteChosen)}
      {button(BetweenHorizontalStart, text('proDeleteClose'), !clips && text('proDeleteBlocked'), deleteAndClose)}
    </>
  )
}
