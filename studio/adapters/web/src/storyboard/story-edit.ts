/**
 * Storyboard edits (FL-2495). The storyboard shows the film track of the open timeline as one row
 * of clips. Its edits work on that same timeline: there is no second format, so Advanced opens
 * exactly what the storyboard left.
 *
 * `moveItems` only sets positions and the ripple actions cut whatever lies on other tracks (they
 * would shorten the music and delete titles), so neither can move a clip in the story. The rule:
 *
 * - the film track's clips keep their order and close up; everything linked to a clip (its sound,
 *   its captions) moves by exactly as much as the clip does;
 * - a title, overlay or voice lying over one clip goes along with that clip, on any unlocked track
 *   that keeps sync; music and anything else lying over several clips stays where it is;
 * - what would land on something else on its track goes to another track instead of moving in time;
 * - a transition goes with the clip it leads into; one in front of a clip that is now first moves to
 *   a cut without a transition;
 * - nothing on a locked track moves. If a clip is linked to something on one, the edit is refused.
 */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { useEditorStore } from '@/shared/state/editor'
import { removeItems } from '@/features/timeline/stores/actions/item-actions'
import { trimItemEnd, trimItemStart } from '@/features/timeline/stores/actions/edit/trim-actions'
import { applyTransitionRepairs, execute } from '@/features/timeline/stores/actions/shared'
import { captureSnapshot, restoreSnapshot } from '@/features/timeline/stores/commands/snapshot'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import {
  getAdjacentTrackOrder,
  getNextClassicTrackName,
  getTrackKind,
} from '@/features/timeline/utils/classic-tracks'
import { getSynchronizedLinkedItems } from '@/features/timeline/utils/linked-items'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import { sourceToTimelineFrames } from '@/features/timeline/utils/source-calculations'
import { clampTrimAmount } from '@/features/timeline/utils/trim-utils'
import { isTransitionPair } from '@/features/timeline/utils/transition-utils'

/** The share of a title or overlay that has to lie over one clip for it to belong to that clip. */
const OVERLAY_SHARE = 0.5
/** The same for sound, which is stricter so that music across a cut stays. */
const SOUND_SHARE = 0.75

const PICTURES = new Set<TimelineItem['type']>(['video', 'image', 'composition', 'lottie'])

export type StoryRefusal = 'missing' | 'locked' | 'before-start'
export type StoryResult = { status: 'done' } | { status: 'unchanged' } | { status: 'refused'; reason: StoryRefusal }

type Timeline = { items: TimelineItem[]; tracks: TimelineTrack[]; transitions: Transition[] }

const endOf = (item: Pick<TimelineItem, 'from' | 'durationInFrames'>) => item.from + item.durationInFrames
const byStart = (a: TimelineItem, b: TimelineItem) => a.from - b.from || a.id.localeCompare(b.id)
const overlap = (aFrom: number, aEnd: number, bFrom: number, bEnd: number) => Math.min(aEnd, bEnd) - Math.max(aFrom, bFrom)

/** The track the storyboard shows: the lowest video track with a picture on it, else the lowest one. */
export const filmTrackOf = ({ items, tracks }: Pick<Timeline, 'items' | 'tracks'>): TimelineTrack | null => {
  const videos = tracks
    .filter((track) => !track.isGroup && !track.parentTrackId && getTrackKind(track) !== 'audio')
    .sort((a, b) => b.order - a.order)
  const withPictures = new Set(items.filter((item) => PICTURES.has(item.type)).map((item) => item.trackId))
  return videos.find((track) => withPictures.has(track.id)) ?? videos[0] ?? null
}

/** The film track's clips, first to last. */
export const filmClipsOf = (items: readonly TimelineItem[], trackId: string): TimelineItem[] =>
  items.filter((item) => item.trackId === trackId).sort(byStart)

