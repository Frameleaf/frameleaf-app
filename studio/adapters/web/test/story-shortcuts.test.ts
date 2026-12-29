import { fireEvent, renderHook } from '@testing-library/react'
import { useHotkeys } from 'react-hotkeys-hook'
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useSelectionStore } from '@/shared/state/selection'
import { useStoryShortcuts } from '../src/storyboard/story-shortcuts'
import { film, filmOrder, load } from './story-fixtures'

/** The storyboard's keys come before the editor's own (FL-2495). */

beforeEach(() => load(film()))

describe('storyboard shortcuts', () => {
  it('answers before a capturing shortcut of the editor, also after more renders', () => {
    const editors = vi.fn()
    const { rerender } = renderHook(() => {
      useHotkeys('delete', editors, { eventListenerOptions: { capture: true } })
      useStoryShortcuts()
    })
    rerender()
    rerender()
    useSelectionStore.getState().selectItems(['b'])
    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' })
    expect(filmOrder()).toEqual(['a', 'c'])
    expect(editors).not.toHaveBeenCalled()
  })

  it('leaves the key to the editor when no clip of the film is chosen', () => {
    const editors = vi.fn()
    renderHook(() => {
      useHotkeys('delete', editors)
      useStoryShortcuts()
    })
    useSelectionStore.getState().selectItems(['song'])
    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' })
    expect(filmOrder()).toEqual(['a', 'b', 'c'])
    expect(editors).toHaveBeenCalledOnce()
  })
})
