/**
 * Storyboard edits (FL-2495). The storyboard shows the film track of the open timeline as one row
 * of clips. Its edits work on that same timeline: there is no second format, so Advanced opens
 * exactly what the storyboard left.
 *
 * `moveItems` only sets positions and the ripple actions cut whatever lies on other tracks (they
 * would shorten the music and delete titles), so neither can move a clip in the story. The rule:
 *
 * - the film track's clips keep their order and close up; everything linked to a clip (its sound) and
 *   the captions made from it move, get shorter and change speed with it;
 * - a title, overlay or voice lying over one clip goes along with that clip, on any unlocked track
 *   that keeps sync; those joined by a transition go as one; music and anything else lying over
 *   several clips stays where it is;
 * - titles keep their order and never end up on each other. Over a shorter clip they keep their place
 *   while they fit, and otherwise all move by the same amount; at another speed their places scale;
 * - what lay over a deleted clip stays in the project at its time, and the result names it;
 * - what would land on something else on its track goes to another track instead of moving in time,
 *   and pictures that overlap keep their stacking order;
 * - a transition goes with the clip it leads into, or to another cut with enough room. The result
 *   names one that had to be shortened or removed;
 * - nothing on a locked track moves. An edit that cannot be made in full is refused with a reason and
 *   changes nothing: not the project, not its unsaved mark, not the undo steps.
 */
import type { TimelineItem } from '@/types/timeline'
import { emitUiSound } from '@/shared/ui/ui-sound'
import { requestPostEditWarmForItems } from '@/features/timeline/stores/actions/edit/shared'
import { captureSnapshot, restoreSnapshot, snapshotsEqual } from '@/features/timeline/stores/commands/snapshot'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import { pruneEmptyLayerGroupHierarchy } from '@/features/timeline/utils/group-utils'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import {
  MAX_SPEED,
  MIN_SPEED,
  calculateSpeed,
  isMediaItem,
} from '@/features/timeline/utils/source-calculations'
import { clampTrimAmount } from '@/features/timeline/utils/trim-utils'
import { belongingsOf, captionedClipId, endOf, filmClipsOf, type Timeline } from './story-film'
import { planStory, type StoryPlan, type StoryRefusal } from './story-plan'

export type { StoryRefusal } from './story-plan'

export type StoryResult =
  | {
      status: 'done'
      /** Titles, overlays and voice (item ids) that no longer lie over the clip they belonged to. */
      left?: string[]
      /** Transitions (ids) that had no cut with room for them any more. */
      removedTransitions?: string[]
      /** Transitions (ids) that are shorter now, for the same reason. */
      shortenedTransitions?: string[]
    }
  | { status: 'unchanged' }
  | { status: 'refused'; reason: StoryRefusal }

const refused = (reason: StoryRefusal): StoryResult => ({ status: 'refused', reason })

const timelineNow = (): Timeline => {
  const { items, tracks } = useItemsStore.getState()
  return { items, tracks, transitions: useTransitionsStore.getState().transitions }
}
const timelineFps = () => useTimelineSettingsStore.getState().fps

/** Everything as one undo step, or, when it is refused or goes wrong, nothing at all. */
const oneStep = (type: string, payload: Record<string, unknown>, action: () => StoryResult): StoryResult => {
  const history = useTimelineCommandStore
  const { undoStack, redoStack, canUndo, canRedo } = history.getState()
  const { isDirty } = useTimelineSettingsStore.getState()
  const before = captureSnapshot()
  let done = false
  try {
    const result = action()
    done = result.status === 'done'
    return result
  } finally {
    history.setState({ undoStack, redoStack, canUndo, canRedo })
    if (done) {
      history.getState().addUndoEntry({ type, payload }, before)
    } else {
      if (!snapshotsEqual(before, captureSnapshot())) {
        restoreSnapshot(before)
      }
      useTimelineSettingsStore.getState().setIsDirty(isDirty)
    }
  }
}

