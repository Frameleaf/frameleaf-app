/**
 * Advanced Studio in Frameleaf 2.0 (FL-2496): the editor's own media, preview, timeline and panels,
 * with its row of tabs as one column of tools at the right. Nothing here edits the film.
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AudioLines,
  Captions,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  FileText,
  Palette,
  Scissors,
  Spline,
  WandSparkles,
  type LucideIcon,
} from 'lucide-react'
import { useDefaultLayout } from 'react-resizable-panels'
import { create } from 'zustand'
import { ErrorBoundary } from '@/app/error-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { clampRightEditorSidebarWidth, getEditorLayout } from '@/config/editor-layout'
import { AudioMeterPanel } from '@/features/editor/components/audio-meter-panel'
import { CaptionsPanel } from '@/features/editor/components/captions-panel'
import { MotionPreviewArea, MotionTimelineDock } from '@/features/editor/components/compose-workspace/compose-layout'
import { InteractionLockRegion } from '@/features/editor/components/interaction-lock-region'
import { LocalInferenceStatusPill } from '@/features/editor/components/local-inference-status-pill'
import { MediaSidebar } from '@/features/editor/components/media-sidebar'
import { PreviewArea } from '@/features/editor/components/preview-area'
import { PropertiesSidebar } from '@/features/editor/components/properties-sidebar'
import { SettingsDialog } from '@/features/editor/components/settings-dialog'
import { ShortcutsDialog } from '@/features/editor/components/shortcuts-dialog'
import { timelineLayoutStorage } from '@/features/editor/components/timeline-layout-storage'
import { useMaskEditorStore } from '@/features/editor/deps/preview'
import { useSettingsStore } from '@/features/editor/deps/settings'
import { importTranscriptEditorPanel } from '@/features/editor/deps/timeline-panels'
import { importTimeline } from '@/features/editor/deps/timeline-ui'
import { closeRestore, requestRestore, restoreAvailable, useRestoreOpen } from '@/features/editor/restore-service'
import type { StudioLayoutProps } from '@/features/editor/studio-layout'
import { useCompositionNavigationStore } from '@/features/timeline/stores/composition-navigation-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useMarkersStore } from '@/features/timeline/stores/markers-store'
import { useTransitionsStore } from '@/features/timeline/stores/transitions-store'
import { useEditorStore } from '@/shared/state/editor'
import { useSelectionStore } from '@/shared/state/selection'
import type { StoryboardString } from '@frameleaf/host/storyboard-strings'
import { useStoryText } from '../storyboard/story-store'
import { followSelection, gradeUnderPlayhead, openTool, toolHas, toolOf, type ProTool } from './tools'
import './advanced.css'

const Timeline = lazy(() => importTimeline().then((module) => ({ default: module.Timeline })))
const Transcript = lazy(() => importTranscriptEditorPanel().then((module) => ({ default: module.TranscriptEditorPanel })))
const ColorGrade = lazy(() =>
  import('@/features/editor/components/properties-sidebar/color-grade-panel').then((module) => ({ default: module.ColorGradePanel })),
)
const GradedClips = lazy(() =>
  import('@/features/editor/components/color-timeline-navigator').then((module) => ({ default: module.ColorTimelineNavigator })),
)

const TOOLS: { id: ProTool; icon: LucideIcon; label: StoryboardString }[] = [
  { id: 'edit', icon: Scissors, label: 'proEdit' },
  { id: 'color', icon: Palette, label: 'proColor' },
  { id: 'audio', icon: AudioLines, label: 'proAudio' },
  { id: 'motion', icon: Spline, label: 'proMotion' },
  { id: 'captions', icon: Captions, label: 'storyCaptions' },
  { id: 'transcript', icon: FileText, label: 'proTranscript' },
]

/** The timeline's share of the height, until someone moves the bar above it. */
const TIMELINE = 38

const useTool = (): ProTool => useEditorStore(toolOf)

