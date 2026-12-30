/**
 * Everyday Studio in Frameleaf 2.0 (FL-2495): a large preview over one row of clips. It shows and
 * edits the open timeline itself (`story-edit.ts`), so Advanced opens exactly what is here.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Captions,
  Clapperboard,
  Crop,
  Ellipsis,
  Gauge,
  Maximize,
  Minimize,
  Move,
  Music,
  Palette,
  Pause,
  Pencil,
  Play,
  Scissors,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  Type,
  Vibrate,
  Volume2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useMediaPosterUrls } from '@/features/editor/components/mini-timeline/use-clip-thumbnails'
import { PreviewArea } from '@/features/editor/components/preview-area'
import { SettingsDialog } from '@/features/editor/components/settings-dialog'
import { ShortcutsDialog } from '@/features/editor/components/shortcuts-dialog'
import { useMaskEditorStore } from '@/features/editor/deps/preview'
import { requestRestore, restoreAvailable } from '@/features/editor/restore-service'
import type { StudioLayoutProps } from '@/features/editor/studio-layout'
import { MonitorVolumeControl } from '@/features/preview/components/monitor-volume-control'
import { MicRecordControl } from '@/features/timeline/components/mic-record-control'
import { useCompositionNavigationStore, getActiveTabId } from '@/features/timeline/stores/composition-navigation-store'
import { useCompositionsStore } from '@/features/timeline/stores/compositions-store'
import { useItemsStore } from '@/features/timeline/stores/items-store'
import { useSequencesStore } from '@/features/timeline/stores/sequences-store'
import { useTimelineStore } from '@/features/timeline/stores/timeline-store'
import { usePlaybackStore } from '@/shared/state/playback'
import { useSelectionStore } from '@/shared/state/selection'
import type { TimelineItem } from '@/types/timeline'
import { Cards } from './cards'
import { MediaDialogs } from './media-dialogs'
import { ToolPanel } from './panels'
import { waitForBinMedia } from '../library-finder'
import { ownLayout } from '../own-layout'
import { addMediaToFilm, addMusic, addTitleOver, filmNow, inTurn, nextFilmIndex } from './story-add'
import { reorderStoryClip, reverseStoryClip } from './story-edit'
import { reportStory } from './story-report'
import { focusCard, freezeAt, removePicked, splitAt, useStoryShortcuts } from './story-shortcuts'
import { canSplit } from './story-split'
import { CLIP_TOOLS, clockText, openTool, say, scrolling, useStory, useStoryText, type StoryTool } from './story-store'
import { momentIn, storyView } from './story-view'
import type { StoryboardString } from '@frameleaf/host/storyboard-strings'
import './storyboard.css'

const TITLES: Record<StoryTool, StoryboardString> = {
  trim: 'storyTrim',
  crop: 'storyCrop',
  look: 'storyLook',
  speed: 'storySpeed',
  sound: 'storySound',
  steady: 'storySteady',
  movement: 'storyMovement',
  title: 'storyTitle',
  cutout: 'storyCutout',
  transition: 'storyTransition',
  item: 'storyOverlay',
  add: 'storyAddMedia',
  music: 'storyMusic',
  mix: 'storyMix',
  captions: 'storyCaptions',
  transcript: 'storyTranscript',
  chapters: 'storyChapters',
  shape: 'storyShape',
}

/** Drawn here, in the page's direction. The editor's own panels run left to right, as in Advanced. */
const OWN = new Set<StoryTool>(['trim', 'look', 'speed', 'music'])


type Entry =
  | { id: string; label: string; icon?: LucideIcon; tool?: StoryTool; checked?: boolean; disabled?: boolean; danger?: boolean; run: () => void }
  | null

const seek = (frame: number) => usePlaybackStore.getState().setCurrentFrame(Math.max(0, Math.round(frame)))
const select = (id: string) => useSelectionStore.getState().selectItems([id])

