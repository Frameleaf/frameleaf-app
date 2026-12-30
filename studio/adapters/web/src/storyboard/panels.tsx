/**
 * What each storyboard tool opens (FL-2495). Trim, Speed and Music are drawn here; everything else is
 * the editor's own panel, so a control works and saves the same in both views.
 */
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Music, Plus, Scissors, Undo2 } from 'lucide-react'
import { CanvasPanel } from '@/features/editor/components/properties-sidebar/canvas-panel'
import { CaptionsPanel } from '@/features/editor/components/captions-panel'
import { MarkerPanel } from '@/features/editor/components/properties-sidebar/marker-panel'
import { MarkerList } from '@/features/editor/components/properties-sidebar/marker-panel/marker-list'
import { TransitionPanel } from '@/features/editor/components/properties-sidebar/transition-panel'
import { TransitionsPanel } from '@/features/editor/components/transitions-panel'
import { VoiceMusicPanel } from '@/features/editor/components/properties-sidebar/voice-music-panel'
import { ClipPanel } from '@/features/editor/components/properties-sidebar/clip-panel'
import { TextAnimationSection, TextContentSection, TextStyleSection } from '@/features/editor/components/properties-sidebar/clip-panel/text-section'
import { SpeedRampSection } from '@/features/editor/components/properties-sidebar/clip-panel/speed-ramp-section'
import { SubjectCutoutSection } from '@/features/editor/components/properties-sidebar/clip-panel/subject-cutout-section'
import { VideoSection } from '@/features/editor/components/properties-sidebar/clip-panel/video-section'
import { useMediaLibraryStore, MediaLibrary } from '@/features/editor/deps/media-library'
import { importTranscriptEditorPanel } from '@/features/editor/deps/timeline-panels'
import { useProjectStore } from '@/features/projects/stores/project-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { getEffectivelyLockedTrackIds } from '@/features/timeline/utils/locked-track-refusal'
import { useEditorStore } from '@/shared/state/editor'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import { DEFAULT_PROJECT_FPS, DEFAULT_PROJECT_HEIGHT, DEFAULT_PROJECT_WIDTH } from '@/shared/projects/defaults'
import type { TimelineItem, VideoItem } from '@/types/timeline'
import type { Transition } from '@/types/transition'
import { addMusic, filmNow } from './story-add'
import { clampStoryTrim, reverseStoryClip, setStorySpeed, trimStoryClip } from './story-edit'
import { LookSample, useSample } from './look-sample'
import { LOOKS, lookOf, setLook } from './story-look'
import { refusalText, reportStory } from './story-report'
import { CLIP_TOOLS, clockText, secondsText, useStoryText, type StoryTool } from './story-store'
import { isCaption } from './story-view'
import { toast } from 'sonner'

const Transcript = lazy(() =>
  importTranscriptEditorPanel().then((module) => ({ default: module.TranscriptEditorPanel })),
)

/** A slider that shows the change while it moves and makes one edit when it is let go. */
function Range({
  label,
  said,
  value,
  min,
  max,
  step,
  onDraft,
  onCommit,
}: {
  label: string
  said: string
  value: number
  min: number
  max: number
  step: number
  onDraft: (value: number) => void
  onCommit: () => void
}) {
  return (
    <input
      type="range"
      aria-label={label}
      aria-valuetext={said}
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onDraft(Number(event.target.value))}
      onPointerUp={onCommit}
      onKeyUp={onCommit}
      onBlur={onCommit}
    />
  )
}

export function SplitButton({ inside, onSplit }: { inside: boolean; onSplit: () => void }) {
  const text = useStoryText()
  return (
    <>
      <button type="button" className="fl-pill fl-pill-fill" disabled={!inside} onClick={onSplit}>
        <Scissors />
        <span>{text('storySplit')}</span>
      </button>
      {!inside && <p className="fl-story-note">{text('storySplitHint')}</p>}
    </>
  )
}

/** The slider stops at whole tenths of a second; its last stop is the end of the video. */
export const trimEnd = (value: number, total: number): number =>
  value >= Math.floor(total * 10 + 1e-6) / 10 - 1e-6 ? total : value

