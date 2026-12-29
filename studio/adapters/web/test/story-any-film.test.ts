import { expect, it } from 'vite-plus/test'
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores } from '@/features/timeline/stores/timeline-persistence'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import {
  insertStoryClips,
  removeStoryClips,
  reorderStoryClip,
  setStorySpeed,
  trimStoryClip,
  type StoryResult,
} from '../src/storyboard/story-edit'
import { base, join, load, overlapping, picture, sound, title, track } from './story-fixtures'

/**
 * Any film, any changes one after the other (FL-2495). The film is random; what is checked after each
 * change is written down here in its own words, from what a person would see, and shares no code with
 * the edits.
 */

const FPS = 30
type Loose = 'titles' | 'mid' | 'voice'
type State = { items: Map<string, TimelineItem>; tracks: TimelineTrack[]; transitions: Transition[]; keyframes: Map<string, Keyed[]> }

const endOf = (item: TimelineItem) => item.from + item.durationInFrames
const shared = (a: TimelineItem, b: TimelineItem) => Math.min(endOf(a), endOf(b)) - Math.max(a.from, b.from)
const isSound = (item: TimelineItem) => item.type === 'audio'
const state = (): State => ({
  items: new Map(useItemsStore.getState().items.map((item) => [item.id, item])),
  tracks: useItemsStore.getState().tracks,
  transitions: useTransitionsStore.getState().transitions,
  keyframes: keyframesOf(),
})
const filmOf = ({ items }: State) => [...items.values()].filter((item) => item.trackId === 'film').sort((a, b) => a.from - b.from)

type Media = { mediaId?: string; sourceStart?: number; sourceEnd?: number; sourceDuration?: number; sourceFps?: number; speed?: number }
/** What moment of its source an item shows at a frame of the timeline, in seconds. */
const moment = (item: TimelineItem, frame: number) => {
  const { sourceStart = 0, sourceFps = FPS, speed = 1 } = item as Media
  return sourceStart / sourceFps + ((frame - item.from) / FPS) * speed
}

const lengthOf = (item: TimelineItem | undefined) => item?.durationInFrames ?? 0
/** How long all of an item's source lasts at a speed, in frames of the timeline. */
const lasting = (item: TimelineItem, speed: number) => {
  const { sourceStart = 0, sourceEnd = 0, sourceFps = FPS } = item as Media
  return (((sourceEnd - sourceStart) / sourceFps) * FPS) / speed
}
const isLength = (length: number, item: TimelineItem, speed: number) => Math.abs(length - Math.max(1, lasting(item, speed))) <= 0.501
/** How much more of its source an item can show at one side, in frames of the timeline. */
const spare = (item: TimelineItem, edge: 'start' | 'end') => {
  const { sourceStart = 0, sourceEnd, sourceDuration, sourceFps = FPS, speed = 1 } = item as Media
  if (sourceEnd === undefined) {
    return Infinity
  }
  // The end is counted from the start, as a clip's length is a whole frame and its source is not.
  return edge === 'start' ? ((sourceStart / sourceFps) * FPS) / speed : (((sourceDuration! - sourceStart) / sourceFps) * FPS) / speed - item.durationInFrames
}
/** How much longer a clip can get at one side, with the sound that starts or ends with it there. */
const mostLonger = ({ items }: State, clip: TimelineItem, edge: 'start' | 'end') => {
  const at = (item: TimelineItem) => (edge === 'start' ? item.from : endOf(item))
  const along = [...items.values()].filter((item) => isSound(item) && partOf(item.id) === clip.id && at(item) === at(clip))
  return Math.min(...[clip, ...along].map((item) => spare(item, edge)))
}
type Keyed = { id: string; frame: number; value: number }
const keyframesOf = () =>
  new Map(useKeyframesStore.getState().keyframes.map((own) => [own.itemId, own.properties[0]!.keyframes as unknown as Keyed[]]))

const generator = (first: number) => {
  let seed = first
  return (below: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % below
  }
}

