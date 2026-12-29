import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { TimelineItem } from '@/types/timeline'
import { useEditorStore } from '@/shared/state/editor'
import { useMediaLibraryStore } from '@/features/media-library/stores/media-library-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores } from '@/features/timeline/stores/timeline-persistence'
import { reorderStoryClip, trimStoryClip } from '../src/storyboard/story-edit'
import { freezeStoryFrame, splitStoryClip } from '../src/storyboard/story-split'
import { TRACKS, at, film, filmOrder, load, picture, sound, steps, title, track } from './story-fixtures'

/** Splitting and holding a frame keep captions and titles on their picture (FL-2495). */

const refuses = vi.hoisted(() => ({ freeze: false, during: null as (() => void) | null }))
const { deleteMedia } = vi.hoisted(() => ({ deleteMedia: vi.fn(async () => undefined) }))
vi.mock('@/features/timeline/stores/actions/item-actions', async (original) => {
  const actions = await original<typeof import('@/features/timeline/stores/actions/item-actions')>()
  return {
    ...actions,
    // The real one reads the frame from the file; this makes the same timeline.
    insertFreezeFrame: async (id: string, frame: number) => {
      const { execute } = await import('@/features/timeline/stores/actions/shared')
      const { applySplitBookkeeping } = await import('@/features/timeline/stores/actions/split-bookkeeping')
      return execute('INSERT_FREEZE_FRAME', () => {
        const store = useItemsStore.getState()
        if (refuses.freeze) return false
        refuses.during?.()
        const parts = store.items.filter((item) => item.id === id || item.linkedGroupId === store.itemById[id]!.linkedGroupId)
        const lanes = new Set(parts.map((item) => item.trackId))
        const later = store.items.filter((item) => lanes.has(item.trackId) && item.from >= frame)
        const split = parts.map((part) => ({ originalId: part.id, originalLinkedGroupId: part.linkedGroupId, result: store._splitItem(part.id, frame)! }))
        applySplitBookkeeping(split)
        store._moveItems([...split.map((entry) => entry.result.rightItem), ...later].map((item) => ({ id: item.id, from: item.from + 60 })))
        store._addItem({ id: 'hold', mediaId: 'still', type: 'image', trackId: 'film', from: frame, durationInFrames: 60, label: 'hold', src: '' } as TimelineItem)
        return true
      })
    },
  }
})

const line = (id: string, from: number, duration: number, clipId: string) =>
  title(id, from, duration, 'captions', { textRole: 'caption', captionSource: { type: 'transcript', clipId, mediaId: `media-${clipId}` } })
const tracks = [track('captions', 'video', -1), ...TRACKS]
const captions = () =>
  useItemsStore.getState().items.filter((item) => item.trackId === 'captions').sort((a, b) => a.from - b.from).map((item) => [item.from, item.durationInFrames])

beforeEach(() => {
  refuses.freeze = false
  refuses.during = null
  useEditorStore.setState({ linkedSelectionEnabled: false })
})

describe('splitting a clip', () => {
  it('gives each half its sound and its captions, as one undo step', () => {
    load([...film(), line('one', 105, 10, 'b'), line('two', 120, 20, 'b'), line('three', 145, 10, 'b')], tracks)
    const before = buildTimelineFromStores()
    expect(splitStoryClip('b', 130)).toEqual({ status: 'done' })
    expect(steps()).toBe(1)
    const second = filmOrder()[2]!
    expect(captions()).toEqual([[105, 10], [120, 10], [130, 10], [145, 10]])
    expect(reorderStoryClip(second, 0)).toEqual({ status: 'done' })
    // The second half is first now, with its captions and its sound.
    expect(captions()).toEqual([[0, 10], [15, 10], [135, 10], [150, 10]])
    expect(useItemsStore.getState().items.filter((item) => item.trackId === 'sound').map((item) => item.from).sort((a, b) => a - b)).toEqual([0, 30, 130, 160])
    useTimelineCommandStore.getState().undo()
    useTimelineCommandStore.getState().undo()
    expect(buildTimelineFromStores()).toEqual(before)
    expect(useEditorStore.getState().linkedSelectionEnabled).toBe(false)
  })

  it('knows whose captions they are when the clip was split in Advanced', () => {
    const half = (id: string, from: number, start: number) => picture(id, from, 50, { mediaId: 'media-a', sourceStart: start, sourceEnd: start + 50 })
    load([half('a', 0, 60), half('a2', 50, 110), line('first', 10, 20, 'a'), line('second', 60, 20, 'a')], tracks)
    reorderStoryClip('a2', 0)
    expect([at('first'), at('second')]).toEqual([60, 10])
    trimStoryClip('a', 'end', -40)
    expect(at('second')).toBe(10)
  })

  it('refuses on a locked track and does nothing outside the clip', () => {
    load(film(), TRACKS.map((t) => (t.id === 'sound' ? { ...t, locked: true } : t)))
    expect(splitStoryClip('b', 130)).toEqual({ status: 'refused', reason: 'locked' })
    load(film())
    expect(splitStoryClip('b', 20)).toEqual({ status: 'refused', reason: 'outside' })
    expect(steps()).toBe(0)
  })
})

describe('holding a frame', () => {
  it('moves the titles and captions of everything after it, and leaves the music', async () => {
    load([...film(), title('on-a', 10, 20), title('on-b', 135, 20), title('on-c', 170, 30), sound('voice', 'voices', 165, 70), line('b-line', 125, 20, 'b'), line('c-line', 165, 10, 'c')],
      [...tracks, track('voices', 'audio', 4)])
    const before = buildTimelineFromStores()
    expect(await freezeStoryFrame('b', 130)).toEqual({ status: 'done' })
    expect([at('c'), at('c-sound'), at('on-a'), at('on-b'), at('on-c'), at('voice'), at('song')]).toEqual([220, 220, 10, 195, 230, 225, 0])
    expect(captions()).toEqual([[125, 5], [190, 15], [225, 10]])
    expect(steps()).toBe(1)
    const after = buildTimelineFromStores()
    useTimelineCommandStore.getState().undo()
    expect(buildTimelineFromStores()).toEqual(before)
    useTimelineCommandStore.getState().redo()
    expect(buildTimelineFromStores()).toEqual(after)
  })
})

it('says so when the frame cannot be held, and when it is outside the clip', async () => {
  load(film())
  refuses.freeze = true
  expect(await freezeStoryFrame('b', 130)).toEqual({ status: 'refused', reason: 'frame' })
  expect(await freezeStoryFrame('b', 20)).toEqual({ status: 'refused', reason: 'outside' })
  expect(steps()).toBe(0)
})

it('takes a held frame back when a caption track was locked while it was read', async () => {
  load([...film(), line('one', 120, 20, 'b')], tracks)
  useMediaLibraryStore.setState({ deleteMedia })
  const lock = () => useItemsStore.getState().setTracks(tracks.map((t) => (t.id === 'captions' ? { ...t, locked: true } : t)))
  const before = buildTimelineFromStores()
  refuses.during = lock
  expect(await freezeStoryFrame('b', 130)).toEqual({ status: 'refused', reason: 'locked' })
  expect(buildTimelineFromStores().items).toEqual(before.items)
  expect(steps()).toBe(0)
  expect(useTimelineCommandStore.getState().canRedo).toBe(false)
  expect(deleteMedia).toHaveBeenCalledExactlyOnceWith('still')
})
