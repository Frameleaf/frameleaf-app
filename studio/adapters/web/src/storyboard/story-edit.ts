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
import { applyTransitionRepairs, execute } from '@/features/timeline/stores/actions/shared'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import {
  getAdjacentTrackOrder,
  getNextClassicTrackName,
  getTrackKind,
} from '@/features/timeline/utils/classic-tracks'
import { resolveEffectiveTrackStates } from '@/features/timeline/utils/group-utils'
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
  const lockedTracks = new Set(
    resolveEffectiveTrackStates(now.tracks).filter((track) => track.locked).map((track) => track.id),
  )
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
        if (from === item.from) {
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
    const clip = host && nowById.get(host.id)
    if (!clip || !filmFrom.has(clip.id)) {
      continue
    }
    const start = Math.min(...old.map((item) => item.from))
    const end = Math.max(...old.map(endOf))
    let delta = deltaOf(clip)
    if (clip.id === edited && end <= endOf(host)) {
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
  const clash = (item: TimelineItem, others: readonly TimelineItem[]) => {
    const from = target.get(item.id)!
    return others.some((other) => {
      const at = target.get(other.id)!
      if (other.id === item.id || overlap(from, from + item.durationInFrames, at, at + other.durationInFrames) <= 0) {
        return false
      }
      // Two that already lay on each other keep doing so.
      return !(from - at === origin(item).from - origin(other).from && item.trackId === other.trackId &&
        overlap(origin(item).from, endOf(origin(item)), origin(other).from, endOf(origin(other))) > 0)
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
