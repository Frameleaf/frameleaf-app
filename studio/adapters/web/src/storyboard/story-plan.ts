/** Where everything goes when the clips of the film take a new order or one of them changes (FL-2495). */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import { belongingsOf, endOf, filmClipsOf, hostOf, overlap, push, type Timeline } from './story-film'
import { planLanes } from './story-lanes'
import { planTransitions } from './story-transitions'

/**
 * Why an edit was not made. `missing`: there is no such clip. `locked`: it, or something that would
 * have to move with it, is on a locked track. `before-start`: linked sound would start before the project does.
 * `speed`: not a speed this clip can take. `unsynchronized`: something linked to it plays at another
 * speed, so changing both would put them out of step. `outside`: the moment asked for is not inside the
 * clip and its sound. `frame`: the picture there could not be read or held.
 */
export type StoryRefusal = 'missing' | 'locked' | 'before-start' | 'speed' | 'unsynchronized' | 'outside' | 'frame'

export type StoryPlan = {
  moves: Array<{ id: string; from: number; trackId?: string }>
  tracks: TimelineTrack[] | null
  transitions: Transition[]
  /** Titles, overlays and voice that no longer lie over the clip they belonged to. */
  left: string[]
  removed: string[]
  shortened: string[]
  /** Transitions that now join another pair. */
  elsewhere: string[]
}
/** Linked sound and captions that would start before the project does, and by how many frames. */
export type StoryEarly = { early: Map<string, number> }

type Span = { start: number; end: number }
const spanOf = (items: readonly TimelineItem[]): Span => ({
  start: Math.min(...items.map((item) => item.from)),
  end: Math.max(...items.map(endOf)),
})

/**
 * `before` is the timeline the person was looking at: what lies over what is read from it. `now` is
 * the timeline to change, which differs when a clip was just trimmed, stretched, added or removed.
 * `gaps: 'close'` puts the clips end to end; `'keep'` leaves empty space where it already was, on both
 * sides of a deleted clip too.
 * `stretched` names a clip whose speed changed, so that what lies over it keeps its place in it.
 * `starts` says where a longer clip and its sound start when that is before 0, which the editor
 * cannot store.
 */
export function planStory({
  before,
  now,
  trackId,
  order,
  gaps,
  stretched,
  starts = new Map(),
  fps,
}: {
  before: Timeline
  now: Timeline
  trackId: string
  order: readonly string[]
  gaps: 'close' | 'keep'
  stretched?: string
  starts?: ReadonlyMap<string, number>
  fps: number
}): StoryPlan | StoryEarly | StoryRefusal {
  const nowById = new Map(now.items.map((item) => [item.id, item]))
  const beforeById = new Map(before.items.map((item) => [item.id, item]))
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
  const stays = new Set(order)
  /** The empty space since the clip before that is still there. */
  const spaceBefore = (at: number) => {
    let space = 0
    for (let i = at; i > 0; i--) {
      space += Math.max(0, oldFilm[i]!.from - endOf(oldFilm[i - 1]!))
      if (stays.has(oldFilm[i - 1]!.id)) {
        break
      }
    }
    return space
  }
  let cursor = oldFilm[0]?.from ?? film[0]?.from ?? 0
  for (const [index, clip] of film.entries()) {
    const at = oldIndex.get(clip.id)
    if (at !== undefined && at > 0) {
      const previous = oldFilm[at - 1]!
      const space = oldFilm[at]!.from - endOf(previous)
      if (gaps === 'keep') {
        cursor += spaceBefore(at)
      }
      // Older projects overlap two clips under a transition; that pair keeps its overlap.
      if (space < 0 && previous.id === film[index - 1]?.id) {
        // Never over a third clip, however short the one between them became.
        const third = film[index - 2]
        cursor = Math.max(
          cursor + space,
          cursor + 1 - Math.min(clip.durationInFrames, film[index - 1]!.durationInFrames),
          third ? filmFrom.get(third.id)! + third.durationInFrames : 0,
        )
      }
    }
    filmFrom.set(clip.id, cursor)
    cursor += clip.durationInFrames
  }
  const filmEnd = cursor
  const oldFilmEnd = Math.max(0, ...oldFilm.map(endOf))

  // 2. What is part of a clip moves by exactly as much as the clip.
  const added = now.items.filter((item) => !beforeById.has(item.id))
  const { owners, units } = belongingsOf({ ...before, items: [...before.items, ...added] }, trackId)
  const startOf = (item: TimelineItem) => starts.get(item.id) ?? item.from
  const target = new Map(now.items.map((item) => [item.id, item.from]))
  const bound = new Set<string>()
  const early = new Map<string, number>()
  for (const item of now.items) {
    const clip = nowById.get(owners.get(item.id) ?? '')
    const from = clip ? startOf(item) + filmFrom.get(clip.id)! - startOf(clip) : item.from
    const was = beforeById.get(item.id)
    if (was?.from === from && was.durationInFrames === item.durationInFrames) {
      target.set(item.id, from)
      continue
    }
    if (lockedTracks.has(item.trackId)) {
      return 'locked'
    }
    if (from < 0) {
      early.set(item.id, -from)
    }
    target.set(item.id, from)
    bound.add(item.id)
  }
  if (early.size > 0) {
    return { early }
  }

  // 3. What only lies over a clip goes with it, in its own order.
  const left: string[] = []
  const guests = new Map<string, TimelineItem[][]>()
  const loose = new Set<string>()
  const newFilm = film.filter((clip) => !beforeById.has(clip.id))
  for (const all of units) {
    // What was removed together with its clip is not left over.
    const unit = all.filter((item) => nowById.has(item.id))
    if (newFilm[0] && unit.length > 0 && unit.every((item) => !beforeById.has(item.id))) {
      // Copied along with a clip, it lands where it lay from that clip.
      if (unit.some((item) => lockedTracks.has(item.trackId))) {
        return 'locked'
      }
      const host = hostOf(unit, newFilm) ?? newFilm[0]
      for (const item of unit) {
        target.set(item.id, item.from + filmFrom.get(host.id)! - host.from)
        loose.add(item.id)
      }
      continue
    }
    const host = unit.length > 0 && unit.every((item) => beforeById.has(item.id)) ? hostOf(unit, oldFilm) : null
    if (!host) {
      continue
    }
    if (!filmFrom.has(host.id)) {
      // Its clip is gone. It stays in the project where it is, and the person hears about it.
      left.push(...unit.map((item) => item.id))
    } else if (!unit.some((item) => lockedTracks.has(item.trackId) || tracksById.get(item.trackId)?.syncLock === false)) {
      push(guests, host.id, unit)
    }
  }
  for (const [hostId, hosted] of guests) {
    const clip = nowById.get(hostId)!
    const start = filmFrom.get(hostId)!
    const deltas = guestDeltas({
      units: hosted,
      host: beforeById.get(hostId)!,
      clip: { ...clip, from: startOf(clip) },
      start,
      scale: hostId === stretched ? clip.durationInFrames / beforeById.get(hostId)!.durationInFrames : 1,
      filmEnd,
      oldFilmEnd,
    })
    for (const [index, unit] of hosted.entries()) {
      const delta = deltas[index]!
      for (const item of unit) {
        const from = item.from + delta
        target.set(item.id, from)
        if (delta !== 0) {
          loose.add(item.id)
        }
        const old = beforeById.get(hostId)!
        if (
          overlap(from, from + item.durationInFrames, start, start + clip.durationInFrames) <= 0 &&
          overlap(item.from, endOf(item), old.from, endOf(old)) > 0
        ) {
          left.push(item.id)
        }
      }
    }
  }

  // 4. Tracks, then transitions.
  const { tracks, lane } = planLanes({
    before,
    now,
    trackId,
    target,
    rank: (item) => (loose.has(item.id) ? 2 : bound.has(item.id) ? 1 : 0),
  })
  const moves = now.items.flatMap((item) => {
    const from = target.get(item.id)!
    const to = lane.get(item.id)
    return from === item.from && !to ? [] : [{ id: item.id, from, ...(to && { trackId: to }) }]
  })
  const moved = new Map(moves.map((move) => [move.id, move]))
  const landed = now.items.map((item) => ({ ...item, ...moved.get(item.id) }) as TimelineItem)
  return {
    moves,
    tracks: tracks === now.tracks ? null : tracks,
    left,
    ...planTransitions({ before, landed, transitions: now.transitions, order, fps }),
  }
}