/** Every grading control, with the clip's keyframes, in the timeline's place. */
const useColorDesk = create<{ open: boolean }>(() => ({ open: false }))

function Color({ idle }: { idle: boolean }) {
  const text = useStoryText()
  const [open, setOpen] = useState(false)
  const desk = useColorDesk((state) => state.open)
  const scopes = useEditorStore((state) => state.colorScopesOpen)
  return (
    <>
      <div className="fl-pro-choices">
        <button type="button" aria-pressed={desk} onClick={() => useColorDesk.setState({ open: !desk })}>
          {text('proColorDesk')}
        </button>
        <button type="button" aria-pressed={scopes} onClick={() => useEditorStore.getState().toggleColorScopesOpen()}>
          {text('proScopes')}
        </button>
      </div>
      <details className="fl-pro-fold" open={desk || open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>{text('proGraded')}</summary>
        {(desk || open) && <GradedClips />}
      </details>
      {!desk && !idle && (
        <div className="fl-pro-scroll">
          <Suspense fallback={null}>
            <ColorGrade />
          </Suspense>
        </div>
      )}
    </>
  )
}

/**
 * Drag the panel's edge, with a mouse, a finger or a pen, or move it with the arrow keys. The inspector
 * brings an edge of its own for the mouse, so there this one is for the keys.
 */
function Edge() {
  const text = useStoryText()
  const current = useEditorStore((state) => state.rightSidebarWidth)
  const from = useRef<{ x: number; width: number } | null>(null)
  const layout = getEditorLayout(useSettingsStore((state) => state.editorDensity))
  const resize = (width: number) => useEditorStore.getState().setRightSidebarWidth(clampRightEditorSidebarWidth(width, layout))
  return (
    <div
      className="fl-pro-edge"
      role="separator"
      aria-orientation="vertical"
      aria-label={text('proPanelWidth')}
      aria-valuemin={layout.rightSidebarMinWidth}
      aria-valuemax={layout.rightSidebarMaxWidth}
      aria-valuenow={Math.round(current)}
      tabIndex={0}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 50 : 10
        const next = {
          ArrowLeft: current + step,
          ArrowRight: current - step,
          Home: layout.rightSidebarMinWidth,
          End: layout.rightSidebarMaxWidth,
        }[event.key]
        if (next === undefined) return
        event.preventDefault()
        event.stopPropagation()
        resize(next)
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        from.current = { x: event.clientX, width: useEditorStore.getState().rightSidebarWidth }
      }}
      onPointerMove={(event) => {
        if (!from.current) return
        resize(from.current.width + from.current.x - event.clientX)
      }}
      onLostPointerCapture={() => (from.current = null)}
    />
  )
}

/** A tool with a panel of its own; Edit, Audio and Motion use the editor's inspector. */
function OwnPanel({ title, children }: { title: string; children: ReactNode }) {
  const text = useStoryText()
  const width = useEditorStore((state) => state.rightSidebarWidth)
  const close = useEditorStore((state) => state.toggleRightSidebar)
  return (
    <section className="fl-pro-panel panel-bg" style={{ width }} aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button type="button" className="fl-pro-icon" aria-label={text('proHidePanel')} data-tooltip={text('proHidePanel')} onClick={close}>
          <ChevronRight />
        </button>
      </header>
      <Suspense fallback={null}>{children}</Suspense>
    </section>
  )
}

