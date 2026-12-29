/** New things in the film (FL-2495): clips, music, titles and what the clipboard holds. */
import type { MediaMetadata } from '@/types/storage'
import type { TextItem, TimelineItem, TimelineTrack } from '@/types/timeline'
import { i18n } from '@/i18n'
import { importMediaLibraryService, resolveMediaUrl } from '@/features/preview/deps/media-library'
import { buildDroppedMediaTimelineItem, getDroppedMediaDurationInFrames } from '@/features/preview/deps/timeline-utils'
import { useProjectStore } from '@/features/projects/stores/project-store'
import { addItem, addItemOnNewTrack } from '@/features/timeline/stores/actions/item-actions'
import { useCompositionNavigationStore } from '@/features/timeline/stores/composition-navigation-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { createClassicTrack, getTrackKind } from '@/features/timeline/utils/classic-tracks'
import { buildLinkedAudioForVideo } from '@/features/timeline/utils/embedded-audio-split'
import { createTextTemplateItem } from '@/features/timeline/utils/generated-layer-items'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import { createOverlayLayerTrack } from '@/features/timeline/utils/new-track-zone-media'
import { timelineToSourceFrames } from '@/features/timeline/utils/source-calculations'
import { useClipboardStore } from '@/shared/state/clipboard'
import { useSelectionStore } from '@/shared/state/selection'
import { insertStoryClips, type StoryResult } from './story-edit'
import { captionedClipId, filmClipsOf, filmTrackOf } from './story-film'

const TITLE_SECONDS = 4

const canvasSize = () => {
  const metadata = useProjectStore.getState().currentProject?.metadata
  return { canvasWidth: metadata?.width ?? 1920, canvasHeight: metadata?.height ?? 1080 }
}

export const filmNow = (): { track: TimelineTrack | null; clips: TimelineItem[] } => {
  const { items, tracks } = useItemsStore.getState()
  const track = filmTrackOf({ items, tracks })
  return { track, clips: track ? filmClipsOf(items, track.id) : [] }
}

/** The last chosen clip's place in the film. */
export const chosenFilmIndex = (): number | null => {
  const chosen = new Set(useSelectionStore.getState().selectedItemIds)
  const at = filmNow().clips.findLastIndex((clip) => chosen.has(clip.id))
  return at === -1 ? null : at
}

/** Where a new clip goes: after the chosen one, else at the end. */
export const nextFilmIndex = (): number => (chosenFilmIndex() ?? filmNow().clips.length - 1) + 1

/** The open film: another one may be open by the time a file has been read. */
const openFilm = () =>
  `${useProjectStore.getState().currentProject?.id} ${useCompositionNavigationStore.getState().activeCompositionId}`

const gone: StoryResult = { status: 'refused', reason: 'missing' }

let adding: Promise<unknown> = Promise.resolve()

/** One at a time, in the order asked for; what was meant for a film that is no longer open is not added. */
export function inTurn<T>(add: (stillOpen: () => boolean) => Promise<T>): Promise<T> {
  const film = openFilm()
  const turn = adding.then(() => add(() => openFilm() === film))
  adding = turn.catch(() => undefined)
  return turn
}

const kindOf = (media: MediaMetadata) =>
  media.mimeType.startsWith('video/') ? 'video' : media.mimeType.startsWith('audio/') ? 'audio' : 'image'

const itemOf = async (media: MediaMetadata, label: string, trackId: string, from: number) => {
  const blobUrl = await resolveMediaUrl(media.id)
  if (!blobUrl) {
    throw new Error('STORY_MEDIA_UNREADABLE')
  }
  const { mediaLibraryService } = await importMediaLibraryService()
  const thumbnailUrl = await mediaLibraryService.getThumbnailBlobUrl(media.id)
  const { fps } = useTimelineSettingsStore.getState()
  const mediaType = kindOf(media)
  return buildDroppedMediaTimelineItem({
    media,
    mediaId: media.id,
    mediaType,
    label,
    timelineFps: fps,
    blobUrl,
    thumbnailUrl,
    ...canvasSize(),
    placement: { trackId, from, durationInFrames: getDroppedMediaDurationInFrames(media, mediaType, fps) },
  })
}

const endOf = (items: readonly TimelineItem[]) =>
  items.reduce((end, item) => Math.max(end, item.from + item.durationInFrames), 0)

/** Put project media into the film as one undo step, with its sound on a track of its own. */
export async function addMediaToFilm(media: MediaMetadata, label: string, index: number): Promise<StoryResult> {
  const film = openFilm()
  const built = await itemOf(media, label, '', 0)
  // The film may have changed while the file was read.
  const { items, tracks } = useItemsStore.getState()
  const { track, clips } = filmNow()
  if (!track || openFilm() !== film) {
    return gone
  }
  if (getEffectivelyLockedTrackIds(tracks).has(track.id)) {
    return { status: 'refused', reason: 'locked' }
  }
  const clip = { ...built, trackId: track.id, from: endOf(items) } as TimelineItem
  let added: TimelineItem[] = [clip]
  let newTrack: TimelineTrack | null = null
  if (clip.type === 'video' && media.audioCodec) {
    const itemsByTrackId = new Map<string, TimelineItem[]>()
    // Nothing lies past the film's end, so only a locked track has no room.
    for (const id of getEffectivelyLockedTrackIds(tracks)) {
      itemsByTrackId.set(id, [clip])
    }
    const sound = buildLinkedAudioForVideo({ video: clip, tracks, itemsByTrackId })
    added = [sound.updatedVideo, sound.audioItem]
    newTrack = sound.newTrack
  }
  const result = insertStoryClips(added, [clip.id], Math.min(index, clips.length), newTrack)
  if (result.status === 'done') {
    useSelectionStore.getState().selectItems([clip.id])
  }
  return result
}

