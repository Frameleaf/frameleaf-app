import { afterEach, beforeEach, expect, it } from 'vite-plus/test'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { saveHistorySteps } from '../src/history-dirty'
import { reorderStoryClip } from '../src/storyboard/story-edit'
import { film, filmOrder, load } from './story-fixtures'

let stop = () => {}
beforeEach(() => {
  load(film())
  stop = saveHistorySteps()
})
afterEach(() => stop())

const dirty = () => useTimelineSettingsStore.getState().isDirty
const saved = () => useTimelineSettingsStore.getState().markClean()

it('has something to save after Undo and after Redo', () => {
  reorderStoryClip('a', 2)
  saved()
  useTimelineCommandStore.getState().undo()
  expect([filmOrder(), dirty()]).toEqual([['a', 'b', 'c'], true])
  saved()
  useTimelineCommandStore.getState().redo()
  expect([filmOrder(), dirty()]).toEqual([['b', 'c', 'a'], true])
})

it('has nothing to save when there is nothing to undo, or when the history is emptied', () => {
  reorderStoryClip('a', 2)
  saved()
  useTimelineCommandStore.getState().clearHistory()
  useTimelineCommandStore.getState().undo()
  useTimelineCommandStore.getState().redo()
  expect(dirty()).toBe(false)
})