function Panel() {
  const text = useStoryText()
  const tool = useTool()
  const open = useEditorStore((state) => state.rightSidebarOpen)
  const stage = useEditorStore((state) => state.workspace === 'motion')
  // A caption's words and look are set in the inspector, under the list of lines.
  const caption = useCaptionChosen()
  // Without a composition the stage has no layers, and the film's own clip is out of sight there.
  const scene = useCompositionNavigationStore((state) => state.activeCompositionId !== null)
  // Only what is still there counts: the editor keeps the id of a clip that was deleted.
  const ids = useSelectionStore((state) => state.selectedItemIds)
  const joinId = useSelectionStore((state) => state.selectedTransitionId)
  const markerId = useSelectionStore((state) => state.selectedMarkerId)
  const join = useTransitionsStore((state) => state.transitions.some(({ id }) => id === joinId))
  const marker = useMarkersStore((state) => state.markers.some(({ id }) => id === markerId))
  const joinOrMarker = join || marker
  const nothing = useItemsStore((state) => !ids.some((id) => state.itemById[id])) && !joinOrMarker
  const start = tool === 'motion' && (stage ? !scene : nothing)
  // The tool in use stays open and says that it has nothing for what was chosen.
  const idle = useItemsStore((state) => !toolHas(tool, ids.flatMap((id) => state.itemById[id] ?? []), joinOrMarker)) && !stage
  const own = tool === 'color' || tool === 'captions' || tool === 'transcript' || start || idle
  const inspector = !own || (tool === 'captions' && caption)
  return (
    <div className="fl-pro-side" data-tool={tool} data-stage={stage ? '' : undefined}>
      {open && <Edge />}
      {own && open && (
        <OwnPanel title={text(TOOLS.find((entry) => entry.id === tool)!.label)}>
          {idle && <p className="fl-pro-note" role="status">{text('proNothing')}</p>}
          {tool === 'color' ? (
            <Color idle={idle} />
          ) : tool === 'captions' ? (
            <CaptionsPanel />
          ) : tool === 'transcript' ? (
            <Transcript active />
          ) : idle ? null : (
            <div className="fl-pro-start">
              {!stage && <p>{text('proMotionStart')}</p>}
              <p>{text('proMotionScenes')}</p>
              {!stage && (
                <button type="button" onClick={() => useEditorStore.getState().setWorkspace('motion')}>
                  {text('proMotionOpen')}
                </button>
              )}
            </div>
          )}
        </OwnPanel>
      )}
      {/* Kept while another tool is open: a sound review waits in it for its answer. */}
      <div className="fl-pro-inspector" hidden={!inspector}>
        <PropertiesSidebar />
      </div>
    </div>
  )
}

const useCaptionChosen = () => {
  const ids = useSelectionStore((state) => state.selectedItemIds)
  return useItemsStore((state) =>
    ids.some((id) => {
      const item = state.itemById[id]
      return item?.type === 'subtitle' || (item?.type === 'text' && item.textRole === 'caption')
    }),
  )
}