/** Which clip a sound, caption or subtitle was made with; the names say so. */
const partOf = (id: string) => /^(?:sound|line|words)-(.+?)(?:-\d+)?$/.exec(id)?.[1]

const TAKE = 'voiceover-2026-12-29_10-11-12.webm'

const randomFilm = (random: (below: number) => number) => {
  const items: TimelineItem[] = []
  const transitions: Transition[] = []
  const keyframes: object[] = []
  const lengths = 2 + random(5)
  const free = new Map<string, number>()
  /** Room on a track from here on; only now and then something starts out lying on something else. */
  const put = (item: TimelineItem) => {
    if (item.from < (free.get(item.trackId) ?? 0)) {
      return false
    }
    free.set(item.trackId, random(6) === 0 ? item.from + 5 : endOf(item))
    items.push(item)
    return true
  }
  /** One keyframe, a few close together, or many. */
  const keys = (id: string, length: number) => {
    const first = random(length)
    return Array.from({ length: [1, 4, 12][random(3)]! }, (_, n) => first + n * 2)
      .filter((frame) => frame < length)
      .map((frame) => ({ id: `k-${id}-${frame}`, frame, value: frame / 1000, easing: 'linear' }))
  }
  let from = random(3) * 15
  for (let i = 0; i < lengths; i++) {
    const id = `c${i}`
    const length = 30 + random(100)
    const sourceFps = [30, 30, 23.976, 25, 60][random(5)]!
    const span = Math.round((length / FPS) * sourceFps)
    // Nothing to spare, a little, or plenty, at each side.
    const [head, tail] = [[0, 3, 200][random(3)]!, [0, 3, 200][random(3)]!]
    const old = i > 0 && random(8) === 0 ? 10 : 0
    const kind = random(8)
    items.push(
      kind === 0
        ? base(id, 'film', from - old, length, { type: 'image', mediaId: `media-${id}`, src: '' })
        : picture(id, from - old, length, {
            sourceStart: head, sourceEnd: head + span, sourceDuration: head + span + tail, sourceFps,
            ...(kind === 1 && { type: 'composition', compositionId: 'nested', compositionWidth: 1, compositionHeight: 1 }),
          }),
    )
    from -= old
    if (random(2) === 0) {
      keyframes.push({ itemId: id, properties: [{ property: 'opacity', keyframes: keys(id, length) }] })
    }
    if (kind > 0 && random(5) > 0) {
      // Sound as long as the picture, or starting and ending somewhere else.
      const [before, after] = random(3) === 0 ? [random(21) - 10, random(21) - 10] : [0, 0]
      const start = Math.max(0, from - before)
      const lead = from - start
      items.push(sound(`sound-${id}`, random(5) === 0 ? 'other' : i % 2 ? 'sound' : 'sound2', start, length + lead + after, {
        linkedGroupId: `link-${id}`,
        // Of the same file, in step with the picture, or recorded with something else.
        ...(sourceFps === FPS && head >= lead && random(3) > 0
          ? { mediaId: `media-${id}`, sourceStart: head - lead, sourceEnd: head + length + after }
          : { sourceStart: 500 - lead, sourceEnd: 500 + length + after }),
      }))
    }
    if (kind > 0 && random(3) === 0) {
      for (let n = 0; n < 2; n++) {
        put(title(`line-${id}-${n}`, from + n * 15, 5 + random(10), 'captions', { textRole: 'caption', captionSource: { type: 'transcript', clipId: id, mediaId: 'm' } }))
      }
    } else if (kind > 0 && random(3) === 0) {
      put(base(`words-${id}`, 'captions', from, length, {
        type: 'subtitle', color: '#fff', source: { type: 'transcript', clipId: id, mediaId: 'm' },
        cues: [{ id: 'one', startSeconds: 0.1, endSeconds: 0.5, text: 'one' }, { id: 'two', startSeconds: 0.6, endSeconds: 0.9, text: 'two' }],
      }))
    }
    for (const lane of ['titles', 'mid', 'voice'] as Loose[]) {
      for (let n = random(4); n > 0; n--) {
        const start = Math.max(free.get(lane) ?? 0, from + random(length))
        const name = `${lane}-${i}-${n}`
        const duration = 5 + random(random(4) === 0 ? 140 : 25)
        put(lane === 'voice' ? sound(name, lane, start, duration, random(2) ? { label: TAKE } : {}) : title(name, start, duration, lane))
      }
    }
    if (random(4) === 0) {
      // Two pictures over the film, joined by a transition, maybe across a cut.
      const start = Math.max(free.get('over') ?? 0, from + random(length))
      const [one, two] = [picture(`over-${i}-1`, start, 25, { trackId: 'over', linkedGroupId: `o${i}1` }), picture(`over-${i}-2`, start + 25, 25, { trackId: 'over', linkedGroupId: `o${i}2` })]
      put(one)
      put(two)
      transitions.push({ ...join(`t-over-${i}`, one.id, two.id), trackId: 'over', durationInFrames: 10 })
    }
    const left = items.find((item) => item.id === `c${i - 1}`)
    const now = items.find((item) => item.id === id)!
    if (left && endOf(left) >= now.from && (old > 0 || random(2) === 0)) {
      transitions.push({ ...join(`t-${id}`, left.id, id), durationInFrames: old || 2 + random(20) })
    }
    from += length + (random(5) === 0 ? 1 + random(40) : 0)
  }
  items.push(sound('song', 'music', 0, from))
  const grouped = random(4) === 0
  const flags = () => [{}, {}, {}, { locked: true }, { visible: false }, { syncLock: false }][random(6)]!
  const tracks = [
    track('over', 'video', -4), track('mid', 'video', -3, flags()), track('captions', 'video', -2), track('titles', 'video', -1, flags()),
    ...(grouped ? [track('group', 'video', 0, { isGroup: true })] : []),
    track('film', 'video', 1, grouped ? { parentTrackId: 'group' } : {}),
    track('sound', 'audio', 2), track('sound2', 'audio', 3), track('other', 'audio', 4, { locked: random(3) === 0 }), track('voice', 'audio', 5, flags()), track('music', 'audio', 6),
  ]
  return { items, tracks, transitions, keyframes }
}