export function TrimPanel({
  clip,
  fps,
  poster,
  inside,
  onSplit,
}: {
  clip: TimelineItem
  fps: number
  poster?: string
  inside: boolean
  onSplit: () => void
}) {
  const text = useStoryText()
  const speed = clip.speed || 1
  const sourceFps = clip.sourceFps || fps
  const measured =
    (clip.type === 'video' || clip.type === 'audio') && !!clip.sourceDuration && clip.sourceEnd !== undefined
  const total = measured ? clip.sourceDuration! / sourceFps : 0
  const now = measured
    ? { start: (clip.sourceStart ?? 0) / sourceFps, end: clip.sourceEnd! / sourceFps }
    : { start: 0, end: clip.durationInFrames / fps }
  const [draft, setDraft] = useState(now)
  // A trim made anywhere else, and this one once it is done, shows here.
  useEffect(() => setDraft(now), [clip.id, now.start, now.end]) // eslint-disable-line react-hooks/exhaustive-deps

  const commit = () => {
    const seek = usePlaybackStore.getState().setCurrentFrame
    // Played backwards, the start of the video is the end of the clip.
    const [first, last] = clip.isReversed ? (['end', 'start'] as const) : (['start', 'end'] as const)
    const byStart = Math.round(((now.start - draft.start) / speed) * fps)
    const byEnd = Math.round(((draft.end - now.end) / speed) * fps)
    const [edge, by] = byStart !== 0 ? [first, byStart] : [last, byEnd]
    if (by === 0) return
    const was = clip.durationInFrames
    const took = clampStoryTrim(clip.id, edge, by)
    if (reportStory(trimStoryClip(clip.id, edge, by))) {
      seek(edge === 'start' ? clip.from : clip.from + was + took - 1)
    } else {
      setDraft(now)
    }
  }

  if (!measured) {
    return (
      <div className="fl-story-tool">
        <label className="fl-story-slide">
          <span>{text('storyLength')}</span>
          <strong>{secondsText(draft.end)}</strong>
          <Range
            label={text('storyLength')}
            said={secondsText(draft.end)}
            value={draft.end}
            min={0.5}
            max={Math.max(15, now.end)}
            step={0.5}
            onDraft={(end) => setDraft({ start: 0, end })}
            onCommit={commit}
          />
        </label>
        <SplitButton inside={inside} onSplit={onSplit} />
      </div>
    )
  }
  const shown = (draft.end - draft.start) / speed
  const share = (value: number) => `${(value / total) * 100}%`
  return (
    <div className="fl-story-tool">
      <div className="fl-story-trim" dir="ltr">
        <div className="fl-story-strip" style={poster ? { backgroundImage: `url("${poster}")` } : undefined} />
        <i style={{ left: 0, width: share(draft.start) }} />
        <i style={{ left: share(draft.end), right: 0 }} />
        <b style={{ left: share(draft.start), width: share(draft.end - draft.start) }} />
        <Range
          label={text('storyStarts')}
          said={clockText(draft.start)}
          value={draft.start}
          min={0}
          max={total}
          step={0.1}
          onDraft={(start) => setDraft((was) => ({ ...was, start: Math.min(start, was.end - 0.2) }))}
          onCommit={commit}
        />
        <Range
          label={text('storyEnds')}
          said={clockText(draft.end)}
          value={draft.end}
          min={0}
          max={total}
          step={0.1}
          onDraft={(end) => setDraft((was) => ({ ...was, end: Math.max(trimEnd(end, total), was.start + 0.2) }))}
          onCommit={commit}
        />
      </div>
      <p className="fl-story-said">
        {text('storyPart', {
          length: secondsText(shown),
          total: clockText(total),
          start: clockText(draft.start),
          end: clockText(draft.end),
        })}
      </p>
      <p className="fl-story-note">{text('storyTrimNote')}</p>
      <SplitButton inside={inside} onSplit={onSplit} />
    </div>
  )
}

const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 4]

function SpeedPanel({ clip, fps }: { clip: VideoItem; fps: number }) {
  const text = useStoryText()
  const speed = clip.speed || 1
  const [why, setWhy] = useState<string | null>(null)
  const change = (value: number) => {
    const result = setStorySpeed(clip.id, value)
    const refused = refusalText(result)
    setWhy(refused)
    if (!refused) reportStory(result)
  }
  return (
    <div className="fl-story-tool">
      <div className="fl-story-speeds" role="group" aria-label={text('storySpeed')}>
        {SPEEDS.map((value) => (
          <button
            key={value}
            type="button"
            // A clip is a whole number of frames long, so a short one plays a little faster or slower.
            aria-pressed={Math.abs(speed / value - 1) < 0.05}
            onClick={() => change(value)}
          >
            <strong>{value}×</strong>
            <span>{text(value === 1 ? 'storyNormal' : value < 1 ? 'storySlow' : 'storyFast')}</span>
          </button>
        ))}
      </div>
      {why && (
        <p className="fl-story-said" role="alert">
          {why}
        </p>
      )}
      <p className="fl-story-said">{text('storyInFilm', { length: secondsText(clip.durationInFrames / fps) })}</p>
      <button
        type="button"
        className="fl-pill fl-pill-fill"
        aria-pressed={clip.isReversed === true}
        onClick={() => {
          const result = reverseStoryClip(clip.id)
          setWhy(refusalText(result))
        }}
      >
        <Undo2 />
        <span>{text('storyBackwards')}</span>
      </button>
      <div dir="ltr">
        <SpeedRampSection itemId={clip.id} />
      </div>
    </div>
  )
}

