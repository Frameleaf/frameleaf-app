/** One row of clips (FL-2495): drag to put them in order, choose one to change it. */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeftRight, Link2Off, Plus, Type, VolumeX } from 'lucide-react'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { useClipStartFrameUrl, useMediaPosterUrls } from '@/features/editor/components/mini-timeline/use-clip-thumbnails'
import { useMediaLibraryStore } from '@/features/editor/deps/media-library'
import { clearMediaDragData, getMediaDragData } from '@/features/media-library/utils/drag-data-cache'
import { usePlaybackStore } from '@/shared/state/playback'
import type { TextItem, TimelineItem } from '@/types/timeline'
import { scrolling, secondsText, useStory, useStoryText } from './story-store'
import { CARD_GAP, cardWidth, dropIndex, storyX, type StoryView } from './story-view'

const DRAG_AFTER_PX = 6
/** A finger held this long picks the card up; held on without moving, the menu opens. */
const LIFT_MS = 350
const EDGE_PX = 60
const EDGE_STEP_PX = 12

interface CardsProps {
  view: StoryView
  fps: number
  chosen: ReadonlySet<string>
  onPick: (clip: TimelineItem, add: boolean) => void
  onChoose: (item: TimelineItem) => void
  onMove: (clipId: string, index: number) => void
  onJoin: (clip: TimelineItem, index: number) => void
  onAdd: () => void
  /** Media dragged in from the project or the library. */
  onDropMedia: (mediaIds: string[], index: number) => void
  menu: (clip: TimelineItem) => ReactNode
}

const nameOf = (item: TimelineItem) => (item.type === 'text' ? item.text : '') || item.label

const thumbnailOf = (item: TimelineItem) =>
  'thumbnailUrl' in item && typeof item.thumbnailUrl === 'string' ? item.thumbnailUrl : undefined

/** The frame a trimmed video starts on; a clip that starts its video uses the poster it already has. */
function StartFrame({ clip, fps, poster }: { clip: TimelineItem; fps: number; poster?: string }) {
  const url = useClipStartFrameUrl(
    {
      id: clip.id,
      type: clip.type,
      label: clip.label,
      trackName: '',
      mediaId: clip.mediaId,
      from: clip.from,
      durationInFrames: clip.durationInFrames,
      sourceStartFrames: Math.max(0, clip.sourceStart ?? 0),
      sourceDurationFrames: Math.max(1, clip.sourceDuration ?? clip.durationInFrames),
      sourceFps: clip.sourceFps || fps,
      trimStartFrames: 0,
    },
    fps,
  )
  const src = url ?? poster
  return src ? <img src={src} alt="" draggable={false} /> : null
}

/** The line that shows where the film is, moved without drawing the row again. */
function Playhead({ clips, fps }: { clips: TimelineItem[]; fps: number }) {
  const line = useRef<HTMLLIElement>(null)
  useEffect(() => {
    const draw = () => {
      const { currentFrame, isPlaying } = usePlaybackStore.getState()
      const x = storyX(clips, fps, currentFrame)
      line.current?.style.setProperty('transform', `translateX(${x}px)`)
      const row = line.current?.closest('.fl-cards')
      if (isPlaying && row && (x < row.scrollLeft + 40 || x > row.scrollLeft + row.clientWidth - 120)) {
        row.scrollTo({ left: x - 120, behavior: scrolling() })
      }
    }
    draw()
    return usePlaybackStore.subscribe(draw)
  }, [clips, fps])
  return <li ref={line} className="fl-story-head" aria-hidden="true" />
}

