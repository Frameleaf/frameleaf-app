import { act, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useMarkersStore } from '@/features/timeline/stores/markers-store'
import { useTimelineStore } from '@/features/timeline/stores/timeline-store'
import { useMaskEditorStore } from '@/features/editor/deps/preview'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { Advanced } from '../src/advanced/advanced'
import { toolHas, toolOf, type ProTool } from '../src/advanced/tools'
import { useStory } from '../src/storyboard/story-store'
import { film, join, load, title } from './story-fixtures'
import { ownLayout } from '../src/own-layout'

/** Advanced Studio with its real panel and inspector on the screen (FL-2496): what is lit is what is shown. */
vi.mock('@/features/editor/components/media-sidebar', () => ({ MediaSidebar: () => null }))
vi.mock('@/features/editor/components/preview-area', () => ({ PreviewArea: () => null }))
vi.mock('@/features/editor/components/audio-meter-panel', () => ({ AudioMeterPanel: () => null }))
vi.mock('@/features/editor/components/captions-panel', () => ({ CaptionsPanel: () => null }))
vi.mock('@/features/editor/components/compose-workspace/compose-layout', () => ({ MotionPreviewArea: () => null, MotionTimelineDock: () => null }))
vi.mock('@/features/editor/components/local-inference-status-pill', () => ({ LocalInferenceStatusPill: () => null }))
vi.mock('@/features/editor/deps/timeline-ui', () => ({ importTimeline: async () => ({ Timeline: () => null }) }))
vi.mock('@/features/editor/deps/timeline-panels', () => ({ importTranscriptEditorPanel: async () => ({ TranscriptEditorPanel: () => null }) }))

const TOOLS: ProTool[] = ['edit', 'color', 'audio', 'motion', 'captions', 'transcript']
const editor = () => useEditorStore.getState()
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)) })
const press = async (tool: ProTool) => { fireEvent.click(document.querySelector(`.fl-pro-rail [data-tool="${tool}"]`)!); await settle() }
const choose = async (...ids: string[]) => { act(() => useSelectionStore.getState().selectItems(ids)); await settle() }
const goTo = async (frame: number) => { act(() => usePlaybackStore.getState().setCurrentFrame(frame)); await settle() }
const chosen = () => useSelectionStore.getState().selectedItemIds
const lit = () => document.querySelector<HTMLElement>('.fl-pro-rail [aria-pressed="true"]')?.dataset.tool
const says = () => screen.queryByText('nothing for this') !== null
const inspecting = () => document.querySelector('.fl-pro-inspector:not([hidden])') !== null

// The classic look's own choice. 2.0 starts from the other one.
const classicMedia = true
let mounted: ReturnType<typeof render>
beforeEach(async () => {
  vi.stubGlobal('innerWidth', 1440)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  localStorage.clear()
  useStory.setState({ strings: { proNothing: 'nothing for this', proPanelWidth: 'how wide' } })
  load([...film(), title('t', 0, 50)], undefined, [join('ab', 'a', 'b')])
  useMarkersStore.setState({ markers: [{ id: 'm', frame: 10, color: '#fff' }] })
  useSelectionStore.getState().clearSelection()
  usePlaybackStore.getState().setCurrentFrame(0)
  editor().setWorkspace('edit')
  // Advanced remembers its own panels until the page is left: here each test is a new page.
  const panels = { leftSidebarOpen: true, rightSidebarOpen: true, leftSidebarReopenedByWorkspace: false }
  const last = ownLayout(true)
  useEditorStore.setState(panels)
  last()
  localStorage.clear()
  useEditorStore.setState({ clipInspectorTab: 'video', leftSidebarOpen: true, rightSidebarOpen: true, propertiesFullColumn: false, mediaFullColumn: classicMedia })
  mounted = render(createElement(TooltipProvider, null, createElement(Advanced, { project: { id: 'p' } } as never)))
  await settle()
})
afterEach(() => vi.unstubAllGlobals())