type Change = { kind: 'move' | 'start' | 'end' | 'speed' | 'delete' | 'add'; clip: string; by?: number; speed?: number; index?: number; run: () => StoryResult }
const randomChange = (random: (below: number) => number, film: TimelineItem[], round: string): Change => {
  const clip = film[random(film.length)]!.id
  const edge = random(2) ? 'start' : 'end'
  const by = random(120) - 80
  const speed = [0.25, 0.5, 1, 1, 2, 4, 16][random(7)]!
  const index = random(film.length + 1)
  switch (random(7)) {
    case 0:
    case 1:
      return { kind: 'move', clip, index: Math.min(index, film.length - 1), run: () => reorderStoryClip(clip, Math.min(index, film.length - 1)) }
    case 2:
    case 3:
      return { kind: edge, clip, by, run: () => trimStoryClip(clip, edge, by) }
    case 4:
      return { kind: 'speed', clip, speed, run: () => setStorySpeed(clip, speed) }
    case 5:
      return { kind: 'delete', clip, run: () => removeStoryClips([clip]) }
    default: {
      const id = `new${round}`
      const at = film[Math.min(index, film.length - 1)]!.from
      const added = [picture(id, at, 40, { linkedGroupId: `link-${id}` }), sound(`sound-${id}`, 'sound', at, 40, { linkedGroupId: `link-${id}`, sourceStart: 500, sourceEnd: 540 })]
      return { kind: 'add', clip: id, index, run: () => insertStoryClips(added, [id], index) }
    }
  }
}

/** Sound that covers a whole clip is music, unless it was recorded for it. */
const isMusic = (item: TimelineItem, film: TimelineItem[]) =>
  isSound(item) && !partOf(item.id) && item.label !== TAKE && film.some((clip) => shared(item, clip) === clip.durationInFrames)

