import { describe, expect, it } from 'vite-plus/test'
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { CARD_GAP, cardWidth, dropIndex, momentIn, storyView, storyX } from '../src/storyboard/story-view'

const track = (id: string, order: number, kind: 'video' | 'audio') => ({ id, name: id, order, kind, height: 60, items: [] }) as unknown as TimelineTrack
const item = (id: string, type: string, trackId: string, from: number, length: number, extra = {}) =>
  ({ id, type, trackId, from, durationInFrames: length, label: id, ...extra }) as unknown as TimelineItem

const tracks = [track('titles', 0, 'video'), track('film', 1, 'video'), track('sound', 2, 'audio'), track('songs', 3, 'audio')]
const one = item('one', 'video', 'film', 0, 100, { mediaId: 'm1', linkedGroupId: 'g' })
const two = item('two', 'image', 'film', 100, 50, { mediaId: 'm2' })
const sound = item('sound-one', 'audio', 'sound', 0, 100, { mediaId: 'm1', linkedGroupId: 'g' })
const items = [
  two,
  item('late', 'text', 'titles', 40, 20, { text: 'Late' }),
  item('early', 'text', 'titles', 10, 20, { text: 'Early' }),
  item('caption', 'text', 'titles', 60, 20, { text: 'Said', textRole: 'caption' }),
  item('inset', 'image', 'titles', 110, 20, { mediaId: 'm3' }),
  one,
  sound,
  item('song', 'audio', 'songs', 0, 150, { mediaId: 'm4' }),
]
const linked = { one: [one, sound], 'sound-one': [one, sound] }

describe('what the storyboard draws', () => {
  it('puts the film in order with its titles, overlays, sound, music and transitions', () => {
    const view = storyView({ items, tracks, linked, transitions: [{ id: 't', leftClipId: 'one', rightClipId: 'two' } as Transition] })
    expect(view.clips.map((clip) => clip.id)).toEqual(['one', 'two'])
    expect(view.titles.get('one')?.id).toBe('early')
    expect(view.titles.has('two')).toBe(false)
    expect(view.overlays.get('two')?.id).toBe('inset')
    expect(view.sounds.get('one')?.id).toBe('sound-one')
    expect(view.music.map((entry) => entry.id)).toEqual(['song'])
    expect(view.joins.get('two')?.id).toBe('t')
  })

  it('has an empty row for an empty project', () => {
    const view = storyView({ items: [], tracks, linked: {}, transitions: [] })
    expect([view.clips, view.music]).toEqual([[], []])
  })

  it('places the playhead over the card it plays, and past the last one at its end', () => {
    const width = cardWidth(100 / 30)
    expect(storyX([one, two], 30, 0)).toBe(0)
    expect(storyX([one, two], 30, 50)).toBe(width / 2)
    expect(storyX([one, two], 30, 100)).toBe(width + CARD_GAP)
    expect(storyX([one, two], 30, 999)).toBe(width + CARD_GAP + cardWidth(50 / 30))
  })

  it('counts a drop without the clip itself', () => {
    expect([0, 1, 2, 3, 4].map((before) => dropIndex(before, 1))).toEqual([0, 1, 1, 2, 3])
  })
})

it('looks at a title inside it, however short it is', () => {
  expect([1, 2, 30, 300].map((length) => momentIn(item('t', 'text', 'titles', 30, length)))).toEqual([30, 31, 45, 54])
})