function MenuItems({ entries, kind }: { entries: Entry[]; kind: 'context' | 'dropdown' }) {
  const Item = kind === 'context' ? ContextMenuItem : DropdownMenuItem
  const Line = kind === 'context' ? ContextMenuSeparator : DropdownMenuSeparator
  return entries.map((entry, index) =>
    entry === null ? (
      <Line key={index} />
    ) : entry.checked !== undefined && kind === 'dropdown' ? (
      <DropdownMenuCheckboxItem key={entry.id} checked={entry.checked} onCheckedChange={entry.run}>
        {entry.label}
      </DropdownMenuCheckboxItem>
    ) : (
      <Item key={entry.id} disabled={entry.disabled} data-danger={entry.danger ? '' : undefined} onSelect={entry.run}>
        {entry.icon && <entry.icon />}
        {entry.label}
      </Item>
    ),
  )
}

/** Whether the film is inside a clip and its sound, without drawing on every frame. */
const useInside = (item: TimelineItem | null, linked: readonly TimelineItem[] | undefined) =>
  usePlaybackStore((state) => item !== null && canSplit(item, linked, state.currentFrame))

/** A card's menu, drawn when it opens; the row does not need to know where the film is. */
function CardMenu({ item, entries }: { item: TimelineItem; entries: (item: TimelineItem, inside: boolean) => Entry[] }): ReactNode {
  const inside = useInside(item, useItemsStore((state) => state.linkedItemsByItemId[item.id]))
  return <MenuItems entries={entries(item, inside)} kind="context" />
}

/** Play, move from clip to clip, and drag through the film. */
function Transport({ clips, fps, stage }: { clips: TimelineItem[]; fps: number; stage: React.RefObject<HTMLElement | null> }) {
  const text = useStoryText()
  const playing = usePlaybackStore((state) => state.isPlaying)
  const frame = usePlaybackStore((state) => state.currentFrame)
  const end = useItemsStore((state) => state.maxItemEndFrame)
  const [full, setFull] = useState(false)
  useEffect(() => {
    const told = () => setFull(document.fullscreenElement !== null)
    document.addEventListener('fullscreenchange', told)
    return () => document.removeEventListener('fullscreenchange', told)
  }, [])
  const at = Math.min(frame, end)
  return (
    <div className="fl-story-play" dir="ltr">
      <button
        type="button"
        className="fl-pill"
        aria-label={text('storyPrevious')}
        data-tooltip={text('storyPrevious')}
        onClick={() => seek(clips.findLast((clip) => clip.from < frame - fps * 0.3)?.from ?? 0)}
      >
        <SkipBack />
      </button>
      <button
        type="button"
        className="fl-pill fl-story-play-main"
        aria-label={text(playing ? 'storyPause' : 'storyPlay')}
        onClick={() => {
          const playback = usePlaybackStore.getState()
          if (!playing && end > 0 && frame >= end - 1) seek(0)
          playback.togglePlayPause()
        }}
      >
        {playing ? <Pause /> : <Play />}
      </button>
      <button
        type="button"
        className="fl-pill"
        aria-label={text('storyNext')}
        data-tooltip={text('storyNext')}
        onClick={() => seek(clips.find((clip) => clip.from > frame)?.from ?? Math.max(0, end - 1))}
      >
        <SkipForward />
      </button>
      <span className="fl-story-clock">{clockText(at / fps)}</span>
      <input
        type="range"
        className="fl-story-scrub"
        dir="ltr"
        aria-label={text('storyPosition')}
        aria-valuetext={clockText(at / fps)}
        min={0}
        max={Math.max(1, end - 1)}
        step={1}
        value={at}
        style={{ '--at': `${end > 1 ? (at / (end - 1)) * 100 : 0}%` } as React.CSSProperties}
        onChange={(event) => seek(Number(event.target.value))}
      />
      <span className="fl-story-clock">{clockText(end / fps)}</span>
      <MonitorVolumeControl />
      {/* Not on an iPhone, which shows only its own player full screen. */}
      {document.fullscreenEnabled && <button
        type="button"
        className="fl-pill"
        aria-label={text(full ? 'storyExitFullScreen' : 'storyFullScreen')}
        data-tooltip={text(full ? 'storyExitFullScreen' : 'storyFullScreen')}
        onClick={() => void (full ? document.exitFullscreen() : stage.current?.requestFullscreen())?.catch(() => undefined)}
      >
        {full ? <Minimize /> : <Maximize />}
      </button>}
    </div>
  )
}

