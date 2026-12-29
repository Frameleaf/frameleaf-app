import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { StudioAssetRef, StudioLibraryFacets } from '@frameleaf/host/host-contract'
import { getLibraryPanel } from '@/features/media-library/library-panel-registry'
import { getMediaDragData, clearMediaDragData } from '@/features/media-library/utils/drag-data-cache'
import { useMediaLibraryStore } from '@/features/media-library/stores/media-library-store'
import type { MediaMetadata } from '@/types/storage'
import {
  LIBRARY_ADOPT_TIMEOUT_MS,
  LIBRARY_SEARCH_DEBOUNCE_MS,
  LibraryFinderPanel,
  createAdopter,
  createLibraryFinder,
  monthLabel,
  type LibraryFinderHost,
} from '../src/library-finder'
import { useStory } from '../src/storyboard/story-store'

const { added, success } = vi.hoisted(() => ({ added: [] as string[], success: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success, warning: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../src/storyboard/story-add', async (original) => ({
  ...(await original<typeof import('../src/storyboard/story-add')>()),
  addMediaToFilm: async ({ id }: { id: string }) => {
    added.push(id)
    return { status: 'done' }
  },
}))

;(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const PERSON = '11111111-1111-4111-8111-111111111111'
const asset = (id: string, kind: 'image' | 'video' = 'image'): StudioAssetRef => ({
  id,
  kind,
  name: `${id}.${kind === 'video' ? 'mp4' : 'jpg'}`,
  duration: kind === 'video' ? { num: 25, den: 2 } : null,
  thumbnailUrl: `/api/assets/${id}/thumbnail`,
  previewUrl: `/api/assets/${id}/thumbnail?size=preview`,
  playbackUrl: kind === 'video' ? `/api/assets/${id}/video/playback` : null,
  isOffline: false,
})
const BEACH = asset('aaaaaaaa-0000-4000-8000-000000000001')
const LAKE = asset('aaaaaaaa-0000-4000-8000-000000000002', 'video')
const facets: StudioLibraryFacets = {
  people: [{ id: PERSON, name: 'Jamie', count: 4, thumbnailUrl: `/api/people/${PERSON}/thumbnail` }],
  places: [{ value: 'Banff', count: 3 }],
  months: [{ value: '2026-07', count: 5 }],
}
/** The host's strings, marked so the test can tell host text from the adapter's English fallback. */
const strings = {
  libraryTab: '[Library]',
  librarySearch: '[Search your library]',
  libraryNote: '[note]',
  libraryResults: '[{{count}} results]',
  libraryResultsFor: '[{{results}} for {{query}}]',
  libraryClearFilters: '[Clear filters]',
  libraryAddAtPlayhead: '[Add {{name}}]',
}
const context = { strings, auth: { locale: 'en' }, online: true, librarySearch: true } as never

const media = (id: string): MediaMetadata =>
  ({ id, fileName: `${id}.jpg`, mimeType: 'image/jpeg', duration: 0 }) as MediaMetadata

let root: Root
let element: HTMLElement
let host: { [K in keyof LibraryFinderHost]: ReturnType<typeof vi.fn> }
beforeEach(() => {
  host = {
    searchLibrary: vi.fn().mockResolvedValue({ items: [BEACH, LAKE], nextPage: null }),
    libraryFacets: vi.fn().mockResolvedValue(facets),
    addLibraryAssets: vi.fn(async (ids: string[]) => [BEACH, LAKE].filter((item) => ids.includes(item.id))),
    seed: vi.fn(async (assets: StudioAssetRef[]) => {
      useMediaLibraryStore.setState({
        mediaById: {
          ...useMediaLibraryStore.getState().mediaById,
          ...Object.fromEntries(assets.map((item) => [item.id, media(item.id)])),
        },
      })
    }),
  }
  useMediaLibraryStore.setState({ mediaById: {} })
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
/** Finders a test made; each is disposed after it, so no registration leaks into the next test. */
const finders: Array<ReturnType<typeof createLibraryFinder>> = []
const makeFinder = () => {
  const finder = createLibraryFinder(host as unknown as LibraryFinderHost)
  finders.push(finder)
  return finder
}
afterEach(async () => {
  for (const finder of finders.splice(0)) finder.dispose()
  await act(async () => root.unmount())
  element.remove()
  clearMediaDragData()
})

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, LIBRARY_SEARCH_DEBOUNCE_MS + 50)))
const show = async () => {
  const finder = makeFinder()
  finder.update(context)
  await act(async () => root.render(createElement(LibraryFinderPanel, { host: host as unknown as LibraryFinderHost })))
  await settle()
  return finder
}
const button = (label: string) =>
  [...element.querySelectorAll('button')].find(
    (item) => item.textContent === label || item.getAttribute('aria-label') === label,
  )!