type StoryEdit = {
  type: string
  payload: Record<string, unknown>
  /** The film track, and its clips in their new order. */
  trackId: string
  order: readonly string[]
  gaps: 'close' | 'keep'
  stretched?: string
  starts?: ReadonlyMap<string, number>
  /** What happens to the clip itself, before everything finds its place. */
  change?: () => StoryRefusal | void
}

const edit = ({ type, payload, trackId, order, gaps, stretched, starts, change }: StoryEdit): StoryResult =>
  oneStep(type, payload, () => {
    const before = timelineNow()
    const reason = change?.()
    if (reason) {
      return refused(reason)
    }
    const plan = planStory({ before, now: timelineNow(), trackId, order, gaps, stretched, starts, fps: timelineFps() })
    if (typeof plan === 'string') {
      return refused(plan)
    }
    applyPlan(plan)
    const some = (ids: string[]) => (ids.length > 0 ? ids : undefined)
    return {
      status: 'done',
      left: some(plan.left),
      removedTransitions: some(plan.removed),
      shortenedTransitions: some(plan.shortened),
    }
  })

const applyPlan = (plan: StoryPlan) => {
  const store = useItemsStore.getState()
  if (plan.tracks) {
    store.setTracks(plan.tracks)
  }
  if (plan.moves.length > 0) {
    store._moveItems(plan.moves)
  }
  const { transitions, setTransitions } = useTransitionsStore.getState()
  if (plan.transitions.length !== transitions.length || plan.transitions.some((next, index) => next !== transitions[index])) {
    setTransitions(plan.transitions)
  }
  useTimelineSettingsStore.getState().markDirty()
}

/** A clip of the film with everything that is part of it: itself, its linked sound and its captions. */
const clipWithParts = (clipId: string) => {
  const now = timelineNow()
  const clip = now.items.find((item) => item.id === clipId)
  if (!clip) {
    return null
  }
  const { owners } = belongingsOf(now, clip.trackId)
  const locked = getEffectivelyLockedTrackIds(now.tracks)
  const parts = now.items.filter((item) => owners.get(item.id) === clipId)
  return {
    clip,
    parts,
    locked: parts.some((item) => locked.has(item.trackId)),
    order: filmClipsOf(now.items, clip.trackId).map((item) => item.id),
  }
}

const removeParts = (ids: string[]) => {
  useItemsStore.getState()._removeItems(ids)
  useKeyframesStore.getState()._removeKeyframesForItems(ids)
}

/** What a trim that makes the clip `shorter` cuts off a part, so that it hangs out no further than it did. */
const cutOf = (part: TimelineItem, clip: TimelineItem, edge: 'start' | 'end', shorter: number) =>
  Math.max(0, shorter - insideOf(part, clip, edge))

/** How far inside the clip a part starts or ends. */
const insideOf = (part: TimelineItem, clip: TimelineItem, edge: 'start' | 'end') =>
  Math.max(0, edge === 'start' ? part.from - clip.from : endOf(clip) - endOf(part))

/** The clip, and what lines up with it at this edge and has media of its own. */
const atEdge = (parts: readonly TimelineItem[], clip: TimelineItem, edge: 'start' | 'end') =>
  parts.filter(
    (part) =>
      part.id === clip.id ||
      (isMediaItem(part) && (edge === 'start' ? part.from === clip.from : endOf(part) === endOf(clip))),
  )

/** How far one edge of a clip can go, in frames of the timeline; positive makes the clip longer. */
export function clampStoryTrim(clipId: string, edge: 'start' | 'end', longer: number): number {
  const found = clipWithParts(clipId)
  if (!found || !Number.isFinite(longer)) {
    return 0
  }
  const { clip, parts } = found
  const sign = edge === 'start' ? -1 : 1
  let amount = Math.round(longer) * sign
  if (longer < 0) {
    // A trim stops where linked sound would be gone altogether. Captions may go.
    for (const part of parts) {
      if (captionedClipId(part) === undefined) {
        const most = insideOf(part, clip, edge) + part.durationInFrames - 1
        amount = Math.max(-most, amount * sign) * sign
      }
    }
  }
  for (const part of atEdge(parts, clip, edge)) {
    amount = clampTrimAmount(part, edge, amount, timelineFps()).clampedAmount
  }
  const by = amount * sign
  // The editor rounds a new clip's length up and its longest length down, so asking for more can come
  // back as less.
  return by === 0 || Math.sign(by) !== Math.sign(longer) ? 0 : by
}

