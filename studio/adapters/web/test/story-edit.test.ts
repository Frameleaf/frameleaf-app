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
import { filmClipsOf, filmTrackOf, reorderStoryClip } from '../src/storyboard/story-edit'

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

describe('the track the storyboard shows', () => {
  it('is the lowest video track with a picture, not an empty one, a group or a title track', () => {
    const { items } = useItemsStore.getState()
    expect(filmTrackOf({ items, tracks: [...TRACKS, track('empty', 'video', 9)] })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: TRACKS })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: [] })).toBeNull()
  })
})
