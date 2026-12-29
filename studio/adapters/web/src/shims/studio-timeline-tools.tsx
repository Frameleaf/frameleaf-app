/**
 * Split and the two ways to delete in the timeline's toolbar, for a finger (FL-2496). Stands in for
 * `@/features/timeline/studio-timeline-tools`; the classic look keeps them as keys and menu items.
 */
import { lazy, Suspense, type ComponentType } from 'react'
import { useStory } from '../storyboard/story-store'

const TimelineTools = lazy(() => import('../advanced/timeline-tools').then((module) => ({ default: module.TimelineTools })))
const AdvancedTimelineTools: ComponentType = () => (
  <Suspense fallback={null}>
    <TimelineTools />
  </Suspense>
)

export const useStudioTimelineTools = (): ComponentType | null =>
  useStory((state) => state.advanced) ? AdvancedTimelineTools : null
