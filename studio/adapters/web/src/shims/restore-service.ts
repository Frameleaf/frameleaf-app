/**
 * Studio's Restore tab (FL-1822), answered by Frameleaf's Restore panel (FL-115, FL-162).
 *
 * Restoration runs on the server and is previewed, compared and saved in the host's own panel, so
 * this module stands in for `@/features/editor/restore-service` in the adapter build
 * (`vite.config.mjs`): the editor's Restore tab asks the host to open that panel.
 */
import { create } from 'zustand'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { post } from '../host-port'

export const restoreAvailable: boolean = true

/** Whether that panel is open; the host says so in its context (FL-2118). */
const useRestoreStore = create(() => ({ open: false }))
export const useRestoreOpen = (): boolean => useRestoreStore((state) => state.open)

/** The library's own photos and videos in this project; any other file has nothing to restore. */
let library = new Set<string>()
export function setRestoreOpen(open: boolean, assets?: readonly { id: string }[]): void {
  if (assets) library = new Set(assets.map(({ id }) => id))
  useRestoreStore.setState({ open })
}

/** The library photo or video of the chosen clip (FL-2511), so the panel opens on it. */
function chosenAsset(): string | null {
  const { itemById } = useItemsStore.getState()
  for (const id of useSelectionStore.getState().selectedItemIds) {
    const mediaId = itemById[id]?.mediaId
    if (mediaId && library.has(mediaId)) return mediaId
  }
  return null
}

export function requestRestore(): void {
  usePlaybackStore.getState().pause()
  post({ type: 'request-restore', assetId: chosenAsset() })
}

export function closeRestore(): void {
  setRestoreOpen(false)
  post({ type: 'close-restore' })
}