describe('FL-636 the bin Library view', () => {
  it('offers itself in the bin under the host label, and withdraws on dispose', () => {
    const finder = makeFinder()
    finder.update(context)
    expect(getLibraryPanel()?.label).toBe('[Library]')
    finder.dispose()
    expect(getLibraryPanel()).toBeNull()
    // An update that resumes after dispose must not offer the view again.
    finder.update(context)
    expect(getLibraryPanel()).toBeNull()
  })

  it('drops old results when a new search starts, so a failed search shows none of them', async () => {
    await show()
    expect(element.querySelectorAll('[data-library-result]')).toHaveLength(2)
    host.searchLibrary.mockRejectedValue(new Error('offline'))
    await act(async () => button('Videos').click())
    await settle()
    expect(element.querySelectorAll('[data-library-result]')).toHaveLength(0)
    expect(element.textContent).toContain('can’t be searched right now')
  })

  it('offers no Library view to a host without the Library services', () => {
    const finder = makeFinder()
    finder.update({ strings, auth: { locale: 'en' }, online: true } as never)
    expect(getLibraryPanel()).toBeNull()
    finder.update(context)
    expect(getLibraryPanel()?.label).toBe('[Library]')
    finder.update({ strings, auth: { locale: 'en' }, online: true, librarySearch: false } as never)
    expect(getLibraryPanel()).toBeNull()
    finder.dispose()
  })

  it('searches the whole library through the host and shows the results, count and privacy note', async () => {
    await show()
    expect(host.searchLibrary).toHaveBeenCalledWith({
      text: null,
      type: 'all',
      personId: null,
      city: null,
      month: null,
      page: 1,
    })
    const tiles = element.querySelectorAll('[data-library-result]')
    expect([...tiles].map((tile) => tile.getAttribute('data-library-result'))).toEqual([BEACH.id, LAKE.id])
    expect(element.textContent).toContain('[2 results]')
    expect(element.textContent).toContain('[note]')
    expect(element.querySelector('input')?.getAttribute('aria-label')).toBe('[Search your library]')
    // The box stops where the host's query check does, so a long paste is never refused as an outage.
    expect(element.querySelector('input')?.maxLength).toBe(500)
  })

  it('runs a smart search for typed words, once typing stops', async () => {
    await show()
    const input = element.querySelector('input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'dog on the beach')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle()
    expect(host.searchLibrary).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'dog on the beach', page: 1 }))
    expect(element.textContent).toContain('[[2 results] for dog on the beach]')
  })

  it('filters by a named person, photos or videos, and clears the filters', async () => {
    await show()
    await act(async () => button('Jamie').click())
    await act(async () => button('Videos').click())
    await settle()
    expect(host.searchLibrary).toHaveBeenLastCalledWith(
      expect.objectContaining({ personId: PERSON, type: 'video' }),
    )
    await act(async () => button('[Clear filters]').click())
    await settle()
    expect(host.searchLibrary).toHaveBeenLastCalledWith(
      expect.objectContaining({ personId: null, type: 'all', city: null, month: null }),
    )
  })

  it('offers places and months from the host facets', async () => {
    await show()
    const options = [...element.querySelectorAll('option')].map((option) => option.textContent)
    expect(options).toContain('Banff (3)')
    expect(options).toContain(`${monthLabel('2026-07', 'en')} (5)`)
    expect(monthLabel('2026-07', 'en')).toBe('July 2026')
  })

  it('drags a result as bin media and brings it into the bin', async () => {
    await show()
    const tile = element.querySelector(`[data-library-result="${LAKE.id}"]`)!
    const data = new Map<string, string>()
    const event = new Event('dragstart', { bubbles: true }) as DragEvent
    Object.defineProperty(event, 'dataTransfer', {
      value: { setData: (type: string, value: string) => data.set(type, value), effectAllowed: 'none' },
    })
    await act(async () => {
      tile.dispatchEvent(event)
    })
    expect(JSON.parse(data.get('application/json')!)).toEqual({
      type: 'media-item',
      mediaId: LAKE.id,
      mediaType: 'video',
      fileName: LAKE.name,
      duration: 12.5,
    })
    expect(getMediaDragData()).toMatchObject({ mediaId: LAKE.id })
    expect(host.addLibraryAssets).toHaveBeenCalledWith([LAKE.id])
    expect(host.seed).toHaveBeenCalledWith([LAKE])
    expect(useMediaLibraryStore.getState().mediaById[LAKE.id]).toBeDefined()
  })

  it('shows that the library cannot be searched when the host refuses', async () => {
    host.searchLibrary.mockRejectedValue(new Error('LIBRARY_SEARCH_UNAVAILABLE'))
    await show()
    expect(element.textContent).toContain('can’t be searched right now')
  })
})