describe('every tool with every kind of choice', () => {
  const kinds: [string, () => unknown, string[], boolean][] = [
    ['a clip', () => choose('a'), ['a'], false],
    ['a sound', () => choose('song'), ['song'], false],
    ['a title', () => choose('t'), ['t'], false],
    ['a title and a sound', () => choose('t', 'song'), ['t', 'song'], false],
    ['two clips', () => choose('a', 'b'), ['a', 'b'], false],
    ['a join', async () => { act(() => useSelectionStore.getState().selectTransition('ab')); await settle() }, [], true],
    ['a marker', async () => { act(() => useSelectionStore.getState().selectMarker('m')); await settle() }, [], true],
  ]
  for (const tool of TOOLS)
    for (const [name, pick, ids, joinOrMarker] of kinds)
      it(`${tool} pressed with ${name}`, async () => {
        await goTo(5000)
        await pick()
        await press(tool === 'captions' ? 'transcript' : 'captions')
        await press(tool)
        const has = toolHas(tool, ids.map((id) => useItemsStore.getState().itemById[id]!), joinOrMarker)
        expect([lit(), says()]).toEqual([tool, !has])
        if (['edit', 'audio', 'motion'].includes(tool)) expect(inspecting()).toBe(has)
        // Choosing nothing again brings the tool's own start, still on that tool, unless it is Edit's to follow.
        act(() => useSelectionStore.getState().clearSelection())
        await settle()
        expect([lit(), says()]).toEqual([tool, false])
      })

  it('from Edit, a sound opens Audio and the next picture is back in Edit', async () => {
    await choose('song')
    expect(lit()).toBe('audio')
    act(() => useSelectionStore.getState().clearSelection())
    await settle()
    expect([lit(), editor().workspace]).toEqual(['audio', 'audio'])
    await choose('t')
    expect([lit(), says()]).toEqual(['edit', false])
  })
})

describe('Color and the clip under the playhead', () => {
  it('leaves the clip the person chose, so Delete takes that one', async () => {
    await press('color')
    expect(chosen()).toEqual(['a'])
    await choose('b')
    await settle()
    expect(chosen()).toEqual(['b'])
    act(() => useTimelineStore.getState().removeItems([...chosen()]))
    expect(useItemsStore.getState().itemById.b).toBeUndefined()
    expect(useItemsStore.getState().itemById.a).toBeDefined()
  })

  it('leaves several clips, a sound, a join and a marker, also while the film plays', async () => {
    await press('color')
    for (const ids of [['b', 'c'], ['song']]) {
      await choose(...ids)
      await goTo(170)
      await goTo(20)
      expect(chosen()).toEqual(ids)
    }
    act(() => useSelectionStore.getState().selectTransition('ab'))
    await goTo(171)
    expect(useSelectionStore.getState().selectedTransitionId).toBe('ab')
    act(() => useSelectionStore.getState().selectMarker('m'))
    await goTo(21)
    expect(useSelectionStore.getState().selectedMarkerId).toBe('m')
  })

  it('follows the playhead with its own choice, and stops outside Color', async () => {
    await press('color')
    await goTo(170)
    expect(chosen()).toEqual(['c'])
    act(() => useSelectionStore.getState().clearSelection())
    await settle()
    expect(chosen()).toEqual([])
    await goTo(120)
    expect(chosen()).toEqual(['b'])
    await press('edit')
    await goTo(20)
    expect(chosen()).toEqual(['b'])
  })
})

describe('Color after a clip is gone or chosen again', () => {
  it('follows the playhead again when the clip the person chose is deleted', async () => {
    await press('color')
    await choose('b')
    act(() => useTimelineStore.getState().removeItems(['b']))
    await settle()
    await goTo(170)
    expect(chosen()).toEqual(['c'])
  })

  it('knows its own choice again after another tool', async () => {
    await press('color')
    expect(chosen()).toEqual(['a'])
    await press('edit')
    await goTo(120)
    await press('color')
    expect(chosen()).toEqual(['b'])
  })

  it('takes a click on the clip it chose itself for the person’s choice', async () => {
    await press('color')
    expect(chosen()).toEqual(['a'])
    const clip = document.createElement('div')
    clip.dataset.itemId = 'a'
    document.querySelector('.fl-pro-timeline')!.append(clip)
    fireEvent.pointerDown(clip)
    await choose('a')
    await goTo(120)
    expect(chosen()).toEqual(['a'])
  })
})

