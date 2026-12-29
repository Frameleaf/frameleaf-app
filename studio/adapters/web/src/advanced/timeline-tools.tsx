/** Split and delete in the timeline's toolbar (FL-2496): what ⌥C, Delete and ⌘Delete do, for a finger. */
import { BetweenHorizontalStart, SquareSplitHorizontal, Trash2, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { splitAllItemsAtFrame } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineStore } from '@/features/timeline/stores/timeline-store'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { useStoryText } from '../storyboard/story-store'

function deleteChosen(): void {
  const { selectedItemIds, selectedMarkerId, selectedTransitionId, clearSelection } = useSelectionStore.getState()
  const { removeItems, removeMarker, removeTransition } = useTimelineStore.getState()
  if (selectedTransitionId) removeTransition(selectedTransitionId)
  else if (selectedMarkerId) removeMarker(selectedMarkerId)
  else return removeItems(selectedItemIds)
  clearSelection()
}

function deleteAndClose(): void {
  const { selectedItemIds, clearSelection } = useSelectionStore.getState()
  useTimelineStore.getState().rippleDeleteItems(selectedItemIds)
  clearSelection()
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
  const button = (Icon: LucideIcon, name: string, blocked: string | false, run: () => void) => (
    <button
      type="button"
      className="fl-pro-icon"
      aria-label={blocked ? `${name}. ${blocked}` : name}
      aria-disabled={blocked ? true : undefined}
      data-tooltip={blocked || name}
      onClick={() => (blocked ? toast.info(blocked) : run())}
    >
      <Icon />
    </button>
  )
  return (
    <>
      {button(SquareSplitHorizontal, text('proSplit'), !inside && text('proSplitBlocked'), () => {
        const { previewFrame, currentFrame } = usePlaybackStore.getState()
        splitAllItemsAtFrame(previewFrame ?? currentFrame)
      })}
      {button(Trash2, text('proDelete'), !chosen && text('proDeleteBlocked'), deleteChosen)}
      {button(BetweenHorizontalStart, text('proDeleteClose'), !clips && text('proDeleteBlocked'), deleteAndClose)}
    </>
  )
}