/** Whether one picture is drawn over another: on a higher track, or later on the same one. */
const inFront = (a: TimelineItem, b: TimelineItem, order: ReadonlyMap<string, number>, drawn: string[]) =>
  (order.get(a.trackId)! - order.get(b.trackId)! || drawn.indexOf(b.id) - drawn.indexOf(a.id)) < 0

/** Every rule of the storyboard, looked at from outside. */
const check = (before: State, after: State, change: Change, result: StoryResult & { status: 'done' }, known: ReadonlyMap<string, number>) => {
  const { kind, clip: edited } = change
  const [oldFilm, film] = [filmOf(before), filmOf(after)]
  const order = new Map(after.tracks.map((t) => [t.id, t.order]))
  const oldTracks = new Map(before.tracks.map((t) => [t.id, t]))
  const held = (item: TimelineItem) => oldTracks.get(item.trackId)!.locked || oldTracks.get(item.trackId)!.syncLock === false

  // Nothing is lost, and nothing but the changed clip and what is part of it is any different.
  for (const [id, was] of before.items) {
    const item = after.items.get(id)
    const part = id === edited || partOf(id) === edited
    if (part && kind === 'delete') {
      expect(item).toBeUndefined()
      continue
    }
    const text = /^(line|words)-/.test(id)
    if (part && (kind === 'start' || kind === 'end') && !item) {
      if (was.type !== 'subtitle' || was.cues.length > 0) {
        expect(text ? result.removedCaptions : result.cutSound, id).toContain(id)
      }
      expect(id).not.toBe(edited)
      continue
    }
    // What a trim or a delete took off the start of a later clip's sound, it says.
    if (result.cutSound?.includes(id)) {
      if (!item) {
        // All of it was before the start.
        expect([kind === 'delete' || kind === 'end', partOf(id) !== undefined], id).toEqual([true, true])
        continue
      }
      expect([kind === 'delete' || kind === 'start' || kind === 'end', isSound(item), item.from], id).toEqual([true, true, 0])
      expect(endOf(item) - was.from - was.durationInFrames, id).toBe(after.items.get(partOf(id)!)!.from - before.items.get(partOf(id)!)!.from)
      expect(moment(item, endOf(item))).toBeCloseTo(moment(was, endOf(was)), 1)
      continue
    }
    if (text) {
      const said = (one: TimelineItem) => (one.type === 'subtitle' ? one.cues.map((cue) => [cue.text, (cue.endSeconds - cue.startSeconds).toFixed(3)]) : [lengthOf(one)])
      const lost = kind !== 'speed' && JSON.stringify(said(item!)) !== JSON.stringify(said(was))
      expect(result.removedCaptions?.includes(id) ?? false, id).toBe(lost)
    }
    expect(item, id).toBeDefined()
    if (!part || kind === 'move') {
      expect({ ...item, from: 0, trackId: '' }).toEqual({ ...was, from: 0, trackId: '' })
    }
    if (oldTracks.get(was.trackId)!.locked || isMusic(was, oldFilm)) {
      expect(item, id).toEqual(was)
    }
  }

  // Keyframes: the same ones, at the same share of the clip; the result names an item that lost some.
  const parts = (id: string) => id === edited || partOf(id) === edited
  for (const [id, was] of before.keyframes) {
    const now = after.keyframes.get(id)
    if (!after.items.has(id)) {
      expect(now, id).toBeUndefined()
    } else if (kind !== 'speed' || !parts(id)) {
      expect(now, id).toEqual(was)
    } else {
      const [oldLength, length] = [lengthOf(before.items.get(id)), lengthOf(after.items.get(id))]
      const inside = was.filter((k) => k.frame < oldLength).length
      expect(result.removedKeyframes?.includes(id) ?? false, id).toBe(inside > length)
      if (inside <= length) {
        expect(now!.map((k) => [k.id, k.value])).toEqual(was.map((k) => [k.id, k.value]))
        expect(new Set(now!.map((k) => k.frame)).size).toBe(was.length)
        for (const [index, k] of now!.entries()) {
          expect(Math.abs(k.frame - (was[index]!.frame * length) / oldLength)).toBeLessThanOrEqual(was.length)
          expect(k.frame < length, 'inside or past the end as before').toBe(was[index]!.frame < oldLength)
        }
      } else {
        expect(now!.length).toBeGreaterThan(0)
      }
    }
  }

  // The clip is what was asked for: so much shorter or longer, that fast, at that place.
  const [oldClip, clip] = [before.items.get(edited), after.items.get(edited)]
  if (kind === 'move' || kind === 'add') {
    expect(film.findIndex((one) => one.id === edited)).toBe(Math.min(change.index!, film.length - 1))
  } else if (kind === 'speed') {
    expect(isLength(lengthOf(clip), oldClip!, change.speed!)).toBe(true)
    expect(Math.abs(lasting(clip!, (clip as Media).speed!) - lengthOf(clip))).toBeLessThanOrEqual(change.speed! >= 16 ? 1 : 0.5)
  } else if (kind !== 'delete') {
    const by = lengthOf(clip) - lengthOf(oldClip)
    const [asked, other] = [change.by!, kind === 'start' ? 'end' : 'start'] as const
    if (asked < 0) {
      expect(by).toBe(Math.max(asked, 1 - lengthOf(oldClip)))
    } else {
      expect(by).toBeGreaterThan(0)
      expect(by).toBeLessThanOrEqual(asked)
      if (by < asked) {
        expect(mostLonger(before, oldClip!, kind as 'start' | 'end') - by, 'as far as the source goes').toBeLessThan(1.001)
      }
    }
    // The other edge shows the picture it showed.
    const shows = (item: TimelineItem) => (item.type === 'image' ? 0 : moment(item, other === 'start' ? item.from : endOf(item)))
    expect(Math.abs(shows(clip!) - shows(oldClip!))).toBeLessThanOrEqual(1.5 / 23)
  }

  // The film: in order, nothing on anything else but an old pair, end to end after a move.
  if (kind === 'move') {
    for (let i = 1; i < film.length; i++) {
      const space = film[i]!.from - endOf(film[i - 1]!)
      expect(space === 0 || (space < 0 && known.has(`${film[i - 1]!.id}>${film[i]!.id}`))).toBe(true)
    }
  } else {
    const names = (clips: TimelineItem[]) => clips.map((clip) => clip.id).filter((id) => id !== edited)
    expect(names(film)).toEqual(names(oldFilm))
    // Empty space stays as long as it was, that on both sides of a deleted clip in one.
    const spaces = (clips: TimelineItem[]) => clips.map((one, index) => ({ id: one.id, space: index === 0 ? one.from - (oldFilm[0]?.from ?? 0) : Math.max(0, one.from - endOf(clips[index - 1]!)) }))
    const old: ReturnType<typeof spaces> = []
    let gone = 0
    for (const { id, space } of spaces(oldFilm)) {
      if (kind === 'delete' && id === edited) {
        gone = space
      } else {
        old.push({ id, space: space + gone })
        gone = 0
      }
    }
    expect(spaces(film).filter(({ id }) => kind !== 'add' || id !== edited)).toEqual(old)
  }

  // Sound, captions and subtitles say what they said at the same moment of the picture.
  for (const [id, item] of after.items) {
    const clip = after.items.get(partOf(id) ?? '')
    const [was, oldClip] = [before.items.get(id), before.items.get(clip?.id ?? '')]
    if (!clip || !was || !oldClip || result.cutSound?.includes(id)) {
      continue
    }
    const speed = Math.max((clip as Media).speed ?? 1, (oldClip as Media).speed ?? 1)
    const near = (a: number, b: number) => expect(Math.abs(a - b), id).toBeLessThanOrEqual((1.51 * speed + 1) / FPS)
    if (isSound(item)) {
      for (const frame of [clip.from, endOf(clip)]) {
        const at = oldClip.from + ((moment(clip, frame) - moment(oldClip, oldClip.from)) / ((oldClip as Media).speed ?? 1)) * FPS
        near(moment(item, frame), moment(was, at))
      }
      // It starts no earlier in the picture than it did, give or take the whole frames of its place and source.
      const early = Math.max(0, oldClip.from - was.from)
      const most = kind === 'speed' ? ((early + 0.51) * (oldClip as Media).speed! + 2) / (clip as Media).speed! + 1 : early
      expect(item.from, id).toBeGreaterThanOrEqual(clip.from - most)
    } else if (item.type === 'text') {
      // The start is where it was in the picture, or at the edge the trim made.
      if (item.from !== clip.from) {
        near(moment(clip, item.from), moment(oldClip, was.from))
      }
      if (endOf(item) !== endOf(clip)) {
        near(moment(clip, endOf(item)), moment(oldClip, endOf(was)))
      }
    } else if (item.type === 'subtitle' && was.type === 'subtitle') {
      for (const cue of item.cues) {
        const oldCue = was.cues.find((other) => other.id === cue.id)!
        const at = item.from + cue.startSeconds * FPS
        if (cue.startSeconds > 0) {
          near(moment(clip, at), moment(oldClip, was.from + oldCue.startSeconds * FPS))
        }
        expect(at).toBeGreaterThanOrEqual(clip.from - 1)
        expect(item.from + cue.endSeconds * FPS).toBeLessThanOrEqual(endOf(clip) + 1.01)
      }
    }
  }

  // Titles and voice lying wholly over one clip.
  const loose = [...before.items.values()].filter((item) => /^(titles|mid|voice)-/.test(item.id) && !isMusic(item, oldFilm))
  for (const oldClip of oldFilm) {
    const over = [...before.items.values()].filter((item) => /^(titles|mid|voice|over|song)/.test(item.id) && shared(item, oldClip) > 0 && !held(item))
    const inside = loose.filter((item) => !held(item)).filter((item) => item.from >= oldClip.from && endOf(item) <= endOf(oldClip) && oldFilm.every((clip) => clip === oldClip || shared(item, clip) <= 0))
    const tidy = over.length === inside.length
    const clip = after.items.get(oldClip.id)
    if (!clip) {
      for (const item of inside) {
        expect(after.items.get(item.id), 'a title of a deleted clip stays').toMatchObject({ from: item.from })
        expect(result.left).toContain(item.id)
      }
      continue
    }
    const now = (item: TimelineItem) => after.items.get(item.id)!
    // Where the start of the old clip is now.
    const origin = clip.from - (kind === 'start' && clip.id === edited ? oldClip.durationInFrames - clip.durationInFrames : 0)
    const same = clip.durationInFrames === oldClip.durationInFrames
    if (tidy && (same || clip.id !== edited)) {
      for (const item of inside) {
        expect(now(item).from - clip.from, `${item.id} keeps its place`).toBe(item.from - oldClip.from)
      }
    } else if (tidy && inside.length > 0 && kind !== 'speed') {
      const places = inside.map((item) => now(item).from - (origin + item.from - oldClip.from))
      expect(new Set(places).size, 'all move by the same amount').toBe(1)
      const fit = inside.every((item) => {
        const start = origin + item.from - oldClip.from
        return start >= clip.from && start + item.durationInFrames <= endOf(clip)
      })
      if (fit) {
        expect(places[0]).toBe(0)
      }
    } else if (tidy && inside.length === 1) {
      const scaled = clip.from + ((inside[0]!.from - oldClip.from) * clip.durationInFrames) / oldClip.durationInFrames
      if (scaled + inside[0]!.durationInFrames <= endOf(clip) - 1) {
        expect(Math.abs(now(inside[0]!).from - scaled)).toBeLessThanOrEqual(0.5)
      }
    }
    for (const [index, a] of inside.entries()) {
      for (const b of inside.slice(index + 1)) {
        if (isSound(a) === isSound(b) && shared(a, b) <= 0) {
          expect(shared(now(a), now(b)), `${a.id} and ${b.id} are not on each other`).toBeLessThanOrEqual(0)
          expect(Math.sign(now(a).from - now(b).from)).toBe(Math.sign(a.from - b.from))
        }
      }
    }
  }

  // Of two pictures that show at once, the one in front stays in front.
  const pictures = [...before.items.values()].filter((item) => !isSound(item) && after.items.has(item.id))
  for (const [index, a] of pictures.entries()) {
    for (const b of pictures.slice(index + 1)) {
      const [x, y] = [after.items.get(a.id)!, after.items.get(b.id)!]
      if (shared(a, b) > 0 && shared(x, y) > 0) {
        expect(inFront(x, y, order, [...after.items.keys()]), `${a.id} and ${b.id}`).toBe(
          inFront(a, b, new Map(before.tracks.map((t) => [t.id, t.order])), [...before.items.keys()]),
        )
      }
    }
  }
  // Nothing lies on something else on its own track that did not, or for longer than it did.
  expect([...overlapping()].filter(([pair, frames]) => frames > (known.get(pair) ?? 0))).toEqual([])

  // Every transition is still there and as long as it was, or the result names it; and it joins two
  // clips that meet.
  const joined = new Map(after.transitions.map((t) => [t.id, t]))
  for (const old of before.transitions) {
    const transition = joined.get(old.id)
    expect(result.removedTransitions?.includes(old.id) ?? false, old.id).toBe(!transition)
    expect(result.shortenedTransitions?.includes(old.id) ?? false, old.id).toBe(!!transition && transition.durationInFrames < old.durationInFrames)
    // It leads into the clip it led into, joins the two it joined, or the result says that it moved.
    const pair = transition && [transition.leftClipId, transition.rightClipId]
    const own = !!pair && (pair[1] === old.rightClipId || (pair[0] === old.rightClipId && pair[1] === old.leftClipId))
    expect(result.movedTransitions?.includes(old.id) ?? false, old.id).toBe(!!pair && !own)
    if (pair) {
      expect(pair.includes(old.leftClipId) || pair.includes(old.rightClipId), `${old.id} stays with one of its clips`).toBe(true)
    }
  }
  for (const { id, leftClipId, rightClipId } of before.transitions.filter((t) => t.id.startsWith('t-over'))) {
    const apart = ({ items }: State) => items.get(rightClipId)!.from - items.get(leftClipId)!.from
    expect(apart(after), `${id} keeps its two overlays together`).toBe(apart(before))
  }
  for (const { id, leftClipId, rightClipId, trackId } of after.transitions) {
    const [left, right] = [after.items.get(leftClipId)!, after.items.get(rightClipId)!]
    expect([left.trackId, right.trackId], id).toEqual([trackId, trackId])
    const space = right.from - endOf(left)
    expect(Math.abs(space) <= 1 || (space < 0 && space >= -10), `${id} joins two clips that meet`).toBe(true)
  }
}