describe('Graded clips', () => {
  const part = (id: string) => document.querySelector(`.fl-pro-fold [data-testid="${id}"]`)!

  it('leaves the choice to Color when the heading is pressed or its ruler is dragged', async () => {
    await press('color')
    expect(chosen()).toEqual(['a'])
    const fold = document.querySelector<HTMLDetailsElement>('.fl-pro-fold')!
    fireEvent.pointerDown(fold.querySelector('summary')!)
    act(() => { fold.open = true; fireEvent(fold, new Event('toggle')) })
    await vi.waitFor(() => expect(part('color-timeline-scrub-surface')).toBeTruthy())
    fireEvent.pointerDown(part('color-timeline-scrub-surface'))
    await goTo(120)
    expect(chosen()).toEqual(['b'])
  })

  it('takes a press on a clip there for the person’s choice', async () => {
    await press('color')
    const fold = document.querySelector<HTMLDetailsElement>('.fl-pro-fold')!
    act(() => { fold.open = true; fireEvent(fold, new Event('toggle')) })
    await vi.waitFor(() => expect(part('color-timeline-mini-clip')).toBeTruthy())
    const clip = document.querySelector('.fl-pro-fold [data-testid="color-timeline-mini-clip"][aria-label="a"]')!
    fireEvent.pointerDown(clip)
    fireEvent.click(clip)
    await settle()
    await goTo(120)
    expect(chosen()).toEqual(['a'])
  })
})

describe('the classic look', () => {
  const kept = () => Object.fromEntries(Object.keys(localStorage).filter((key) => /^editor:(workspace|properties|media)/.test(key)).sort().map((key) => [key, localStorage.getItem(key)]))
  const layout = () => { const { workspace, activeTab, clipInspectorTab, colorScopesOpen, propertiesFullColumn, mediaFullColumn } = editor(); return { workspace, activeTab, clipInspectorTab, colorScopesOpen, propertiesFullColumn, mediaFullColumn } }

  it('keeps its own layouts, whatever is done here', async () => {
    const before = kept()
    // Under the timeline until the person makes the media full height here.
    expect(editor().mediaFullColumn).toBe(false)
    act(() => editor().toggleMediaFullColumn())
    await press('color')
    await choose('a')
    act(() => { editor().setActiveTab('text'); editor().toggleColorScopesOpen(); editor().toggleColorScopesOpen(); editor().togglePropertiesFullColumn() })
    act(() => editor().setWorkspace('motion'))
    await settle()
    act(() => editor().setClipInspectorTab('effects'))
    await press('color')
    const mine = layout()
    expect(mine).toMatchObject({ workspace: 'color', activeTab: 'text', propertiesFullColumn: true, mediaFullColumn: true })
    expect(kept()).toEqual(before)

    mounted.unmount()
    await settle()
    expect(layout()).toMatchObject({ workspace: 'edit', activeTab: 'media', clipInspectorTab: 'video', colorScopesOpen: false, propertiesFullColumn: false, mediaFullColumn: classicMedia })
    act(() => editor().setWorkspace('color'))
    expect(layout()).toMatchObject({ activeTab: 'effects', colorScopesOpen: true, propertiesFullColumn: true })
    act(() => editor().setWorkspace('edit'))

    // Advanced opens as it was left; Everyday shows the film and forgets nothing of either.
    const everyday = ownLayout(false)
    act(() => editor().setClipInspectorTab('motion'))
    everyday()
    expect(layout()).toMatchObject({ workspace: 'edit', clipInspectorTab: 'video' })
    const leave = ownLayout(true)
    expect(layout()).toEqual(mine)
    leave()
  })

  it('has its panels open as it left them, also where only one has room here', async () => {
    const panels = () => [editor().leftSidebarOpen, editor().rightSidebarOpen]
    mounted.unmount()
    vi.stubGlobal('innerWidth', 834)
    mounted = render(createElement(TooltipProvider, null, createElement(Advanced, { project: { id: 'p' } } as never)))
    await settle()
    expect(panels()).toEqual([true, false])
    await press('color')
    expect(panels()).toEqual([false, true])
    mounted.unmount()
    expect(panels()).toEqual([true, true])
    // Back here, it is the panel that was open.
    const leave = ownLayout(true)
    expect(panels()).toEqual([false, true])
    leave()
  })

  it('leaves Advanced its layout when storage takes nothing', async () => {
    await press('color')
    const store = Storage.prototype.setItem
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'frameleaf:advanced:layout') throw new Error('full')
      store.call(this, key, value)
    })
    await press('audio')
    mounted.unmount()
    const leave = ownLayout(true)
    expect(editor().workspace).toBe('audio')
    refuse.mockRestore()
    act(() => editor().setActiveTab('text'))
    leave()
  })
})

