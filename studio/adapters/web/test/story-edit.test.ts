import { beforeEach, describe, expect, it } from 'vite-plus/test'
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { useEditorStore } from '@/shared/state/editor'
import { getExportableSequence } from '@/features/timeline/stores/actions/export-snapshot'
import { moveItems, rippleDeleteItems } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores, hydrateTimelineStoresFromProject } from '@/features/timeline/stores/timeline-persistence'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import {
  filmClipsOf,
  filmTrackOf,
  insertStoryClips,
  removeStoryClips,
  reorderStoryClip,
  setStorySpeed,
  trimStoryClip,
} from '../src/storyboard/story-edit'

/**
 * FL-2495: the storyboard reorders the timeline Advanced edits. First what the editor's own moves
 * do today, which is why they cannot be used for it, then the storyboard's move.
 */

const track = (id: string, kind: 'video' | 'audio', order: number, extra: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id, name: id, kind, height: 60, locked: false, syncLock: true, visible: true, muted: false, solo: false,
  volume: 0, order, items: [], ...extra,
})

const base = (id: string, trackId: string, from: number, durationInFrames: number, extra: object) =>
  ({ id, trackId, from, durationInFrames, label: id, ...extra }) as unknown as TimelineItem
const picture = (id: string, from: number, duration: number, extra: object = {}) =>
  base(id, 'film', from, duration, {
    type: 'video', mediaId: `media-${id}`, src: '', linkedGroupId: `link-${id}`,
    sourceStart: 60, sourceEnd: 60 + duration, sourceDuration: 1000, sourceFps: 30, speed: 1, ...extra,
  })
const sound = (id: string, trackId: string, from: number, duration: number, extra: object = {}) =>
  base(id, trackId, from, duration, {
    type: 'audio', mediaId: `media-${id}`, src: '',
    sourceStart: 60, sourceEnd: 60 + duration, sourceDuration: 5000, sourceFps: 30, speed: 1, ...extra,
  })
const title = (id: string, from: number, duration: number, trackId = 'titles', extra: object = {}) =>
  base(id, trackId, from, duration, { type: 'text', text: id, color: '#ffffff', ...extra })
const join = (id: string, leftClipId: string, rightClipId: string): Transition =>
  ({ id, type: 'crossfade', presentation: 'fade', timing: 'linear', leftClipId, rightClipId, trackId: 'film', durationInFrames: 20 }) as Transition

const TRACKS = [
  track('titles', 'video', 0), track('film', 'video', 1), track('sound', 'audio', 2), track('music', 'audio', 3),
]
/** Three clips of 100, 60 and 80 frames with their sound, and music under all of them. */
const film = () => [
  picture('a', 0, 100), picture('b', 100, 60), picture('c', 160, 80),
  sound('a-sound', 'sound', 0, 100, { linkedGroupId: 'link-a' }),
  sound('b-sound', 'sound', 100, 60, { linkedGroupId: 'link-b' }),
  sound('c-sound', 'sound', 160, 80, { linkedGroupId: 'link-c' }),
  sound('song', 'music', 0, 240),
]

const load = (items: TimelineItem[], tracks = TRACKS, transitions: Transition[] = []) => {
  useItemsStore.getState().setTracks(tracks)
  useItemsStore.getState().setItems(items)
  useTransitionsStore.getState().setTransitions(transitions)
  useKeyframesStore.getState().setKeyframes([])
  useTimelineCommandStore.getState().clearHistory()
}
const at = (id: string) => useItemsStore.getState().itemById[id]!.from
const on = (id: string) => useItemsStore.getState().itemById[id]!.trackId
const steps = () => useTimelineCommandStore.getState().undoStack.length
const joins = () => useTransitionsStore.getState().transitions.map((t) => `${t.leftClipId}>${t.rightClipId}`).sort()
const filmOrder = () => filmClipsOf(useItemsStore.getState().items, 'film').map((clip) => clip.id)
/** Everything about the items except where they are. */
const contents = () =>
  useItemsStore.getState().items.map(({ from: _from, trackId: _track, ...rest }) => rest).sort((a, b) => a.id.localeCompare(b.id))

