import { beforeEach, describe, expect, it } from 'vite-plus/test'
import type { TimelineItem } from '@/types/timeline'
import { useEditorStore } from '@/shared/state/editor'
import { getExportableSequence } from '@/features/timeline/stores/actions/export-snapshot'
import { moveItems, rippleDeleteItems } from '@/features/timeline/stores/actions/item-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores, hydrateTimelineStoresFromProject } from '@/features/timeline/stores/timeline-persistence'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import {
  insertStoryClips,
  removeStoryClips,
  reorderStoryClip,
  setStorySpeed,
  trimStoryClip,
} from '../src/storyboard/story-edit'
import { filmTrackOf, forgetFilmTracks } from '../src/storyboard/story-film'
import { TRACKS, at, base, contents, film, filmOrder, join, joins, load, on, picture, sound, steps, title, track } from './story-fixtures'

/**
 * FL-2495: the storyboard reorders the timeline Advanced edits. First what the editor's own moves
 * do today, which is why they cannot be used for it, then the storyboard's move.
 */

const item = (id: string) => useItemsStore.getState().itemById[id]
const lengthOf = (id: string) => item(id)!.durationInFrames
const undo = () => useTimelineCommandStore.getState().undo()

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

  it('keeps the other titles in place when one would hang out past the end of the film', () => {
    load([...film(), title('early', 10, 20), title('middle', 55, 24), title('over-the-cut', 80, 30)])
    expect(reorderStoryClip('a', 2)).toEqual({ status: 'done' })
    expect(['early', 'middle', 'over-the-cut'].map(at)).toEqual([150, 186, 210])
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

describe('changing a clip in the storyboard', () => {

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
    expect(removeStoryClips(['a', 'c'])).toEqual({ status: 'done', left: ['on-c'] })
    expect(filmOrder()).toEqual(['b'])
    expect(useItemsStore.getState().items.map((item) => item.id).sort()).toEqual(['b', 'b-sound', 'on-b', 'on-c', 'song'])
    expect([at('b'), at('b-sound'), at('on-b'), at('on-c'), lengthOf('song')]).toEqual([0, 0, 20, 170, 240])
    expect(steps()).toBe(1)
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
    expect(removeStoryClips(['a', 'b', 'c'])).toEqual({ status: 'done', left: ['on-b', 'on-c'] })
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
    // Already where it goes, over the end of the sound before it.
    load(film().map((item) => (item.id === 'c-sound' ? { ...item, durationInFrames: 100 } as TimelineItem : item)))
    const last = added.map((item) => ({ ...item, from: 240 }) as TimelineItem)
    expect(insertStoryClips(last, ['new'], 3)).toEqual({ status: 'done' })
    expect([at('new-sound'), on('c-sound')]).toEqual([240, 'sound'])
    expect(on('new-sound')).not.toBe('sound')
  })

  it('edits the sound with its clip even when Advanced has linked selection off', () => {
    useEditorStore.setState({ linkedSelectionEnabled: false })
    removeStoryClips(['a'])
    expect(useItemsStore.getState().itemById['a-sound']).toBeUndefined()
    expect(useEditorStore.getState().linkedSelectionEnabled).toBe(false)
  })
})