/** Make a clip longer or shorter at one edge. What follows moves up or makes room. */
export function trimStoryClip(clipId: string, edge: 'start' | 'end', longer: number): StoryResult {
  const found = clipWithParts(clipId)
  if (!found) {
    return refused('missing')
  }
  const { clip, parts, locked, order } = found
  const by = clampStoryTrim(clipId, edge, longer)
  if (by === 0) {
    return { status: 'unchanged' }
  }
  if (locked) {
    return refused('locked')
  }
  const growing = by > 0 ? atEdge(parts, clip, edge) : []
  const result = edit({
    type: 'STORY_TRIM',
    payload: { id: clipId, edge, by },
    trackId: clip.trackId,
    order,
    gaps: 'keep',
    starts: new Map(edge === 'start' ? growing.map((part) => [part.id, part.from - by]) : []),
    change: () => {
      const store = useItemsStore.getState()
      // Not the editor's own trim: the neighbour is in its way, and it leaves subtitles and sound of
      // another length alone.
      const trim = (part: TimelineItem, longerBy: number) => {
        if (edge === 'start') {
          store._trimItemStart(part.id, -longerBy, { skipAdjacentClamp: true })
        } else {
          store._trimItemEnd(part.id, longerBy, { skipAdjacentClamp: true })
        }
      }
      if (by > 0) {
        for (const part of growing) {
          trim(part, by)
        }
        return
      }
      const gone: string[] = []
      for (const part of parts) {
        const cut = cutOf(part, clip, edge, -by)
        if (cut >= part.durationInFrames) {
          gone.push(part.id)
        } else if (cut > 0) {
          trim(part, -cut)
        }
      }
      if (gone.length > 0) {
        removeParts(gone)
      }
    },
  })
  return warmed(result, clipId)
}

/** Play a clip faster or slower; it gets shorter or longer with everything in it. */
export function setStorySpeed(clipId: string, speed: number): StoryResult {
  const found = clipWithParts(clipId)
  if (!found) {
    return refused('missing')
  }
  const { clip, parts, locked, order } = found
  if (!isMediaItem(clip) || !Number.isFinite(speed) || speed < MIN_SPEED || speed > MAX_SPEED) {
    return refused('speed')
  }
  const fps = timelineFps()
  const current = clip.speed || 1
  // From the source it plays, which stays the same, so that going back gives the length it had.
  const normal =
    clip.sourceEnd === undefined
      ? clip.durationInFrames * current
      : calculateSpeed(clip.sourceEnd - (clip.sourceStart ?? 0), 1, clip.sourceFps ?? fps, fps)
  const length = Math.max(1, Math.round(normal / speed))
  if (length === clip.durationInFrames) {
    return { status: 'unchanged' }
  }
  if (locked) {
    return refused('locked')
  }
  const scale = length / clip.durationInFrames
  const result = edit({
    type: 'STORY_SPEED',
    payload: { id: clipId, speed },
    trackId: clip.trackId,
    order,
    gaps: 'keep',
    stretched: clipId,
    change: () => {
      const store = useItemsStore.getState()
      const place = (frame: number) => clip.from + Math.round((frame - clip.from) * scale)
      for (const part of parts) {
        const from = place(part.from)
        const duration = Math.max(1, place(endOf(part)) - from)
        if (from < 0) {
          return 'before-start'
        }
        if (isMediaItem(part)) {
          // Lengths are whole frames, so two that play together may differ by that much in speed.
          if (Math.abs((part.speed || 1) / current - 1) * part.durationInFrames > 2) {
            return 'unsynchronized'
          }
          store._rateStretchItem(part.id, from, duration, speed)
        } else {
          store._updateItem(part.id, { from, durationInFrames: duration, ...stretchedCues(part, duration) })
        }
        useKeyframesStore.getState()._scaleKeyframesForItem(part.id, part.durationInFrames, duration)
      }
    },
  })
  return warmed(result, clipId)
}