/** With nothing locked, does this change touch a clip or a part of one on a track that is locked? */
const needsLocked = (before: State, change: Change) => {
  load([...before.items.values()], before.tracks.map((one) => ({ ...one, locked: false })), before.transitions)
  const result = change.run()
  if (result.status === 'refused') {
    // For another reason as well.
    return ['before-start', 'unsynchronized'].includes(result.reason)
  }
  const { items } = useItemsStore.getState()
  const now = new Map(items.map((item) => [item.id, item]))
  return [...before.items.values()].some((item) => {
    const locked = before.tracks.find((one) => one.id === item.trackId)!.locked
    if (locked && change.kind === 'speed' && partOf(item.id) === change.clip) {
      return true
    }
    return locked && (item.trackId === 'film' || partOf(item.id) !== undefined) && JSON.stringify(now.get(item.id)) !== JSON.stringify(item)
  })
}

const TOLD = ['removedTransitions', 'shortenedTransitions', 'movedTransitions', 'removedCaptions', 'cutSound', 'removedKeyframes'] as const

it('does all of it or none of it, says which, and undoes and redoes exactly', () => {
  const random = generator(11)
  const seen: Record<string, number> = {}
  const count = (name: string) => { seen[name] = (seen[name] ?? 0) + 1 }
  for (let round = 0; round < 500; round++) {
    const { items, tracks, transitions, keyframes } = randomFilm(random)
    load(items, tracks, transitions)
    useKeyframesStore.getState().setKeyframes(keyframes as never)
    for (let step = 0; step < 5; step++) {
      const before = state()
      const film = filmOf(before)
      if (film.length === 0) {
        break
      }
      const saved = buildTimelineFromStores()
      const savedKeyframes = useKeyframesStore.getState().keyframes
      const known = overlapping()
      const change = randomChange(random, film, `${round}x${step}`)
      const undos = useTimelineCommandStore.getState().undoStack.length
      useTimelineSettingsStore.getState().markClean()
      const result = change.run()
      count(`${change.kind} ${result.status === 'refused' ? result.reason : result.status}`)
      if (result.status === 'refused' && change.by !== undefined) {
        count(`trim ${result.reason}`)
      }
      const history = useTimelineCommandStore.getState()
      if (result.status !== 'done') {
        expect(buildTimelineFromStores()).toEqual(saved)
        expect([history.undoStack.length, useTimelineSettingsStore.getState().isDirty]).toEqual([undos, false])
        const where = `round ${round}, change ${step}: ${change.kind} ${change.clip}`
        const clip = before.items.get(change.clip)
        if (result.status === 'unchanged') {
          // Only when there was nothing to do.
          const none = {
            move: () => film[change.index!]!.id === change.clip,
            speed: () => change.speed === ((clip as Media).speed ?? 1) || isLength(lengthOf(clip), clip!, change.speed!),
            trim: () => change.by === 0 || (change.by! < 0 ? lengthOf(clip) === 1 : mostLonger(before, clip!, change.kind as 'start' | 'end') < 1.001),
          }[change.kind === 'start' || change.kind === 'end' ? 'trim' : (change.kind as 'move' | 'speed')]
          expect(none?.(), where).toBe(true)
        } else if (result.reason === 'locked') {
          expect(needsLocked(before, change), where).toBe(true)
          load([...before.items.values()], before.tracks, before.transitions)
          useKeyframesStore.getState().setKeyframes(savedKeyframes)
        } else if (result.reason === 'before-start') {
          expect(['move', 'speed', 'add'], where).toContain(change.kind)
        } else {
          expect([result.reason, clip!.type], where).toEqual(['speed', 'image'])
        }
        continue
      }
      try {
        check(before, state(), change, result, known)
      } catch (error) {
        throw new Error(`round ${round}, change ${step}: ${change.kind} ${change.clip}: ${(error as Error).message}`, { cause: error })
      }
      for (const name of ['left', ...TOLD] as const) {
        if (result[name]) {
          count(name)
        }
      }
      const changed = buildTimelineFromStores()
      expect(history.undoStack.length).toBe(undos + 1)
      history.undo()
      expect(buildTimelineFromStores()).toEqual(saved)
      history.redo()
      expect(buildTimelineFromStores()).toEqual(changed)
    }
  }
  // The films are varied enough to reach every outcome often.
  for (const name of ['move done', 'start done', 'end done', 'speed done', 'delete done', 'add done', 'move locked', 'left', 'trim locked', 'removedTransitions', 'shortenedTransitions', 'movedTransitions', 'removedCaptions']) {
    expect(seen[name], `${name} in ${JSON.stringify(seen)}`).toBeGreaterThan(10)
  }
  for (const name of ['cutSound', 'removedKeyframes']) {
    expect(seen[name], `${name} in ${JSON.stringify(seen)}`).toBeGreaterThan(0)
  }
  expect(seen['move before-start']).toBeGreaterThan(0)
}, 120_000)
