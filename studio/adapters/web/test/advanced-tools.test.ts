import { act, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { TimelineTools } from '../src/advanced/timeline-tools'
import { followSelection, gradeUnderPlayhead, openTool, toolOf } from '../src/advanced/tools'
import { useStory } from '../src/storyboard/story-store'
import { TRACKS, at, film, load, title } from './story-fixtures'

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

describe('Color on a clip away from the playhead (FL-2511)', () => {
  const now = () => usePlaybackStore.getState().currentFrame
  const clip = (id: string) => useItemsStore.getState().itemById[id]!

  it('shows the clip being graded, when Color opens and when another clip is chosen', () => {
    goTo(0)
    choose('b')
    const off = gradeUnderPlayhead()
    expect(now()).toBe(clip('b').from)
    expect(useSelectionStore.getState().selectedItemIds).toEqual(['b'])
    choose('c')
    expect(now()).toBe(clip('c').from)
    // Already in sight, or only a sound: the playhead stays.
    goTo(clip('c').from + 5)
    choose('c')
    choose('song')
    expect(now()).toBe(clip('c').from + 5)
    off()
  })

  it('leaves a playing film alone', () => {
    goTo(0)
    choose('b')
    usePlaybackStore.setState({ isPlaying: true })
    gradeUnderPlayhead()()
    usePlaybackStore.setState({ isPlaying: false })
    expect(now()).toBe(0)
  })
})

describe('split and delete in the toolbar', () => {
  const press = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  beforeEach(() => {
    useStory.setState({ strings: { proSplit: 'Split', proSplitBlocked: 'not here', proDelete: 'Leave', proDeleteClose: 'Close', proDeleteBlocked: 'choose', proCloseBlocked: 'choose a clip', proSplitLinked: 'no sound here' } })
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
    expect(info.mock.calls.flat()).toEqual(['choose', 'choose a clip', 'not here'])
    expect(useItemsStore.getState().items).toBe(before)
  })

  it('splits every clip under the playhead', () => {
    goTo(130)
    const before = useItemsStore.getState().items.length
    press(/^Split/)
    expect(useItemsStore.getState().items.length).toBeGreaterThan(before + 1)
  })
  it('says that a track is locked, and keeps the choice', () => {
    load(film(), TRACKS.map((track) => ({ ...track, locked: track.id === 'sound' })))
    const before = useItemsStore.getState().items
    choose('b')
    goTo(130)
    press(/^Leave/)
    press(/^Close/)
    press(/^Split/)
    const locked = ['A locked track is in the way. Unlock it first.', { id: 'locked-edit' }]
    expect(info.mock.calls).toEqual([locked, locked, locked])
    expect(useItemsStore.getState().items).toBe(before)
    expect(useSelectionStore.getState().selectedItemIds).toEqual(['b'])
  })

  it('says so when the sound of a clip is not there to be split', () => {
    load(film().map((item) => (item.id === 'b-sound' ? { ...item, durationInFrames: 20 } : item)).filter((item) => item.id !== 'song'))
    goTo(150)
    press(/^Split/)
    expect(info.mock.calls.flat()).toEqual(['no sound here'])
  })

  it('asks for a clip when a marker is chosen, which leaves no gap to close', () => {
    act(() => useSelectionStore.getState().selectMarker('m'))
    press(/^Close/)
    expect(info.mock.calls.flat()).toEqual(['choose a clip'])
  })
})
