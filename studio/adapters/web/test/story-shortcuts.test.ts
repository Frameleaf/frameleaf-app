import { fireEvent, renderHook } from '@testing-library/react'
import { useHotkeys } from 'react-hotkeys-hook'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { HOTKEY_OPTIONS } from '@/config/hotkeys'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { useClipboardStore } from '@/shared/state/clipboard'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { buildTimelineFromStores } from '@/features/timeline/stores/timeline-persistence'
import { trimStoryClip } from '../src/storyboard/story-edit'
import { useStoryShortcuts } from '../src/storyboard/story-shortcuts'
import { useStory } from '../src/storyboard/story-store'
import { at, film, filmOrder, load, steps, title, TRACKS } from './story-fixtures'

const { warning } = vi.hoisted(() => ({ warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning, dismiss: vi.fn(), error: vi.fn(), success: vi.fn() } }))

/** The storyboard's keys come before the editor's own (FL-2495). */

beforeEach(() => {
  vi.clearAllMocks()
  useClipboardStore.getState().clearItemsClipboard()
  useStory.setState({ strings: { storyLocked: 'locked' } })
  load(film())
})
// Deleting moves the focus 50 ms later; the page has to be there still.
afterAll(() => new Promise((done) => setTimeout(done, 60)))
const press = (key: string, extra: object = {}) =>
  fireEvent.keyDown(document.body, { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, ...extra })
const cut = () => press('x', { ctrlKey: true, metaKey: true })
const exists = (id: string) => useItemsStore.getState().itemById[id] !== undefined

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

/** "Every button does it or says why": what is chosen besides a clip never makes Delete or Cut do nothing. */
describe('while something else has the keyboard', () => {
  afterEach(() => (document.body.innerHTML = ''))
  const keys: Array<[string, object?]> = [['Delete'], ['Backspace'], ['s'], ['x', { ctrlKey: true, metaKey: true }], ['v', { ctrlKey: true, metaKey: true }]]

  it.each([
    ['Settings', '<div role="dialog" data-state="open"><button>Close</button></div>'],
    ['Shortcuts', '<div role="dialog" data-state="open"><div tabindex="0">S</div></div>'],
    ['a menu', '<div role="menu" data-state="open"><div role="menuitem" tabindex="-1">Trim</div></div>'],
    ['a text field', '<input />'],
    ['words being typed in place', '<div contenteditable="true"></div>'],
  ])('leaves the film alone behind %s', (_name, html) => {
    useStory.setState({ on: true })
    document.body.innerHTML = html
    const editors = vi.fn()
    renderHook(() => {
      // The editor's own shortcuts, as it registers them.
      useHotkeys('delete', editors, { ...HOTKEY_OPTIONS })
      useStoryShortcuts()
    })
    useSelectionStore.getState().selectItems(['b'])
    usePlaybackStore.setState({ currentFrame: 130 })
    const target = document.querySelector<HTMLElement>('input, [contenteditable], [tabindex], button')!
    if (target.hasAttribute('contenteditable')) Object.defineProperty(target, 'isContentEditable', { value: true })
    target.focus()
    for (const [key, extra] of keys) fireEvent.keyDown(target, { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, ...extra })
    expect(filmOrder()).toEqual(['a', 'b', 'c'])
    expect(steps()).toBe(0)
    expect(editors).not.toHaveBeenCalled()
  })

  it('leaves the editor its own keys in the classic Studio', () => {
    useStory.setState({ on: false })
    document.body.innerHTML = '<div role="dialog" data-state="open"><button>Close</button></div>'
    const editors = vi.fn()
    renderHook(() => useHotkeys('delete', editors, { ...HOTKEY_OPTIONS }))
    fireEvent.keyDown(document.querySelector('button')!, { key: 'Delete', code: 'Delete' })
    expect(editors).toHaveBeenCalledOnce()
  })
})

describe('deleting and cutting more than a clip', () => {
  const caption = title('said', 105, 20, 'titles', {
    textRole: 'caption', captionSource: { type: 'transcript', clipId: 'b', mediaId: 'media-b' },
  })
  const choose = (...ids: string[]) => {
    renderHook(() => useStoryShortcuts())
    useSelectionStore.getState().selectItems(ids)
  }

  it('deletes a clip chosen with its linked sound, as Advanced chooses it', () => {
    choose('b', 'b-sound')
    press('Delete')
    expect(filmOrder()).toEqual(['a', 'c'])
    expect(exists('b-sound')).toBe(false)
    expect(at('c')).toBe(100)
  })

  it('deletes a clip and a title over another clip in one step', () => {
    load([...film(), title('on-a', 10, 30)])
    const before = buildTimelineFromStores()
    choose('b', 'on-a')
    press('Delete')
    expect(filmOrder()).toEqual(['a', 'c'])
    expect(exists('on-a')).toBe(false)
    expect(steps()).toBe(1)
    useTimelineCommandStore.getState().undo()
    expect(buildTimelineFromStores()).toEqual(before)
  })

  it('deletes the title of the deleted clip itself, without calling it left over', () => {
    load([...film(), title('on-b', 110, 30), title('stays', 120, 10, 'more')], [{ ...TRACKS[0]!, id: 'more', order: -1 }, ...TRACKS])
    choose('b', 'on-b')
    press('Delete')
    expect([exists('on-b'), exists('stays')]).toEqual([false, true])
  })

  it('leaves the clip whose sound alone was chosen with another clip', () => {
    choose('a', 'c-sound')
    press('Delete')
    expect(filmOrder()).toEqual(['b', 'c'])
    expect(exists('c-sound')).toBe(false)
  })

  it('cuts a clip with its title and captions, and pastes all of it', () => {
    load([...film(), title('on-b', 110, 30, 'more'), caption], [{ ...TRACKS[0]!, id: 'more', order: -1 }, ...TRACKS])
    choose('b', 'b-sound', 'on-b')
    cut()
    expect(filmOrder()).toEqual(['a', 'c'])
    expect(['b-sound', 'on-b', 'said'].map(exists)).toEqual([false, false, false])
    press('v', { ctrlKey: true, metaKey: true })
    const items = useItemsStore.getState().items
    const pasted = items.find((item) => item.mediaId === 'media-b' && item.type === 'video')!
    expect(filmOrder()).toContain(pasted.id)
    expect(items.filter((item) => item.linkedGroupId === pasted.linkedGroupId).map((item) => item.type).sort()).toEqual(['audio', 'video'])
    expect(items.find((item) => item.type === 'text' && item.textRole === 'caption')).toMatchObject({
      from: pasted.from + 5, captionSource: { clipId: pasted.id },
    })
    expect(items.some((item) => item.label === 'on-b')).toBe(true)
  })

  it('cuts nothing from a locked track, says why, and keeps the clipboard', () => {
    load(film(), TRACKS.map((track) => (track.id === 'sound' ? { ...track, locked: true } : track)))
    choose('b')
    cut()
    expect(filmOrder()).toEqual(['a', 'b', 'c'])
    expect(warning).toHaveBeenCalledExactlyOnceWith('locked', expect.anything())
    expect(useClipboardStore.getState().itemsClipboard).toBeNull()
  })
})

it('moves the clips after a trimmed one along and keeps the empty space between them', () => {
  load(film().map((item) => (item.from >= 160 ? { ...item, from: item.from + 40 } : item)))
  expect(trimStoryClip('b', 'end', -10)).toEqual({ status: 'done' })
  expect(at('c')).toBe(190)
})
