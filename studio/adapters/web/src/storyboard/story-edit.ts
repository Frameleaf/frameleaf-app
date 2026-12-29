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
 * - a transition goes with the clip it leads into, or to another cut of one of its two clips. The
 *   result names one that joins another pair now, or had to be shortened or removed;
 * - a trim takes the captions of the part it cuts off, and linked sound that ends in it. Without its
 *   first clip, or with less of it, the film cannot start with sound from before it: that much is cut
 *   off the sound. The result names both;
 * - nothing on a locked track moves. An edit that cannot be made in full is refused with a reason and
 *   changes nothing: not the project, not its unsaved mark, not the undo steps.
 */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import { emitUiSound } from '@/shared/ui/ui-sound'
import { reverseItems } from '@/features/timeline/stores/actions/item-actions'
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
import { belongingsOf, captionedClipId, endOf, filmClipsOf, keepFilmTrack, type Timeline } from './story-film'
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
      /** Transitions (ids) that join another pair of clips now. */
      movedTransitions?: string[]
      /** Captions and subtitles (item ids) that lost text, or time to read it, in a trim. */
      removedCaptions?: string[]
      /** Linked sound (item ids) that went although its clip stayed, or lost its start to the project's. */
      cutSound?: string[]
      /** Items (ids) that became too short for all their keyframes. */
      removedKeyframes?: string[]
    }
  | { status: 'unchanged' }
  | { status: 'refused'; reason: StoryRefusal }

export const refused = (reason: StoryRefusal): StoryResult => ({ status: 'refused', reason })

export const timelineNow = (): Timeline => {
  const { items, tracks } = useItemsStore.getState()
  return { items, tracks, transitions: useTransitionsStore.getState().transitions }
}
export const timelineFps = () => useTimelineSettingsStore.getState().fps

/** Everything as one undo step, or, when it is refused or goes wrong, nothing at all. */
export const oneStep = (type: string, payload: Record<string, unknown>, action: () => StoryResult): StoryResult => {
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
  /** Cut linked sound that would start before the project does, instead of refusing. */
  cutEarly?: boolean
  /** What happens to the clip itself, before everything finds its place. */
  change?: (lost: Lost) => StoryRefusal | void
}
type Lost = Record<'removedCaptions' | 'cutSound' | 'removedKeyframes', Set<string>>