/** Ready-made looks first; every other effect and what it is set to is below them. */
function LookPanel({ clip, poster }: { clip: TimelineItem; poster?: string }) {
  const text = useStoryText()
  const sample = useSample(poster)
  const now = lookOf(clip)?.id ?? null
  return (
    <>
      <div className="fl-story-looks" role="group" aria-label={text('storyLook')}>
        {[{ id: null, label: 'storyLookOriginal' as const, effects: NO_EFFECTS }, ...LOOKS].map(({ id, label, effects }) => (
          <button
            key={id ?? 'none'}
            type="button"
            aria-pressed={now === id}
            onClick={() => reportStory(setLook(clip.id, id))}
          >
            <LookSample sample={sample} effects={effects} />
            <span>{text(label)}</span>
          </button>
        ))}
      </div>
      <Inspector tab="effects" />
    </>
  )
}
const NO_EFFECTS: (typeof LOOKS)[number]['effects'] = []

/** The words, then how they look, then how they move. Where they are is changed in the preview. */
function TitlePanel({ title }: { title: TimelineItem }) {
  const metadata = useProjectStore((state) => state.currentProject?.metadata)
  const items = useMemo(() => [title], [title])
  const canvas = useMemo(
    () => ({ width: metadata?.width ?? DEFAULT_PROJECT_WIDTH, height: metadata?.height ?? DEFAULT_PROJECT_HEIGHT, fps: metadata?.fps ?? DEFAULT_PROJECT_FPS }),
    [metadata?.width, metadata?.height, metadata?.fps],
  )
  return (
    <div className="fl-story-words">
      <TextContentSection items={items} canvas={canvas} />
      <TextStyleSection items={items} canvas={canvas} />
      <TextAnimationSection items={items} canvas={canvas} />
    </div>
  )
}

