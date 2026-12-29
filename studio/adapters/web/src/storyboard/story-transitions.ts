/**
 * What becomes of the transitions after a storyboard edit (FL-2495). One goes with the clip it leads
 * into, or to another cut of one of its two clips; what went to another pair, or had to be shortened or
 * removed, is named.
 */
import type { TimelineItem } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { getMaxTransitionDurationForHandles, isTransitionPair } from '@/features/timeline/utils/transition-utils'
import { endOf, type Timeline } from './story-film'

export type TransitionPlan = { transitions: Transition[]; removed: string[]; shortened: string[]; elsewhere: string[] }

const SHAPE = ['durationInFrames', 'sourceStart', 'sourceEnd', 'speed'] as const
const shapeOf = (item: TimelineItem) => SHAPE.map((key) => item[key as keyof TimelineItem]).join('|')

export function planTransitions({
  before,
  landed,
  transitions,
  order,
  fps,
}: {
  before: Timeline
  /** The items where the edit puts them. */
  landed: readonly TimelineItem[]
  transitions: readonly Transition[]
  /** The film's clips, first to last. */
  order: readonly string[]
  fps: number
}): TransitionPlan {
  const beforeById = new Map(before.items.map((item) => [item.id, item]))
  const byId = new Map(landed.map((item) => [item.id, item]))
  const lanes = new Map<string, TimelineItem[]>()
  const laneOf = (item: TimelineItem) => {
    let lane = lanes.get(item.trackId)
    if (!lane) {
      lane = landed.filter((other) => other.trackId === item.trackId)
      lanes.set(item.trackId, lane)
    }
    return lane
  }
  const filmIndex = new Map(order.map((id, index) => [id, index]))
  const gap = (left: TimelineItem, right: TimelineItem) => right.from - endOf(left)

  /** The longest transition this cut can hold; less than two frames is none. */
  const room = (transition: Transition, leftId: string | undefined, rightId: string | undefined): number => {
    const left = byId.get(leftId ?? '')
    const right = byId.get(rightId ?? '')
    if (!left || !right || left.trackId !== right.trackId || !isTransitionPair(left, right)) {
      return 0
    }
    const space = gap(left, right)
    if (Math.abs(space) <= 1) {
      return getMaxTransitionDurationForHandles(left, right, transition.alignment, fps)
    }
    // Older projects lay the two clips over each other instead; only a pair that was like that may be.
    const [oldLeft, oldRight] = [beforeById.get(left.id), beforeById.get(right.id)]
    return space < 0 && oldLeft && oldRight && gap(oldLeft, oldRight) <= space
      ? Math.min(-space, left.durationInFrames - 1, right.durationInFrames - 1)
      : 0
  }
  const untouched = ({ leftClipId, rightClipId }: Transition) => {
    const [left, right] = [byId.get(leftClipId), byId.get(rightClipId)]
    const [oldLeft, oldRight] = [beforeById.get(leftClipId), beforeById.get(rightClipId)]
    return (
      left !== undefined &&
      right !== undefined &&
      oldLeft !== undefined &&
      oldRight !== undefined &&
      (left.trackId === right.trackId) === (oldLeft.trackId === oldRight.trackId) &&
      gap(left, right) === gap(oldLeft, oldRight) &&
      shapeOf(left) === shapeOf(oldLeft) &&
      shapeOf(right) === shapeOf(oldRight)
    )
  }
  const together = (transition: Transition) => {
    const at = filmIndex.get(transition.rightClipId)
    return at === undefined
      ? room(transition, transition.leftClipId, transition.rightClipId) > 0
      : at > 0 && order[at - 1] === transition.leftClipId
  }

  const taken = new Set<string>()
  const kept = new Set<Transition>()
  for (const transition of transitions) {
    if (untouched(transition) || together(transition)) {
      kept.add(transition)
      taken.add(transition.rightClipId)
    }
  }

  /** The cuts to try for a transition whose two clips no longer meet, the nearest to it first. */
  const cutsFor = ({ leftClipId, rightClipId }: Transition): Array<[string | undefined, string | undefined]> => {
    const [left, right] = [byId.get(leftClipId), byId.get(rightClipId)]
    const [leftAt, rightAt] = [filmIndex.get(leftClipId), filmIndex.get(rightClipId)]
    const into = (at: number): [string | undefined, string | undefined] => [order[at - 1], order[at]]
    if (leftAt !== undefined && rightAt !== undefined) {
      return [into(rightAt), into(leftAt), into(rightAt + 1), into(leftAt + 1)]
    }
    if (rightAt !== undefined) {
      return [into(rightAt), into(rightAt + 1)]
    }
    if (leftAt !== undefined) {
      return [into(leftAt + 1), into(leftAt)]
    }
    return [
      ...(right ? laneOf(right).filter((item) => Math.abs(gap(item, right)) <= 1).map((item): [string, string] => [item.id, right.id]) : []),
      ...(left ? laneOf(left).filter((item) => Math.abs(gap(left, item)) <= 1).map((item): [string, string] => [left.id, item.id]) : []),
    ]
  }

  const removed: string[] = []
  const shortened: string[] = []
  const elsewhere: string[] = []
  const next = transitions.flatMap((transition): Transition[] => {
    if (untouched(transition)) {
      return [onTrack(transition, byId)]
    }
    // Its own cut, however short it has to be there, and only then the ones beside it.
    const cuts: Array<[string | undefined, string | undefined]> =
      kept.has(transition) && room(transition, transition.leftClipId, transition.rightClipId) > 1
        ? [[transition.leftClipId, transition.rightClipId]]
        : cutsFor(transition).filter(([left, right]) => left && right && !taken.has(right))
    let best: { left: string; right: string; room: number } | undefined
    for (const [left, right] of cuts) {
      const space = room(transition, left, right)
      if (space > (best?.room ?? 1)) {
        best = { left: left!, right: right!, room: space }
      }
      if (space >= transition.durationInFrames) {
        break
      }
    }
    if (!best) {
      removed.push(transition.id)
      return []
    }
    taken.add(best.right)
    if (best.right !== transition.rightClipId && !(best.left === transition.rightClipId && best.right === transition.leftClipId)) {
      elsewhere.push(transition.id)
    }
    const placed = onTrack({ ...transition, leftClipId: best.left, rightClipId: best.right }, byId)
    if (best.room >= transition.durationInFrames) {
      return [placed]
    }
    shortened.push(transition.id)
    return [{ ...placed, durationInFrames: best.room }]
  })
  return { transitions: next, removed, shortened, elsewhere }
}

const onTrack = (transition: Transition, byId: ReadonlyMap<string, TimelineItem>): Transition => {
  const trackId = byId.get(transition.rightClipId)!.trackId
  return transition.trackId === trackId ? transition : { ...transition, trackId }
}