const captionedClipId = (item: TimelineItem): string | undefined => {
  if (item.type === 'text') {
    return item.captionSource?.clipId
  }
  if (item.type === 'subtitle') {
    return 'clipId' in item.source ? item.source.clipId : undefined
  }
  return undefined
}

/** Items that move as one: a clip, what is linked to it, and the captions made from any of them. */
const groupKeys = (items: readonly TimelineItem[]): Map<string, string> => {
  const legacyKey = (item: TimelineItem) =>
    !item.linkedGroupId && item.originId && item.mediaId && (item.type === 'video' || item.type === 'audio')
      ? `${item.originId}|${item.mediaId}|${item.from}|${item.durationInFrames}`
      : null
  // Projects from before linked groups: a video and a sound of one origin at one place.
  const legacyTypes = new Map<string, Set<string>>()
  for (const item of items) {
    const key = legacyKey(item)
    if (key) {
      legacyTypes.set(key, (legacyTypes.get(key) ?? new Set()).add(item.type))
    }
  }
  const own = (item: TimelineItem) => {
    const key = legacyKey(item)
    return item.linkedGroupId ?? (key && legacyTypes.get(key)!.size > 1 ? key : item.id)
  }
  const byId = new Map(items.map((item) => [item.id, item]))
  return new Map(
    items.map((item) => {
      const clip = byId.get(captionedClipId(item) ?? '')
      return [item.id, own(clip ?? item)]
    }),
  )
}

/** The film clip a loose title, overlay or sound belongs to, or null when it lies over several. */
const hostOf = (item: TimelineItem, film: readonly TimelineItem[]): TimelineItem | null => {
  let host: TimelineItem | null = null
  let most = 0
  for (const clip of film) {
    const shared = overlap(item.from, endOf(item), clip.from, endOf(clip))
    if (shared > most) {
      most = shared
      host = clip
    }
  }
  if (!host || most < item.durationInFrames * (item.type === 'audio' ? SOUND_SHARE : OVERLAY_SHARE)) {
    return null
  }
  const coversAnother = film.some(
    (clip) => clip !== host && item.from <= clip.from && endOf(item) >= endOf(clip),
  )
  return coversAnother ? null : host
}

const push = (map: Map<string, TimelineItem[]>, key: string, item: TimelineItem) => {
  const list = map.get(key)
  if (list) {
    list.push(item)
  } else {
    map.set(key, [item])
  }
}

const trackSettings = (track: TimelineTrack) => {
  const { id: _id, name: _name, order: _order, height: _height, items: _items, color: _color, ...settings } = track
  return JSON.stringify(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)))
}

export type StoryPlan = {
  moves: Array<{ id: string; from: number; trackId?: string }>
  tracks: TimelineTrack[] | null
  transitions: Transition[] | null
}

/**
 * Where everything goes when the film track's clips take the given order.
 *
 * `before` is the timeline the person was looking at: what lies over what is read from it. `now` is
 * the timeline to change, which differs when a clip was just trimmed, added or removed; `edited`
 * names such a clip, whose own new position is the one that counts.
 * `gaps: 'close'` puts the clips end to end; `'keep'` leaves empty space where it already was.
 */