describe('FL-2495 adding to the storyboard', () => {
  afterEach(() => useStory.setState({ on: false, strings: {} }))

  it('adds in the order of the clicks, says where, and offers the film instead of the playhead', async () => {
    useStory.setState({
      on: true,
      strings: { storyAddEnd: 'Add {{name}} at the end', storyAddedEnd: '{{name}} at the end', storyAddedAfter: '{{name}} after' },
    })
    let finishFirst!: () => void
    host.addLibraryAssets.mockImplementation(async (ids: string[]) => {
      if (ids[0] === BEACH.id) await new Promise<void>((resolve) => (finishFirst = resolve))
      return [BEACH, LAKE].filter((item) => ids.includes(item.id))
    })
    await show()
    await act(async () => button(`Add ${BEACH.name} at the end`).click())
    await act(async () => button(`Add ${LAKE.name} at the end`).click())
    await settle()
    expect(added).toEqual([])
    await act(async () => finishFirst())
    await settle()
    expect(added).toEqual([BEACH.id, LAKE.id])
    expect(success.mock.calls.map(([words]) => words)).toEqual([`${BEACH.name} at the end`, `${LAKE.name} at the end`])
  })
})

describe('FL-636 adopting a library result', () => {
  it('asks the host once per item, seeds it and resolves when the bin holds it', async () => {
    const adopt = createAdopter(host as unknown as LibraryFinderHost)
    const [first, second] = await Promise.all([adopt(BEACH), adopt(BEACH)])
    expect(first).toBe(second)
    expect(first.id).toBe(BEACH.id)
    expect(host.addLibraryAssets).toHaveBeenCalledTimes(1)
  })

  it('reports a failed seed at once rather than waiting out the timeout', async () => {
    host.seed.mockRejectedValueOnce(new Error('workspace closed'))
    const adopt = createAdopter(host as unknown as LibraryFinderHost)
    const started = Date.now()
    await expect(adopt(LAKE)).rejects.toThrow('workspace closed')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('adopts an item again once the bin no longer holds it', async () => {
    const adopt = createAdopter(host as unknown as LibraryFinderHost)
    await adopt(BEACH)
    await adopt(BEACH)
    expect(host.addLibraryAssets).toHaveBeenCalledTimes(1)
    // The person removed it from the bin.
    useMediaLibraryStore.setState({ mediaById: {} })
    await expect(adopt(BEACH)).resolves.toMatchObject({ id: BEACH.id })
    expect(host.addLibraryAssets).toHaveBeenCalledTimes(2)
    expect(host.seed).toHaveBeenCalledTimes(2)
  })

  it('gives up on a request that is never answered, whichever it is', async () => {
    vi.useFakeTimers()
    try {
      for (const call of ['addLibraryAssets', 'seed'] as const) {
        host[call].mockImplementationOnce(() => new Promise(() => {}))
        const adopting = createAdopter(host as unknown as LibraryFinderHost)(BEACH)
        const refused = expect(adopting).rejects.toThrow('LIBRARY_ADOPT_TIMEOUT')
        await vi.advanceTimersByTimeAsync(LIBRARY_ADOPT_TIMEOUT_MS)
        await refused
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('brings nothing in when the answer comes after it gave up', async () => {
    vi.useFakeTimers()
    try {
      let answer: (assets: StudioAssetRef[]) => void = () => {}
      host.addLibraryAssets.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      const refused = expect(createAdopter(host as unknown as LibraryFinderHost)(BEACH)).rejects.toThrow('LIBRARY_ADOPT_TIMEOUT')
      await vi.advanceTimersByTimeAsync(LIBRARY_ADOPT_TIMEOUT_MS)
      await refused
      answer([BEACH])
      await vi.advanceTimersByTimeAsync(0)
      expect(host.seed).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails when the host no longer offers the item, and asks again next time', async () => {
    host.addLibraryAssets.mockResolvedValueOnce([])
    const adopt = createAdopter(host as unknown as LibraryFinderHost)
    await expect(adopt(BEACH)).rejects.toThrow('LIBRARY_ADOPT_REFUSED')
    expect(host.seed).not.toHaveBeenCalled()
    await expect(adopt(BEACH)).resolves.toMatchObject({ id: BEACH.id })
    expect(host.addLibraryAssets).toHaveBeenCalledTimes(2)
  })
})
