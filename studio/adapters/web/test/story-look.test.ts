import { beforeEach, expect, it } from 'vite-plus/test'
import { addEffect } from '@/features/timeline/stores/actions/effect-actions'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { LOOKS, lookOf, setLook } from '../src/storyboard/story-look'
import { reverseStoryClip } from '../src/storyboard/story-edit'
import { TRACKS, film, load, steps } from './story-fixtures'

/** One look at a time, beside whatever effects a clip already has (FL-2495). */

const clip = () => useItemsStore.getState().itemById['a']!
const effects = () => (clip().effects ?? []).map(({ effect }) => effect.gpuEffectType)
const blur = { type: 'gpu-effect' as const, gpuEffectType: 'gpu-gaussian-blur', params: { radius: 3 } }

beforeEach(() => load(film()))

it('changes the look in one undo step and leaves the other effects alone', () => {
  expect(LOOKS).toHaveLength(5)
  addEffect('a', blur)
  setLook('a', 'noir')
  expect([lookOf(clip())?.id, effects(), steps()]).toEqual(['noir', ['gpu-gaussian-blur', 'gpu-grayscale', 'gpu-contrast'], 2])
  setLook('a', 'warm')
  expect([lookOf(clip())?.id, effects(), steps()]).toEqual(['warm', ['gpu-gaussian-blur', 'gpu-sepia', 'gpu-saturation'], 3])
  setLook('a', 'warm')
  expect(steps()).toBe(3)
  setLook('a', null)
  expect([lookOf(clip()), effects()]).toEqual([null, ['gpu-gaussian-blur']])
})

it('never takes away an effect somebody changed', () => {
  setLook('a', 'noir')
  const [first, second] = clip().effects!
  useItemsStore.getState()._updateEffect('a', second!.id, { effect: { ...second!.effect, params: { amount: 1.1 } } })
  expect(lookOf(clip())).toBeNull()
  setLook('a', 'warm')
  expect(clip().effects!.slice(0, 2).map(({ id }) => id)).toEqual([first!.id, second!.id])
})

it('gives a look its own order back when it is chosen again', () => {
  setLook('a', 'noir')
  useItemsStore.getState()._updateItem('a', { effects: [...clip().effects!].reverse() })
  expect(lookOf(clip())?.id).toBe('noir')
  expect(setLook('a', 'noir')).toEqual({ status: 'done' })
  expect(effects()).toEqual(['gpu-grayscale', 'gpu-contrast'])
  expect(setLook('a', 'noir')).toEqual({ status: 'unchanged' })
})

it('refuses a look and playing backwards on a locked track', () => {
  const locked = (id: string) => load(film(), TRACKS.map((track) => (track.id === id ? { ...track, locked: true } : track)))
  locked('film')
  expect(setLook('a', 'warm')).toEqual({ status: 'refused', reason: 'locked' })
  expect(reverseStoryClip('a')).toEqual({ status: 'refused', reason: 'locked' })
  // Its sound would play the other way too; how it looks has nothing to do with that.
  locked('sound')
  expect(reverseStoryClip('a')).toEqual({ status: 'refused', reason: 'locked' })
  expect(steps()).toBe(0)
  expect(setLook('a', 'warm')).toEqual({ status: 'done' })
  load(film())
  // The editor asks how to play a video backwards before it changes anything.
  expect(reverseStoryClip('a')).toEqual({ status: 'done' })
})