const stretchedCues = (item: TimelineItem, duration: number): Partial<TimelineItem> => {
  if (item.type !== 'subtitle') {
    return {}
  }
  const scale = duration / item.durationInFrames
  const stretch = <T extends { startSeconds: number; endSeconds: number }>(cue: T): T => ({
    ...cue,
    startSeconds: cue.startSeconds * scale,
    endSeconds: cue.endSeconds * scale,
  })
  return {
    cues: item.cues.map((cue) => ({ ...stretch(cue), ...(cue.words && { words: cue.words.map(stretch) }) })),
  } as Partial<TimelineItem>
}

/** Take clips out of the film with their sound and captions, and close up. */
export function removeStoryClips(clipIds: readonly string[]): StoryResult {
  const now = timelineNow()
  const gone = new Set(clipIds)
  const clips = now.items.filter((item) => gone.has(item.id))
  const trackId = clips[0]?.trackId
  if (!trackId || clips.length !== gone.size || clips.some((clip) => clip.trackId !== trackId)) {
    return refused('missing')
  }
  const { owners } = belongingsOf(now, trackId)
  const locked = getEffectivelyLockedTrackIds(now.tracks)
  const parts = now.items.filter((item) => gone.has(owners.get(item.id) ?? ''))
  if (parts.some((part) => locked.has(part.trackId))) {
    return refused('locked')
  }
  const result = edit({
    type: 'STORY_DELETE',
    payload: { ids: [...gone] },
    trackId,
    order: filmClipsOf(now.items, trackId).flatMap((clip) => (gone.has(clip.id) ? [] : [clip.id])),
    gaps: 'keep',
    change: () => {
      removeParts(parts.map((part) => part.id))
      const { tracks, items, setTracks } = useItemsStore.getState()
      const kept = pruneEmptyLayerGroupHierarchy(tracks, items)
      if (kept !== tracks) {
        setTracks(kept)
      }
    },
  })
  if (result.status === 'done') {
    emitUiSound('delete')
  }
  return result
}

/**
 * Put new clips into the film at `index`. `items` are what the editor builds for a library item (a
 * clip and its linked sound, on their tracks); `clipIds` names the ones that go on the film track.
 */
export function insertStoryClips(items: readonly TimelineItem[], clipIds: readonly string[], index: number): StoryResult {
  const clips = clipIds.flatMap((id) => items.find((item) => item.id === id) ?? [])
  const trackId = clips[0]?.trackId
  if (!trackId || clips.length !== clipIds.length) {
    return refused('missing')
  }
  const order = filmClipsOf(useItemsStore.getState().items, trackId).map((item) => item.id)
  order.splice(Math.max(0, Math.min(index, order.length)), 0, ...clipIds)
  return edit({
    type: 'STORY_ADD',
    payload: { ids: [...clipIds] },
    trackId,
    order,
    gaps: 'keep',
    change: () => useItemsStore.getState()._addItems([...items]),
  })
}

/** Put a clip at `index` of the film. */
export function reorderStoryClip(clipId: string, index: number): StoryResult {
  const { items } = useItemsStore.getState()
  const clip = items.find((item) => item.id === clipId)
  if (!clip || !Number.isInteger(index)) {
    return refused('missing')
  }
  const film = filmClipsOf(items, clip.trackId).map((item) => item.id)
  const order = film.filter((id) => id !== clipId)
  order.splice(Math.max(0, Math.min(index, order.length)), 0, clipId)
  // Putting a clip back where it was changes nothing, so it does not close gaps either.
  if (order.every((id, at) => id === film[at])) {
    return { status: 'unchanged' }
  }
  return edit({ type: 'STORY_REORDER', payload: { id: clipId, index }, trackId: clip.trackId, order, gaps: 'close' })
}

/** Have the preview ready for a clip that looks different now, as the editor's own actions do. */
const warmed = (result: StoryResult, clipId: string): StoryResult => {
  if (result.status === 'done') {
    requestPostEditWarmForItems([clipId])
  }
  return result
}
