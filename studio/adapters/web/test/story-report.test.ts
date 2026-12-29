import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { removeStoryClips, reorderStoryClip } from '../src/storyboard/story-edit'
import { reportStory } from '../src/storyboard/story-report'
import { at, film, filmOrder, load, title } from './story-fixtures'

/** What the storyboard tells about an edit (FL-2495). */

type Shown = { description?: string; action: { onClick: () => void }; cancel?: { onClick: () => void } }
const { info, warning, dismiss } = vi.hoisted(() => ({ info: vi.fn(() => 'shown'), warning: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast: { info, warning, dismiss } }))
vi.mock('../src/storyboard/story-store', () => ({ storyText: (name: string, values?: { count: number }) => (values?.count ? `${name} ${values.count}` : name) }))
const last = () => (info.mock.calls.at(-1) as unknown as [string, Shown])

beforeEach(() => vi.clearAllMocks())

it('says nothing about an edit that changed only what was asked', () => {
  load(film())
  expect(reportStory(reorderStoryClip('c', 0))).toBe(true)
  expect(reportStory({ status: 'unchanged' })).toBe(false)
  expect(reportStory({ status: 'refused', reason: 'missing' })).toBe(false)
  expect([info, warning].flatMap((mock) => mock.mock.calls)).toEqual([])
})

it('names each thing that was lost or moved, and each reason', () => {
  const ids = ['x', 'y']
  reportStory({ status: 'done', left: ids, removedTransitions: ids, shortenedTransitions: ids, movedTransitions: ids, removedCaptions: ids, cutSound: ids, removedKeyframes: ids })
  expect([last()[0], last()[1].description]).toEqual([
    'storyCaptionsCut 2', 'storySoundCut 2 storyLeft 2 storyTransitionRemoved 2 storyTransitionMoved 2 storyTransitionShorter 2 storyKeyframesLost 2',
  ])
  for (const [reason, text] of [['locked', 'storyLocked'], ['before-start', 'storyBeforeStart'], ['speed', 'storySpeedRefused'], ['unsynchronized', 'storyUnsynchronized'], ['outside', 'storySplitHint'], ['frame', 'storyFreezeRefused']] as const) {
    expect(reportStory({ status: 'refused', reason })).toBe(false)
    expect(warning).toHaveBeenLastCalledWith(text, expect.anything())
  }
})

it('offers Undo and Remove for the titles of a deleted clip, until something else changes', () => {
  const start = () => {
    load([...film(), title('on-c', 170, 40)])
    reportStory(removeStoryClips(['c']))
  }
  start()
  expect(last()[0]).toBe('storyLeft 1')
  last()[1].action.onClick()
  expect(filmOrder()).toEqual(['a', 'b', 'c'])
  expect(dismiss).toHaveBeenCalledWith('shown')

  start()
  last()[1].cancel!.onClick()
  expect(useItemsStore.getState().itemById['on-c']).toBeUndefined()
  expect(useTimelineCommandStore.getState().undoStack).toHaveLength(2)
  useTimelineCommandStore.getState().undo()
  expect(at('on-c')).toBe(170)

  start()
  dismiss.mockClear()
  reorderStoryClip('b', 0)
  expect(dismiss).toHaveBeenCalledTimes(1)
})
