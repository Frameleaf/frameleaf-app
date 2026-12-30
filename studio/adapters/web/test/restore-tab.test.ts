import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { WorkspaceSwitcher } from '@/features/editor/components/workspace-switcher'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import type { TimelineItem } from '@/types/timeline'
import { post } from '../src/host-port'
import { requestRestore, setRestoreOpen } from '../src/shims/restore-service'

vi.mock('../src/host-port', () => ({ post: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

describe("Studio's Restore tab (FL-1822)", () => {
  afterEach(cleanup)

  it('asks the host to open its Restore panel and pauses playback', () => {
    usePlaybackStore.getState().play()
    render(createElement(WorkspaceSwitcher))
    const restore = screen.getByRole('button', { name: 'toolbar.workspaces.restore' })
    // A button beside the workspace tabs, not one of them: it changes no layout.
    expect(screen.getByRole('tablist').contains(restore)).toBe(false)
    fireEvent.click(restore)
    expect(vi.mocked(post)).toHaveBeenCalledWith({ type: 'request-restore', assetId: null })
    expect(usePlaybackStore.getState().isPlaying).toBe(false)
  })

  it('FL-2511 opens on the chosen clip, when it is a photo or video of the library', () => {
    const clip = (id: string, mediaId: string) =>
      ({ id, type: 'video', trackId: 'v1', from: 0, durationInFrames: 30, label: id, mediaId }) as unknown as TimelineItem
    useItemsStore.getState().setItems([clip('one', 'library-one'), clip('two', 'own-file')])
    setRestoreOpen(false, [{ id: 'library-one' }])
    useSelectionStore.getState().selectItems(['one'])
    requestRestore()
    expect(vi.mocked(post)).toHaveBeenLastCalledWith({ type: 'request-restore', assetId: 'library-one' })
    useSelectionStore.getState().selectItems(['two'])
    requestRestore()
    expect(vi.mocked(post)).toHaveBeenLastCalledWith({ type: 'request-restore', assetId: null })
    useItemsStore.getState().setItems([])
    useSelectionStore.getState().clearSelection()
  })

  it('is the one chosen tab while the panel is open, until another tab closes it (FL-2118)', () => {
    useEditorStore.getState().setWorkspace('transcript')
    render(createElement(WorkspaceSwitcher))
    const transcript = screen.getByRole('tab', { name: 'toolbar.workspaces.transcript' })
    const restore = screen.getByRole('button', { name: 'toolbar.workspaces.restore' })
    expect(transcript.getAttribute('aria-selected')).toBe('true')
    expect(restore.getAttribute('aria-pressed')).toBe('false')

    act(() => setRestoreOpen(true))
    expect(transcript.getAttribute('aria-selected')).toBe('false')
    expect(restore.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(transcript)
    expect(vi.mocked(post)).toHaveBeenLastCalledWith({ type: 'close-restore' })
    expect(transcript.getAttribute('aria-selected')).toBe('true')
    expect(restore.getAttribute('aria-pressed')).toBe('false')
  })
})