describe('what an edit must not do to the rest of the project', () => {
  const caption = (id: string, from: number, duration: number, clipId: string) =>
    title(id, from, duration, 'captions', { textRole: 'caption', captionSource: { type: 'transcript', clipId, mediaId: 'm' } })
  const subtitles = (id: string, from: number, duration: number, clipId: string, cues: object[]) =>
    base(id, 'captions', from, duration, { type: 'subtitle', color: '#fff', cues, source: { type: 'transcript', clipId, mediaId: 'm' } })
  const above = (...ids: string[]) => ids.map((id, index) => track(id, 'video', index - ids.length))
  const order = (id: string) => useItemsStore.getState().tracks.find((t) => t.id === on(id))!.order

  it('moves two overlays that are joined by a transition as one', () => {
    load([...film(), picture('p1', 120, 40, { trackId: 'over', linkedGroupId: 'p1' }), picture('p2', 160, 40, { trackId: 'over', linkedGroupId: 'p2' })],
      [...above('over'), ...TRACKS], [{ ...join('t', 'p1', 'p2'), trackId: 'over' }])
    const before = buildTimelineFromStores()
    expect(reorderStoryClip('c', 0)).toEqual({ status: 'done' })
    // Half of the pair lay over c. It ends with the film, as it did not hang out of it before.
    expect([at('b'), at('p1'), at('p2')]).toEqual([180, 160, 200])
    expect(joins()).toEqual(['p1>p2'])
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('keeps the titles over a clip in order and off each other when it gets shorter or faster', () => {
    const titles = () => [...film(), title('one', 5, 15), title('two', 40, 15), title('three', 75, 15)]
    load(titles())
    // Thirty frames are left: they cannot all lie over them, so all go forward by the same amount.
    expect(trimStoryClip('a', 'end', -70)).toEqual({ status: 'done', left: ['two', 'three'] })
    expect(['one', 'two', 'three'].map(at)).toEqual([0, 35, 70])
    expect(new Set(['one', 'two', 'three'].map(on))).toEqual(new Set(['titles']))
    load(titles())
    // They fit: nothing moves.
    expect(trimStoryClip('a', 'end', -10)).toEqual({ status: 'done' })
    expect(['one', 'two', 'three'].map(at)).toEqual([5, 40, 75])
    load(titles())
    // Cut at the start they stay on the picture they were on.
    expect(trimStoryClip('a', 'start', -5)).toEqual({ status: 'done' })
    expect(['one', 'two', 'three'].map(at)).toEqual([0, 35, 70])
    load(titles())
    expect(setStorySpeed('a', 2)).toEqual({ status: 'done' })
    expect(['one', 'two', 'three'].map(at)).toEqual([0, 17, 35])
    load(titles())
    expect(setStorySpeed('a', 4)).toEqual({ status: 'done', left: ['three'] })
    expect(['one', 'two', 'three'].map(at)).toEqual([0, 15, 30])
    load(titles())
    expect(setStorySpeed('a', 0.5)).toEqual({ status: 'done' })
    expect(['one', 'two', 'three'].map(at)).toEqual([10, 80, 150])
  })

  it('leaves what lay over a deleted clip at its time, on its track, and names it', () => {
    load([...film(), title('one', 165, 15), title('two', 185, 15), title('three', 205, 15), sound('voice', 'voices', 170, 50)], [...TRACKS, track('voices', 'audio', 4)])
    expect(removeStoryClips(['c'])).toEqual({ status: 'done', left: ['one', 'two', 'three', 'voice'] })
    expect(['one', 'two', 'three', 'voice'].map(at)).toEqual([165, 185, 205, 170])
    expect(removeStoryClips(['a', 'b'])).toEqual({ status: 'done' })
    expect(['one', 'two', 'three'].map((id) => [at(id), on(id)])).toEqual([[165, 'titles'], [185, 'titles'], [205, 'titles']])
  })

  it('never puts a picture above a title that lay over it', () => {
    load([
      ...film(), title('long', 0, 160), title('name', 170, 40, 'mid'),
      picture('pip', 170, 40, { trackId: 'titles', linkedGroupId: 'pip' }),
    ], [...above('top', 'mid'), ...TRACKS])
    expect(reorderStoryClip('c', 0)).toEqual({ status: 'done' })
    expect([at('pip'), at('name'), at('long')]).toEqual([10, 10, 0])
    expect([on('name'), on('long')]).toEqual(['mid', 'titles'])
    expect(on('pip')).not.toBe('titles')
    expect(order('pip')).toBeGreaterThan(order('name'))
    expect(order('pip')).toBeLessThan(order('long'))
  })

  it('scales captions and subtitles with the speed of their clip', () => {
    load([
      ...film(), caption('b1', 100, 20, 'b'), caption('b2', 130, 30, 'b-sound'), caption('c1', 160, 30, 'c'),
      subtitles('words', 160, 80, 'c', [{ id: 'x', startSeconds: 1, endSeconds: 2, text: 'x', words: [{ text: 'x', startSeconds: 1.2, endSeconds: 1.6 }] }]),
    ].map((item) => (item.id === 'words' ? { ...item, trackId: 'titles' } as TimelineItem : item)), [...above('captions'), ...TRACKS])
    setStorySpeed('b', 2)
    expect(['b1', 'b2', 'c1'].map((id) => [at(id), lengthOf(id), on(id)])).toEqual([[100, 10, 'captions'], [115, 15, 'captions'], [130, 30, 'captions']])
    setStorySpeed('c', 0.5)
    expect([at('c1'), lengthOf('c1'), at('words'), lengthOf('words')]).toEqual([130, 60, 130, 160])
    expect(useItemsStore.getState().itemById['words']).toMatchObject({
      cues: [{ startSeconds: 2, endSeconds: 4, words: [{ startSeconds: 2.4, endSeconds: 3.2 }] }],
    })
  })

  it('stretches linked sound of another length, and refuses when it plays at another speed', () => {
    const with_ = (extra: object) => film().map((item) => (item.id === 'b-sound' ? { ...item, from: 110, durationInFrames: 50, sourceEnd: 110, ...extra } as TimelineItem : item))
    load(with_({}))
    expect(setStorySpeed('b', 2)).toEqual({ status: 'done' })
    expect([at('b-sound'), lengthOf('b-sound')]).toEqual([105, 25])
    expect(useItemsStore.getState().itemById['b-sound']).toMatchObject({ speed: 2, sourceStart: 60, sourceEnd: 110 })
    load(with_({ speed: 1.5 }))
    const before = buildTimelineFromStores()
    expect(setStorySpeed('b', 2)).toEqual({ status: 'refused', reason: 'unsynchronized' })
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('does not make a clip shorter when asked for longer', () => {
    // 100 frames at 30 fps of a clip that is 79 frames at 23.976: one frame over what the editor allows.
    load([picture('a', 0, 100, { sourceStart: 0, sourceEnd: 79, sourceDuration: 79, sourceFps: 23.976 })])
    expect(trimStoryClip('a', 'end', 5)).toEqual({ status: 'unchanged' })
    expect(lengthOf('a')).toBe(100)
  })

  it('trims and deletes the subtitles made from a clip with it', () => {
    const cues = [{ id: '1', startSeconds: 0, endSeconds: 0.5, text: 'early' }, { id: '2', startSeconds: 1, endSeconds: 2, text: 'late' }]
    const load_ = () => load([...film(), subtitles('a-words', 0, 100, 'a', cues), subtitles('b-words', 100, 60, 'b-sound', cues)], [...above('captions'), ...TRACKS])
    load_()
    expect(trimStoryClip('b', 'start', -20)).toEqual({ status: 'done', removedCaptions: ['b-words'] })
    expect([at('b-words'), lengthOf('b-words')]).toEqual([100, 40])
    expect(useItemsStore.getState().itemById['b-words']).toMatchObject({ cues: [{ id: '2', startSeconds: 1 - 20 / 30, endSeconds: 2 - 20 / 30 }] })
    expect(trimStoryClip('a', 'start', -20)).toEqual({ status: 'done', removedCaptions: ['a-words'] })
    expect([at('a-words'), lengthOf('a-words')]).toEqual([0, 80])
    expect(trimStoryClip('a', 'end', -40)).toEqual({ status: 'done' })
    expect(lengthOf('a-words')).toBe(40)
    load_()
    expect(removeStoryClips(['b'])).toEqual({ status: 'done' })
    expect(useItemsStore.getState().itemById['b-words']).toBeUndefined()
  })

  it('looks for a cut with room for a transition, and says when there is none', () => {
    const spare = (c: object, a: object = {}) => film().map((item) => (item.id === 'c' ? { ...item, ...c } : item.id === 'a' ? { ...item, ...a } : item) as TimelineItem)
    const none = { sourceStart: 0, sourceEnd: 80, sourceDuration: 80 }
    // b goes after c, which has nothing to spare; the cut into a then does.
    load(spare(none), TRACKS, [join('t', 'a', 'b')])
    const before = buildTimelineFromStores()
    expect(reorderStoryClip('b', 2)).toEqual({ status: 'done', removedTransitions: ['t'] })
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
    load([...spare(none), picture('d', 240, 50)], TRACKS, [join('t', 'a', 'b')])
    // c>b has no room, but b>d has.
    expect(reorderStoryClip('b', 2)).toEqual({ status: 'done', movedTransitions: ['t'] })
    expect(joins()).toEqual(['b>d'])
    load(spare({ sourceStart: 3, sourceEnd: 83, sourceDuration: 86 }), TRACKS, [join('t', 'a', 'b')])
    expect(reorderStoryClip('b', 2)).toEqual({ status: 'done', shortenedTransitions: ['t'], movedTransitions: ['t'] })
    expect(useTransitionsStore.getState().transitions[0]!.durationInFrames).toBeLessThan(20)
  })

  it('keeps titles and captions on their picture when the first clip starts earlier', () => {
    load([...film(), title('name', 20, 30), caption('line', 10, 20, 'a')], [...above('captions'), ...TRACKS])
    expect(trimStoryClip('a', 'start', 25)).toEqual({ status: 'done' })
    expect([at('a'), at('a-sound'), at('name'), at('line'), at('b')]).toEqual([0, 0, 45, 35, 125])
  })

  it('trims the start of the first clip when its sound ends earlier', () => {
    load(film().map((item) => (item.id === 'a-sound' ? { ...item, durationInFrames: 95, sourceEnd: 155 } as TimelineItem : item)))
    expect(trimStoryClip('a', 'start', -10)).toEqual({ status: 'done' })
    expect([at('a-sound'), lengthOf('a-sound'), at('b')]).toEqual([0, 85, 90])
    // The end of the sound was five frames inside the picture: that much goes first.
    expect(trimStoryClip('a', 'end', -10)).toEqual({ status: 'done' })
    expect([lengthOf('a'), lengthOf('a-sound')]).toEqual([80, 80])
  })

  it('leaves the unsaved mark and the undo steps alone when it refuses late', () => {
    const items = film().map((item) => (item.id === 'c-sound' ? { ...item, trackId: 'fixed' } as TimelineItem : item))
    load(items, [...TRACKS, track('fixed', 'audio', 4, { locked: true })])
    useTimelineSettingsStore.getState().markClean()
    expect(removeStoryClips(['b'])).toEqual({ status: 'refused', reason: 'locked' })
    expect(useTimelineSettingsStore.getState().isDirty).toBe(false)
  })

  it('puts everything back when the editor throws halfway', () => {
    const { _moveItems } = useItemsStore.getState()
    useTimelineSettingsStore.getState().markClean()
    const before = buildTimelineFromStores()
    useItemsStore.setState({ _moveItems: () => { throw new Error('halfway') } })
    try {
      expect(() => trimStoryClip('a', 'end', -20)).toThrow('halfway')
    } finally {
      useItemsStore.setState({ _moveItems })
    }
    expect(buildTimelineFromStores()).toEqual(before)
    expect([steps(), useTimelineSettingsStore.getState().isDirty]).toEqual([0, false])
  })

  it('takes only the speeds the editor allows, and gives the length back', () => {
    for (const speed of [0, -1, 100, 0.01, Number.NaN]) {
      expect(setStorySpeed('a', speed)).toEqual({ status: 'refused', reason: 'speed' })
    }
    expect(steps()).toBe(0)
    load([picture('a', 0, 61, { sourceEnd: 121 })])
    expect(setStorySpeed('a', 2)).toEqual({ status: 'done' })
    expect(setStorySpeed('a', 2)).toEqual({ status: 'unchanged' })
    expect(steps()).toBe(1)
    load([picture('a', 0, 99, { sourceStart: 0, sourceEnd: 79, sourceDuration: 200, sourceFps: 23.976 })])
    for (const speed of [2, 1, 4, 1, 0.3, 1]) {
      setStorySpeed('a', speed)
    }
    expect(lengthOf('a')).toBe(99)
  })
})

describe('what an edit has to tell', () => {
  const added = () => [picture('new', 0, 50)]
  const withCaptions = [track('captions', 'video', -1), ...TRACKS]
  const caption = (id: string, from: number, duration: number, clipId: string) =>
    title(id, from, duration, 'captions', { textRole: 'caption', captionSource: { type: 'transcript', clipId, mediaId: 'm' } })

  it('leaves music that covers a whole clip at its time, and takes a recorded voice-over along', () => {
    const take = 'voiceover-2026-12-29_10-11-12.webm'
    for (const [label, from] of [['song.mp3', 0], [take, 50], ['voiceover-mine.webm', 0]] as const) {
      load([picture('a', 0, 200, { sourceEnd: 260 }), sound('under', 'music', 0, 200, { label })])
      expect(insertStoryClips(added(), ['new'], 0)).toEqual({ status: 'done' })
      expect([at('a'), at('under')], label).toEqual([50, from])
      load([picture('a', 0, 200, { sourceEnd: 260 }), picture('b', 200, 100), sound('under', 'music', 0, 200, { label })])
      reorderStoryClip('b', 0)
      expect(at('under'), label).toBe(from * 2)
    }
    // Two clips covered, one of them deleted: still the music.
    load(film().filter((one) => one.id !== 'c' && one.id !== 'c-sound'))
    removeStoryClips(['b'])
    insertStoryClips(added(), ['new'], 0)
    expect(at('song')).toBe(0)
    // A take that covers several clips belongs to none of them.
    load([...film(), sound('long', 'voices', 0, 170, { label: take })], [...TRACKS, track('voices', 'audio', 4)])
    reorderStoryClip('c', 0)
    expect(at('long')).toBe(0)
  })

  it('gives linked sound of the same media back exactly after any speed', () => {
    const inStep = () => film().map((one) => (one.id === 'b-sound' ? { ...one, mediaId: 'media-b', from: 107, durationInFrames: 45, sourceStart: 67, sourceEnd: 112 } as TimelineItem : one))
    for (const speed of [16, 7, 4, 3, 2, 0.3, 0.1]) {
      load(inStep())
      expect(setStorySpeed('b', speed)).toEqual({ status: 'done' })
      expect(setStorySpeed('b', 1)).toEqual({ status: 'done' })
      expect([at('b-sound'), lengthOf('b-sound'), at('b'), lengthOf('b')], String(speed)).toEqual([107, 45, 100, 60])
      expect(item('b-sound')).toMatchObject({ speed: 1, sourceStart: 67, sourceEnd: 112 })
    }
    // Backwards the picture starts at the end of its source.
    load(inStep().map((one) => (one.id.startsWith('b') ? { ...one, isReversed: true, ...(one.id === 'b-sound' && { from: 108 }) } as TimelineItem : one)))
    setStorySpeed('b', 16)
    setStorySpeed('b', 1)
    expect([at('b-sound'), lengthOf('b-sound')]).toEqual([108, 45])
    // Moved against its picture on purpose, it stays that far apart.
    load(inStep().map((one) => (one.id === 'b-sound' ? { ...one, from: 112 } as TimelineItem : one)))
    setStorySpeed('b', 2)
    expect(at('b-sound')).toBe(106)
  })

  it('keeps every keyframe while the clip has frames for them, and says when it has not', () => {
    const keys = (...frames: number[]) => useKeyframesStore.getState().setKeyframes([
      { itemId: 'b', properties: [{ property: 'opacity', keyframes: frames.map((frame) => ({ id: `k${frame}`, frame, value: frame, easing: 'linear' })) }] },
    ] as never)
    const now = () => useKeyframesStore.getState().keyframesByItemId['b']!.properties[0]!.keyframes.map((k) => [k.value, k.frame])
    load(film())
    keys(0, 2, 4, 59, 70)
    expect(setStorySpeed('b', 10)).toEqual({ status: 'done' })
    // The one a trim had left past the end stays past it.
    expect(now()).toEqual([[0, 0], [2, 1], [4, 2], [59, 5], [70, 7]])
    load(film())
    keys(56, 57, 58, 59)
    setStorySpeed('b', 10)
    expect(now()).toEqual([[56, 2], [57, 3], [58, 4], [59, 5]])
    load(film())
    keys(1, 2, 3, 4, 5, 6, 7)
    const before = buildTimelineFromStores()
    expect(setStorySpeed('b', 10)).toEqual({ status: 'done', removedKeyframes: ['b'] })
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('never puts a transition on a cut away from both its clips', () => {
    const full = (id: string, from: number, tail = 0) => picture(id, from, 50, { sourceStart: 0, sourceEnd: 50, sourceDuration: 50 + tail })
    load([picture('a', 0, 50), full('b', 50), full('c', 100), full('d', 150), picture('e', 200, 50), picture('f', 250, 50)], TRACKS, [join('t', 'a', 'b')])
    expect(reorderStoryClip('b', 2)).toEqual({ status: 'done', removedTransitions: ['t'] })
    // Nothing to spare in what came between: the cut after it, and the result says so.
    load(film(), TRACKS, [join('t', 'a', 'b')])
    expect(insertStoryClips([full('new', 0)], ['new'], 1)).toEqual({ status: 'done', movedTransitions: ['t'] })
    expect(joins()).toEqual(['b>c'])
  })

  it('names captions a trim removes or shortens', () => {
    load([...film(), caption('gone', 105, 10, 'b'), caption('cut', 115, 20, 'b'), caption('whole', 140, 10, 'b')], withCaptions)
    expect(trimStoryClip('b', 'start', -20)).toEqual({ status: 'done', removedCaptions: ['gone', 'cut'] })
    expect([item('gone'), at('cut'), lengthOf('cut'), at('whole')]).toEqual([undefined, 100, 15, 120])
  })

  it('trims a clip past the end of its short sound, which goes and is named', () => {
    load(film().map((one) => (one.id === 'a-sound' ? { ...one, durationInFrames: 20, sourceEnd: 80 } as TimelineItem : one)))
    const before = buildTimelineFromStores()
    expect(trimStoryClip('a', 'start', -50)).toEqual({ status: 'done', cutSound: ['a-sound'] })
    expect([lengthOf('a'), item('a-sound'), at('b')]).toEqual([50, undefined, 50])
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('deletes and trims the first clip when the next sound starts early, cutting what is before the start', () => {
    const early = () => film().map((one) => (one.id === 'b-sound' ? { ...one, trackId: 'early', from: 90, durationInFrames: 70, sourceStart: 50, sourceEnd: 120 } as TimelineItem : one))
    const tracks = [...TRACKS, track('early', 'audio', 4)]
    load(early(), tracks)
    const before = buildTimelineFromStores()
    expect(removeStoryClips(['a'])).toEqual({ status: 'done', cutSound: ['b-sound'] })
    expect([at('b'), at('b-sound'), lengthOf('b-sound'), at('c'), at('song')]).toEqual([0, 0, 60, 60, 0])
    expect(item('b-sound')).toMatchObject({ sourceStart: 60, sourceEnd: 120 })
    expect(steps()).toBe(1)
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
    expect(trimStoryClip('a', 'end', -96)).toEqual({ status: 'done', cutSound: ['b-sound'] })
    expect([lengthOf('a'), at('b'), at('b-sound'), lengthOf('b-sound')]).toEqual([4, 4, 0, 64])
    // Moving it to the front would cut it too, and moving it back would not give it back: refused.
    load(early(), tracks)
    expect(reorderStoryClip('b', 0)).toEqual({ status: 'refused', reason: 'before-start' })
    load(early(), tracks.map((one) => (one.id === 'early' ? { ...one, locked: true } : one)))
    expect(removeStoryClips(['a'])).toEqual({ status: 'refused', reason: 'locked' })
  })
})

describe('empty space, overlaps and cuts after an edit', () => {
  it('keeps every empty space when a clip is deleted, the first one too', () => {
    const spaced = () => [picture('a', 0, 50), picture('b', 60, 40), picture('c', 120, 30)]
    load(spaced())
    expect(removeStoryClips(['a'])).toEqual({ status: 'done' })
    expect([at('b'), at('c')]).toEqual([10, 70])
    load(spaced())
    removeStoryClips(['b'])
    expect([at('a'), at('c')]).toEqual([0, 80])
    load(spaced())
    removeStoryClips(['a', 'b'])
    expect(at('c')).toBe(30)
  })

  it('moves a title apart that comes to lie on another, also when a long one lies over both', () => {
    const titles = () => ({ long: title('long', 0, 100), early: title('early', 0, 10), late: title('late', 20, 10) })
    const clips = [picture('a', 0, 20), picture('b', 20, 80)]
    for (const names of [['long', 'early', 'late'], ['late', 'early', 'long'], ['early', 'long', 'late']] as const) {
      load([...clips, ...names.map((name) => titles()[name])])
      expect(trimStoryClip('a', 'end', -15), names.join()).toEqual({ status: 'done' })
      expect([at('long'), at('early'), at('late')]).toEqual([0, 0, 5])
      expect(on('early')).not.toBe(on('late'))
      // What was in front of the long one, or behind it, still is; the two short ones never showed at once.
      const depth = (id: string) => useItemsStore.getState().tracks.find((one) => one.id === on(id))!.order
      const front = (a: string, b: string) => depth(a) < depth(b) || (depth(a) === depth(b) && useItemsStore.getState().items.findIndex((one) => one.id === a) > useItemsStore.getState().items.findIndex((one) => one.id === b))
      for (const short of ['early', 'late'] as const) {
        expect(front('long', short), `long over ${short} of ${names.join()}`).toBe(names.indexOf('long') > names.indexOf(short))
      }
    }
  })

  it('takes a transition to the other cut of the clip that stays when one of its two is deleted', () => {
    load(film(), TRACKS, [join('t', 'a', 'b')])
    expect(removeStoryClips(['a'])).toEqual({ status: 'done', movedTransitions: ['t'] })
    expect(joins()).toEqual(['b>c'])
    load(film(), TRACKS, [join('t', 'b', 'c')])
    expect(removeStoryClips(['c'])).toEqual({ status: 'done', movedTransitions: ['t'] })
    expect(joins()).toEqual(['a>b'])
  })

  it('tries the cuts beside it before a transition goes whose own cut has no room left', () => {
    // Made longer at its end, a has nothing to spare there; b has, at the cut after it.
    const spare = (id: string, from: number, tail: number) => picture(id, from, 50, { sourceStart: 100, sourceEnd: 150, sourceDuration: 150 + tail })
    load([spare('a', 0, 30), spare('b', 50, 100), spare('c', 100, 100)], TRACKS, [join('t', 'a', 'b')])
    expect(trimStoryClip('a', 'end', 30)).toEqual({ status: 'done', movedTransitions: ['t'] })
    expect(joins()).toEqual(['b>c'])
  })

  it('places linked sound by the speed the editor stores, so that going back is exact', () => {
    const short = () => [
      picture('a', 0, 100),
      picture('b', 100, 55, { sourceStart: 0, sourceEnd: 55 }),
      sound('b-sound', 'sound', 145, 8, { linkedGroupId: 'link-b', mediaId: 'media-b', sourceStart: 45, sourceEnd: 53 }),
    ]
    load(short())
    expect(setStorySpeed('b', 16)).toEqual({ status: 'done' })
    expect(item('b')).toMatchObject({ durationInFrames: 3, speed: 16 })
    expect(setStorySpeed('b', 1)).toEqual({ status: 'done' })
    expect([at('b'), lengthOf('b'), at('b-sound'), lengthOf('b-sound')]).toEqual([100, 55, 145, 8])
  })
})

describe('the track the storyboard shows', () => {
  it('stays the film when its last clip is deleted, whatever lies on another track', () => {
    const tracks = [track('over', 'video', 0), track('main', 'video', 1)]
    load([picture('p', 0, 10, { trackId: 'over' }), picture('a', 0, 100, { trackId: 'main' })], tracks)
    expect(removeStoryClips(['a'])).toEqual({ status: 'done', left: ['p'] })
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('main')
    // Another project's lowest picture is its film.
    expect(filmTrackOf({ items: [picture('p', 0, 10, { trackId: 'x' })], tracks: [track('x', 'video', 0), track('y', 'video', 1)] })!.id).toBe('x')
  })

  it('stays in its layer group when its last clip is deleted', () => {
    const tracks = [track('pip', 'video', 0), track('group', 'video', 1, { isGroup: true }), track('inner', 'video', 2, { parentTrackId: 'group' })]
    load([picture('p', 0, 10, { trackId: 'pip' }), picture('a', 0, 100, { trackId: 'inner' })], tracks)
    expect(removeStoryClips(['a'])).toEqual({ status: 'done', left: ['p'] })
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('inner')
    undo()
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('inner')
  })

  it('is found again in another project whose tracks have the same ids', () => {
    const tracks = [track('v2', 'video', 0), track('v1', 'video', 1)]
    load([picture('a', 0, 100, { trackId: 'v1' })], tracks)
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('v1')
    const settings = useTimelineSettingsStore.getState()
    forgetFilmTracks()
    // The project before is still there, and is asked about, until the next one has loaded.
    filmTrackOf(useItemsStore.getState())
    settings.setTimelineLoading(true)
    load([picture('b', 0, 100, { trackId: 'v2' })], tracks)
    filmTrackOf(useItemsStore.getState())
    settings.setTimelineLoading(false)
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('v2')
    // And that one is remembered from then on, though nobody asked while it had a clip.
    load([picture('p', 0, 10, { trackId: 'v1' })], tracks)
    expect(filmTrackOf(useItemsStore.getState())!.id).toBe('v2')
  })

  it('is the film inside a layer group, not the picture in picture above it', () => {
    const tracks = [track('pip', 'video', 0), track('group', 'video', 1, { isGroup: true }), track('film', 'video', 2, { parentTrackId: 'group' })]
    const items = [picture('p', 0, 10, { trackId: 'pip' }), picture('a', 0, 100)]
    expect(filmTrackOf({ items, tracks })!.id).toBe('film')
  })

  it('is the lowest video track with a picture, not an empty one, a group or a title track', () => {
    const { items } = useItemsStore.getState()
    expect(filmTrackOf({ items, tracks: [...TRACKS, track('empty', 'video', 9)] })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: TRACKS })!.id).toBe('film')
    expect(filmTrackOf({ items: [], tracks: [] })).toBeNull()
  })
})
