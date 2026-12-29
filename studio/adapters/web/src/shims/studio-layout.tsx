/**
 * The editor's other layouts, for 2.0: the storyboard (FL-2495) and Advanced (FL-2496). Stands in for
 * `@/features/editor/studio-layout` in the adapter build (`vite.config.mjs`). Each loads on first
 * use, so the classic look never fetches them.
 */
import { lazy, Suspense, type ComponentType } from 'react'
import type { StudioLayoutProps } from '../../../../engine/src/features/editor/studio-layout'
import { useStory } from '../storyboard/story-store'

const Storyboard = lazy(() => import('../storyboard/storyboard').then((module) => ({ default: module.Storyboard })))

const StoryboardLayout: ComponentType<StudioLayoutProps> = (props) => (
  <Suspense fallback={<div className="flex-1" aria-busy="true" />}>
    <Storyboard {...props} />
  </Suspense>
)

const Advanced = lazy(() => import('../advanced/advanced').then((module) => ({ default: module.Advanced })))
const AdvancedLayout: ComponentType<StudioLayoutProps> = (props) => (
  <Suspense fallback={<div className="flex-1" aria-busy="true" />}>
    <Advanced {...props} />
  </Suspense>
)

export const useStudioLayout = (): ComponentType<StudioLayoutProps> | null => {
  const story = useStory((state) => state.on)
  const advanced = useStory((state) => state.advanced)
  return story ? StoryboardLayout : advanced ? AdvancedLayout : null
}

const TimelineTools = lazy(() => import('../advanced/timeline-tools').then((module) => ({ default: module.TimelineTools })))
const AdvancedTimelineTools: ComponentType = () => (
  <Suspense fallback={null}>
    <TimelineTools />
  </Suspense>
)

/** Split and the two ways to delete, for a finger; the classic look keeps them as keys and menu items. */
export const useStudioTimelineTools = (): ComponentType | null =>
  useStory((state) => state.advanced) ? AdvancedTimelineTools : null
