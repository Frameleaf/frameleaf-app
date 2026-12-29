/**
 * Splitting a clip and holding one frame of it (FL-2495), with the editor's own actions. Those leave
 * captions with the first half and titles where they were; here they go with their picture.
 */
import type { TimelineItem } from '@/types/timeline'
import { insertFreezeFrame, splitItem } from '@/features/timeline/stores/actions/item-actions'
import { useMediaLibraryStore } from '@/features/editor/deps/media-library'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import { useEditorStore } from '@/shared/state/editor'
import { clipWithParts, isLocked, oneStep, refused, timelineNow, type StoryResult } from './story-edit'
import { belongingsOf, captionedClipId, endOf, filmClipsOf, hostOf, type Timeline } from './story-film'
import { planLanes } from './story-lanes'

/** The storyboard always edits a clip with its sound, whatever Advanced's linked selection says. */
const withLinkedSelection = <T>(change: () => T): T => {
  const { linkedSelectionEnabled } = useEditorStore.getState()
  useEditorStore.setState({ linkedSelectionEnabled: true })
  try {
    return change()
  } finally {
    useEditorStore.setState({ linkedSelectionEnabled })
  }
}

/** Whether a clip, with the sound linked to it, can be split at this frame. */
export const canSplit = (clip: TimelineItem, linked: readonly TimelineItem[] = [], frame: number): boolean =>
  [clip, ...linked].every((item) => frame > item.from && frame < endOf(item))

/** Its linked sound; captions are cut by `splitCaptions`, wherever they lie. */
const isLinkedPart = (clip: TimelineItem, part: TimelineItem) => part.id !== clip.id && captionedClipId(part) === undefined

/** Give the captions after the cut to the second half, cutting one that runs over it. */
const splitCaptions = (before: Timeline, captions: readonly TimelineItem[], frame: number) => {
  const store = useItemsStore.getState()
  const known = new Set(before.items.map((item) => item.id))
  const second = (id: string) => {
    const first = before.items.find((item) => item.id === id)
    return store.items.find((item) => !known.has(item.id) && item.trackId === first?.trackId && item.type === first.type && item.from >= frame)?.id
  }
  for (const caption of captions) {
    const clipId = second(captionedClipId(caption)!)
    if (!clipId || endOf(caption) <= frame) {
      continue
    }
    const after = caption.from >= frame ? caption : store._splitItem(caption.id, frame)?.rightItem
    if (after?.type === 'text' && after.captionSource) {
      store._updateItem(after.id, { captionSource: { ...after.captionSource, clipId } })
    } else if (after?.type === 'subtitle') {
      store._updateItem(after.id, { source: { ...after.source, clipId } } as Partial<TimelineItem>)
    }
  }
}

export function splitStoryClip(clipId: string, frame: number): StoryResult {
  const found = clipWithParts(clipId)
  if (!found) {
    return refused('missing')
  }
  if (found.parts.some(found.locked)) {
    return refused('locked')
  }
  if (!canSplit(found.clip, found.parts.filter((part) => isLinkedPart(found.clip, part)), frame)) {
    return refused('outside')
  }
  return oneStep('STORY_SPLIT', { id: clipId, frame }, () => {
    const before = timelineNow()
    if (!withLinkedSelection(() => splitItem(clipId, frame))) {
      return { status: 'unchanged' }
    }
    splitCaptions(before, found.parts.filter((part) => captionedClipId(part) !== undefined), frame)
    return { status: 'done' }
  })
}

