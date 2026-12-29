/** What the storyboard draws from the open timeline (FL-2495). Reads only; edits are in `story-edit.ts`. */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { filmClipsOf, filmTrackOf } from './story-film'

const OVERLAYS = new Set<TimelineItem['type']>(['video', 'image', 'composition', 'lottie', 'shape'])

export interface StoryView {
  trackId: string | null
  clips: TimelineItem[]
  /** The first title and the first overlay that start over each clip, by the clip's id. */
  titles: Map<string, TimelineItem>
  overlays: Map<string, TimelineItem>
  /** The clip's own sound, when it is a separate item. */
  sounds: Map<string, TimelineItem>
  /** Music, voice and other sound that belongs to no clip in the row. */
  music: TimelineItem[]
  /** The transition that leads into each clip. */
  joins: Map<string, Transition>
}

/** A moment inside an item where it shows well: its middle, or a second in when it is long. */
export const momentIn = (item: TimelineItem): number => item.from + Math.min(item.durationInFrames >> 1, 24)

export const isCaption = (item: TimelineItem) =>
  item.type === 'subtitle' || (item.type === 'text' && (item.textRole === 'caption' || !!item.captionSource))

export function storyView({
  items,
  tracks,
  transitions,
  linked,
}: {
  items: readonly TimelineItem[]
  tracks: readonly TimelineTrack[]
  transitions: readonly Transition[]
  linked: Readonly<Record<string, readonly TimelineItem[]>>
}): StoryView {
  const trackId = filmTrackOf({ items: [...items], tracks: [...tracks] })?.id ?? null
  const clips = trackId ? filmClipsOf(items, trackId) : []
  const ids = new Set(clips.map((clip) => clip.id))
  const view: StoryView = { trackId, clips, titles: new Map(), overlays: new Map(), sounds: new Map(), music: [], joins: new Map() }
  const under = (item: TimelineItem) =>
    clips.find((clip) => clip.from <= item.from && item.from < clip.from + clip.durationInFrames)
  const first = (map: Map<string, TimelineItem>, item: TimelineItem) => {
    const clip = under(item)
    if (clip && !map.has(clip.id)) {
      map.set(clip.id, item)
    }
  }
  for (const item of [...items].sort((a, b) => a.from - b.from)) {
    if (item.trackId === trackId) {
      continue
    }
    if (item.type === 'audio') {
      const owner = linked[item.id]?.find((other) => ids.has(other.id))
      if (owner) {
        view.sounds.set(owner.id, item)
      } else if (!linked[item.id]?.some((other) => other.type !== 'audio')) {
        view.music.push(item)
      }
    } else if (item.type === 'text' && !isCaption(item)) {
      first(view.titles, item)
    } else if (OVERLAYS.has(item.type)) {
      first(view.overlays, item)
    }
  }
  for (const transition of transitions) {
    if (ids.has(transition.rightClipId)) {
      view.joins.set(transition.rightClipId, transition)
    }
  }
  return view
}

export const CARD_GAP = 14

/** Longer clips get wider cards, within what is still easy to read and to grab. */
export const cardWidth = (seconds: number): number => Math.round(Math.min(236, Math.max(112, 72 + seconds * 9)))

/** Where a moment of the film falls along the row of cards. */
export function storyX(clips: readonly TimelineItem[], fps: number, frame: number): number {
  let x = 0
  for (const clip of clips) {
    const width = cardWidth(clip.durationInFrames / fps)
    if (frame < clip.from) {
      return x
    }
    if (frame < clip.from + clip.durationInFrames) {
      return x + (width * (frame - clip.from)) / clip.durationInFrames
    }
    x += width + CARD_GAP
  }
  return Math.max(0, x - CARD_GAP)
}

/**
 * Where a clip dropped before card `before` ends up, counted without the clip itself, which is what
 * `reorderStoryClip` takes. The two places beside the clip are where it already is.
 */
export const dropIndex = (before: number, was: number): number => (before > was ? before - 1 : before)
