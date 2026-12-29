/**
 * The editor's other layout (FL-2495): Frameleaf's storyboard, for Everyday in 2.0. Stands in for
 * `@/features/editor/studio-layout` in the adapter build (`vite.config.mjs`). It loads on first use,
 * so the classic look never fetches it.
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

export const useStudioLayout = (): ComponentType<StudioLayoutProps> | null =>
  useStory((state) => state.on) ? StoryboardLayout : null