/** What has to start later when a clip gets longer at a frame: later clips and what belongs to them. */
const after = (timeline: Timeline, clip: TimelineItem, frame: number): Set<string> => {
  const film = filmClipsOf(timeline.items, clip.trackId)
  const { owners, units } = belongingsOf(timeline, clip.trackId)
  const later = new Set(film.filter((other) => other.from >= frame).map((other) => other.id))
  const locked = getEffectivelyLockedTrackIds(timeline.tracks)
  const free = (item: TimelineItem) =>
    !locked.has(item.trackId) && timeline.tracks.find((track) => track.id === item.trackId)?.syncLock !== false
  const ids = new Set<string>()
  for (const item of timeline.items) {
    const owner = owners.get(item.id)
    if (owner && (later.has(owner) || (owner === clip.id && item.from >= frame))) {
      ids.add(item.id)
    }
  }
  for (const unit of units) {
    const host = hostOf(unit, film)
    if (host && unit.every(free) && (later.has(host.id) || (host === clip && unit.every((item) => item.from >= frame)))) {
      for (const item of unit) {
        ids.add(item.id)
      }
    }
  }
  return ids
}

/** Hold the frame being shown for two seconds; what comes later moves along with its titles. */
export async function freezeStoryFrame(clipId: string, frame: number): Promise<StoryResult> {
  const found = clipWithParts(clipId)
  if (!found) {
    return refused('missing')
  }
  const { items, tracks } = timelineNow()
  const locked = getEffectivelyLockedTrackIds(tracks)
  const moving = after(timelineNow(), found.clip, frame)
  if (found.parts.some(found.locked) || items.some((item) => moving.has(item.id) && locked.has(item.trackId))) {
    return refused('locked')
  }
  if (!canSplit(found.clip, found.parts.filter((part) => isLinkedPart(found.clip, part)), frame)) {
    return refused('outside')
  }
  if (!(await withLinkedSelection(() => insertFreezeFrame(clipId, frame)))) {
    // The editor explains HDR itself, and nothing else.
    const { colorTransfer = 'sdr' } = useMediaLibraryStore.getState().mediaById[found.clip.mediaId ?? ''] ?? {}
    return colorTransfer === 'sdr' ? refused('frame') : { status: 'unchanged' }
  }
  // The editor's step is the undo step; what it left behind joins it.
  const before = useTimelineCommandStore.getState().undoStack.at(-1)!.beforeSnapshot
  const clip = before.items.find((item) => item.id === clipId)!
  const captions = before.items.filter(
    (item) => captionedClipId(item) !== undefined && belongingsOf(before, clip.trackId).owners.get(item.id) === clipId,
  )
  const wasLater = after(before, clip, frame)
  const reach = before.items.filter((item) => captions.includes(item) || wasLater.has(item.id))
  if (isLocked(reach)) {
    // Locked while the picture was being read: take back the editor's step, and the picture it made.
    const held = useItemsStore.getState().items.find((item) => item.trackId === clip.trackId && item.from === frame && item.type === 'image')
    const history = useTimelineCommandStore
    history.getState().undo()
    history.setState({ redoStack: [], canRedo: false })
    if (held?.mediaId) {
      await useMediaLibraryStore.getState().deleteMedia(held.mediaId).catch(() => undefined)
    }
    return refused('locked')
  }
  splitCaptions(before, captions, frame)
  const now = timelineNow()
  const hold = now.items.find((item) => item.trackId === clip.trackId && item.from === frame && item.type === 'image')!
  const was = new Map(before.items.map((item) => [item.id, item]))
  const target = new Map(
    now.items.map((item) => {
      const old = was.get(item.id)
      const late = old ? wasLater.has(old.id) && item.from === old.from : captionedClipId(item) !== undefined
      return [item.id, item.from + (late ? hold.durationInFrames : 0)]
    }),
  )
  const { tracks: next, lane } = planLanes({
    before,
    now,
    trackId: clip.trackId,
    target,
    rank: (item) => (target.get(item.id) === was.get(item.id)?.from ? 0 : 1),
  })
  const store = useItemsStore.getState()
  if (next !== now.tracks) {
    store.setTracks(next)
  }
  store._moveItems(
    now.items.flatMap((item) => {
      const from = target.get(item.id)!
      const trackId = lane.get(item.id)
      return from === item.from && !trackId ? [] : [{ id: item.id, from, ...(trackId && { trackId }) }]
    }),
  )
  return { status: 'done' }
}