/** How far each title, overlay or voice over one clip moves. */
function guestDeltas({
  units,
  host,
  clip,
  start,
  scale,
  filmEnd,
  oldFilmEnd,
}: {
  units: ReadonlyArray<readonly TimelineItem[]>
  /** The clip before the edit, after it, and where it starts then. */
  host: TimelineItem
  clip: TimelineItem
  start: number
  scale: number
  filmEnd: number
  oldFilmEnd: number
}): number[] {
  const old = units.map(spanOf)
  const next = old.map((span) => {
    const from = start + Math.round((span.start - clip.from) * scale)
    return { start: from, end: from + span.end - span.start }
  })
  const kinds = units.map((unit) => ({
    sound: unit.some((item) => item.type === 'audio'),
    picture: unit.some((item) => item.type !== 'audio'),
  }))
  const inOrder = old.map((_, index) => index).sort((a, b) => old[a]!.start - old[b]!.start)
  /** Two that came one after the other, and may not run into each other now. */
  const follows = (earlier: number, later: number) =>
    old[earlier]!.end <= old[later]!.start &&
    ((kinds[earlier]!.sound && kinds[later]!.sound) || (kinds[earlier]!.picture && kinds[later]!.picture))
  const move = (index: number, by: number) => {
    next[index] = { start: next[index]!.start + by, end: next[index]!.end + by }
  }
  if (scale < 1) {
    // Less room between them, but they are as long as they were: one waits for the one before it.
    for (const [place, later] of inOrder.entries()) {
      for (const earlier of inOrder.slice(0, place)) {
        if (follows(earlier, later)) {
          move(later, Math.max(0, next[earlier]!.end - next[later]!.start))
        }
      }
    }
  }
  if (clip.durationInFrames >= host.durationInFrames) {
    // Nothing hangs out past the end of the film that did not; only what is in its way makes room.
    for (const [place, earlier] of [...inOrder.entries()].reverse()) {
      if (old[earlier]!.end <= oldFilmEnd) {
        move(earlier, Math.min(0, filmEnd - next[earlier]!.end))
      }
      for (const later of inOrder.slice(place + 1)) {
        if (follows(earlier, later)) {
          move(earlier, Math.min(0, next[later]!.start - next[earlier]!.end))
        }
      }
    }
  }

  const all = (spans: readonly Span[]): Span => ({
    start: Math.min(...spans.map((span) => span.start)),
    end: Math.max(...spans.map((span) => span.end)),
  })
  const [was, will] = [all(old), all(next)]
  let shift = 0
  if (clip.durationInFrames < host.durationInFrames) {
    // Over a shorter clip they hang out at either side no further than they did, all moving by the
    // same amount so that they never end up on each other.
    const earliest = start - Math.max(0, host.from - was.start)
    const latest = start + clip.durationInFrames + Math.max(0, was.end - endOf(host))
    shift = Math.max(Math.min(0, latest - will.end), earliest - will.start)
  }
  shift = Math.max(shift, -will.start)
  return next.map((span, index) => span.start + shift - old[index]!.start)
}