export function Storyboard({ project }: StudioLayoutProps) {
  const text = useStoryText()
  const { tool, joinId, dir, said } = useStory()
  const items = useItemsStore((state) => state.items)
  const tracks = useItemsStore((state) => state.tracks)
  const linked = useItemsStore((state) => state.linkedItemsByItemId)
  const transitions = useTimelineStore((state) => state.transitions)
  const fps = useTimelineStore((state) => state.fps)
  const addMarker = useTimelineStore((state) => state.addMarker)
  const selectedIds = useSelectionStore((state) => state.selectedItemIds)
  const masking = useMaskEditorStore((state) => state.isEditing)
  const sequenceIds = useSequencesStore((state) => state.topLevelSequenceIds)
  const compositions = useCompositionsStore((state) => state.compositionById)
  const breadcrumbs = useCompositionNavigationStore((state) => state.breadcrumbs)
  const openedFilm = useCompositionNavigationStore((state) => state.activeCompositionId)
  const switchToSequence = useCompositionNavigationStore((state) => state.switchToSequence)
  const stage = useRef<HTMLElement>(null)
  const [dialog, setDialog] = useState<'shortcuts' | 'settings' | null>(null)
  useStoryShortcuts()

  // The preview draws the film here, whatever tab the editor was left on.
  useLayoutEffect(() => ownLayout(false), [])

  const view = useMemo(() => storyView({ items, tracks, transitions, linked }), [items, tracks, transitions, linked])
  const { clips, titles, joins, music } = view
  const chosen = useMemo(() => new Set(selectedIds), [selectedIds])
  const picked = items.filter((item) => chosen.has(item.id))
  const inFilm = clips.filter((clip) => chosen.has(clip.id))
  // A picture and its sound chosen together (in Advanced, or in the preview) are one clip.
  const clip = inFilm.length === 1 && picked.every((item) => item === inFilm[0] || linked[item.id]?.includes(inFilm[0]!)) ? inFilm[0]! : null
  const other = clip === null && inFilm.length === 0 && picked.length > 0 ? picked[0]! : null
  const many = clip === null && inFilm.length > 0 && picked.length > 1

  const join = tool === 'transition' && joinId ? (joins.get(joinId) ?? null) : null
  const joinClip = joinId ? clips.find((entry) => entry.id === joinId) : undefined
  const joinAt = joinClip ? clips.indexOf(joinClip) : -1
  // The editor's transition panels work on what is chosen: the transition, or the clip before the cut.
  useEffect(() => {
    if (tool !== 'transition') return
    if (joinAt < 1) {
      openTool(null)
    } else if (join) {
      useSelectionStore.getState().selectTransition(join.id)
    } else {
      select(clips[joinAt - 1]!.id)
    }
    // Something else chosen, in the preview or among the sounds: the panel has nothing left to show.
    return useSelectionStore.subscribe(({ selectedItemIds, selectedTransitionId }) => {
      const { transitions } = useTimelineStore.getState()
      const gone = join && !transitions.some(({ id }) => id === join.id)
      const held = selectedTransitionId
        ? transitions.some(({ id, rightClipId }) => id === selectedTransitionId && rightClipId === joinId)
        : selectedItemIds.length === 1 && selectedItemIds[0] === clips[joinAt - 1]?.id
      if (!gone && !held) openTool(null)
    })
  }, [tool, joinId, joinAt, join?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const usable = (entry: StoryTool, item: TimelineItem | null) => {
    if (!CLIP_TOOLS.has(entry)) return true
    if (!item) return other !== null
    const video = item.type === 'video'
    if (entry === 'crop') return video || item.type === 'composition'
    if (['speed', 'sound', 'steady', 'cutout'].includes(entry)) return video
    return entry !== 'title' && entry !== 'item'
  }
  // A title, picture or sound off the row has one panel, whichever tool was open.
  const shown: StoryTool | null = !tool || !usable(tool, clip) ? null : other && CLIP_TOOLS.has(tool) ? 'item' : tool
  const heading = other && shown === 'item'
    ? text(other.type === 'text' ? 'storyTitle' : other.type === 'audio' ? 'storySound' : other.type === 'subtitle' ? 'storyCaptions' : 'storyOverlay')
    : shown && text(shown === 'trim' && clip && clip.type !== 'video' ? 'storyLength' : TITLES[shown])

  const posters = useMediaPosterUrls(useMemo(() => (clip?.mediaId ? [clip.mediaId] : []), [clip?.mediaId]))
  const inside = useInside(clip, clip ? linked[clip.id] : undefined)
  const toggle = useCallback((id: StoryTool) => openTool(useStory.getState().tool === id ? null : id), [])

  // The keyboard goes into a tool when it opens, and back to where it was opened from when it closes.
  const panel = useRef<HTMLElement>(null)
  const opened = useRef<StoryTool | null>(null)
  useEffect(() => {
    const was = opened.current
    opened.current = shown
    if (shown && shown !== was && !panel.current?.contains(document.activeElement)) {
      panel.current?.focus({ preventScroll: true })
    } else if (was && !shown && (document.activeElement === document.body || document.activeElement === null)) {
      const button = document.querySelector<HTMLElement>(`.fl-story-board [data-tool="${was}"]`)
      if (button) button.focus({ preventScroll: true })
      else focusCard(clips.findIndex((entry) => chosen.has(entry.id)))
    }
  }, [shown]) // eslint-disable-line react-hooks/exhaustive-deps

  const move = useCallback(
    (clipId: string, index: number) => {
      if (!reportStory(reorderStoryClip(clipId, index))) return
      select(clipId)
      const item = useItemsStore.getState().itemById[clipId]
      say(text('storyMoved', { name: item?.label ?? '', number: index + 1, total: clips.length }))
      requestAnimationFrame(() =>
        document
          .querySelector(`[data-story-card="${CSS.escape(clipId)}"]`)
          ?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: scrolling() }),
      )
    },
    [clips.length, text],
  )

  const pick = useCallback(
    (item: TimelineItem, add: boolean) => {
      const selection = useSelectionStore.getState()
      if (add) {
        const ids = selection.selectedItemIds
        selection.selectItems(ids.includes(item.id) ? ids.filter((id) => id !== item.id) : [...ids, item.id])
        return
      }
      selection.selectItems([item.id])
      if (useStory.getState().tool === 'transition') openTool(null)
      const now = usePlaybackStore.getState().currentFrame
      if (now < item.from || now >= item.from + item.durationInFrames) seek(item.from + (joins.get(item.id)?.durationInFrames ?? 0))
    },
    [joins],
  )

  const choose = useCallback((item: TimelineItem) => {
    select(item.id)
    seek(momentIn(item))
    openTool('item')
  }, [])

  const editTitle = (item: TimelineItem) => {
    const title = titles.get(item.id) ?? addTitleOver(item)
    if (title) choose(title)
    else toast.error(text('storyAddFailed'))
  }

  const openJoin = useCallback((item: TimelineItem) => {
    seek(item.from)
    openTool('transition', item.id)
  }, [])

  const addMedia = useCallback(
    (mediaIds: string[], index?: number) => {
      // Dropped between two cards: the place is after the first of them, wherever it is by then.
      const before = index === undefined ? null : (filmNow().clips[index - 1]?.id ?? null)
      return inTurn(async (stillOpen) => {
        const { clips: now } = filmNow()
        const after = now.findIndex((entry) => entry.id === before)
        let at = index === undefined ? nextFilmIndex() : after === -1 ? Math.min(index, now.length) : after + 1
        for (const id of mediaIds) {
          try {
            // A library picture dragged here is still on its way into the project.
            const media = await waitForBinMedia(id)
            if (!stillOpen()) return
            if (media.mimeType.startsWith('audio/')) {
              await addMusic(media, media.fileName)
              continue
            }
            const result = await addMediaToFilm(media, media.fileName, at)
            if (!stillOpen()) return
            if (!reportStory(result)) {
              if (result.status === 'refused' && result.reason === 'missing') toast.error(text('storyAddFailed'))
              return
            }
            at += 1
          } catch {
            if (stillOpen()) toast.error(text('storyAddFailed'))
            return
          }
        }
      })
    },
    [text],
  )

  const split = (item: TimelineItem) => splitAt(item.id, usePlaybackStore.getState().currentFrame)
  const freeze = (item: TimelineItem) => freezeAt(item.id)

  const toolsFor = (item: TimelineItem): Entry[] => {
    const video = item.type === 'video'
    const entry = (id: StoryTool, icon: LucideIcon, label: StoryboardString = TITLES[id]): Entry => ({
      id,
      tool: id,
      icon,
      label: text(label),
      run: () => openTool(id),
    })
    return [
      entry('trim', Scissors, video ? 'storyTrim' : 'storyLength'),
      (video || item.type === 'composition') && entry('crop', Crop),
      entry('look', Palette),
      video && entry('speed', Gauge),
      video && entry('sound', Volume2),
      video ? entry('steady', Vibrate) : entry('movement', Move),
      { id: 'title', icon: Type, label: text('storyTitle'), run: () => editTitle(item) },
    ].filter((value): value is Entry => value !== false)
  }

  const moreFor = (item: TimelineItem, within: boolean): Entry[] => {
    const at = clips.findIndex((entry) => entry.id === item.id)
    const video = item.type === 'video'
    return [
      ...(video
        ? [
            { id: 'freeze', label: text('storyFreeze'), disabled: !within, run: () => freeze(item) },
            { id: 'cutout', label: text('storyCutout'), run: () => openTool('cutout') },
            { id: 'transcript', label: text('storyTranscript'), run: () => openTool('transcript') },
          ]
        : []),
      ...(at > 0 ? [{ id: 'join', label: text('storyTransition'), run: () => openJoin(item) }] : []),
      ...(restoreAvailable && item.mediaId ? [{ id: 'restore', label: text('storyRestore'), run: () => requestRestore() }] : []),
      null,
      { id: 'earlier', label: text('storyEarlier'), disabled: at <= 0, run: () => move(item.id, at - 1) },
      { id: 'later', label: text('storyLater'), disabled: at === clips.length - 1, run: () => move(item.id, at + 1) },
    ]
  }

  /** The card's own menu: everything about the clip, on the clip it was opened on. */
  const cardMenu = (item: TimelineItem, within: boolean): Entry[] => {
    const entries: Entry[] = [
      ...toolsFor(item),
      null,
      { id: 'split', label: text('storySplit'), disabled: !within, run: () => split(item) },
      ...(item.type === 'video' ? [{ id: 'reverse', label: text('storyBackwards'), run: () => void reportStory(reverseStoryClip(item.id)) }] : []),
      ...moreFor(item, within),
      null,
      { id: 'delete', label: text('storyDelete'), danger: true, run: removePicked },
    ]
    return entries.map((entry) =>
      entry && {
        ...entry,
        run: () => {
          // Delete is for all that is chosen when this clip is among it; every other entry is for this one.
          if (entry.id !== 'delete' || !useSelectionStore.getState().selectedItemIds.includes(item.id)) select(item.id)
          entry.run()
        },
      },
    )
  }
  // The row is drawn again only when the film changes, so what it is given stays the same between frames.
  const latestMenu = useRef(cardMenu)
  latestMenu.current = cardMenu
  const menu = useCallback(
    (item: TimelineItem) => <CardMenu item={item} entries={(...on) => latestMenu.current(...on)} />,
    [],
  )
  const toggleAdd = useCallback(() => toggle('add'), [toggle])
  const dropMedia = useCallback((ids: string[], index: number) => void addMedia(ids, index), [addMedia])

  const film: Entry[] = [
    { id: 'mix', label: text('storyMix'), run: () => openTool('mix') },
    { id: 'transcript', label: text('storyTranscript'), run: () => openTool('transcript') },
    ...(restoreAvailable ? [{ id: 'restore', label: text('storyRestore'), run: () => requestRestore() }] : []),
    null,
    { id: 'chapters', label: text('storyChapters'), run: () => openTool('chapters') },
    {
      id: 'chapter-here',
      label: text('storyChapterHere'),
      run: () => {
        addMarker(usePlaybackStore.getState().currentFrame)
        openTool('chapters')
      },
    },
    { id: 'shape', label: text('storyShape'), run: () => openTool('shape') },
    null,
    { id: 'shortcuts', label: text('storyShortcuts'), run: () => setDialog('shortcuts') },
    { id: 'settings', label: text('storySettings'), run: () => setDialog('settings') },
  ]

  const activeSequence = getActiveTabId(breadcrumbs)
  const filmName = (id: string | null) => (id ? (compositions[id]?.name ?? '') : text('storyMainFilm'))
  const pill = (entry: Entry) =>
    entry && (
      <button
        key={entry.id}
        type="button"
        className="fl-pill"
        aria-pressed={entry.tool ? shown === entry.tool : undefined}
        data-tool={entry.tool}
        onClick={entry.tool ? () => toggle(entry.tool!) : entry.run}
      >
        {entry.icon && <entry.icon />}
        <span>{entry.label}</span>
      </button>
    )

  return (
    <div className="fl-story" dir={dir} data-panel={shown ? '' : undefined} data-frameleaf-storyboard="">
      <div className="fl-story-body">
        <section ref={stage} className="fl-story-view">
          <div className="fl-story-stage" dir="ltr">
            <PreviewArea project={project} />
            {clips.length === 0 && (
              <p className="fl-story-empty" dir={dir}>
                {text('storyEmpty')}
              </p>
            )}
          </div>
          <Transport clips={clips} fps={fps} stage={stage} />
        </section>
        {shown && (
          <aside ref={panel} tabIndex={-1} className="fl-story-panel" aria-label={heading ?? undefined} inert={masking && shown !== 'item' && shown !== 'look'}
            onKeyDown={(event) => {
              // A menu or picker opened from here is drawn elsewhere and closes itself.
              if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
              event.stopPropagation()
              openTool(null)
            }}>
            <header>
              <h2>{heading}</h2>
              <button type="button" className="fl-pill" aria-label={text('storyClose')} onClick={() => openTool(null)}>
                <X />
              </button>
            </header>
            <div className="fl-story-panel-body" data-tool={shown} dir={OWN.has(shown) ? undefined : 'ltr'}>
              <ToolPanel
                tool={shown}
                clip={clip}
                other={picked.length === 1 ? other : null}
                fps={fps}
                poster={clip?.mediaId ? posters.get(clip.mediaId) : undefined}
                join={join}
                inside={inside}
                onSplit={() => clip && split(clip)}
                onAddMedia={(ids) => addMedia(ids)}
                onClose={() => openTool(null)}
              />
            </div>
          </aside>
        )}
      </div>
      <section className="fl-story-board" aria-label={text('storyboard')} inert={masking}>
        <div className="fl-story-tools" role="toolbar" aria-label={clip?.label ?? text('storyboard')}>
          {clip ? (
            <>
              {toolsFor(clip).map((entry) => pill(entry))}
              <span className="fl-story-rule" />
              <span data-tooltip={inside ? undefined : text('storySplitHint')}>
                <button type="button" className="fl-pill" disabled={!inside} onClick={() => split(clip)}>
                  <Scissors />
                  <span>{text('storySplit')}</span>
                </button>
              </span>
              <button type="button" className="fl-pill" aria-label={text('storyDelete')} data-tooltip={text('storyDelete')} onClick={removePicked}>
                <Trash2 />
              </button>
              <DropdownMenu dir={dir}>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="fl-pill" aria-label={text('storyMoreClip')} data-tooltip={text('storyMoreClip')}>
                    <Ellipsis />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="fl-story-menu">
                  <MenuItems entries={moreFor(clip, inside)} kind="dropdown" />
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : many ? (
            <>
              <strong className="fl-story-hint">{text('storySelected', { count: inFilm.length })}</strong>
              {pill({ id: 'delete', icon: Trash2, label: text('storyDelete'), run: removePicked })}
              {pill({ id: 'clear', label: text('storyClear'), run: () => useSelectionStore.getState().clearSelection() })}
            </>
          ) : other ? (
            <>
              <strong className="fl-story-hint">{(other.type === 'text' && other.text) || other.label}</strong>
              {pill({ id: 'edit', tool: 'item', icon: Pencil, label: text('storyEdit'), run: () => openTool('item') })}
              {pill({
                id: 'delete',
                icon: Trash2,
                label: text('storyDelete'),
                run: removePicked,
              })}
            </>
          ) : (
            <span className="fl-story-hint">{clips.length > 0 && text('storyChoose')}</span>
          )}
          <span className="fl-story-film">
            {(sequenceIds.length > 0 || openedFilm !== null) && (
              <DropdownMenu dir={dir}>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="fl-pill" aria-label={text('storyFilm', { name: filmName(openedFilm) })}>
                    <Clapperboard />
                    <span>{filmName(openedFilm)}</span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="fl-story-menu">
                  <MenuItems
                    kind="dropdown"
                    entries={[null, ...sequenceIds].map((id) => ({
                      id: id ?? 'main',
                      label: filmName(id),
                      checked: activeSequence === id,
                      run: () => {
                        openTool(null)
                        switchToSequence(id)
                      },
                    }))}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {pill({ id: 'captions', tool: 'captions', icon: Captions, label: text('storyCaptions'), run: () => openTool('captions') })}
            <DropdownMenu dir={dir}>
              <DropdownMenuTrigger asChild>
                <button type="button" className="fl-pill" aria-label={text('storyMoreFilm')} data-tooltip={text('storyMoreFilm')}>
                  <SlidersHorizontal />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="fl-story-menu">
                <MenuItems entries={film} kind="dropdown" />
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        <Cards
          view={view}
          fps={fps}
          chosen={chosen}
          onPick={pick}
          onChoose={choose}
          onMove={move}
          onJoin={openJoin}
          onAdd={toggleAdd}
          onDropMedia={dropMedia}
          menu={menu}
        />
        {/* From left to right in every language, as the clips above. */}
        <div className="fl-story-sounds" dir="ltr">
          <div className="fl-story-music" role="group" aria-label={text('storyMusic')}>
            {music.map((item) => (
              <button
                key={item.id}
                type="button"
                className="fl-story-sound"
                aria-pressed={chosen.has(item.id)}
                style={{ flexGrow: item.durationInFrames }}
                onClick={() => choose(item)}
              >
                <Music />
                <span>{item.label}</span>
                <small>{clockText(item.durationInFrames / fps)}</small>
              </button>
            ))}
            <button
              type="button"
              className="fl-pill"
              aria-label={text('storyAddMusic')}
              data-tool="music"
              data-tooltip={music.length > 0 ? text('storyAddMusic') : undefined}
              onClick={() => toggle('music')}
            >
              <Music />
              {music.length === 0 && <span>{text('storyAddMusic')}</span>}
            </button>
          </div>
          <div className="fl-story-voice" role="group" aria-label={text('storyVoice')}>
            <span aria-hidden="true">{text('storyVoice')}</span>
            <MicRecordControl />
          </div>
        </div>
      </section>
      <p className="sr-only" role="status">
        {said}
      </p>
      {/* The media bin asks them itself while it is open. */}
      {shown !== 'add' && <MediaDialogs />}
      <ShortcutsDialog open={dialog === 'shortcuts'} onOpenChange={(open) => setDialog(open ? 'shortcuts' : null)} />
      <SettingsDialog open={dialog === 'settings'} onOpenChange={(open) => setDialog(open ? 'settings' : null)} />
    </div>
  )
}
