/** The film the storyboard shows (FL-2495): its track, its clips, and what belongs to each of them. */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { getTrackKind } from '@/features/timeline/utils/classic-tracks'

export type Timeline = { items: TimelineItem[]; tracks: TimelineTrack[]; transitions: Transition[] }

/** The share of a title or overlay that has to lie over one clip for it to belong to that clip. */
const OVERLAY_SHARE = 0.5
/** The same for sound, which is stricter so that music across a cut stays. */
const SOUND_SHARE = 0.75

const PICTURES = new Set<TimelineItem['type']>(['video', 'image', 'composition', 'lottie'])

export const endOf = (item: Pick<TimelineItem, 'from' | 'durationInFrames'>) => item.from + item.durationInFrames
export const overlap = (aFrom: number, aEnd: number, bFrom: number, bEnd: number) =>
  Math.min(aEnd, bEnd) - Math.max(aFrom, bFrom)
/** The name the editor gives a microphone take, in every language; the item keeps it in the saved project. */
const RECORDED = /^voiceover-\d{4}(-\d\d){2}_\d\d(-\d\d){2}\.(webm|ogg|m4a)$/
export const isRecordedVoice = (item: TimelineItem) => item.type === 'audio' && RECORDED.test(item.label)

const byStart = (a: TimelineItem, b: TimelineItem) => a.from - b.from || a.id.localeCompare(b.id)

/** The track the storyboard shows: the lowest video track with a picture on it, else the lowest one. */
const lowestFilmTrack = ({ items, tracks }: Pick<Timeline, 'items' | 'tracks'>): TimelineTrack | null => {
  const videos = tracks
    .filter((track) => !track.isGroup && getTrackKind(track) !== 'audio')
    .sort((a, b) => b.order - a.order)
  const withPictures = new Set(items.filter((item) => PICTURES.has(item.type)).map((item) => item.trackId))
  return videos.find((track) => withPictures.has(track.id)) ?? videos[0] ?? null
}

/** Tracks the storyboard showed as the film since the project was opened. */
const filmTracks = new Set<string>()
export const keepFilmTrack = (trackId: string): void => void filmTracks.add(trackId)

let stopWaiting: (() => void) | null = null
/**
 * Another project opens in the same frame, and its tracks may have the same ids. Until it has loaded the
 * stores still hold the one before, so nothing is remembered in between.
 */
export const forgetFilmTracks = (): void => {
  filmTracks.clear()
  stopWaiting?.()
  stopWaiting = useTimelineSettingsStore.subscribe((now, was) => {
    if (was.isTimelineLoading && !now.isTimelineLoading) {
      stopWaiting?.()
      stopWaiting = null
      filmTrackOf(useItemsStore.getState())
    }
  })
}

/**
 * The film's track. Once it was shown or edited it stays the film while the project is open, also when
 * its last clip is gone: an overlay above it never becomes the film.
 */
export const filmTrackOf = (timeline: Pick<Timeline, 'items' | 'tracks'>): TimelineTrack | null => {
  const film = timeline.tracks.find((track) => filmTracks.has(track.id)) ?? lowestFilmTrack(timeline)
  if (film && !stopWaiting && timeline.items.some((item) => item.trackId === film.id && PICTURES.has(item.type))) {
    keepFilmTrack(film.id)
  }
  return film
}

/** The film track's clips, first to last. */
export const filmClipsOf = (items: readonly TimelineItem[], trackId: string): TimelineItem[] =>
  items.filter((item) => item.trackId === trackId).sort(byStart)

/** The clip a caption or a subtitle segment was made from. */
export const captionedClipId = (item: TimelineItem): string | undefined => {
  if (item.type === 'text') {
    return item.captionSource?.clipId
  }
  if (item.type === 'subtitle') {
    return 'clipId' in item.source ? item.source.clipId : undefined
  }
  return undefined
}

/** Items the editor links: one group, or in older projects a video and a sound of one origin at one place. */
const linkKeys = (items: readonly TimelineItem[]): Map<string, string> => {
  const legacyKey = (item: TimelineItem) =>
    !item.linkedGroupId && item.originId && item.mediaId && (item.type === 'video' || item.type === 'audio')
      ? `${item.originId}|${item.mediaId}|${item.from}|${item.durationInFrames}`
      : null
  const legacyTypes = new Map<string, Set<string>>()
  for (const item of items) {
    const key = legacyKey(item)
    if (key) {
      legacyTypes.set(key, (legacyTypes.get(key) ?? new Set()).add(item.type))
    }
  }
  return new Map(
    items.map((item) => {
      const key = legacyKey(item)
      return [item.id, item.linkedGroupId ?? (key && legacyTypes.get(key)!.size > 1 ? key : item.id)]
    }),
  )
}

