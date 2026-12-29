import { act, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { TimelineTools } from '../src/advanced/timeline-tools'
import { followSelection, openTool, toolOf } from '../src/advanced/tools'
import { useStory } from '../src/storyboard/story-store'
import { at, film, load, title } from './story-fixtures'

const { info } = vi.hoisted(() => ({ info: vi.fn() }))
vi.mock('sonner', () => ({ toast: { info, warning: vi.fn(), dismiss: vi.fn(), error: vi.fn(), success: vi.fn() } }))

/** One panel of tools that follows the selection (FL-2496). */

const tool = () => toolOf(useEditorStore.getState())
const choose = (...ids: string[]) => act(() => useSelectionStore.getState().selectItems(ids))
const goTo = (frame: number) => act(() => usePlaybackStore.getState().setCurrentFrame(frame))
let stop = () => {}
const width = (value: number) => vi.stubGlobal('innerWidth', value)
beforeEach(() => {
  vi.clearAllMocks()
  width(1440)
  load([...film(), title('t', 0, 50)])
  useSelectionStore.getState().clearSelection()
  useEditorStore.getState().setWorkspace('edit')
  useEditorStore.setState({ clipInspectorTab: 'video', leftSidebarOpen: true, rightSidebarOpen: true, activeTab: 'media' })
  stop = followSelection()
})
afterEach(() => {
  stop()
  vi.unstubAllGlobals()
})

describe('the tool panel', () => {
  it('opens Audio for a sound, and leaves it for a title', () => {
    choose('song')
    expect(tool()).toBe('audio')
    choose('t')
    expect(tool()).toBe('edit')
  })

  it('stays on the tool in use while that has something for what is chosen', () => {
    for (const id of ['color', 'motion', 'captions', 'transcript'] as const) {
      openTool(id)
      choose('a')
      expect(tool()).toBe(id)
      choose()
      expect(tool()).toBe(id)
    }
    openTool('audio')
    choose('a', 'b')
    expect(tool()).toBe('audio')
  })

  it('opens Edit for a join and for a marker', () => {
    openTool('captions')
    useSelectionStore.getState().selectTransition('join')
    expect(tool()).toBe('edit')
    openTool('color')
    useSelectionStore.getState().selectMarker('marker')
    expect(tool()).toBe('edit')
  })

  it("follows the editor's own keys, whatever the inspector was left on", () => {
    openTool('color')
    useEditorStore.setState({ clipInspectorTab: 'motion' })
    useEditorStore.getState().setWorkspace('edit')
    expect(tool()).toBe('edit')
    useEditorStore.setState({ rightSidebarOpen: false })
    useEditorStore.getState().setWorkspace('color')
    expect(tool()).toBe('color')
    expect(useEditorStore.getState().rightSidebarOpen).toBe(true)
  })

  it('leaves a motion composition only through its own way out', () => {
    useEditorStore.getState().setWorkspace('motion')
    choose('song')
    expect(tool()).toBe('motion')
    expect(useEditorStore.getState().workspace).toBe('motion')
    openTool('audio')
    expect(useEditorStore.getState().workspace).toBe('audio')
  })

  it('gives the preview its room on a tablet: the media or the panel', () => {
    width(834)
    useEditorStore.setState({ leftSidebarOpen: true, rightSidebarOpen: false })
    openTool('audio')
    expect(useEditorStore.getState()).toMatchObject({ leftSidebarOpen: false, rightSidebarOpen: true })
    useEditorStore.getState().toggleLeftSidebar()
    expect(useEditorStore.getState()).toMatchObject({ leftSidebarOpen: true, rightSidebarOpen: false })
  })
})

describe('split and delete in the toolbar', () => {
  const press = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  beforeEach(() => {
    useStory.setState({ strings: { proSplit: 'Split', proSplitBlocked: 'not here', proDelete: 'Leave', proDeleteClose: 'Close', proDeleteBlocked: 'choose' } })
    render(createElement(TimelineTools))
  })

  it('leaves a gap, or closes it', () => {
    choose('a')
    press(/^Leave/)
    expect(useItemsStore.getState().itemById.a).toBeUndefined()
    expect(at('b')).toBe(100)
    choose('b')
    press(/^Close/)
    expect(useItemsStore.getState().itemById.b).toBeUndefined()
    expect(at('c')).toBe(100)
  })

  it('says why when there is nothing to do, and changes nothing', () => {
    goTo(5000)
    const before = useItemsStore.getState().items
    press(/^Leave/)
    press(/^Close/)
    press(/^Split/)
    expect(info.mock.calls.flat()).toEqual(['choose', 'choose', 'not here'])
    expect(useItemsStore.getState().items).toBe(before)
  })

  it('splits every clip under the playhead', () => {
    goTo(130)
    const before = useItemsStore.getState().items.length
    press(/^Split/)
    expect(useItemsStore.getState().items.length).toBeGreaterThan(before + 1)
  })
})