export function planStory({
  before,
  now,
  trackId,
  order,
  gaps,
  edited,
}: {
  before: Timeline
  now: Timeline
  trackId: string
  order: readonly string[]
  gaps: 'close' | 'keep'
  edited?: string
}): StoryPlan | StoryRefusal {
  const nowById = new Map(now.items.map((item) => [item.id, item]))
  const oldFilm = filmClipsOf(before.items, trackId)
  const film = order.flatMap((id) => nowById.get(id) ?? [])
  if (film.length !== order.length || film.some((clip) => clip.trackId !== trackId)) {
    return 'missing'
  }
  const tracksById = new Map(now.tracks.map((track) => [track.id, track]))
  const lockedTracks = getEffectivelyLockedTrackIds(now.tracks)
  if (lockedTracks.has(trackId)) {
    return 'locked'
  }

  // 1. The film track, from where it started.
  const oldIndex = new Map(oldFilm.map((clip, index) => [clip.id, index]))
  const filmFrom = new Map<string, number>()
  let cursor = oldFilm[0]?.from ?? film[0]?.from ?? 0
  for (const [index, clip] of film.entries()) {
    const at = oldIndex.get(clip.id)
    if (index > 0 && at !== undefined && at > 0) {
      const previous = oldFilm[at - 1]!
      const space = oldFilm[at]!.from - endOf(previous)
      // Older projects overlap two clips under a transition; that pair keeps its overlap.
      const together = previous.id === film[index - 1]!.id
      if ((space > 0 && gaps === 'keep') || (space < 0 && together)) {
        cursor += space
      }
    }
    filmFrom.set(clip.id, cursor)
    cursor += clip.durationInFrames
  }
  const filmEnd = cursor
  const oldFilmEnd = Math.max(0, ...oldFilm.map(endOf))

  // 2. What moves with each clip.
  const beforeById = new Map(before.items.map((item) => [item.id, item]))
  const origin = (item: TimelineItem) =>
    edited !== undefined && keys.get(item.id) === keys.get(edited) ? item : (beforeById.get(item.id) ?? item)
  const keys = groupKeys(now.items)
  const groups = new Map<string, TimelineItem[]>()
  for (const item of now.items) {
    push(groups, keys.get(item.id)!, item)
  }
  const deltaOf = (clip: TimelineItem) => filmFrom.get(clip.id)! - origin(clip).from
  const target = new Map(now.items.map((item) => [item.id, origin(item).from]))
  const bound = new Set<string>()
  const loose = new Set<string>()
  for (const group of groups.values()) {
    const clips = group.filter((item) => filmFrom.has(item.id))
    if (clips.length > 0) {
      for (const item of group) {
        const own = clips.find((clip) => clip.id === item.id)
        const clip =
          own ??
          clips.reduce((best, candidate) =>
            overlap(item.from, endOf(item), candidate.from, endOf(candidate)) >
            overlap(item.from, endOf(item), best.from, endOf(best))
              ? candidate
              : best,
          )
        const from = origin(item).from + deltaOf(clip)
        const was = beforeById.get(item.id)
        if (from === item.from && was?.from === from && was.durationInFrames === item.durationInFrames) {
          target.set(item.id, from)
          continue
        }
        if (lockedTracks.has(item.trackId)) {
          return 'locked'
        }
        if (from < 0) {
          return 'before-start'
        }
        target.set(item.id, from)
        bound.add(item.id)
      }
      continue
    }

    if (group.some((item) => lockedTracks.has(item.trackId) || tracksById.get(item.trackId)?.syncLock === false)) {
      continue
    }
    const old = group.map((item) => beforeById.get(item.id)).filter((item) => item !== undefined)
    const lead = old.find((item) => item.type !== 'audio') ?? old[0]
    const host = lead && hostOf(lead, oldFilm)
    if (!host) {
      continue
    }
    // What lay over a deleted clip stays where it is.
    const clip = filmFrom.has(host.id) ? nowById.get(host.id) : undefined
    const start = Math.min(...old.map((item) => item.from))
    const end = Math.max(...old.map(endOf))
    let delta = clip ? deltaOf(clip) : 0
    if (clip && clip.id === edited && end <= endOf(host)) {
      // The clip got shorter: stay over it for as long as there is room.
      delta = Math.max(Math.min(delta, filmFrom.get(clip.id)! + clip.durationInFrames - end), filmFrom.get(clip.id)! - start)
    }
    if (end <= oldFilmEnd && end + delta > filmEnd) {
      delta = filmEnd - end
    }
    delta = Math.max(delta, -start)
    for (const item of group) {
      target.set(item.id, origin(item).from + delta)
      if (target.get(item.id) !== item.from) {
        loose.add(item.id)
      }
    }
  }

  // 3. Nothing lands on something else: it takes another track rather than another time.
  const lanes = new Map<string, TimelineItem[]>()
  for (const item of now.items) {
    push(lanes, item.trackId, item)
  }
  let tracks = now.tracks
  const lane = new Map<string, string>()
  /** Whether two lay over each other on one track before the edit, in this order, by at least as much. */
  const alreadyLay = (item: TimelineItem, other: TimelineItem, shared: number) => {
    const a = beforeById.get(item.id)
    const b = beforeById.get(other.id)
    return (
      a !== undefined &&
      b !== undefined &&
      a.trackId === b.trackId &&
      item.trackId === other.trackId &&
      Math.sign(a.from - b.from) === Math.sign(target.get(item.id)! - target.get(other.id)!) &&
      overlap(a.from, endOf(a), b.from, endOf(b)) >= shared
    )
  }
  const clash = (item: TimelineItem, others: readonly TimelineItem[]) => {
    const from = target.get(item.id)!
    return others.some((other) => {
      const at = target.get(other.id)!
      const shared = overlap(from, from + item.durationInFrames, at, at + other.durationInFrames)
      return other.id !== item.id && shared > 0 && !alreadyLay(item, other, shared)
    })
  }
  const isClear = (items: readonly TimelineItem[]) => {
    let end = 0
    return [...items]
      .sort((a, b) => target.get(a.id)! - target.get(b.id)!)
      .every((item) => {
        const free = target.get(item.id)! >= end
        end = Math.max(end, target.get(item.id)! + item.durationInFrames)
        return free
      })
  }
  for (const [id, items] of [...lanes]) {
    if (id === trackId || !items.some((item) => bound.has(item.id) || loose.has(item.id)) || isClear(items)) {
      continue
    }
    const rank = (item: TimelineItem) => (loose.has(item.id) ? 2 : bound.has(item.id) ? 1 : 0)
    const placed: TimelineItem[] = []
    for (const item of [...items].sort((a, b) => rank(a) - rank(b) || target.get(a.id)! - target.get(b.id)!)) {
      if (rank(item) === 0 || !clash(item, placed)) {
        placed.push(item)
        continue
      }
      const source = tracks.find((track) => track.id === id)!
      const sound = getTrackKind(source) === 'audio'
      const settings = trackSettings(source)
      let to = tracks
        .filter(
          (track) =>
            track.id !== id &&
            track.id !== trackId &&
            getTrackKind(track) === getTrackKind(source) &&
            // A picture may only move up, or it would go behind what it lay in front of.
            (sound || track.order < source.order) &&
            trackSettings(track) === settings &&
            !clash(item, lanes.get(track.id) ?? []),
        )
        .sort((a, b) => Math.abs(a.order - source.order) - Math.abs(b.order - source.order))[0]
      if (!to) {
        to = {
          ...source,
          id: `track-${crypto.randomUUID()}`,
          name: getNextClassicTrackName(tracks, sound ? 'audio' : 'video'),
          order: getAdjacentTrackOrder(tracks, source, sound ? 'below' : 'above'),
          items: [],
        }
        tracks = [...tracks, to].sort((a, b) => a.order - b.order)
      }
      lane.set(item.id, to.id)
      push(lanes, to.id, item)
      lanes.set(id, lanes.get(id)!.filter((other) => other.id !== item.id))
    }
  }

  const moves = now.items.flatMap((item) => {
    const from = target.get(item.id)!
    const to = lane.get(item.id)
    return from === item.from && !to ? [] : [{ id: item.id, from, ...(to && { trackId: to }) }]
  })

  // 4. Transitions follow the clip they lead into.
  const moved = new Map(moves.map((move) => [move.id, move]))
  const landed = now.items.map((item) => ({ ...item, ...moved.get(item.id) }) as TimelineItem)
  const landedById = new Map(landed.map((item) => [item.id, item]))
  const previous = new Map(order.map((id, index) => [id, order[index - 1]]))
  const leadsInto = (transition: Transition, right: string): Transition | null => {
    const left = previous.get(right)
    const pair = left && isTransitionPair(landedById.get(left)!, landedById.get(right)!)
    return pair ? { ...transition, leftClipId: left, rightClipId: right } : null
  }
  const wanted = now.transitions.map((transition) => {
    const { leftClipId: left, rightClipId: right } = transition
    if (filmFrom.has(right)) {
      return previous.get(right) === left ? transition : (leadsInto(transition, right) ?? null)
    }
    const clip = landedById.get(right)
    const old = landedById.get(left)
    if (!clip || !old || filmFrom.has(left) || (old.trackId === clip.trackId && Math.abs(endOf(old) - clip.from) <= 1)) {
      return transition
    }
    const next = landed.find(
      (item) => item.trackId === clip.trackId && Math.abs(endOf(item) - clip.from) <= 1 && isTransitionPair(item, clip),
    )
    return next && next.id !== clip.id ? { ...transition, leftClipId: next.id } : transition
  })
  const taken = new Set(wanted.flatMap((transition) => transition?.rightClipId ?? []))
  const transitions = wanted.flatMap((transition, index) => {
    if (transition) {
      return [transition]
    }
    const original = now.transitions[index]!
    for (const right of [original.leftClipId, order[order.indexOf(original.rightClipId) + 1], ...order]) {
      const placed = right && !taken.has(right) && leadsInto(original, right)
      if (placed) {
        taken.add(placed.rightClipId)
        return [placed]
      }
    }
    // Left on its old pair, the repair below removes it and tells the person.
    return [original]
  })

  return {
    moves,
    tracks: tracks === now.tracks ? null : tracks,
    transitions: transitions.some((transition, index) => transition !== now.transitions[index]) ? transitions : null,
  }
}

