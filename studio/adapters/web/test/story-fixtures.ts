import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useKeyframesStore } from '@/features/timeline/stores/keyframes-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import { filmClipsOf } from '../src/storyboard/story-film'

/** Films for the storyboard's tests (FL-2495), in the editor's real stores. */

export const track = (id: string, kind: 'video' | 'audio', order: number, extra: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id, name: id, kind, height: 60, locked: false, syncLock: true, visible: true, muted: false, solo: false,
  volume: 0, order, items: [], ...extra,
})

export const base = (id: string, trackId: string, from: number, durationInFrames: number, extra: object) =>
  ({ id, trackId, from, durationInFrames, label: id, ...extra }) as unknown as TimelineItem
export const picture = (id: string, from: number, duration: number, extra: object = {}) =>
  base(id, 'film', from, duration, {
    type: 'video', mediaId: `media-${id}`, src: '', linkedGroupId: `link-${id}`,
    sourceStart: 60, sourceEnd: 60 + duration, sourceDuration: 1000, sourceFps: 30, speed: 1, ...extra,
  })
export const sound = (id: string, trackId: string, from: number, duration: number, extra: object = {}) =>
  base(id, trackId, from, duration, {
    type: 'audio', mediaId: `media-${id}`, src: '',
    sourceStart: 60, sourceEnd: 60 + duration, sourceDuration: 5000, sourceFps: 30, speed: 1, ...extra,
  })
export const title = (id: string, from: number, duration: number, trackId = 'titles', extra: object = {}) =>
  base(id, trackId, from, duration, { type: 'text', text: id, color: '#ffffff', ...extra })
export const join = (id: string, leftClipId: string, rightClipId: string): Transition =>
  ({ id, type: 'crossfade', presentation: 'fade', timing: 'linear', leftClipId, rightClipId, trackId: 'film', durationInFrames: 20 }) as Transition

export const TRACKS = [
  track('titles', 'video', 0), track('film', 'video', 1), track('sound', 'audio', 2), track('music', 'audio', 3),
]
/** Three clips of 100, 60 and 80 frames with their sound, and music under all of them. */
export const film = () => [
  picture('a', 0, 100), picture('b', 100, 60), picture('c', 160, 80),
  sound('a-sound', 'sound', 0, 100, { linkedGroupId: 'link-a' }),
  sound('b-sound', 'sound', 100, 60, { linkedGroupId: 'link-b' }),
  sound('c-sound', 'sound', 160, 80, { linkedGroupId: 'link-c' }),
  sound('song', 'music', 0, 240),
]

export const load = (items: TimelineItem[], tracks = TRACKS, transitions: Transition[] = []) => {
  useItemsStore.getState().setTracks(tracks)
  useItemsStore.getState().setItems(items)
  useTransitionsStore.getState().setTransitions(transitions)
  useKeyframesStore.getState().setKeyframes([])
  useTimelineCommandStore.getState().clearHistory()
}
export const at = (id: string) => useItemsStore.getState().itemById[id]!.from
export const on = (id: string) => useItemsStore.getState().itemById[id]!.trackId
export const steps = () => useTimelineCommandStore.getState().undoStack.length
export const joins = () => useTransitionsStore.getState().transitions.map((t) => `${t.leftClipId}>${t.rightClipId}`).sort()
export const filmOrder = () => filmClipsOf(useItemsStore.getState().items, 'film').map((clip) => clip.id)
/** Everything about the items except where they are. */
export const contents = () =>
  useItemsStore.getState().items.map(({ from: _from, trackId: _track, ...rest }) => rest).sort((a, b) => a.id.localeCompare(b.id))

/** What lies over what on one track, as "id>id", and for how long. */
export const overlapping = () => {
  const { items, tracks } = useItemsStore.getState()
  const end = (item: TimelineItem) => item.from + item.durationInFrames
  return new Map(tracks.flatMap(({ id }) => {
    const lane = filmClipsOf(items, id)
    return lane.flatMap((item, index) =>
      lane.slice(index + 1).filter((other) => other.from < end(item)).map((other): [string, number] => [`${item.id}>${other.id}`, Math.min(end(item), end(other)) - other.from]))
  }))
}
export const overlaps = () => [...overlapping().keys()]
