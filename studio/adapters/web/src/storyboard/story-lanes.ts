/**
 * Which track everything lies on after a storyboard edit (FL-2495): what would land on something else
 * goes to another track rather than to another time, and pictures keep their stacking order.
 */
import type { TimelineItem, TimelineTrack } from '@/types/timeline'
import { getAdjacentTrackOrder, getNextClassicTrackName, getTrackKind } from '@/features/timeline/utils/classic-tracks'
import { endOf, overlap, push, type Timeline } from './story-film'

const trackSettings = (track: TimelineTrack) => {
  const { id: _id, name: _name, order: _order, height: _height, items: _items, color: _color, ...settings } = track
  return JSON.stringify(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)))
}

export function planLanes({
  before,
  now,
  trackId,
  target,
  rank,
}: {
  before: Timeline
  now: Timeline
  trackId: string
  /** Where each item starts after the edit. */
  target: ReadonlyMap<string, number>
  /** Who gives way: 0 did not move and keeps its track, higher moves off first. */
  rank: (item: TimelineItem) => number
}): { tracks: TimelineTrack[]; lane: Map<string, string> } {
  const beforeById = new Map(before.items.map((item) => [item.id, item]))
  const startOf = (item: TimelineItem) => target.get(item.id)!
  const lanes = new Map<string, TimelineItem[]>()
  for (const item of now.items) {
    push(lanes, item.trackId, item)
  }
  let tracks = now.tracks
  const lane = new Map<string, string>()

  const shared = (item: TimelineItem, other: TimelineItem) =>
    overlap(startOf(item), startOf(item) + item.durationInFrames, startOf(other), startOf(other) + other.durationInFrames)
  /** Whether two lay over each other on one track before the edit, in this order, by at least as much. */
  const alreadyLay = (item: TimelineItem, other: TimelineItem) => {
    const a = beforeById.get(item.id)
    const b = beforeById.get(other.id)
    return (
      a !== undefined &&
      b !== undefined &&
      a.trackId === b.trackId &&
      item.trackId === other.trackId &&
      Math.sign(a.from - b.from) === Math.sign(startOf(item) - startOf(other)) &&
      overlap(a.from, endOf(a), b.from, endOf(b)) >= shared(item, other)
    )
  }
  const clash = (items: readonly TimelineItem[], others: readonly TimelineItem[]) =>
    items.some((item) => others.some((other) => shared(item, other) > 0 && !alreadyLay(item, other)))

  const isClear = (items: readonly TimelineItem[]) => {
    let end = Number.NEGATIVE_INFINITY
    return [...items]
      .sort((a, b) => startOf(a) - startOf(b))
      .every((item) => {
        const free = startOf(item) >= end
        end = Math.max(end, startOf(item) + item.durationInFrames)
        return free
      })
  }

  /** What has to stay on one track: a pair under a transition, and what already lay over each other. */
  const clustersOf = (items: readonly TimelineItem[]) => {
    const clusterOf = new Map(items.map((item) => [item.id, [item]]))
    const unite = (a: string, b: string) => {
      const [one, two] = [clusterOf.get(a), clusterOf.get(b)]
      if (one && two && one !== two) {
        for (const item of two) {
          one.push(item)
          clusterOf.set(item.id, one)
        }
      }
    }
    for (const { leftClipId, rightClipId } of now.transitions) {
      const left = clusterOf.get(leftClipId)?.find((item) => item.id === leftClipId)
      const right = clusterOf.get(rightClipId)?.find((item) => item.id === rightClipId)
      if (left && right && Math.abs(startOf(left) + left.durationInFrames - startOf(right)) <= 1) {
        unite(leftClipId, rightClipId)
      }
    }
    const sorted = [...items].sort((a, b) => startOf(a) - startOf(b))
    for (const [index, item] of sorted.entries()) {
      for (let next = index + 1; next < sorted.length && shared(item, sorted[next]!) > 0; next++) {
        if (alreadyLay(item, sorted[next]!)) {
          unite(item.id, sorted[next]!.id)
        }
      }
    }
    const order = (cluster: TimelineItem[]) => Math.min(...cluster.map(rank))
    const start = (cluster: TimelineItem[]) => Math.min(...cluster.map(startOf))
    return [...new Set(clusterOf.values())].sort((a, b) => order(a) - order(b) || start(a) - start(b))
  }

  const freeTrack = (source: TimelineTrack, items: readonly TimelineItem[]): TimelineTrack | undefined => {
    const settings = trackSettings(source)
    const fits = (track: TimelineTrack) =>
      track.id !== trackId && trackSettings(track) === settings && !clash(items, lanes.get(track.id) ?? [])
    if (getTrackKind(source) === 'audio') {
      return tracks
        .filter((track) => track.id !== source.id && getTrackKind(track) === 'audio' && fits(track))
        .sort((a, b) => Math.abs(a.order - source.order) - Math.abs(b.order - source.order))[0]
    }
    // A picture goes up, never past one it lies over or under: that would change which one shows.
    const above = tracks
      .filter((track) => !track.isGroup && getTrackKind(track) !== 'audio' && track.order < source.order)
      .sort((a, b) => b.order - a.order)
    for (const track of above) {
      if (clash(items, lanes.get(track.id) ?? [])) {
        return undefined
      }
      if (fits(track)) {
        return track
      }
    }
    return undefined
  }

  for (const [id, items] of [...lanes]) {
    if (id === trackId || items.every((item) => rank(item) === 0) || isClear(items)) {
      continue
    }
    const placed: TimelineItem[] = []
    for (const cluster of clustersOf(items)) {
      if (cluster.every((item) => rank(item) === 0) || !clash(cluster, placed)) {
        placed.push(...cluster)
        continue
      }
      const source = tracks.find((track) => track.id === id)!
      let to = freeTrack(source, cluster)
      if (!to) {
        const sound = getTrackKind(source) === 'audio'
        to = {
          ...source,
          id: `track-${crypto.randomUUID()}`,
          name: getNextClassicTrackName(tracks, sound ? 'audio' : 'video'),
          order: getAdjacentTrackOrder(tracks, source, sound ? 'below' : 'above'),
          items: [],
        }
        tracks = [...tracks, to].sort((a, b) => a.order - b.order)
      }
      for (const item of cluster) {
        lane.set(item.id, to.id)
        push(lanes, to.id, item)
      }
    }
    lanes.set(id, placed)
  }
  return { tracks, lane }
}