describe('the inspector', () => {
  it('has no two controls with the same key', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await choose('a')
    for (const tab of ['effects', 'video', 'audio', 'video'] as const) {
      act(() => useEditorStore.setState({ clipInspectorTab: tab }))
      await settle()
    }
    for (const tool of ['color', 'audio', 'captions', 'transcript', 'edit'] as const) await press(tool)
    expect(error.mock.calls.filter(([text]) => String(text).includes('same key'))).toEqual([])
    error.mockRestore()
  })
})

describe('what else opens a tool', () => {
  it('gives a shortcut and Edit in Color the same as a press, and the way back', async () => {
    const layout = () => { const { propertiesFullColumn, colorScopesOpen, leftSidebarOpen, rightSidebarOpen, activeTab } = editor(); return { propertiesFullColumn, colorScopesOpen, leftSidebarOpen, rightSidebarOpen, activeTab } }
    const before = layout()
    for (const tool of ['color', 'motion', 'edit'] as const) {
      act(() => editor().setWorkspace(tool))
      await settle()
      expect([toolOf(editor()), layout()]).toEqual([tool, before])
    }
  })

  it('keeps a sound review on the screen or waiting, over ⌥2 and back', async () => {
    await press('audio')
    const review = document.querySelector('[data-voice-music], .fl-pro-inspector h3, .fl-pro-inspector button')!.closest('.fl-pro-inspector')!
    const node = [...review.querySelectorAll('div')].find((div) => !div.hidden && /voice/i.test(div.textContent ?? ''))
    expect(node).toBeDefined()
    act(() => editor().setWorkspace('color'))
    await settle()
    act(() => editor().setWorkspace('audio'))
    await settle()
    expect(node!.isConnected).toBe(true)
  })

  it('has the sound review back when Color chose a clip by itself', async () => {
    await press('audio')
    const voice = () => [...document.querySelectorAll<HTMLElement>('.fl-pro-inspector section[aria-label]')].filter((node) => !node.closest('[hidden]'))
    const [review] = voice()
    expect(review).toBeDefined()
    await press('color')
    expect(chosen()).toEqual(['a'])
    await press('audio')
    expect([chosen(), voice()]).toEqual([[], [review]])
    // A clip the person chose is theirs in Audio too.
    await press('color')
    await choose('b')
    await press('audio')
    expect(chosen()).toEqual(['b'])
  })

  it('changes the panel’s width with the arrow keys, in every tool and in its bounds', async () => {
    await choose('a')
    for (const tool of ['audio', 'color'] as const) {
      await press(tool)
      const edge = screen.getByRole('separator', { name: 'how wide' })
      const at = () => [editor().rightSidebarWidth, Number(edge.getAttribute('aria-valuenow'))]
      const min = Number(edge.getAttribute('aria-valuemin'))
      const max = Number(edge.getAttribute('aria-valuemax'))
      for (const [key, width] of [['Home', min], ['ArrowLeft', min + 10], ['ArrowRight', min], ['ArrowRight', min], ['End', max], ['ArrowLeft', max]] as const) {
        fireEvent.keyDown(edge, { key })
        expect([tool, key, at()]).toEqual([tool, key, [width, width]])
      }
    }
  })

  it('opens Motion from a clip’s animation badge in every tool', async () => {
    for (const tool of TOOLS) {
      await press('motion')
      await choose('a')
      if (tool !== 'motion') await press(tool)
      act(() => { editor().setRightSidebarOpen(true); editor().setClipInspectorTab('motion') })
      await settle()
      expect([tool, lit(), inspecting()]).toEqual([tool, 'motion', true])
    }
  })

  it('leaves a closed panel closed, and the media open on a tablet, when something is chosen', async () => {
    vi.stubGlobal('innerWidth', 834)
    useEditorStore.setState({ leftSidebarOpen: true, rightSidebarOpen: false })
    await choose('song')
    await choose('a')
    expect(editor()).toMatchObject({ leftSidebarOpen: true, rightSidebarOpen: false })
  })

  it('locks the tools while a mask is drawn', async () => {
    const region = () => document.querySelector('.fl-pro-rail')!.closest('[data-interaction-locked]')!.getAttribute('data-interaction-locked')
    expect(region()).toBe('false')
    act(() => useMaskEditorStore.setState({ isEditing: true }))
    expect(region()).toBe('true')
    act(() => useMaskEditorStore.setState({ isEditing: false }))
  })
})