export type Belongings = {
  /** The film clip an item is part of: the clip itself, what is linked to it, and captions made from those. */
  owners: Map<string, string>
  /** Everything else, in groups that move as one: linked to each other, or joined by a transition. */
  units: TimelineItem[][]
}

export const belongingsOf = ({ items, transitions }: Timeline, trackId: string): Belongings => {
  const keys = linkKeys(items)
  const byId = new Map(items.map((item) => [item.id, item]))
  const clips = new Map<string, TimelineItem[]>()
  const film = filmClipsOf(items, trackId)
  for (const clip of film) {
    push(clips, keys.get(clip.id)!, clip)
  }
  const linkedClip = (item: TimelineItem): string | undefined => {
    if (item.trackId === trackId) {
      return item.id
    }
    const shared = (clip: TimelineItem) => overlap(item.from, endOf(item), clip.from, endOf(clip))
    return clips.get(keys.get(item.id)!)?.reduce((best, clip) => (shared(clip) > shared(best) ? clip : best)).id
  }
  /** A split clip's captions all name its first half; those over another part of the video are that part's. */
  const captionedClip = (item: TimelineItem, clipId: string): string | undefined => {
    const captioned = byId.get(clipId)
    const named = captioned && byId.get(linkedClip(captioned) ?? '')
    const shared = (clip: TimelineItem) => overlap(item.from, endOf(item), clip.from, endOf(clip))
    if (named && shared(named) > 0) {
      return named.id
    }
    const source = (item.type === 'text' && item.captionSource) || (item.type === 'subtitle' && item.source)
    const mediaId = source && 'mediaId' in source ? source.mediaId : undefined
    const under = film
      .filter((clip) => mediaId !== undefined && clip.mediaId === mediaId && shared(clip) > 0)
      .sort((a, b) => shared(b) - shared(a))[0]
    return under?.id ?? named?.id
  }
  const owners = new Map<string, string>()
  for (const item of items) {
    const captioned = item.trackId === trackId ? undefined : captionedClipId(item)
    const owner = captioned === undefined ? linkedClip(item) : captionedClip(item, captioned)
    if (owner) {
      owners.set(item.id, owner)
    }
  }

  const groupOf = new Map<string, TimelineItem[]>()
  const group = (item: TimelineItem) => {
    const own = groupOf.get(item.id) ?? [item]
    groupOf.set(item.id, own)
    return own
  }
  const unite = (a: TimelineItem | undefined, b: TimelineItem | undefined) => {
    if (!a || !b || owners.has(a.id) || owners.has(b.id) || group(a) === group(b)) {
      return
    }
    const all = group(a)
    for (const item of group(b)) {
      all.push(item)
      groupOf.set(item.id, all)
    }
  }
  const firstOf = new Map<string, TimelineItem>()
  for (const item of items) {
    if (owners.has(item.id)) {
      continue
    }
    group(item)
    const key = keys.get(item.id)!
    unite(firstOf.get(key), item)
    firstOf.set(key, firstOf.get(key) ?? item)
    unite(byId.get(captionedClipId(item) ?? ''), item)
  }
  for (const { leftClipId, rightClipId } of transitions) {
    unite(byId.get(leftClipId), byId.get(rightClipId))
  }
  return { owners, units: [...new Set(groupOf.values())] }
}

/**
 * The film clip a loose title, overlay or sound lies over, or null when it lies over several. Sound that
 * covers a whole clip is music and stays too, unless it was recorded as a voice-over.
 */
export const hostOf = (unit: readonly TimelineItem[], film: readonly TimelineItem[]): TimelineItem | null => {
  const pictures = unit.filter((item) => item.type !== 'audio')
  const lead = pictures.length > 0 ? pictures : unit
  const from = Math.min(...lead.map((item) => item.from))
  const end = Math.max(...lead.map(endOf))
  let host: TimelineItem | null = null
  let most = 0
  for (const clip of film) {
    const shared = overlap(from, end, clip.from, endOf(clip))
    if (shared > most) {
      most = shared
      host = clip
    }
  }
  if (!host || most < (end - from) * (pictures.length > 0 ? OVERLAY_SHARE : SOUND_SHARE)) {
    return null
  }
  const music = pictures.length === 0 && !unit.every(isRecordedVoice)
  return film.some((clip) => (music || clip !== host) && from <= clip.from && end >= endOf(clip)) ? null : host
}

export const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key)
  if (list) {
    list.push(value)
  } else {
    map.set(key, [value])
  }
}