beforeEach(() => {
  useEditorStore.setState({ linkedSelectionEnabled: true })
  load(film())
})

describe("what the editor's own moves do", () => {
  it('moveItems leaves the hole and moves neither the sound nor what lies over the clip', () => {
    load([...film(), title('name', 110, 40)])
    moveItems([{ id: 'b', from: 240 }])
    expect([at('a'), at('c'), at('b')]).toEqual([0, 160, 240])
    expect([at('b-sound'), at('name')]).toEqual([100, 110])
  })

  it('a ripple delete cuts the music and removes the title of the time it takes out', () => {
    load([...film(), title('name', 110, 40)])
    rippleDeleteItems(['b'])
    const items = useItemsStore.getState().items
    expect(items.some((item) => item.id === 'name')).toBe(false)
    const music = items.filter((item) => item.trackId === 'music')
    expect(music.reduce((sum, item) => sum + item.durationInFrames, 0)).toBe(180)
  })
})

describe('moving a clip in the storyboard', () => {
  it('puts the clips end to end with their sound, and leaves the music', () => {
    expect(reorderStoryClip('c', 0)).toEqual({ status: 'done' })
    expect(filmOrder()).toEqual(['c', 'a', 'b'])
    expect([at('c'), at('a'), at('b')]).toEqual([0, 80, 180])
    expect([at('c-sound'), at('a-sound'), at('b-sound')]).toEqual([0, 80, 180])
    expect(at('song')).toBe(0)
  })

  it('closes gaps, starts where the film started, and does nothing when the order stays', () => {
    load([picture('a', 30, 100), picture('b', 150, 60), picture('c', 300, 80)])
    expect(reorderStoryClip('b', 1)).toEqual({ status: 'unchanged' })
    expect([at('b'), steps()]).toEqual([150, 0])
    reorderStoryClip('b', 0)
    expect([at('b'), at('a'), at('c')]).toEqual([30, 90, 190])
  })

  it('takes titles, overlays, a picture in picture with its sound, and voice along', () => {
    load([
      ...film(),
      title('name', 110, 40),
      title('shape', 165, 20, 'titles', { type: 'shape' }),
      sound('voice', 'music2', 105, 50),
      picture('pip', 170, 40, { trackId: 'titles2', linkedGroupId: 'pip' }),
      sound('pip-sound', 'music2', 170, 40, { linkedGroupId: 'pip' }),
    ], [...TRACKS, track('titles2', 'video', -1), track('music2', 'audio', 4)])
    reorderStoryClip('a', 2)
    expect([at('b'), at('c'), at('a')]).toEqual([0, 60, 140])
    expect([at('name'), at('voice')]).toEqual([10, 5])
    expect([at('shape'), at('pip'), at('pip-sound')]).toEqual([65, 70, 70])
  })

  it('leaves what lies over several clips, over no clip, on a locked track or on one without sync', () => {
    load([
      picture('a', 20, 100), picture('b', 120, 60), picture('c', 180, 80),
      title('watermark', 20, 240),
      title('opening', 0, 20, 'titles2'),
      title('fixed', 130, 20, 'locked'),
      title('free', 130, 20, 'unsynced'),
    ], [...TRACKS, track('titles2', 'video', -1), track('locked', 'video', -2, { locked: true }), track('unsynced', 'video', -3, { syncLock: false })])
    reorderStoryClip('b', 0)
    expect(['watermark', 'opening', 'fixed', 'free'].map(at)).toEqual([20, 0, 130, 130])
  })

  it('keeps sound that starts before or after its picture as far apart as it was', () => {
    const items = film().map((item) => (item.id === 'c-sound' ? { ...item, from: 150, durationInFrames: 90 } : item)) as TimelineItem[]
    load(items.map((item) => (item.id === 'b-sound' ? { ...item, durationInFrames: 50 } : item)) as TimelineItem[])
    reorderStoryClip('c', 1)
    expect([at('c'), at('c-sound')]).toEqual([100, 90])
    // It now lies on the end of the sound of the clip before, so it has a track of its own.
    expect(on('c-sound')).not.toBe('sound')
    expect(useItemsStore.getState().itemById['c-sound']!.durationInFrames).toBe(90)
    const before = contents()
    expect(reorderStoryClip('c', 0)).toEqual({ status: 'refused', reason: 'before-start' })
    expect(contents()).toEqual(before)
  })

  it('refuses when the film or linked sound is locked, and changes nothing', () => {
    for (const locked of ['film', 'sound']) {
      load(film(), TRACKS.map((t) => (t.id === locked ? { ...t, locked: true } : t)))
      const items = useItemsStore.getState().items
      expect(reorderStoryClip('c', 0)).toEqual({ status: 'refused', reason: 'locked' })
      expect(useItemsStore.getState().items).toBe(items)
      expect(steps()).toBe(0)
    }
    expect(reorderStoryClip('gone', 0)).toEqual({ status: 'refused', reason: 'missing' })
  })

  it('takes captions made from a clip along, wherever they lie', () => {
    load([
      ...film(),
      title('line', 100, 60, 'titles', { textRole: 'caption', captionSource: { type: 'transcript', clipId: 'b', mediaId: 'media-b' } }),
      base('segment', 'titles', 160, 80, { type: 'subtitle', color: '#fff', cues: [], source: { type: 'transcript', clipId: 'c-sound', mediaId: 'media-c' } }),
    ])
    reorderStoryClip('a', 2)
    expect([at('line'), at('segment')]).toEqual([0, 60])
  })

  it('moves a title that would land on another to a free track, at its own time', () => {
    load([...film(), title('hangs-over', 60, 60), title('next', 120, 40)])
    // "hangs-over" ends 20 frames into b; with c after a it lies where nothing is, so b's title fits.
    reorderStoryClip('c', 1)
    expect([at('hangs-over'), at('next'), on('hangs-over'), on('next')]).toEqual([60, 200, 'titles', 'titles'])
    load([...film(), title('watermark', 0, 90), title('next', 110, 40)].map((item) => item.id === 'watermark' ? { ...item, durationInFrames: 105 } as TimelineItem : item))
    reorderStoryClip('b', 0)
    expect([at('next'), at('watermark')]).toEqual([10, 60])
    expect(on('next')).toBe(on('watermark'))
    load([...film(), title('long', 0, 160), title('last', 170, 40)])
    reorderStoryClip('c', 0)
    expect([at('long'), at('last')]).toEqual([0, 10])
    expect(on('last')).not.toBe(on('long'))
    const tracks = useItemsStore.getState().tracks
    expect(tracks.findIndex((t) => t.id === on('last'))).toBeLessThan(tracks.findIndex((t) => t.id === on('long')))
    // Moving back and forth uses the same extra track, not one more each time.
    const count = tracks.length
    reorderStoryClip('c', 2)
    reorderStoryClip('c', 0)
    expect(useItemsStore.getState().tracks).toHaveLength(count)
  })

  it('does not let a title hang out past the end of the film', () => {
    load([...film(), title('over-the-cut', 80, 30)])
    reorderStoryClip('a', 2)
    expect(at('over-the-cut')).toBe(210)
  })

  it('takes a transition with the clip it leads into, and never loses one while a cut is free', () => {
    load(film(), TRACKS, [join('t', 'a', 'b')])
    reorderStoryClip('b', 2)
    expect(joins()).toEqual(['c>b'])
    load(film(), TRACKS, [join('t', 'a', 'b')])
    reorderStoryClip('b', 0)
    expect(joins()).toEqual(['b>a'])
    load(film(), TRACKS, [join('t', 'a', 'b'), join('u', 'b', 'c')])
    reorderStoryClip('c', 0)
    expect(joins()).toEqual(['a>b', 'c>a'])
  })

  it('is one undo step, and undo and redo restore everything', () => {
    load([...film(), title('long', 0, 160), title('last', 170, 40)], TRACKS, [join('t', 'a', 'b')])
    const before = buildTimelineFromStores()
    reorderStoryClip('c', 0)
    const after = buildTimelineFromStores()
    expect(steps()).toBe(1)
    useTimelineCommandStore.getState().undo()
    expect(buildTimelineFromStores()).toEqual(before)
    useTimelineCommandStore.getState().redo()
    expect(buildTimelineFromStores()).toEqual(after)
  })

  it('loses nothing on the way through a saved project, and exports what Advanced shows', async () => {
    load([...film(), title('name', 110, 40, 'titles', { effects: [{ id: 'e', enabled: true, effect: { type: 'css-filter', filter: 'blur', value: 2 } }] })], TRACKS, [join('t', 'a', 'b')])
    useKeyframesStore.getState().setKeyframes([
      { itemId: 'b', properties: [{ property: 'opacity', keyframes: [{ id: 'k', frame: 12, value: 0.5, easing: 'linear' }] }] },
    ] as never)
    const items = contents()
    const keyframes = useKeyframesStore.getState().keyframes
    reorderStoryClip('b', 2)
    reorderStoryClip('b', 1)
    expect(contents()).toEqual(items)
    expect(useKeyframesStore.getState().keyframes).toEqual(keyframes)
    // Back in its order, the film is the one it was.
    expect([at('a'), at('b'), at('c'), at('name'), at('song')]).toEqual([0, 100, 160, 110, 0])
    expect(joins()).toEqual(['a>b'])

    reorderStoryClip('c', 0)
    const saved = JSON.parse(JSON.stringify(buildTimelineFromStores()))
    const exported = JSON.parse(JSON.stringify(getExportableSequence(null)))
    load([])
    await hydrateTimelineStoresFromProject({
      id: 'p', name: 'p', schemaVersion: 15, metadata: { width: 1920, height: 1080, fps: 30 }, timeline: saved,
    } as never)
    expect(JSON.parse(JSON.stringify(getExportableSequence(null)))).toEqual(exported)
    expect(contents()).toEqual(items)
  })
})

