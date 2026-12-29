import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { MediaMetadata } from '@/types/storage'
import { useProjectStore } from '@/features/projects/stores/project-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores } from '@/features/timeline/stores/timeline-persistence'
import { useClipboardStore } from '@/shared/state/clipboard'
import { useSelectionStore } from '@/shared/state/selection'
import { addMediaToFilm, addMusic, addTitleOver, inTurn, nextFilmIndex, pasteIntoFilm } from '../src/storyboard/story-add'
import { TRACKS, at, film, filmOrder, load, overlaps, steps, title } from './story-fixtures'

/** What the storyboard adds goes into the film, or under it, as one undo step (FL-2495). */

let whileReading: (() => void) | null = null
vi.mock('@/features/preview/deps/media-library', () => ({
  resolveMediaUrl: async () => {
    whileReading?.()
    return 'blob:media'
  },
  importMediaLibraryService: async () => ({ mediaLibraryService: { getThumbnailBlobUrl: async () => null } }),
}))

const media = (id: string, mimeType: string, extra: object = {}) =>
  ({ id, mimeType, fileName: id, duration: 2, fps: 30, width: 1920, height: 1080, ...extra }) as unknown as MediaMetadata
const items = () => useItemsStore.getState().items
const undo = () => useTimelineCommandStore.getState().undo()

beforeEach(() => {
  whileReading = null
  load(film())
  useSelectionStore.getState().clearSelection()
})

describe('adding to the film', () => {
  it('puts a video with its sound between two clips and moves the rest along', async () => {
    const before = buildTimelineFromStores()
    expect(await addMediaToFilm(media('new', 'video/mp4', { audioCodec: 'aac' }), 'new', 1)).toEqual({ status: 'done' })
    expect(steps()).toBe(1)
    const clip = items().find((item) => item.mediaId === 'new' && item.type === 'video')!
    const heard = items().find((item) => item.mediaId === 'new' && item.type === 'audio')!
    expect(filmOrder()).toEqual(['a', clip.id, 'b', 'c'])
    expect([clip.from, heard.from, at('b'), at('b-sound'), at('song')]).toEqual([100, 100, 160, 160, 0])
    expect(overlaps()).toEqual([])
    undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('works on the film as it is once the file was read', async () => {
    whileReading = () => useItemsStore.getState().setItems(items().filter((item) => !item.id.startsWith('b') && !item.id.startsWith('c')))
    expect(await addMediaToFilm(media('new', 'image/jpeg'), 'new', 3)).toMatchObject({ status: 'done' })
    expect(filmOrder()[0]).toBe('a')
    expect(filmOrder()).toHaveLength(2)
    expect(overlaps()).toEqual([])
  })

  it('adds nothing to another film opened while the file was read', async () => {
    whileReading = () => useProjectStore.setState({ currentProject: { id: 'another' } as never })
    const missing = { status: 'refused', reason: 'missing' }
    expect(await addMediaToFilm(media('new', 'image/jpeg'), 'new', 0)).toEqual(missing)
    useProjectStore.setState({ currentProject: null })
    expect(await addMusic(media('tune', 'audio/mpeg'), 'tune')).toEqual(missing)
    expect(items()).toHaveLength(7)
    useProjectStore.setState({ currentProject: null })
  })

  it('adds one after another in the order asked for, whatever takes longest', async () => {
    const add = (id: string, wait: number) =>
      inTurn(async () => {
        await new Promise((resolve) => setTimeout(resolve, wait))
        return addMediaToFilm(media(id, 'image/jpeg'), id, nextFilmIndex())
      })
    const failed = inTurn(() => Promise.reject(new Error('unreadable')))
    await Promise.all([expect(failed).rejects.toThrow(), add('first', 20), add('second', 0)])
    const added = filmOrder().slice(3)
    expect(added.map((id) => items().find((item) => item.id === id)!.mediaId)).toEqual(['first', 'second'])
  })

  it('refuses a locked film and leaves it alone', async () => {
    load(film(), TRACKS.map((track) => (track.id === 'film' ? { ...track, locked: true } : track)))
    expect(await addMediaToFilm(media('new', 'image/jpeg'), 'new', 0)).toEqual({ status: 'refused', reason: 'locked' })
    expect(items()).toHaveLength(7)
  })

  it('lays music on a free track, no longer than the film', async () => {
    await addMusic(media('tune', 'audio/mpeg', { duration: 60 }), 'tune')
    const tune = items().find((item) => item.mediaId === 'tune')!
    expect([tune.from, tune.durationInFrames]).toEqual([0, 240])
    expect(overlaps()).toEqual([])
    expect(steps()).toBe(1)
    undo()
    expect(items()).toHaveLength(7)
  })

  it('adds a title over the clip, above everything', () => {
    const title = addTitleOver(useItemsStore.getState().itemById.b!)!
    expect([title.from, title.durationInFrames]).toEqual([100, 60])
    const { tracks } = useItemsStore.getState()
    const order = tracks.find((track) => track.id === title.trackId)!.order
    expect(tracks.every((track) => track.id === title.trackId || track.order > order)).toBe(true)
    expect(steps()).toBe(1)
  })
})

describe('pasting', () => {
  const copy = (...ids: string[]) =>
    useClipboardStore.getState().copyItems(items().filter((item) => ids.includes(item.id)), 0, 'copy')

  it('puts a copied clip and its sound after the chosen one, linked to each other only', () => {
    copy('a', 'a-sound')
    useSelectionStore.getState().selectItems(['b'])
    expect(nextFilmIndex()).toBe(2)
    expect(pasteIntoFilm()).toEqual({ status: 'done' })
    const [, , pasted] = filmOrder()
    const clip = useItemsStore.getState().itemById[pasted!]!
    const heard = items().find((item) => item.type === 'audio' && item.linkedGroupId === clip.linkedGroupId)!
    expect([clip.from, heard.from, at('c')]).toEqual([160, 160, 260])
    expect(clip.linkedGroupId).not.toBe('link-a')
    expect(overlaps()).toEqual([])
  })

  it('puts a title copied with its clip back over the clip, and moves no other', () => {
    load([...film(), title('on-b', 110, 30), title('on-c', 170, 20)])
    copy('b', 'b-sound', 'on-b')
    useSelectionStore.getState().selectItems(['a'])
    expect(pasteIntoFilm()).toMatchObject({ status: 'done' })
    const clip = useItemsStore.getState().itemById[filmOrder()[1]!]!
    const pasted = items().find((item) => item.label === 'on-b' && item.id !== 'on-b')!
    expect([clip.from, pasted.from, at('b'), at('on-b'), at('on-c')]).toEqual([100, 110, 160, 170, 230])
    expect(overlaps()).toEqual([])
    expect(steps()).toBe(1)
  })

  it('leaves the editor to paste what is not from the film, or whose track is gone', () => {
    copy('song')
    expect(pasteIntoFilm()).toBeNull()
    copy('a', 'a-sound')
    load(film().filter((item) => item.trackId !== 'sound'), TRACKS.filter((track) => track.id !== 'sound'))
    expect(pasteIntoFilm()).toBeNull()
  })
})