const timelineNow = (): Timeline => {
  const { items, tracks } = useItemsStore.getState()
  return { items, tracks, transitions: useTransitionsStore.getState().transitions }
}

/** Several of the editor's own actions as one undo step; a refused edit leaves nothing behind. */
const oneStep = (type: string, payload: Record<string, unknown>, action: () => StoryResult): StoryResult => {
  const history = useTimelineCommandStore
  const { undoStack, redoStack, canUndo, canRedo } = history.getState()
  const before = captureSnapshot()
  const result = action()
  history.setState({ undoStack, redoStack, canUndo, canRedo })
  if (result.status === 'done') {
    history.getState().addUndoEntry({ type, payload }, before)
  } else {
    restoreSnapshot(before)
  }
  return result
}

/** What a trim or a change of speed changes on a clip. */
const SHAPE = ['from', 'durationInFrames', 'sourceStart', 'sourceEnd', 'speed']

/** Change one clip of the film, then put everything after it where it belongs. */
const changeFilm = (
  type: string,
  clipId: string,
  change: (clip: TimelineItem) => void,
  orderAfter: (order: string[]) => string[] = (order) => order,
  edited: string | undefined = clipId,
): StoryResult => {
  const before = timelineNow()
  const clip = before.items.find((item) => item.id === clipId)
  if (!clip) {
    return { status: 'refused', reason: 'missing' }
  }
  const locked = getEffectivelyLockedTrackIds(before.tracks)
  const keys = groupKeys(before.items)
  if (before.items.some((item) => keys.get(item.id) === keys.get(clipId) && locked.has(item.trackId))) {
    return { status: 'refused', reason: 'locked' }
  }
  const order = orderAfter(filmClipsOf(before.items, clip.trackId).map((item) => item.id))
  return oneStep(type, { id: clipId }, () => {
    withLinkedSelection(() => change(clip))
    const now = timelineNow()
    // The editor's own actions may refuse, or have nothing to do, without saying so.
    const after = now.items.find((item) => item.id === clipId)
    if (after && SHAPE.every((key) => after[key as keyof TimelineItem] === clip[key as keyof TimelineItem])) {
      return { status: 'unchanged' }
    }
    const plan = planStory({ before, now, trackId: clip.trackId, order, gaps: 'keep', edited })
    if (typeof plan === 'string') {
      return { status: 'refused', reason: plan }
    }
    applyPlan(plan, order)
    return { status: 'done' }
  })
}