const edit = ({ type, payload, trackId, order, gaps, stretched, starts, cutEarly, change }: StoryEdit): StoryResult =>
  oneStep(type, payload, () => {
    const before = timelineNow()
    const lost: Lost = { removedCaptions: new Set(), cutSound: new Set(), removedKeyframes: new Set() }
    const reason = change?.(lost)
    if (reason) {
      return refused(reason)
    }
    const makePlan = () =>
      planStory({ before, now: timelineNow(), trackId, order, gaps, stretched, starts, fps: timelineFps() })
    let plan = makePlan()
    if (cutEarly && typeof plan !== 'string' && 'early' in plan) {
      for (const [id, frames] of plan.early) {
        cutPart(useItemsStore.getState().itemById[id]!, 'start', frames, lost)
        if (captionedClipId(before.items.find((item) => item.id === id)!) === undefined) {
          lost.cutSound.add(id)
        }
      }
      plan = makePlan()
    }
    if (typeof plan === 'string') {
      return refused(plan)
    }
    if ('early' in plan) {
      return refused('before-start')
    }
    applyPlan(plan)
    keepFilmTrack(trackId)
    const some = (ids: Iterable<string>) => {
      const list = [...ids]
      return list.length > 0 ? list : undefined
    }
    return {
      status: 'done',
      left: some(plan.left),
      removedTransitions: some(plan.removed),
      shortenedTransitions: some(plan.shortened),
      movedTransitions: some(plan.elsewhere),
      removedCaptions: some(lost.removedCaptions),
      cutSound: some(lost.cutSound),
      removedKeyframes: some(lost.removedKeyframes),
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
export const clipWithParts = (clipId: string) => {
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
    locked: (item: TimelineItem) => locked.has(item.trackId),
    order: filmClipsOf(now.items, clip.trackId).map((item) => item.id),
  }
}

/** Whether one of these is on a locked track, or on one in a locked group. */
export const isLocked = (items: readonly TimelineItem[]): boolean => {
  const locked = getEffectivelyLockedTrackIds(useItemsStore.getState().tracks)
  return items.some((item) => locked.has(item.trackId))
}

/** Play a clip and its linked sound backwards, or forwards again. */
export function reverseStoryClip(clipId: string): StoryResult {
  const { itemById, linkedItemsByItemId } = useItemsStore.getState()
  const clip = itemById[clipId]
  if (!clip) {
    return refused('missing')
  }
  if (isLocked([clip, ...(linkedItemsByItemId[clipId] ?? [])])) {
    return refused('locked')
  }
  reverseItems([clipId])
  return { status: 'done' }
}

const removeParts = (ids: string[]) => {
  useItemsStore.getState()._removeItems(ids)
  useKeyframesStore.getState()._removeKeyframesForItems(ids)
}

/**
 * Trim one item, positive to make it longer. Not the editor's own trim: the neighbour is in its way,
 * and it leaves subtitles and sound of another length alone.
 */
const trimPart = (id: string, edge: 'start' | 'end', longer: number) => {
  const store = useItemsStore.getState()
  if (edge === 'start') {
    store._trimItemStart(id, -longer, { skipAdjacentClamp: true })
  } else {
    store._trimItemEnd(id, longer, { skipAdjacentClamp: true })
  }
}

/** What a subtitle segment says, and for how long; how it is cut into frames does not matter. */
const saidBy = (item: TimelineItem | undefined) =>
  item?.type === 'subtitle'
    ? item.cues.map((cue) => `${cue.text}|${Math.round((cue.endSeconds - cue.startSeconds) * 1000)}`).join('\n')
    : undefined

/** Cut frames off one item of a clip, all of it if need be, and note text or sound that is lost. */
const cutPart = (part: TimelineItem, edge: 'start' | 'end', frames: number, lost: Lost) => {
  const gone = frames >= part.durationInFrames
  if (gone) {
    removeParts([part.id])
  } else {
    trimPart(part.id, edge, -frames)
  }
  if (captionedClipId(part) === undefined) {
    if (gone) {
      lost.cutSound.add(part.id)
    }
  } else if (part.type !== 'subtitle' || saidBy(part) !== (saidBy(useItemsStore.getState().itemById[part.id]) ?? '')) {
    lost.removedCaptions.add(part.id)
  }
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
  // Linked sound may go altogether, as captions do, so only the clip itself says how short it can be.
  for (const part of longer < 0 ? [clip] : atEdge(parts, clip, edge)) {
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
  const growing = by > 0 ? atEdge(parts, clip, edge) : []
  // Its locked sound may stay as it is when the trim does not reach it.
  if (growing.concat(by < 0 ? parts.filter((part) => cutOf(part, clip, edge, -by) > 0) : []).some(locked)) {
    return refused('locked')
  }
  const result = edit({
    type: 'STORY_TRIM',
    payload: { id: clipId, edge, by },
    trackId: clip.trackId,
    order,
    gaps: 'keep',
    cutEarly: true,
    starts: new Map(edge === 'start' ? growing.map((part) => [part.id, part.from - by]) : []),
    change: (lost) => {
      for (const part of growing) {
        trimPart(part.id, edge, by)
      }
      for (const part of by < 0 ? parts : []) {
        const cut = cutOf(part, clip, edge, -by)
        if (cut > 0) {
          cutPart(part, edge, cut, lost)
        }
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
  if (length === clip.durationInFrames || speed === current) {
    return { status: 'unchanged' }
  }
  if (parts.some(locked)) {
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
    change: (lost) => {
      const store = useItemsStore.getState()
      const place = (frame: number) => Math.round((frame - clip.from) * scale)
      const stored = Math.min(MAX_SPEED, Math.max(MIN_SPEED, normal / length))
      // Sound of another recording is as long as its own source, or whole frames at a high speed add up.
      const endAt = (part: TimelineItem, start: number) => {
        const { sourceStart = 0, sourceEnd, sourceFps = fps } = part as Sourced
        return isMediaItem(part) && sourceEnd !== undefined
          ? start + Math.round((((sourceEnd - sourceStart) / sourceFps) * fps) / stored)
          : place(endOf(part))
      }
      for (const part of parts) {
        // From the source where that is possible, so that going back is exact, at the speed the editor stores.
        const own = sourcePlace(part, clip, stored, fps)
        let start = own?.start ?? place(part.from)
        if (clip.from + start < 0 && part.from >= clip.from && start * speed >= -2) {
          // Trims cut whole frames of each source, so sound that starts with its picture can be a frame off.
          start = -clip.from
        }
        const from = clip.from + start
        const together = part.from === clip.from && part.durationInFrames === clip.durationInFrames
        const duration = Math.max(1, (own?.end ?? (together ? length : endAt(part, start))) - start)
        if (from < 0) {
          return 'before-start'
        }
        if (isMediaItem(part)) {
          // Lengths and sources are whole frames, so two that play together may differ by a few of those.
          // Repeated trims at high speed add up, but what starts and ends with the picture stays with it.
          const frame = fps / Math.min(clip.sourceFps ?? fps, part.sourceFps ?? fps) / current
          if (!together && Math.abs((part.speed || 1) / current - 1) * part.durationInFrames > 1 + 2 * frame) {
            return 'unsynchronized'
          }
          store._rateStretchItem(part.id, from, duration, (speed * (part.speed || 1)) / current)
        } else {
          store._updateItem(part.id, { from, durationInFrames: duration, ...stretchedCues(part, duration) })
        }
        if (!scaleKeyframes(part.id, part.durationInFrames, duration)) {
          lost.removedKeyframes.add(part.id)
        }
      }
    },
  })
  return warmed(result, clipId)
}

type Sourced = { mediaId?: string; sourceStart?: number; sourceEnd?: number; sourceFps?: number; speed?: number; isReversed?: boolean }

/**
 * Where linked sound of the same media starts and ends in its clip at a speed, in frames from the clip's
 * start, worked out from what both play. Null when it is not in step with the picture to begin with.
 */
const sourcePlace = (part: TimelineItem, clip: TimelineItem, speed: number, fps: number) => {
  const [a, b] = [part as Sourced, clip as Sourced]
  if (!a.mediaId || a.mediaId !== b.mediaId || !a.isReversed !== !b.isReversed || a.sourceEnd === undefined || b.sourceEnd === undefined) {
    return null
  }
  const seconds = ({ sourceStart = 0, sourceEnd, sourceFps = fps, isReversed }: Sourced) =>
    (isReversed ? [-sourceEnd!, -sourceStart] : [sourceStart, sourceEnd!]).map((frame) => frame / sourceFps) as [number, number]
  const [start, end] = seconds(a).map((second) => (second - seconds(b)[0]) * fps) as [number, number]
  const inStep = Math.abs(start / (b.speed || 1) - (part.from - clip.from)) <= 0.51
  return inStep ? { start: Math.round(start / speed), end: Math.round(end / speed) } : null
}

/**
 * Keyframes keep their share of the clip. The editor's own scaling drops those that land on one frame;
 * here they move apart as long as there are frames enough. False when some had to go.
 */
const scaleKeyframes = (itemId: string, oldLength: number, newLength: number): boolean => {
  const store = useKeyframesStore.getState()
  const own = store.keyframesByItemId[itemId]
  if (!own || oldLength === newLength) {
    return true
  }
  let fits = true
  const scale = <T extends { frame: number }>(keyframes: T[]): T[] => {
    const sorted = [...keyframes].sort((a, b) => a.frame - b.frame)
    // Those past the end of a trimmed clip stay past it.
    const inside = sorted.filter((keyframe) => keyframe.frame < oldLength).length
    fits &&= inside <= newLength
    const frames = sorted.map(({ frame }) => Math.round((frame * newLength) / oldLength))
    for (let i = inside - 1, last = newLength - 1; i >= 0; i--) {
      last = frames[i] = Math.min(frames[i]!, last)
      last--
    }
    for (let i = 0; i < frames.length; i++) {
      frames[i] = Math.max(frames[i]!, i === inside ? newLength : 0, i > 0 ? frames[i - 1]! + 1 : 0)
    }
    return sorted.map((keyframe, index) => ({ ...keyframe, frame: frames[index]! }))
  }
  const scaled = {
    ...own,
    properties: own.properties.map((property) => ({ ...property, keyframes: scale(property.keyframes) })),
    ...(own.vectorProperties && {
      vectorProperties: own.vectorProperties.map((property) => ({ ...property, keyframes: scale(property.keyframes) })),
    }),
  }
  if (fits) {
    store.setKeyframes(store.keyframes.map((entry) => (entry.itemId === itemId ? scaled : entry)))
  } else {
    store._scaleKeyframesForItem(itemId, oldLength, newLength)
  }
  return fits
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

/**
 * Take clips out of the film with their sound and captions, and close up. `others` are titles, overlays
 * or music to remove in the same step.
 */
export function removeStoryClips(clipIds: readonly string[], others: readonly string[] = []): StoryResult {
  const now = timelineNow()
  const gone = new Set(clipIds)
  const clips = now.items.filter((item) => gone.has(item.id))
  const trackId = clips[0]?.trackId
  if (!trackId || clips.length !== gone.size || clips.some((clip) => clip.trackId !== trackId)) {
    return refused('missing')
  }
  const { owners } = belongingsOf(now, trackId)
  const locked = getEffectivelyLockedTrackIds(now.tracks)
  const extra = new Set(others)
  const parts = now.items.filter((item) => gone.has(owners.get(item.id) ?? '') || extra.has(item.id))
  if (parts.some((part) => locked.has(part.trackId))) {
    return refused('locked')
  }
  const result = edit({
    type: 'STORY_DELETE',
    payload: { ids: [...gone, ...extra] },
    trackId,
    order: filmClipsOf(now.items, trackId).flatMap((clip) => (gone.has(clip.id) ? [] : [clip.id])),
    gaps: 'keep',
    cutEarly: true,
    change: () => {
      removeParts(parts.map((part) => part.id))
      const { tracks, items, setTracks } = useItemsStore.getState()
      // The film's track stays when its last clip goes, in a layer group too.
      const kept = pruneEmptyLayerGroupHierarchy(tracks, [...items, { trackId }])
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
 * clip and its linked sound, on their tracks); `clipIds` names the ones that go on the film track, and
 * `newTrack` is the track made for the sound when no other had room.
 */
export function insertStoryClips(
  items: readonly TimelineItem[],
  clipIds: readonly string[],
  index: number,
  newTrack?: TimelineTrack | null,
): StoryResult {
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
    change: () => {
      const store = useItemsStore.getState()
      if (newTrack) {
        store.setTracks([...store.tracks, newTrack])
      }
      store._addItems([...items])
    },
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