describe('any film, any move', () => {
  it('keeps every item whole, sound in step, tracks clear of each other, and undoes exactly', () => {
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % below
    }
    for (let round = 0; round < 150; round++) {
      const items: TimelineItem[] = []
      const transitions: Transition[] = []
      const clips = 2 + random(6)
      let from = random(3) * 20
      const free: Record<string, number> = { titles: 0, voice: 0 }
      for (let i = 0; i < clips; i++) {
        const length = 40 + random(120)
        items.push(picture(`c${i}`, from, length), sound(`s${i}`, 'sound', from, length, { linkedGroupId: `link-c${i}` }))
        for (const lane of ['titles', 'voice']) {
          const start = Math.max(free[lane]!, from + random(length))
          const duration = 5 + random(90)
          if (random(3) > 0) {
            items.push(lane === 'titles' ? title(`t${i}`, start, duration) : sound(`v${i}`, 'voice', start, duration))
            free[lane] = start + duration
          }
        }
        const gap = random(4) === 0 ? 1 + random(50) : 0
        if (gap === 0 && i > 0 && random(2) === 0 && items.some((item) => item.id === `c${i - 1}` && item.from + item.durationInFrames === from)) {
          transitions.push(join(`j${i}`, `c${i - 1}`, `c${i}`))
        }
        from += length + gap
      }
      items.push(sound('song', 'music', 0, from))
      load(items, [...TRACKS, track('voice', 'audio', 4)], transitions)
      const before = buildTimelineFromStores()
      const was = contents()
      const songAt = at('song')
      const result = reorderStoryClip(`c${random(clips)}`, random(clips))
      if (result.status === 'unchanged') {
        expect(buildTimelineFromStores()).toEqual(before)
        continue
      }
      expect(result).toEqual({ status: 'done' })
      expect(contents()).toEqual(was)
      expect(at('song')).toBe(songAt)
      const { items: now, tracks } = useItemsStore.getState()
      for (let i = 0; i < clips; i++) {
        expect(at(`s${i}`)).toBe(at(`c${i}`))
      }
      const row = filmClipsOf(now, 'film')
      for (let i = 1; i < row.length; i++) {
        expect(row[i]!.from).toBe(row[i - 1]!.from + row[i - 1]!.durationInFrames)
      }
      for (const { id } of tracks) {
        const lane = filmClipsOf(now, id)
        for (let i = 1; i < lane.length; i++) {
          expect(lane[i]!.from).toBeGreaterThanOrEqual(lane[i - 1]!.from + lane[i - 1]!.durationInFrames)
        }
      }
      expect(useTransitionsStore.getState().transitions).toHaveLength(transitions.length)
      expect(steps()).toBe(1)
      useTimelineCommandStore.getState().undo()
      expect(buildTimelineFromStores()).toEqual(before)
    }
  })
})