/** The storyboard always edits a clip with its sound, whatever Advanced's linked selection says. */
const withLinkedSelection = (change: () => void) => {
  const { linkedSelectionEnabled } = useEditorStore.getState()
  if (linkedSelectionEnabled) {
    change()
    return
  }
  useEditorStore.setState({ linkedSelectionEnabled: true })
  try {
    change()
  } finally {
    useEditorStore.setState({ linkedSelectionEnabled })
  }
}

/** How far one edge of a clip can go, in frames of the timeline; positive makes the clip longer. */
export function clampStoryTrim(clipId: string, edge: 'start' | 'end', longer: number): number {
  const { items } = useItemsStore.getState()
  const { fps } = useTimelineSettingsStore.getState()
  const sign = edge === 'start' ? -1 : 1
  let amount = Math.round(longer) * sign
  for (const item of getSynchronizedLinkedItems(items, clipId)) {
    amount = clampTrimAmount(item, edge, amount, fps).clampedAmount
  }
  return amount === 0 ? 0 : amount * sign
}

/** Make a clip longer or shorter at one edge. What follows moves up or makes room. */
export function trimStoryClip(clipId: string, edge: 'start' | 'end', longer: number): StoryResult {
  const by = clampStoryTrim(clipId, edge, longer)
  if (by === 0) {
    return { status: 'unchanged' }
  }
  const amount = edge === 'start' ? -by : by
  return changeFilm('STORY_TRIM', clipId, () => {
    if (by < 0) {
      // Shorter: the editor's own trim, which also cuts the clip's captions to fit.
      const trim = edge === 'start' ? trimItemStart : trimItemEnd
      trim(clipId, amount, { forceLinked: true, deferTransitionRepairs: true })
      return
    }
    // Longer: its neighbour is in the way of the editor's trim, and moves right after this.
    const store = useItemsStore.getState()
    for (const item of getSynchronizedLinkedItems(store.items, clipId)) {
      const trim = edge === 'start' ? store._trimItemStart : store._trimItemEnd
      trim(item.id, amount, { skipAdjacentClamp: true })
    }
  })
}