export function MusicPanel({ onDone }: { onDone: () => void }) {
  const text = useStoryText()
  const media = useMediaLibraryStore((state) => state.mediaItems)
  const importMedia = useMediaLibraryStore((state) => state.importMedia)
  const [busy, setBusy] = useState(false)
  const songs = media.filter((item) => item.mimeType.startsWith('audio/'))
  const run = async (work: () => Promise<boolean>) => {
    setBusy(true)
    try {
      if (await work()) onDone()
    } catch {
      toast.error(text('storyAddFailed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="fl-story-tool">
      {songs.length === 0 && <p className="fl-story-note">{text('storyNoMusic')}</p>}
      {songs.length > 0 && (
        <ul className="fl-story-songs">
          {songs.map((song) => (
            <li key={song.id}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(async () => reportStory(await addMusic(song, song.fileName)))}
              >
                <Music />
                <span>{song.fileName}</span>
                <small>{clockText(song.duration)}</small>
                <Plus />
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="fl-pill fl-pill-fill"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            const [song] = (await importMedia()).filter((item) => item.mimeType.startsWith('audio/'))
            return song ? reportStory(await addMusic(song, song.fileName)) : false
          })
        }
      >
        <Plus />
        <span>{text('storyAddFiles')}</span>
      </button>
    </div>
  )
}

/** The project's files and the library, with what is chosen going into the film. */
function AddPanel({ onAdd }: { onAdd: (mediaIds: string[]) => Promise<void> }) {
  const text = useStoryText()
  const [busy, setBusy] = useState(false)
  const chosen = useMediaLibraryStore((state) => state.selectedMediaIds)
  const media = useMediaLibraryStore((state) => state.mediaItems)
  const ids = media.filter((item) => chosen.includes(item.id)).map((item) => item.id)
  return (
    <>
      <div className="fl-story-bin">
        <MediaLibrary />
      </div>
      {ids.length > 0 && (
        <div className="fl-story-foot">
          <button
            type="button"
            className="fl-pill fl-pill-accent"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void onAdd(ids).finally(() => setBusy(false))
            }}
          >
            <Plus />
            <span>{text('storyAddToFilm')}</span>
          </button>
        </div>
      )}
    </>
  )
}

const TAB: Partial<Record<StoryTool, 'video' | 'audio' | 'effects' | 'motion'>> = {
  steady: 'motion',
  movement: 'motion',
  sound: 'audio',
}

/** One part of the editor's inspector. The film's tools show it without the tabs to its other parts. */
function Inspector({ tab, tabs }: { tab?: 'video' | 'audio' | 'effects' | 'motion'; tabs?: boolean }) {
  const setTab = useEditorStore((state) => state.setClipInspectorTab)
  const chosen = useSelectionStore((state) => state.selectedItemIds.join())
  useEffect(() => {
    if (tab) setTab(tab)
  }, [tab, chosen, setTab])
  return (
    <div className="fl-story-inspector" data-tabs={tabs ? '' : undefined} dir="ltr">
      <ClipPanel />
    </div>
  )
}

/**
 * The editor's own controls leave a locked track to whoever shows them: the timeline does not open them
 * there, so here they are shown but cannot be used, with the reason.
 */
export function ToolPanel(props: Parameters<typeof Tool>[0]): ReactNode {
  const text = useStoryText()
  const { tool, clip, other } = props
  const linked = useItemsStore((state) => state.linkedItemsByItemId)
  const tracks = useItemsStore((state) => state.tracks)
  const item = clip ?? other
  const film = tool === 'transition' ? filmNow().track?.id : undefined
  const locked = useMemo(() => getEffectivelyLockedTrackIds(tracks), [tracks])
  const parts = item && CLIP_TOOLS.has(tool) ? [item, ...(WITH_SOUND.has(tool) ? (linked[item.id] ?? []) : [])] : []
  const stuck = parts.some((part) => locked.has(part.trackId)) || (film !== undefined && locked.has(film))
  if (!stuck) return <Tool {...props} />
  return (
    <>
      <p className="fl-story-said fl-story-stuck" role="alert">
        {text('storyLocked')}
      </p>
      <div className="fl-story-held" inert>
        <Tool {...props} />
      </div>
    </>
  )
}
const WITH_SOUND = new Set<StoryTool>(['speed', 'sound'])

function Tool({
  tool,
  clip,
  other,
  fps,
  poster,
  join,
  inside,
  onSplit,
  onAddMedia,
  onClose,
}: {
  tool: StoryTool
  clip: TimelineItem | null
  /** What is chosen off the row: a title, an overlay or a sound. */
  other: TimelineItem | null
  fps: number
  poster?: string
  join: Transition | null
  inside: boolean
  onSplit: () => void
  onAddMedia: (mediaIds: string[]) => Promise<void>
  onClose: () => void
}): ReactNode {
  const markerId = useSelectionStore((state) => state.selectedMarkerId)
  useTranslation()
  switch (tool) {
    case 'trim': {
      return clip && <TrimPanel clip={clip} fps={fps} poster={poster} inside={inside} onSplit={onSplit} />
    }
    case 'speed': {
      return clip?.type === 'video' && <SpeedPanel key={clip.id} clip={clip} fps={fps} />
    }
    case 'crop': {
      return (
        clip && (
          <div className="fl-story-crop">
            <VideoSection items={[clip]} />
          </div>
        )
      )
    }
    case 'cutout': {
      return clip?.type === 'video' && <SubjectCutoutSection key={clip.id} item={clip} />
    }
    case 'transition': {
      return join ? <div className="fl-story-transition"><TransitionPanel /></div> : <TransitionsPanel />
    }
    case 'look': {
      return clip && <LookPanel clip={clip} poster={poster} />
    }
    case 'title':
    case 'item': {
      if (other?.type === 'text' && !isCaption(other)) return <TitlePanel title={other} />
      return <Inspector tabs tab="video" />
    }
    case 'add': {
      return <AddPanel onAdd={onAddMedia} />
    }
    case 'music': {
      return <MusicPanel onDone={onClose} />
    }
    case 'mix': {
      return <VoiceMusicPanel defaultOpen />
    }
    case 'captions': {
      return <CaptionsPanel />
    }
    case 'transcript': {
      return (
        <Suspense fallback={null}>
          <Transcript active />
        </Suspense>
      )
    }
    case 'chapters': {
      return markerId ? <MarkerPanel /> : <MarkerList />
    }
    case 'shape': {
      return <CanvasPanel />
    }
    default: {
      return <Inspector tab={TAB[tool]} />
    }
  }
}