/** What lies over what, on one track, as "id>id". */
const overlaps = () => {
  const { items, tracks } = useItemsStore.getState()
  return tracks.flatMap(({ id }) => {
    const lane = filmClipsOf(items, id)
    return lane.flatMap((item, index) =>
      lane.slice(index + 1).filter((other) => other.from < item.from + item.durationInFrames).map((other) => `${item.id}>${other.id}`))
  })
}

describe('any film, any change', () => {
  it('does all of it or none of it, and says which', () => {
    let seed = 11
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % below
    }
    const seen: Record<string, number> = {}
    for (let round = 0; round < 300; round++) {
      const items: TimelineItem[] = []
      const clips = 2 + random(4)
      let from = random(2) * 30
      for (let i = 0; i < clips; i++) {
        const length = 40 + random(80)
        // The sound of a clip is on the shared track, or on one that may be locked.
        items.push(picture(`c${i}`, from, length), sound(`s${i}`, random(5) === 0 ? 'other' : 'sound', from, length, { linkedGroupId: `link-c${i}` }))
        if (random(2) === 0) {
          // A sound that belongs to nothing, right after it on the same track.
          const near = 10 + random(30)
          items.push(sound(`n${i}`, 'sound', from + length, near, { mediaId: `near-${i}` }))
          from += near
        }
        if (random(2) === 0) {
          items.push(title(`t${i}`, from, 20))
        }
        from += length
      }
      items.push(sound('song', 'music', 0, from))
      load(items, [...TRACKS, track('other', 'audio', 4, { locked: random(2) === 0 })])
      const before = buildTimelineFromStores()
      const known = new Set(overlaps())
      const clip = `c${random(clips)}`
      const change = random(4)
      const result = change === 0
        ? setStorySpeed(clip, [0.25, 0.5, 2, 4][random(4)]!)
        : change === 3
          ? removeStoryClips([clip])
          : trimStoryClip(clip, change === 1 ? 'start' : 'end', random(100) - 40)
      const kind = result.status === 'refused' ? result.reason : result.status
      seen[kind] = (seen[kind] ?? 0) + 1
      if (result.status !== 'done') {
        expect(buildTimelineFromStores()).toEqual(before)
        expect(steps()).toBe(0)
        continue
      }
      const now = useItemsStore.getState().itemById
      expect(now[clip]).not.toEqual(items.find((item) => item.id === clip))
      for (let i = 0; i < clips; i++) {
        expect([now[`s${i}`]?.from, now[`s${i}`]?.durationInFrames]).toEqual([now[`c${i}`]?.from, now[`c${i}`]?.durationInFrames])
      }
      expect(overlaps().filter((pair) => !known.has(pair))).toEqual([])
      expect([now['song']!.from, now['song']!.durationInFrames]).toEqual([0, from])
      expect(steps()).toBe(1)
      useTimelineCommandStore.getState().undo()
      expect(buildTimelineFromStores()).toEqual(before)
    }
    // The generator reaches both outcomes often enough to mean something.
    expect(seen.done).toBeGreaterThan(100)
    expect(seen.locked).toBeGreaterThan(20)
  })
})