/** Play a clip faster or slower; it gets shorter or longer with everything in it. */
export function setStorySpeed(clipId: string, speed: number): StoryResult {
  const clip = useItemsStore.getState().itemById[clipId]
  if (!clip || (clip.type !== 'video' && clip.type !== 'audio')) {
    return { status: 'refused', reason: 'missing' }
  }
  const current = clip.speed || 1
  if (Math.abs(current - speed) < 0.001) {
    return { status: 'unchanged' }
  }
  const { fps } = useTimelineSettingsStore.getState()
  const length =
    clip.sourceStart !== undefined && clip.sourceEnd !== undefined
      ? sourceToTimelineFrames(clip.sourceEnd - clip.sourceStart, speed, clip.sourceFps ?? fps, fps)
      : Math.round((clip.durationInFrames * current) / speed)
  // Not the editor's own action: it also moves what follows, on any track, and does nothing at all when
  // any of that is locked. The plan moves what has to move and says so when it may not.
  return changeFilm('STORY_SPEED', clipId, () => {
    const store = useItemsStore.getState()
    for (const item of getSynchronizedLinkedItems(store.items, clipId)) {
      store._rateStretchItem(item.id, item.from, Math.max(1, length), speed)
      const stretched = useItemsStore.getState().itemById[item.id]!.durationInFrames
      useKeyframesStore.getState()._scaleKeyframesForItem(item.id, item.durationInFrames, stretched)
    }
  })
}