export const Cards = memo(function Cards(props: CardsProps) {
  const { view, fps, chosen, onPick, onChoose, onMove, onJoin, onAdd, onDropMedia, menu } = props
  const { clips, titles, overlays, sounds, joins } = view
  const text = useStoryText()
  const dir = useStory((state) => state.dir)
  const row = useRef<HTMLDivElement>(null)
  const [drop, setDrop] = useState<{ id: string | null; before: number | null; x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const stopDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDrag.current?.(), [])

  const media = useMediaLibraryStore((state) => (state.isLoading ? null : state.mediaById))
  const broken = useMediaLibraryStore((state) => state.brokenMediaIds)
  const isMissing = ({ mediaId }: TimelineItem) =>
    mediaId !== undefined && media !== null && (!media[mediaId] || broken.includes(mediaId))
  const mediaIds = useMemo(
    () => [...new Set([...clips, ...overlays.values()].flatMap((item) => item.mediaId ?? []))],
    [clips, overlays],
  )
  const posters = useMediaPosterUrls(mediaIds)
  const posterOf = (item: TimelineItem) => (item.mediaId && posters.get(item.mediaId)) || thumbnailOf(item)

  /** Which card the pointer is in front of, scrolling the row when it nears an end. */
  const placeAt = (x: number, y: number): number | null => {
    const view = row.current
    if (!view) return null
    const box = view.getBoundingClientRect()
    if (y < box.top - EDGE_PX || y > box.bottom + EDGE_PX) return null
    if (x > box.right - EDGE_PX) view.scrollLeft += EDGE_STEP_PX
    else if (x < box.left + EDGE_PX) view.scrollLeft -= EDGE_STEP_PX
    const cards = [...view.querySelectorAll('[data-story-card]')].map((card) => card.getBoundingClientRect())
    return cards.filter((card) => card.left + card.width / 2 < x).length
  }

  const startDrag = (event: React.PointerEvent, clip: TimelineItem, index: number) => {
    if (event.button !== 0 || !event.isPrimary) return
    stopDrag.current?.()
    const touch = event.pointerType === 'touch'
    const from = { x: event.clientX, y: event.clientY }
    const id = event.pointerId
    let last = from
    let lifted = !touch
    let before: number | null = null
    dragged.current = false

    const show = () => {
      before = placeAt(last.x, last.y)
      setDrop({ id: clip.id, before, ...last })
    }
    // Held near an end, the row keeps scrolling while the pointer rests.
    const edge = setInterval(() => dragged.current && show(), 60)
    const lift = touch ? setTimeout(() => (lifted = true), LIFT_MS) : undefined
    const move = (next: PointerEvent) => {
      if (next.pointerId !== id) return
      last = { x: next.clientX, y: next.clientY }
      const far = Math.hypot(last.x - from.x, last.y - from.y) >= DRAG_AFTER_PX
      if (!lifted) {
        // A finger that moves first is scrolling the row.
        if (far) stop()
        return
      }
      if (!dragged.current && !far) return
      dragged.current = true
      show()
    }
    const hold = (next: TouchEvent) => {
      if (lifted && next.cancelable) next.preventDefault()
    }
    const up = (next: PointerEvent) => {
      if (next.pointerId !== id) return
      const to = dragged.current && before !== null ? dropIndex(before, index) : null
      stop()
      if (to !== null && to !== index) onMove(clip.id, to)
    }
    const cancel = (next: PointerEvent) => next.pointerId === id && stop()
    const escape = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || !dragged.current) return
      key.stopPropagation()
      stop()
    }
    const stop = () => {
      clearTimeout(lift)
      clearInterval(edge)
      stopDrag.current = null
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('touchmove', hold)
      window.removeEventListener('keydown', escape, true)
      setDrop(null)
      // The click that ends a drag is not a choice.
      setTimeout(() => (dragged.current = false))
    }
    stopDrag.current = stop
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('touchmove', hold, { passive: false })
    window.addEventListener('keydown', escape, true)
  }

  const draggedMedia = (): string[] => {
    const data = getMediaDragData()
    if (data?.type === 'media-item') return data.mediaId ? [data.mediaId] : []
    return data?.type === 'media-items' ? (data.items ?? []).map((item) => item.mediaId) : []
  }

  const moving = drop && clips.find((clip) => clip.id === drop.id)
  return (
    <div
      ref={row}
      className="fl-cards"
      // Film runs the way the timeline does, in every language.
      dir="ltr"
      onDragOver={(event) => {
        if (draggedMedia().length === 0) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        setDrop({ id: null, before: placeAt(event.clientX, event.clientY), x: event.clientX, y: event.clientY })
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null)
      }}
      onDrop={(event) => {
        const ids = draggedMedia()
        const at = placeAt(event.clientX, event.clientY)
        setDrop(null)
        if (ids.length === 0 || at === null) return
        event.preventDefault()
        clearMediaDragData()
        onDropMedia(ids, at)
      }}
    >
      <ul aria-label={text('storyClips')} style={{ gap: CARD_GAP }}>
        {clips.map((clip, index) => {
          const seconds = clip.durationInFrames / fps
          const name = nameOf(clip)
          const title = titles.get(clip.id)
          const overlay = overlays.get(clip.id)
          const sound = sounds.get(clip.id)
          const join = joins.get(clip.id)
          const speed = Number((clip.speed ?? 1).toPrecision(2))
          const missing = isMissing(clip)
          const quiet = sound && (sound.volume ?? 0) <= -60
          return (
            <li
              key={clip.id}
              data-story-card={clip.id}
              data-chosen={chosen.has(clip.id) || undefined}
              data-moving={drop?.id === clip.id || undefined}
              style={{ width: cardWidth(seconds) }}
            >
              {drop?.before === index && <span className="fl-story-drop" aria-hidden="true" />}
              {index > 0 && (
                <button
                  type="button"
                  className="fl-story-join"
                  data-set={join ? '' : undefined}
                  aria-label={text(join ? 'storyJoinEdit' : 'storyJoinAdd', { name })}
                  data-tooltip={text(join ? 'storyJoinEdit' : 'storyJoinAdd', { name })}
                  onClick={() => onJoin(clip, index)}
                >
                  {join ? <ArrowLeftRight /> : <Plus />}
                </button>
              )}
              <ContextMenu dir={dir}>
                <ContextMenuTrigger asChild onContextMenu={() => stopDrag.current?.()}>
                  <button
                    type="button"
                    className="fl-story-card"
                    aria-pressed={chosen.has(clip.id)}
                    aria-label={[
                      text('storyClipLabel', { number: index + 1, total: clips.length, name, length: secondsText(seconds) }),
                      missing && text('storyMissing'),
                    ]
                      .filter(Boolean)
                      .join('. ')}
                    aria-describedby="fl-story-hint"
                    aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                    onPointerDown={(event) => startDrag(event, clip, index)}
                    onClick={(event) => {
                      if (!dragged.current) onPick(clip, event.shiftKey || event.metaKey || event.ctrlKey)
                    }}
                    onKeyDown={(event) => {
                      if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
                      event.preventDefault()
                      event.stopPropagation()
                      const to = index + (event.key === 'ArrowLeft' ? -1 : 1)
                      if (to >= 0 && to < clips.length) onMove(clip.id, to)
                    }}
                  >
                    {clip.type === 'video' && (clip.sourceStart ?? 0) > 0 ? (
                      <StartFrame clip={clip} fps={fps} poster={posterOf(clip)} />
                    ) : posterOf(clip) ? (
                      <img src={posterOf(clip)} alt="" draggable={false} loading="lazy" />
                    ) : (
                      <span className="fl-story-name">{name}</span>
                    )}
                    {missing && (
                      <span className="fl-story-missing">
                        <Link2Off />
                        {text('storyMissing')}
                      </span>
                    )}
                    <span className="fl-story-marks">
                      {speed !== 1 && <span>{speed}×</span>}
                      {quiet && (
                        <span>
                          <VolumeX />
                        </span>
                      )}
                      <span className="fl-story-time">{secondsText(seconds)}</span>
                    </span>
                  </button>
                </ContextMenuTrigger>
                <ContextMenuContent className="fl-story-menu">{menu(clip)}</ContextMenuContent>
              </ContextMenu>
              {title && (
                <button
                  type="button"
                  className="fl-story-title"
                  data-chosen={chosen.has(title.id) || undefined}
                  onClick={() => onChoose(title)}
                >
                  <Type />
                  <span>{(title as TextItem).text}</span>
                </button>
              )}
              {overlay && (
                <button
                  type="button"
                  className="fl-story-over"
                  data-chosen={chosen.has(overlay.id) || undefined}
                  aria-label={`${text('storyOverlay')}: ${overlay.label}`}
                  data-tooltip={text('storyOverlay')}
                  onClick={() => onChoose(overlay)}
                >
                  {posterOf(overlay) && <img src={posterOf(overlay)} alt="" draggable={false} />}
                </button>
              )}
            </li>
          )
        })}
        <li className="fl-story-end">
          {drop?.before === clips.length && <span className="fl-story-drop" aria-hidden="true" />}
          <button type="button" onClick={onAdd}>
            <Plus />
            <span>{text('storyAdd')}</span>
          </button>
        </li>
        {clips.length > 0 && <Playhead clips={clips} fps={fps} />}
      </ul>
      <span id="fl-story-hint" hidden>
        {text('storyClipHint')}
      </span>
      {moving && (
        <div className="fl-story-ghost" aria-hidden="true" style={{ left: drop.x, top: drop.y }}>
          {posterOf(moving) && <img src={posterOf(moving)} alt="" />}
        </div>
      )}
    </div>
  )
})