function ToolColumn() {
  const text = useStoryText()
  const tool = useTool()
  const open = useEditorStore((state) => state.rightSidebarOpen)
  const restoring = useRestoreOpen()
  const [dialog, setDialog] = useState<'shortcuts' | 'settings' | null>(null)
  return (
    <div className="fl-pro-rail">
      <div role="group" aria-label={text('proTools')}>
        {TOOLS.map(({ id, icon: Icon, label }) => {
          const on = tool === id && open && !restoring
          return (
            <button
              key={id}
              type="button"
              data-tool={id}
              aria-pressed={on}
              onClick={() => {
                if (restoring) closeRestore()
                if (on) useEditorStore.setState({ rightSidebarOpen: false })
                else openTool(id)
              }}
            >
              <Icon />
              <span>{text(label)}</span>
            </button>
          )
        })}
        {restoreAvailable && (
          <button type="button" aria-pressed={restoring} onClick={restoring ? closeRestore : requestRestore}>
            <WandSparkles />
            <span>{text('storyRestore')}</span>
          </button>
        )}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button">
            <Ellipsis />
            <span>{text('proMore')}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="left" className="fl-story-menu">
          <DropdownMenuItem onSelect={() => setDialog('shortcuts')}>{text('storyShortcuts')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('settings')}>{text('storySettings')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <LocalInferenceStatusPill />
      <ShortcutsDialog open={dialog === 'shortcuts'} onOpenChange={(shown) => setDialog(shown ? 'shortcuts' : null)} />
      <SettingsDialog open={dialog === 'settings'} onOpenChange={(shown) => setDialog(shown ? 'settings' : null)} />
    </div>
  )
}

export function Advanced({ project }: StudioLayoutProps) {
  const text = useStoryText()
  const layout = getEditorLayout(useSettingsStore((state) => state.editorDensity))
  const stage = useEditorStore((state) => state.workspace === 'motion')
  const colorTool = useTool() === 'color'
  const desk = useColorDesk((state) => state.open) && colorTool
  const tallMedia = useEditorStore((state) => state.mediaFullColumn)
  const tallPanel = useEditorStore((state) => state.propertiesFullColumn)
  const masking = useMaskEditorStore((state) => state.isEditing)
  const { defaultLayout: split, onLayoutChanged: setSplit } = useDefaultLayout({
    id: 'frameleaf:advanced',
    panelIds: ['editor-preview', 'editor-timeline'],
    storage: useMemo(() => timelineLayoutStorage(layout), [layout]),
  })
  // Before anything inside can move a tab.
  useLayoutEffect(followSelection, [])
  useEffect(() => (colorTool ? gradeUnderPlayhead() : undefined), [colorTool])

  const locked = (children: ReactNode, className?: string) => (
    <InteractionLockRegion locked={masking} className={className}>
      <ErrorBoundary level="feature">{children}</ErrorBoundary>
    </InteractionLockRegion>
  )
  const media = locked(<MediaSidebar />)
  const panel = locked(<Panel />)
  return (
    <div className="fl-pro" dir="ltr" data-frameleaf-advanced="">
      {tallMedia && media}
      <ResizablePanelGroup orientation="vertical" className="min-w-0 flex-1" id="frameleaf:advanced" defaultLayout={split} onLayoutChanged={setSplit}>
        <ResizablePanel
          id="editor-preview"
          defaultSize={`${100 - TIMELINE}%`}
          minSize={`${100 - layout.timelineMaxSize}%`}
          maxSize={`${100 - layout.timelineMinSize}%`}
        >
          <div className="relative flex h-full overflow-hidden">
            {!tallMedia && media}
            <div className="fl-pro-stage">
              <ErrorBoundary level="feature">
                {stage ? <MotionPreviewArea project={project} /> : <PreviewArea project={project} />}
              </ErrorBoundary>
              {stage && (
                <button type="button" className="fl-pro-back" onClick={() => openTool('edit')}>
                  <ChevronLeft />
                  {text('proBackToFilm')}
                </button>
              )}
            </div>
            {!tallPanel && panel}
          </div>
        </ResizablePanel>
        <ResizableHandle withHandle className={masking ? 'pointer-events-none opacity-60' : undefined} />
        <ResizablePanel
          id="editor-timeline"
          defaultSize={`${TIMELINE}%`}
          minSize={`${layout.timelineMinSize}%`}
          maxSize={`${layout.timelineMaxSize}%`}
        >
          {locked(
            <div className="fl-pro-timeline flex h-full overflow-hidden">
              <div className="min-w-0 flex-1">
                {stage ? (
                  <MotionTimelineDock project={project} />
                ) : desk ? (
                  <section className="fl-pro-desk panel-bg" aria-label={text('proColorDesk')}>
                    <Suspense fallback={null}>
                      <ColorGrade layout="dock" />
                    </Suspense>
                  </section>
                ) : (
                  <Suspense fallback={null}>
                    <Timeline duration={30} />
                  </Suspense>
                )}
              </div>
              <AudioMeterPanel />
            </div>,
            'h-full',
          )}
        </ResizablePanel>
      </ResizablePanelGroup>
      {tallPanel && panel}
      {locked(<ToolColumn />)}
    </div>
  )
}