describe('changing a clip in the storyboard', () => {
  const lengthOf = (id: string) => useItemsStore.getState().itemById[id]!.durationInFrames
  const undo = () => useTimelineCommandStore.getState().undo()

  it('trims with the sound, closes up, keeps the music and what lies over each clip', () => {
    load([...film(), title('on-b', 120, 30), title('on-c', 170, 40)], TRACKS, [join('t', 'b', 'c')])
    const before = buildTimelineFromStores()
    expect(trimStoryClip('b', 'start', -10)).toEqual({ status: 'done' })
    expect([at('b'), lengthOf('b'), at('b-sound'), lengthOf('b-sound'), at('c'), at('c-sound')]).toEqual([100, 50, 100, 50, 150, 150])
    // The title stays on the picture it was on: ten frames were taken off before it.
    expect([at('on-b'), at('on-c')]).toEqual([110, 160])
    expect([at('song'), lengthOf('song')]).toEqual([0, 240])
    expect(joins()).toEqual(['b>c'])
    expect(steps()).toBe(1)
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('makes a clip longer up to the end of its source, moving the rest along', () => {
    expect(trimStoryClip('a', 'end', 25)).toEqual({ status: 'done' })
    expect([lengthOf('a'), lengthOf('a-sound'), at('b'), at('b-sound'), at('c')]).toEqual([125, 125, 125, 125, 185])
    trimStoryClip('b', 'start', 500)
    expect([at('b'), lengthOf('b'), at('c')]).toEqual([125, 120, 245])
    expect(trimStoryClip('b', 'start', 5)).toEqual({ status: 'unchanged' })
  })

  it('keeps a title inside a clip that gets shorter, and empty space where it was', () => {
    load([picture('a', 0, 100), picture('b', 130, 60), title('late', 60, 40)])
    trimStoryClip('a', 'end', -50)
    expect([at('late'), at('b')]).toEqual([10, 80])
  })

  it('changes the speed of a clip and its sound', () => {
    load([...film(), title('on-c', 170, 40)])
    expect(setStorySpeed('b', 2)).toEqual({ status: 'done' })
    expect([lengthOf('b'), lengthOf('b-sound'), at('c'), at('c-sound'), at('on-c')]).toEqual([30, 30, 130, 130, 140])
    expect([at('song'), lengthOf('song'), steps()]).toEqual([0, 240, 1])
    setStorySpeed('b', 1)
    expect([lengthOf('b'), at('c')]).toEqual([60, 160])
    expect(setStorySpeed('b', 1)).toEqual({ status: 'unchanged' })
  })

  it('deletes clips with their sound and closes up, without cutting music or titles', () => {
    load([...film(), title('on-b', 120, 30), title('on-c', 170, 40)])
    const before = buildTimelineFromStores()
    expect(removeStoryClips(['a', 'c'])).toEqual({ status: 'done' })
    expect(filmOrder()).toEqual(['b'])
    expect(useItemsStore.getState().items.map((item) => item.id).sort()).toEqual(['b', 'b-sound', 'on-b', 'on-c', 'song'])
    expect([at('b'), at('b-sound'), at('on-b'), at('on-c'), lengthOf('song')]).toEqual([0, 0, 20, 20, 240])
    expect(steps()).toBe(1)
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
    expect(removeStoryClips(['a', 'b', 'c'])).toEqual({ status: 'done' })
    expect(filmOrder()).toEqual([])
  })

  it('adds clips at a place in the film', () => {
    load([...film(), title('on-b', 120, 30)])
    const added = [picture('new', 0, 50), sound('new-sound', 'sound', 0, 50, { linkedGroupId: 'link-new' })]
    expect(insertStoryClips(added, ['new'], 1)).toEqual({ status: 'done' })
    expect(filmOrder()).toEqual(['a', 'new', 'b', 'c'])
    expect(['new', 'new-sound', 'b', 'b-sound', 'c', 'on-b'].map(at)).toEqual([100, 100, 150, 150, 210, 170])
    expect(steps()).toBe(1)
    load([])
    insertStoryClips(added, ['new'], 0)
    expect([at('new'), at('new-sound')]).toEqual([0, 0])
  })

  it('refuses every change to a locked clip or its locked sound, and leaves no undo step', () => {
    load(film(), TRACKS.map((t) => (t.id === 'sound' ? { ...t, locked: true } : t)))
    const before = buildTimelineFromStores()
    const refused = { status: 'refused', reason: 'locked' }
    expect(trimStoryClip('b', 'end', -10)).toEqual(refused)
    expect(setStorySpeed('b', 2)).toEqual(refused)
    expect(removeStoryClips(['c'])).toEqual(refused)
    expect(insertStoryClips([picture('new', 0, 50)], ['new'], 0)).toEqual(refused)
    expect(buildTimelineFromStores()).toEqual(before)
    expect(steps()).toBe(0)
  })

  it('gives sound that gets longer a track of its own instead of laying it over its neighbour', () => {
    // No clip moves here: only the last clip's own sound grows, up to a sound that belongs to nothing.
    const beside = () => [picture('a', 0, 100), sound('a-sound', 'sound', 0, 100, { linkedGroupId: 'link-a' }), sound('bird', 'sound', 100, 100)]
    const both: Array<[string, () => unknown, number]> = [
      ['a longer end', () => trimStoryClip('a', 'end', 50), 150],
      ['a longer start', () => trimStoryClip('a', 'start', 50), 150],
      ['a slower clip', () => setStorySpeed('a', 0.5), 200],
    ]
    for (const [name, change, length] of both) {
      load(beside())
      const before = buildTimelineFromStores()
      expect(change(), name).toEqual({ status: 'done' })
      expect([lengthOf('a'), lengthOf('a-sound'), at('a-sound'), at('bird'), on('bird')], name).toEqual([length, length, 0, 100, 'sound'])
      expect(on('a-sound'), name).not.toBe('sound')
      expect(steps(), name).toBe(1)
      undo()
      expect(buildTimelineFromStores(), name).toEqual(before)
    }
  })

  it('leaves two sounds that already lay over each other on their track', () => {
    load([...film().map((item) => (item.id === 'a-sound' ? { ...item, durationInFrames: 110 } as TimelineItem : item))])
    trimStoryClip('c', 'end', -10)
    trimStoryClip('b', 'end', 10)
    expect(['a-sound', 'b-sound', 'c-sound'].map(on)).toEqual(['sound', 'sound', 'sound'])
  })

  it('refuses when the sound of a later clip, which would have to move, is locked', () => {
    const items = film().map((item) => (item.id === 'c-sound' ? { ...item, trackId: 'fixed' } as TimelineItem : item))
    for (const change of [() => setStorySpeed('a', 2), () => setStorySpeed('a', 0.5), () => trimStoryClip('a', 'end', 20), () => trimStoryClip('a', 'end', -20), () => removeStoryClips(['a'])]) {
      load(items, [...TRACKS, track('fixed', 'audio', 4, { locked: true })], [join('t', 'a', 'b')])
      const before = buildTimelineFromStores()
      expect(change()).toEqual({ status: 'refused', reason: 'locked' })
      expect(buildTimelineFromStores()).toEqual(before)
      expect(steps()).toBe(0)
    }
  })

  it('does not say a change is done when nothing changed', () => {
    load([picture('a', 0, 1, { sourceEnd: 61 })])
    const before = buildTimelineFromStores()
    expect(setStorySpeed('a', 1.4)).toEqual({ status: 'unchanged' })
    expect(buildTimelineFromStores()).toEqual(before)
    expect(steps()).toBe(0)
  })

  it('never adds to a locked track or over a sound that is already there', () => {
    const added = [picture('new', 0, 50), sound('new-sound', 'sound', 0, 50, { linkedGroupId: 'link-new' })]
    load([], TRACKS.map((t) => (t.id === 'sound' ? { ...t, locked: true } : t)))
    expect(insertStoryClips(added, ['new'], 0)).toEqual({ status: 'refused', reason: 'locked' })
    expect([useItemsStore.getState().items.length, steps()]).toEqual([0, 0])
    load([sound('bird', 'sound', 20, 40)])
    expect(insertStoryClips(added, ['new'], 0)).toEqual({ status: 'done' })
    expect([at('new-sound'), at('bird'), on('bird')]).toEqual([0, 20, 'sound'])
    expect(on('new-sound')).not.toBe('sound')
  })

  it('edits the sound with its clip even when Advanced has linked selection off', () => {
    useEditorStore.setState({ linkedSelectionEnabled: false })
    removeStoryClips(['a'])
    expect(useItemsStore.getState().itemById['a-sound']).toBeUndefined()
    expect(useEditorStore.getState().linkedSelectionEnabled).toBe(false)
  })
})

describe('the track the storyboard shows', () => {
  it('is the lowest video track with a picture, not an empty one, a group or a title track', () => {
    const { items } = useItemsStore.getState()
    expect(filmTrackOf({ items, tracks: [...TRACKS, track('empty', 'video', 9)] })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: TRACKS })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: [] })).toBeNull()
  })
})