/** Lay a song under the film from its start, or after the music already there, no longer than the film. */
export async function addMusic(media: MediaMetadata, label: string): Promise<StoryResult> {
  const film = openFilm()
  const built = await itemOf(media, label, '', 0)
  if (openFilm() !== film) {
    return gone
  }
  const { items, tracks } = useItemsStore.getState()
  const { fps } = useTimelineSettingsStore.getState()
  const { clips } = filmNow()
  const locked = getEffectivelyLockedTrackIds(tracks)
  const filmEnd = endOf(clips)
  const free = (track: TimelineTrack, from: number, length: number) =>
    !items.some(
      (item) => item.trackId === track.id && item.from < from + length && from < item.from + item.durationInFrames,
    )
  const sounds = tracks.filter((track) => !track.isGroup && getTrackKind(track) === 'audio' && !locked.has(track.id))
  const fit = (from: number) => {
    const length = filmEnd > from ? Math.min(built.durationInFrames, filmEnd - from) : built.durationInFrames
    const track = sounds.find((other) => free(other, from, length))
    return { from, length, track }
  }
  const linked = useItemsStore.getState().linkedItemsByItemId
  const music = items.filter((item) => item.type === 'audio' && !linked[item.id]?.some((other) => other.type !== 'audio'))
  const after = endOf(music)
  const place = fit(after < filmEnd ? after : 0)
  const item = { ...built, from: place.from, durationInFrames: place.length } as TimelineItem
  if (place.length < built.durationInFrames && built.sourceStart !== undefined) {
    item.sourceEnd = built.sourceStart + timelineToSourceFrames(place.length, built.speed ?? 1, fps, built.sourceFps ?? fps)
  }
  if (place.track) {
    item.trackId = place.track.id
    addItem(item)
  } else {
    const order = Math.max(-1, ...tracks.map((other) => other.order)) + 1
    const track = createClassicTrack({ tracks, kind: 'audio', order })
    item.trackId = track.id
    addItemOnNewTrack(item, [...tracks, track])
  }
  useSelectionStore.getState().selectItems([item.id])
  return { status: 'done' }
}

/** A new title over a clip, on a layer of its own, no longer than the clip. */
export function addTitleOver(clip: TimelineItem): TextItem | null {
  const { tracks } = useItemsStore.getState()
  const { fps } = useTimelineSettingsStore.getState()
  // Above everything, so no picture covers it.
  const top = tracks.filter((track) => !track.isGroup).toSorted((a, b) => a.order - b.order)[0]
  const layer = createOverlayLayerTrack({ tracks, activeTrackId: top?.id ?? null })
  if (!layer) {
    return null
  }
  const title = createTextTemplateItem({
    placement: {
      trackId: layer.trackId,
      from: clip.from,
      durationInFrames: Math.max(1, Math.min(clip.durationInFrames, Math.round(TITLE_SECONDS * fps))),
      ...canvasSize(),
      fps,
    },
    text: i18n.t('editor.textSection.defaultText'),
  })
  addItemOnNewTrack(title, layer.tracks)
  useSelectionStore.getState().selectItems([title.id])
  return title
}

/**
 * Paste clips copied from the film into it, after the chosen clip. Null when the clipboard holds
 * something else, which the editor's own paste then handles.
 */
export function pasteIntoFilm(): StoryResult | null {
  const clipboard = useClipboardStore.getState().itemsClipboard
  const { track } = filmNow()
  if (!clipboard || !track || !clipboard.items.some((item) => item.trackId === track.id)) {
    return null
  }
  const { items: existing, tracks } = useItemsStore.getState()
  // A copied sound whose track is gone needs the editor's paste, which finds it another.
  if (clipboard.items.some((item) => !tracks.some((other) => other.id === item.trackId))) {
    return null
  }
  const groups = new Map<string, string>()
  const ids = new Map(clipboard.originalIds.map((id) => [id, crypto.randomUUID()]))
  if (getEffectivelyLockedTrackIds(tracks).has(track.id)) {
    return { status: 'refused', reason: 'locked' }
  }
  const shift = Math.max(0, endOf(existing) - Math.min(...clipboard.items.map((item) => item.from)))
  const items = clipboard.items.map((copy, index) => {
    const id = ids.get(clipboard.originalIds[index] ?? '') ?? crypto.randomUUID()
    const group = copy.linkedGroupId
    if (group && !groups.has(group)) {
      groups.set(group, crypto.randomUUID())
    }
    const pasted = { ...copy, id, originId: id, from: copy.from + shift, linkedGroupId: group && groups.get(group) } as TimelineItem
    // Its captions belong to the pasted clip, not to the one they were copied from.
    const clipId = ids.get(captionedClipId(pasted) ?? '')
    if (clipId && pasted.type === 'text' && pasted.captionSource) {
      return { ...pasted, captionSource: { ...pasted.captionSource, clipId } }
    }
    return clipId && pasted.type === 'subtitle' ? ({ ...pasted, source: { ...pasted.source, clipId } } as TimelineItem) : pasted
  })
  const clipIds = filmClipsOf(items, track.id).map((item) => item.id)
  const result = insertStoryClips(items, clipIds, nextFilmIndex())
  if (result.status === 'done') {
    useSelectionStore.getState().selectItems(clipIds)
    if (clipboard.copyType === 'cut') {
      useClipboardStore.getState().clearItemsClipboard()
    }
  }
  return result
}