/** Take clips out of the film with their sound and captions, and close up. */
export function removeStoryClips(clipIds: readonly string[]): StoryResult {
  const { items, tracks } = useItemsStore.getState()
  const gone = new Set(clipIds)
  const clips = items.filter((item) => gone.has(item.id))
  const first = clips[0]
  if (!first) {
    return { status: 'refused', reason: 'missing' }
  }
  const locked = getEffectivelyLockedTrackIds(tracks)
  const keys = groupKeys(items)
  const groups = new Set(clips.map((clip) => keys.get(clip.id)))
  if (items.some((item) => groups.has(keys.get(item.id)) && locked.has(item.trackId))) {
    return { status: 'refused', reason: 'locked' }
  }
  return changeFilm(
    'STORY_DELETE',
    first.id,
    () => removeItems([...clipIds]),
    (order) => order.filter((id) => !gone.has(id)),
    undefined,
  )
}

/**
 * Put new clips into the film at `index`. `items` are what the editor builds for a library item (a
 * clip and its linked sound, on their tracks); `clipIds` names the ones that go on the film track.
 */
export function insertStoryClips(items: readonly TimelineItem[], clipIds: readonly string[], index: number): StoryResult {
  const before = timelineNow()
  const clips = clipIds.flatMap((id) => items.find((item) => item.id === id) ?? [])
  const trackId = clips[0]?.trackId
  if (!trackId || clips.length !== clipIds.length) {
    return { status: 'refused', reason: 'missing' }
  }
  const film = filmClipsOf(before.items, trackId)
  const order = film.map((item) => item.id)
  order.splice(Math.max(0, Math.min(index, order.length)), 0, ...clipIds)
  return oneStep('STORY_ADD', { ids: [...clipIds] }, () => {
    for (const item of items) {
      useItemsStore.getState()._addItem(item)
    }
    const plan = planStory({ before, now: timelineNow(), trackId, order, gaps: 'keep' })
    if (typeof plan === 'string') {
      return { status: 'refused', reason: plan }
    }
    applyPlan(plan, order)
    return { status: 'done' }
  })
}

const applyPlan = (plan: StoryPlan, order: readonly string[]) => {
  const store = useItemsStore.getState()
  if (plan.tracks) {
    store.setTracks(plan.tracks)
  }
  if (plan.moves.length > 0) {
    store._moveItems(plan.moves)
  }
  if (plan.transitions) {
    useTransitionsStore.getState().setTransitions(plan.transitions)
  }
  applyTransitionRepairs([...new Set([...order, ...plan.moves.map((move) => move.id)])])
  useTimelineSettingsStore.getState().markDirty()
}

/** Put a clip at `index` of the film. One undo step; nothing is written when it is refused. */
export function reorderStoryClip(clipId: string, index: number): StoryResult {
  const now = timelineNow()
  const clip = now.items.find((item) => item.id === clipId)
  const film = clip && filmClipsOf(now.items, clip.trackId)
  if (!clip || !film || !Number.isInteger(index)) {
    return { status: 'refused', reason: 'missing' }
  }
  const order = film.map((item) => item.id).filter((id) => id !== clipId)
  order.splice(Math.max(0, Math.min(index, order.length)), 0, clipId)
  // Putting a clip back where it was changes nothing, so it does not close gaps either.
  if (order.every((id, at) => id === film[at]!.id)) {
    return { status: 'unchanged' }
  }
  const plan = planStory({ before: now, now, trackId: clip.trackId, order, gaps: 'close' })
  if (typeof plan === 'string') {
    return { status: 'refused', reason: plan }
  }
  execute('STORY_REORDER', () => applyPlan(plan, order), { id: clipId, index })
  return { status: 'done' }
}
