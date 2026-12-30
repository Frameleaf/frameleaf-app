/**
 * The Freecut editor inside Frameleaf (FL-88, `STU-201`).
 *
 * This document is the complete, unmodified Freecut editor — its router, panels, hotkeys, dialogs,
 * timeline, preview, effects, color and compose workspaces — started with Frameleaf's adapters in
 * place of Freecut's browser assumptions:
 *
 * - **Workspace.** `VirtualWorkspace` replaces the File System Access folder, so the editor needs
 *   no picker and runs the same in Safari, Firefox and Chromium. `WorkspaceGate` is not mounted.
 * - **Project.** The host's stored graph is the Freecut project document, written into the workspace
 *   before the editor route loads it. Every save the editor makes is forwarded to the host as a
 *   draft (`stageDraft`); the host stores it as a revision with the lease and revision rules of
 *   FL-89. A graph that changes elsewhere (a restore, a reload, a canonical command) reloads the
 *   editor from the new revision. A draft built before the host's own latest graph is refused, so it
 *   never replaces the host's change (FL-174, `graphVersion`).
 * - **Media.** The bin is the library selection the host authorized (`library-media.ts`), plus
 *   whatever the person imports inside the editor, which follows every remount (FL-174).
 * - **Navigation.** Leaving the editor route asks the host to navigate; the host runs its own
 *   unsaved-work guard.
 * - **Lifetime.** `dispose` unmounts React, releases every media URL and the workspace, and the
 *   host then removes this document, which ends whatever audio, GPU and worker state remains.
 *
 * Nothing here is given a token, an API base URL or an SDK, and saves, commands and navigation go
 * through the host port. That is a design rule, not a sandbox: this document is same-origin with the
 * session's cookies, and its media requests use them.
 */
import { saveHistorySteps } from './history-dirty'
import { applyStudioMode } from './studio-mode'
import { forgetFilmTracks } from './storyboard/story-film'
import { applyStoryboard } from './storyboard/story-store'
import { setRestoreOpen } from './shims/restore-service'
import { applyNumberLocale } from './number-locale'
import { StrictMode, Suspense, lazy, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router'
import { changeAppLanguage, i18n, i18nReady } from '@/i18n'
import { applyHostEngineStrings, spellAmerican } from './host-engine-strings'
import { registerStabiliseHost } from './shims/stabilise-service'
import './editor.css'
import { addTitleFonts } from './title-fonts'
import { routeTree } from '@/routeTree.gen'
import { ErrorBoundary } from '@/app/error-boundary'
import { RouteErrorScreen } from '@/app/route-error'
import { GlobalTooltip } from '@/components/ui/global-tooltip'
import { TooltipProvider } from '@/components/ui/tooltip'
import { setWorkspaceRoot } from '@/infrastructure/storage/workspace-fs/root'
import { bootstrapWorkspace } from '@/infrastructure/storage/workspace-fs/bootstrap'
import { projectJsonPath } from '@/infrastructure/storage/workspace-fs/paths'
import { createProject, getProject } from '@/infrastructure/storage'
import { blobUrlManager } from '@/infrastructure/browser/blob-url-manager'
import {
  clearLutReferences,
  installProjectLutKeeper,
} from '@/infrastructure/gpu-effects/lut/lut-references'
import { installProjectFontKeeper } from '@/shared/typography/project-fonts'
import { useTimelineSettingsStore } from '@/features/timeline/stores/timeline-settings-store'
import { watchLocalImports, type LocalImportWatch } from './project-imports'
import { createCompletionRetention } from './import-retention'
import { upscaleService } from '@/features/media-library/services/upscale-service'
import { hydrateGeneratedMedia, storeGeneratedMedia } from '@frameleaf/host/generated-media'
import {
  buildTimelineFromStores,
  saveTimeline,
} from '@/features/timeline/stores/timeline-persistence'
import { useMediaLibraryStore } from '@/features/media-library/stores/media-library-store'
import { usePlaybackStore } from '@/shared/state/playback'
import { useProjectStore } from '@/features/projects/stores/project-store'
import { createProjectObject } from '@/features/projects/utils/project-helpers'
import type { Project } from '@/types/project'
import type { StudioHostToFrameMessage } from '@frameleaf/host/frame-protocol'
import { STUDIO_FRAME_PROTOCOL_VERSION } from '@frameleaf/host/frame-protocol'
import type { StudioHostContext } from '@frameleaf/host/host-contract'
import { engineThemeVariables } from './theme-map'
import {
  cadenceFromDecimal,
  nearestTimelineFrame,
  withProjectCadence,
} from '@frameleaf/host/studio-timing'
import { handoffProjectFps, withStoredCadence } from './project-cadence'
import { call, connectToHost, post } from './host-port'
import { setCaptionTranslator } from '@/features/editor/services/caption-translation-host'
import { createLibraryFinder } from './library-finder'
import { setPersistenceGate } from './persistence-gate'
import { VirtualWorkspace } from './virtual-workspace'
import {
  acceptsWrite,
  beginMount,
  cancelMountTimer,
  confirmEcho,
  editsLostOnRemount,
  loadFinished,
  reconcileHostGraph,
  releaseMountTimers,
  reportLost,
  saveMayStart,
  sendEditorDraft,
  shouldResendDraft,
  takeFirstDraft,
  type DraftSendState,
  type EditorMount,
} from './draft-sync'
import {
  createLibraryMediaSeeder,
  followRetiredImports,
  retireProject,
  type LibraryMediaSeeder,
} from './library-media'
import { createClosedVectorSources } from './closed-vector-sources'
import { studioSourceJson } from '@frameleaf/host/source-resolution'
import { nativeVectorScope } from './native-vector-scope'
import { canonicalJson } from './canonical-commands'
import { installAudioWorkletShim } from './audio-worklet-shim'
import { hideFileSystemPickers, installBrowserShims } from './browser-shims'
import { installTimelineTouchEditing } from './timeline-touch'
import { RemotePreview, frameToTime, localPreviewSupport } from './remote-preview'
import { usePreviewBridgeStore } from '@/shared/state/preview-bridge'
import { publishScopeOwner, scopeTimelineContent } from './scope-owner'
import { installMediaImport } from './media-import'
import { createMediaFileRelinker, publishRelinkSources, type RelinkCapture } from './media-file-relink'
import { registerMediaFileRelink } from '@/features/media-library/stores/media-relinking-actions'
import { registerSubjectCutoutHost } from '@/shared/state/subject-cutout-host'
import { registerCloudCaptionHost } from '@/shared/state/cloud-caption-host'
import { createCloudCaptions } from './cloud-captions'
import { CloudCaptionBatchDialog, openCloudCaptionBatch } from './cloud-caption-batch'
import { captureSnapshot, restoreSnapshot } from '@/features/timeline/stores/commands/snapshot'
import { useCompositionNavigationStore } from '@/features/timeline/stores/composition-navigation-store'
import { useTimelineCommandStore } from '@/features/timeline/stores/timeline-command-store'
import { associateMediaWithProject } from '@/infrastructure/storage'
import { timelineEditContent } from './shims/timeline-persistence'
import { registerVoiceCleanupHost } from './shims/voice-cleanup-service'

installBrowserShims()
installAudioWorkletShim()
hideFileSystemPickers()
installMediaImport()

const LazyToaster = lazy(async () => {
  const { Toaster } = await import('@/components/ui/sonner')
  return { default: Toaster }
})

/* ------------------------------------------------------------------ */
/* Session                                                              */
/* ------------------------------------------------------------------ */

/**
 * The graph without the stamps Freecut refreshes on every save, for "did anything change". The id
 * is left out too: each editor mount reads the same graph under its own Freecut project id.
 */
const contentOf = (graph: unknown): string => {
  if (!graph || typeof graph !== 'object') return canonicalJson(graph)
  const {
    updatedAt: _updatedAt,
    id: _id,
    ...rest
  } = storeGeneratedMedia(graph) as Record<string, unknown>
  return canonicalJson(rest)
}

/** The host's count of graphs it put in place itself (FL-174); absent means 0. */
const graphVersionOf = (context: StudioHostContext): number => {
  const version = context.project.graphVersion
  return Number.isSafeInteger(version) && (version as number) >= 0 ? (version as number) : 0
}

/** The Studio project's UUID, or null for an unsaved draft (FL-638 Stabilise routes take a UUID). */
const studioProjectUuidOf = (context: StudioHostContext): string | null =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(context.project.id) ? context.project.id : null

/** The Freecut project id inside the stored graph, or a stable one for a project that has none. */
const engineProjectIdOf = (context: StudioHostContext): string => {
  const graph = context.project.graph as { id?: unknown } | null
  if (graph && typeof graph.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(graph.id))
    return graph.id
  return `frameleaf-${context.project.id.replace(/[^A-Za-z0-9_-]/g, '')}`
}

/**
 * Frameleaf's tokens on this document's root, and the engine's variables set from them
 * (`theme-map.ts`). The engine's own classes are dark, so the document stays `dark` in both themes.
 */
function applyTheme(context: StudioHostContext) {
  const root = document.documentElement
  root.classList.add('dark')
  root.dataset.frameleafTheme = context.theme.theme
  for (const [name, value] of Object.entries(context.theme.tokens))
    root.style.setProperty(name, value)
  for (const [name, value] of Object.entries(engineThemeVariables(context.theme)))
    root.style.setProperty(name, value)
}

/** The editor frame's session; `mount` and the draft rules live in `draft-sync.ts`. */
interface Session extends DraftSendState {
  context: StudioHostContext
  workspace: VirtualWorkspace
  media: LibraryMediaSeeder
  vectors: ReturnType<typeof createClosedVectorSources>
  /** FL-636: the bin's Library view. */
  libraryFinder?: ReturnType<typeof createLibraryFinder>
  root: Root
  /** The Freecut project id the host's graph carries; every draft is sent under it. */
  engineProjectId: string
  render: () => void
  unsubscribe: Array<() => void>
  /** Timers the current mount scheduled (draft debounce, settled-save); a remount cancels them. */
  mountTimers: Set<ReturnType<typeof setTimeout>>
  /**
   * Project ids of replaced mounts. An import that was still running in a replaced instance links
   * its media to that instance's project; `watchImports` carries it to the current one (FL-174).
   */
  retiredProjectIds: Set<string>
  /** The mount generation whose editor instance is on screen; a remount renders a new one last. */
  renderedGeneration: number
  /**
   * FL-638: the Studio project (UUID) of the editor instance on screen, recorded when it renders.
   * Stabilise queues its analysis for this one, never for a project a remount is still loading.
   */
  stabiliseProjectId?: string | null
  /** Files imported here, sent to the host to keep with the project (FL-103 / FL-105). */
  localImports?: LocalImportWatch
  relinkController?: AbortController
  relinkGuardStop?: () => void
  relinkGuarded?: boolean
  relinkCommitting?: boolean
  relinkEpoch?: number
}

let session: Session | null = null

const vectorIdentity = (context: StudioHostContext) => studioSourceJson({
  project: context.project, sourceEpoch: context.sourceEpoch, userId: context.auth.userId,
  online: context.online, draftHeld: context.draftHeld, imports: context.projectImports, assets: context.assets,
})
function reconcileVectors(state: Session): void {
  const context = state.context
  const identity = vectorIdentity(context)
  const mount = state.mount
  state.vectors.reconcile(nativeVectorScope(context, mount.projectId, mount.generation,
    () => !state.disposed && vectorIdentity(state.context) === identity && state.mount === mount &&
      !state.writePending && !state.pendingSend && !useTimelineSettingsStore.getState().isDirty))
}

/**
 * A new project for an empty handle: the host's name, a 1080p canvas, the handoff on V1. The grid
 * is the handoff's own frame rate when every handed-over video shares one of the editor's project
 * rates exactly, and 30 fps otherwise; either way the graph stores it as an exact rational (FL-93),
 * and a source on another cadence is converted, as a recorded decision, only at export.
 */
async function newProjectFor(context: StudioHostContext, id: string): Promise<Project> {
  const handoff = context.handoffAssetIds.filter((assetId) =>
    context.assets.some((asset) => asset.id === assetId && !asset.isOffline),
  )
  const { getAllMedia } = await import('@/infrastructure/storage')
  const media = handoff.length > 0 ? await getAllMedia() : []
  const created = createProjectObject(
    {
      name: context.project.name,
      width: 1920,
      height: 1080,
      fps: handoffProjectFps(handoff, media),
    },
    id,
  )
  const project = { ...created, metadata: withProjectCadence(created.metadata) } as Project
  if (handoff.length === 0) return project
  // The handoff becomes the starting cut through the same canonical commands a native client
  // would send, so a "make a movie" project is built exactly as the engine would build it.
  const { applyCanonicalCommands } = await import('./canonical-commands')
  const withTrack = {
    ...project,
    timeline: {
      tracks: [
        {
          id: 'track-v1',
          name: 'V1',
          kind: 'video',
          height: 80,
          locked: false,
          syncLock: true,
          visible: true,
          muted: false,
          solo: false,
          order: 0,
          items: [],
        },
        {
          id: 'track-a1',
          name: 'A1',
          kind: 'audio',
          height: 60,
          locked: false,
          syncLock: true,
          visible: true,
          muted: false,
          solo: false,
          order: 1,
          items: [],
        },
      ],
      items: [],
      transitions: [],
      keyframes: [],
    },
  } as unknown as Project
  // Stills run five seconds, videos their own length, end to end, on the grid of the new project
  // (the same frame count `clip.add` gives a video), so no clip overlaps the next.
  const fps = project.metadata.fps
  let atFrames = 0
  const envelopes = handoff.map((assetId, index) => {
    const record = media.find((entry) => entry.id === assetId)
    const isVideo = !!record && record.mimeType.startsWith('video/')
    const envelope = {
      id: 'clip.add',
      payload: {
        trackId: 'track-v1',
        assetId,
        at: { num: atFrames, den: fps },
        ...(isVideo ? {} : { duration: { num: 5, den: 1 } }),
      },
      revision: 0,
      idempotencyKey: `handoff:${context.project.id}:${index}`,
      issuedAt: 0,
    }
    atFrames += isVideo ? Math.max(1, Math.round(record.duration * fps)) : 5 * fps
    return envelope
  })
  const outcome = await applyCanonicalCommands(withTrack, envelopes, media)
  return outcome.status === 'applied' ? outcome.project : project
}

/** Write the host's graph where Freecut reads its project, creating one when there is none. */
async function seedProject(state: Session, mount: EditorMount): Promise<void> {
  const { context, workspace } = state
  const graph = context.project.graph as Project | null
  if (graph && typeof graph === 'object') {
    workspace.putFile(
      projectJsonPath(mount.projectId),
      JSON.stringify(
        {
          ...withStoredCadence(
            hydrateGeneratedMedia(graph, context.generatedMedia ?? []) as Project,
          ),
          id: mount.projectId,
        },
        null,
        2,
      ),
    )
    // Keep the index honest so Freecut's project listing agrees with the file.
    if (!(await getProject(mount.projectId)))
      throw new Error('The stored project could not be read by the editor')
    return
  }
  const created = await newProjectFor(context, mount.projectId)
  await createProject(created)
}

function EditorApp({ state, projectId }: { state: Session; projectId: string }) {
  useEffect(installTimelineTouchEditing, [])
  const [router] = useState(() => {
    const history = createMemoryHistory({ initialEntries: [`/editor/${projectId}`] })
    // Anything but this project's editor route belongs to the host: projects list, landing page,
    // another project. The host decides, with its own unsaved-work guard.
    history.block({
      blockerFn: ({ nextLocation }) => {
        if (nextLocation.pathname === `/editor/${projectId}`) return false
        post({ type: 'navigate', target: { kind: 'library' } })
        return true
      },
    })
    return createRouter({ routeTree, history, defaultErrorComponent: RouteErrorScreen })
  })
  const [showToaster, setShowToaster] = useState(true)

  useEffect(() => {
    const show = () => setShowToaster(true)
    window.addEventListener('freecut:ensure-toaster', show)
    return () => window.removeEventListener('freecut:ensure-toaster', show)
  }, [])

  return (
    <ErrorBoundary level="app">
      <TooltipProvider delayDuration={300}>
        {state.relinkGuarded && (
          <div role="alert">
            {state.context.strings?.relinkReload ?? 'Your replacement is saved. Reload this project before editing.'}
          </div>
        )}
        <div className="contents" inert={state.relinkGuarded || undefined}>
          <RouterProvider router={router} />
        </div>
        <GlobalTooltip />
        <RemotePreview context={state.context} call={call} />
        <CloudCaptionBatchDialog />
        {showToaster && (
          <Suspense fallback={null}>
            <LazyToaster />
          </Suspense>
        )}
      </TooltipProvider>
    </ErrorBoundary>
  )
}

/** A timer that belongs to the current mount; `remount` cancels it before anything else. */
function mountTimer(state: Session, run: () => void, ms: number) {
  const timer = setTimeout(() => {
    state.mountTimers.delete(timer)
    run()
  }, ms)
  state.mountTimers.add(timer)
  return timer
}

/**
 * Forward the editor's saves to the host as drafts; debounce bursts of store writes. A write is
 * attributed to the mount whose file it is, so a late save of a replaced instance (its own project
 * file) or a write made while the mount is loading never becomes a draft.
 */
function watchDrafts(state: Session) {
  let pending: ReturnType<typeof setTimeout> | null = null
  state.unsubscribe.push(
    state.workspace.onWrite((path) => {
      const mount = state.mount
      if (path.join('/') !== projectJsonPath(mount.projectId).join('/')) return
      if (!acceptsWrite(state, mount) || state.relinkCommitting) return
      // Work the host has not taken yet; a remount before it is taken reports it lost (FL-174).
      state.writeVersion = (state.writeVersion ?? 0) + 1
      state.writePending = true
      state.vectors.invalidate()
      post({ type: 'dirty', dirty: true })
      // A burst of writes debounces into one send; the timer a later write supersedes is dropped
      // from `mountTimers` too, not only cleared, so it does not sit there for the rest of the
      // mount's life (FL-187).
      cancelMountTimer(state.mountTimers, pending)
      pending = mountTimer(
        state,
        () => {
          pending = null
          void sendDraft(state, mount)
        },
        250,
      )
    }),
  )
}

function sendDraft(state: Session, mount: EditorMount): Promise<void> {
  if (state.relinkCommitting) return Promise.resolve()
  return sendEditorDraft(state, mount, {
    read: (from) => state.workspace.readText(projectJsonPath(from.projectId)),
    contentOf,
    // The host's graph keeps one Freecut id whichever mount wrote it.
    stage: (graph, baseRevision, graphVersion, commandIds) =>
      call(
        'stageDraft',
        { ...(storeGeneratedMedia(graph) as object), id: state.engineProjectId },
        commandIds,
        baseRevision,
        graphVersion,
      ),
    dirty: (dirty) =>
      post({ type: 'dirty', dirty: dirty || useTimelineSettingsStore.getState().isDirty }),
    lost: () => notifySuperseded(state),
  })
}

/**
 * Tell the person edits the host never took were not kept when the editor was replaced (FL-174).
 * Dropped once this document is disposed (FL-187): a notice arriving after the whole engine has torn
 * down would name a project the person is no longer looking at, on a channel nothing reads any more.
 */
function notifySuperseded(state: Session) {
  if (state.disposed) return
  const message = state.context.strings?.editSuperseded
  if (message) post({ type: 'notify', message, tone: 'error' })
}

/**
 * FL-1558: a `.cube` file imported in the LUT panel is kept with the project under a new id, and the
 * effect names it by that id instead of carrying the table in the graph. The server checks the file
 * (3D or 1D) as it does any LUT import; a refusal, or a host that cannot take it yet, leaves the
 * panel to embed a 3D LUT as before.
 */
function keepImportedLuts(state: Session) {
  state.unsubscribe.push(
    installProjectLutKeeper({
      async keep(file) {
        const mount = state.mount
        if (state.disposed || !acceptsWrite(state, mount)) throw new Error('origin_retired')
        // A save as a copy can change the project while the file uploads; the file stays with the
        // project it went to, and the panel embeds the LUT instead.
        const project = studioProjectUuidOf(state.context)
        const kept = await call('uploadProjectImport', { id: crypto.randomUUID(), fileName: file.name, file })
        if (state.disposed || state.mount !== mount || studioProjectUuidOf(state.context) !== project)
          throw new Error('origin_retired')
        blobUrlManager.registerUrl(kept.id, kept.url)
        return { id: kept.id }
      },
    }),
    clearLutReferences,
  )
}

/**
 * FL-1562: a font file added in the title inspector is kept with the project under a new id. The
 * server reads its family, weight and style, and the editor lists that face in `metadata.fonts`; a
 * refusal leaves the project's fonts as they were.
 */
function keepAddedFonts(state: Session) {
  state.unsubscribe.push(
    installProjectFontKeeper({
      // Only where the host keeps font files, and not in a read-only editor (another person holds the project).
      available: () =>
        !state.disposed && state.context.projectFonts === true && acceptsWrite(state, state.mount),
      async keep(file) {
        const mount = state.mount
        if (state.disposed || !acceptsWrite(state, mount)) throw new Error('origin_retired')
        // A save as a copy can change the project while the file uploads; the font stays with the
        // project it went to and is not listed in this one.
        const project = studioProjectUuidOf(state.context)
        const kept = await call('uploadProjectFont', { id: crypto.randomUUID(), fileName: file.name, file })
        if (state.disposed || state.mount !== mount || studioProjectUuidOf(state.context) !== project)
          throw new Error('origin_retired')
        blobUrlManager.registerUrl(kept.id, kept.url)
        return { importId: kept.id, family: kept.family, weight: kept.weight, style: kept.style }
      },
    }),
  )
}

/**
 * Keep what the person imports or records here with the project (FL-103 / FL-105). A file the host
 * cannot keep stays in this editor, and the person is told it will not be there next time.
 */
function watchLocalImportsFor(state: Session) {
  const watch = watchLocalImports({
    workspace: state.workspace,
    media: state.media,
    upload: (upload) => call('uploadProjectImport', upload),
    refused: (fileName, reason) => {
      if (state.disposed) return
      const template = state.context.strings?.importNotKept
      const message = template
        ? template.replace('{file}', fileName).replace('{reason}', reason)
        : `${fileName}: ${reason}`
      post({ type: 'notify', message, tone: 'error' })
    },
  })
  state.localImports = watch
  const completions = new Set<ReturnType<typeof createCompletionRetention>>()
  upscaleService.setCompletionRetentionCapture((projectId, sourceId) => {
    const mount = state.mount
    if (projectId !== mount.projectId || !acceptsWrite(state, mount)) throw new Error('origin_retired')
    const scope = {
      userId: state.context.auth.userId,
      projectId: state.context.project.id,
      graphVersion: mount.graphVersion,
    }
    const current = () =>
      acceptsWrite(state, mount) &&
      state.context.auth.userId === scope.userId &&
      state.context.project.id === scope.projectId &&
      graphVersionOf(state.context) === scope.graphVersion
    const publicationId = crypto.randomUUID()
    const retention = createCompletionRetention({
      workspace: state.workspace,
      watch,
      current,
      upload: (upload) => call('uploadProjectImport', { ...upload, scope }),
      cancel: (id) => call('cancelProjectImportPublication', id, publicationId, scope),
      cancelUnknown: () => {
        if (current()) post({
          type: 'notify',
          message:
            state.context.strings?.importCancelUnknown ??
            "The cancel could not be confirmed, so the upscaled file may still be kept with this project.",
          tone: 'error',
        })
      },
      kept: (id) => state.media.kept(id),
    })
    completions.add(retention)
    const root = state.workspace.handle()
    return {
      root,
      isCurrent: current,
      hold: (id) => retention.hold(id),
      cancel: (id) => retention.cancel(id),
      async complete(file, media, result) {
        try {
          await retention.complete({
            id: media.id,
            fileName: file.name,
            file,
            publicationId,
            scope,
            processingProvenance: {
              version: 1,
              family: 'anime4k',
              evidence: 'client-reported',
              variant: result.variant,
              source: { namespace: 'freecut-media', id: sourceId, projectId: scope.projectId },
              input: { width: result.sourceWidth, height: result.sourceHeight },
              output: {
                width: result.width,
                height: result.height,
                fps: result.fps,
                frameCount: result.frameCount,
                codec: result.codec,
              },
            },
          })
        } finally {
          retention.dispose()
          completions.delete(retention)
        }
      },
    }
  })
  state.unsubscribe.push(() => {
    upscaleService.setCompletionRetentionCapture(null)
    for (const retention of completions) retention.dispose()
    completions.clear()
    watch.stop()
  })
}

/** The two engine file controls share the host-backed, checksum-bound relink transaction. */
function installMediaRelink(state: Session) {
  const relink = createMediaFileRelinker({
    workspace: state.workspace,
    capture() {
      const mount = state.mount
      const epoch = state.relinkEpoch ?? 0
      const controller = new AbortController()
      state.relinkController?.abort()
      state.relinkController = controller
      const project = useProjectStore.getState().currentProject
      if (!project || !acceptsWrite(state, mount))
        throw new Error('The project is not ready to relink')
      const scope = {
        projectId: state.context.project.id,
        userId: state.context.auth.userId,
        graphVersion: mount.graphVersion,
      }
      const capture: RelinkCapture = {
        scope,
        revision: mount.revision,
        signal: controller.signal,
        graph: storeGeneratedMedia({
          ...project,
          id: state.engineProjectId,
          timeline: buildTimelineFromStores(),
        }) as Project,
        current: () =>
          acceptsWrite(state, mount) &&
          (state.relinkEpoch ?? 0) === epoch &&
          state.context.auth.userId === scope.userId &&
          state.context.project.id === scope.projectId &&
          graphVersionOf(state.context) === scope.graphVersion &&
          state.context.project.hasLease &&
          state.context.online &&
          contentOf({ ...useProjectStore.getState().currentProject, id: state.engineProjectId,
            timeline: buildTimelineFromStores() }) === contentOf(capture.graph),
      }
      return capture
    },
    imports: () => state.context.projectImports ?? [],
    upload: (upload) => call('uploadProjectImport', upload),
    commit: (graph, captured) =>
      call('commitEditorDraft', graph, captured.revision, captured.scope),
    lock(captured) {
      if (!captured.current()) throw new Error('The editor changed during relink')
      state.relinkCommitting = true
      usePlaybackStore.getState().pause()
      const inert = document.body.inert
      document.body.inert = true
      const block = (event: KeyboardEvent) => {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      document.addEventListener('keydown', block, true)
      return () => {
        document.removeEventListener('keydown', block, true)
        document.body.inert = inert
        state.relinkCommitting = false
        if (!state.disposed && !state.relinkGuarded) void update(state.context)
      }
    },
    guard(captured) {
      if (captured.signal.aborted || state.disposed) return
      const block = (event: KeyboardEvent) => {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
      document.addEventListener('keydown', block, true)
      const stop = () => document.removeEventListener('keydown', block, true)
      state.relinkGuardStop = stop
      state.unsubscribe.push(stop)
      state.relinkGuarded = true
      state.mount.loaded = false
      usePreviewBridgeStore.setState({ scopeOwner: null })
      setPersistenceGate({ mayStartSave: () => false, loadFinished: () => undefined })
      state.render()
    },
    async publish(graph, media, captured, revision) {
      const mount = state.mount
      await associateMediaWithProject(mount.projectId, media.id)
      if (!captured.current() || captured.signal.aborted)
        throw new Error('The editor changed before source publication')
      const snapshot = captureSnapshot()
      const navigation = useCompositionNavigationStore.getState()
      const history = useTimelineCommandStore.getState()
      const priorProject = useProjectStore.getState().currentProject
      const priorMedia = useMediaLibraryStore.getState()
      const before = captured.graph
      try {
        state.vectors.invalidate()
        publishRelinkSources(before, graph)
        captured.graph = graph
        state.workspace.putFile(
          projectJsonPath(mount.projectId),
          JSON.stringify({ ...graph, id: mount.projectId }),
        )
        useProjectStore.getState().setCurrentProject({ ...graph, id: mount.projectId })
        state.media.kept(media.id)
        const records = useMediaLibraryStore.getState().mediaItems
        useMediaLibraryStore.setState({
          mediaItems: [...records.filter((item) => item.id !== media.id), media],
          mediaById: { ...useMediaLibraryStore.getState().mediaById, [media.id]: media },
        })
        blobUrlManager.invalidate(media.id)
        useMediaLibraryStore.getState().markMediaHealthy(media.id)
        mount.revision = revision
        state.hostContent = contentOf(graph)
        state.pendingSend = false
        state.writePending = false
        useTimelineSettingsStore.getState().markClean()
        publishScopeOwner(state, timelineEditContent)
        post({ type: 'dirty', dirty: false })
      } catch (error) {
        restoreSnapshot(snapshot)
        useCompositionNavigationStore.setState(navigation)
        useTimelineCommandStore.setState(history)
        useProjectStore.setState({ currentProject: priorProject })
        useMediaLibraryStore.setState(priorMedia)
        state.workspace.putFile(
          projectJsonPath(mount.projectId),
          JSON.stringify({ ...before, id: mount.projectId }),
        )
        captured.graph = before
        throw error
      }
    },
  })
  // FL-639: Cut out the subject reaches the server through the host.
  registerSubjectCutoutHost({
    subjects: (clipId) => call('listCutoutSubjects', clipId),
    start: (request) => call('startCutout', request),
    read: (cutoutId) => call('readCutout', cutoutId),
    whenMatteReady: async (importId, signal) => {
      for (let attempt = 0; attempt < 150 && !signal.aborted; attempt++) {
        if (blobUrlManager.get(importId)) return true
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return Boolean(blobUrlManager.get(importId))
    },
  })
  state.unsubscribe.push(() => registerSubjectCutoutHost(null))
  // FL-1304: captions on Frameleaf Cloud are priced and run by the host.
  const cloudCaptions = createCloudCaptions({
    start: (request) => call('startCloudCaptions', request),
    read: (id) => call('readCloudCaptions', id),
    pending: () => call('pendingCloudCaptions'),
    forget: (id) => call('forgetCloudCaptions', id),
    ready: async () => {
      while (!state.disposed && !state.mount.loaded) {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return !state.disposed
    },
  })
  registerCloudCaptionHost({
    start: (request) => void cloudCaptions.start(request),
    batchCount: cloudCaptions.batchCount,
    // FL-1429: several selected clips, each priced and confirmed on its own by the host.
    openBatch: (clipIds) =>
      openCloudCaptionBatch({
        clipIds,
        rows: cloudCaptions.batchRows,
        start: (ids, language) => void cloudCaptions.startBatch(ids, language),
      }),
  })
  void cloudCaptions.resume()
  state.unsubscribe.push(() => {
    registerCloudCaptionHost(null)
    openCloudCaptionBatch(null)
    cloudCaptions.stop()
  })
  state.unsubscribe.push(
    registerMediaFileRelink(async (id) => {
      const success = await relink(id)
      if (success)
        useMediaLibraryStore
          .getState()
          .showNotification({ type: 'success', message: state.context.strings?.relinkSaved ?? 'Media relinked and saved' })
      return success
    }),
  )
}

/** Carry imports a replaced instance finishes to the current mount (`followRetiredImports`). */
function watchImports(state: Session) {
  state.unsubscribe.push(
    followRetiredImports({
      workspace: state.workspace,
      media: state.media,
      retired: state.retiredProjectIds,
      current: () => state.mount.projectId,
      // Freecut's own removal: unlinks the media and frees its record once no project links it.
      release: async (projectId, mediaId) => {
        const { importMediaLibraryService } =
          await import('@/features/timeline/deps/media-library-service')
        const { mediaLibraryService } = await importMediaLibraryService()
        await mediaLibraryService.deleteMediaFromProject(projectId, mediaId)
      },
      onError: (error) => {
        // Dropped once disposed (FL-187), for the same reason as `notifySuperseded`.
        if (state.disposed) return
        post({
          type: 'notify',
          message: error instanceof Error ? error.message : String(error),
          tone: 'error',
        })
      },
    }),
  )
}

/**
 * Freecut saves on an interval measured in minutes. Frameleaf keeps a revision per burst of edits
 * (FL-89 autosave), so a settled dirty timeline is saved through Freecut's own `saveTimeline`.
 */
function watchDirty(state: Session) {
  let timer: ReturnType<typeof setTimeout> | null = null
  state.unsubscribe.push(
    useTimelineSettingsStore.subscribe((settings, previous) => {
      if (settings.isDirty === previous.isDirty && !settings.isDirty) return
      if (settings.isDirty || state.writePending || state.pendingSend) state.vectors.invalidate()
      post({ type: 'dirty', dirty: settings.isDirty || state.writePending || state.pendingSend })
      const mount = state.mount
      if (!settings.isDirty || settings.isTimelineLoading || !acceptsWrite(state, mount)) return
      // Same debounce-supersede rule as `watchDrafts`: drop the superseded timer, don't just clear it
      // (FL-187).
      cancelMountTimer(state.mountTimers, timer)
      timer = mountTimer(
        state,
        () => {
          timer = null
          if (acceptsWrite(state, mount) && useTimelineSettingsStore.getState().isDirty) {
            void saveTimeline(mount.projectId).catch((error: unknown) =>
              post({
                type: 'notify',
                message: error instanceof Error ? error.message : String(error),
                tone: 'error',
              }),
            )
          }
        },
        1500,
      )
    }),
  )
}

/**
 * How a load Freecut ran for `projectId` ended (reported by `shims/timeline-persistence.ts`). A
 * failed load leaves the stores on the replaced timeline: the editor is not usable, so the dirty
 * flag is cleared (nothing autosaves it) and the host is told; the mount never becomes loaded.
 */
function onLoadFinished(state: Session, projectId: string, error: unknown) {
  const mount = state.mount
  const outcome = loadFinished(state, projectId, error === null)
  if (outcome === 'loaded') {
    publishScopeOwner(state, timelineEditContent)
    // A brand-new project is stored as its first draft as soon as it has loaded, so "make a movie"
    // is kept. A saved project the host is still reading has no graph yet either: `update` asks again.
    sendFirstDraft(state)
  } else if (outcome === 'failed') {
    usePreviewBridgeStore.setState({ scopeOwner: null })
    useTimelineSettingsStore.getState().markClean()
    console.error('Studio could not load this revision', error)
    post({
      type: 'fatal',
      error: `The editor could not load this revision: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

function sendFirstDraft(state: Session) {
  const { project } = state.context
  if (takeFirstDraft(state, { hasGraph: !!project.graph, hasLease: project.hasLease }))
    void sendDraft(state, state.mount)
}

/**
 * Put the host's graph in front of the person with a fresh editor instance. Everything the old
 * instance scheduled is cancelled first, before anything is awaited; its later writes go to its
 * own project file and are never sent.
 */
async function remount(state: Session, context: StudioHostContext, incoming: string) {
  state.vectors.invalidate()
  state.relinkController?.abort()
  usePreviewBridgeStore.setState({ scopeOwner: null })
  const replaced = state.mount
  // Edits the old instance made that the host never took are lost with it; the person is told once
  // (FL-174). Asked before the timers that would have sent them are cancelled.
  const lost = editsLostOnRemount(
    state,
    state.mountTimers.size > 0 || useTimelineSettingsStore.getState().isDirty,
  )
  releaseMountTimers(state.mountTimers)
  const mount = beginMount(
    state,
    `${state.engineProjectId}-m${replaced.generation + 1}`,
    context.project.revision,
    graphVersionOf(context),
  )
  retireProject(state.retiredProjectIds, replaced.projectId)
  state.hostContent = incoming
  usePlaybackStore.getState().pause()
  // What the replaced instance shows now, so an edit it takes after this notice is told again.
  const mark =
    lost && replaced.generation === state.renderedGeneration ? timelineEditContent() : undefined
  if (lost && reportLost(state, replaced.generation, mark)) notifySuperseded(state)
  await seedProject(state, mount)
  if (state.disposed) return
  // Before the new instance renders, so its bin and its orphaned-clip check at load already see the
  // media the person imported inside the editor, not only the library selection (FL-174). Done even
  // when a newer remount has begun: that one carries this mount's links on from here.
  await state.media.associate(mount.projectId, replaced.projectId)
  if (state.disposed || state.mount !== mount) return
  // The instance on screen until now stayed editable while this one was seeded; edits it made since
  // can no longer be saved (the persistence gate refuses a replaced mount) and go with it.
  if (
    useTimelineSettingsStore.getState().isDirty &&
    reportLost(state, state.renderedGeneration, timelineEditContent())
  )
    notifySuperseded(state)
  state.renderedGeneration = mount.generation
  // Its film is its own; the same project keeps the one it had.
  if (state.stabiliseProjectId !== studioProjectUuidOf(context)) forgetFilmTracks()
  state.stabiliseProjectId = studioProjectUuidOf(context)
  reconcileVectors(state)
  state.render()
}

/**
 * Start where the quick editor was (FL-113): once, after the timeline has loaded, the playhead goes
 * to the frame nearest the handed-over instant. Later context updates never move it.
 */
function startAtHandoffPlayhead(state: Session, at: { num: number; den: number } | null) {
  if (!at || !(at.den > 0) || at.num <= 0) return
  const apply = () => {
    const settings = useTimelineSettingsStore.getState()
    if (settings.isTimelineLoading) return false
    const cadence = cadenceFromDecimal(settings.fps || 30)
    if (!cadence) return true
    usePlaybackStore.getState().setCurrentFrame(nearestTimelineFrame(at, cadence))
    return true
  }
  if (apply()) return
  const stop = useTimelineSettingsStore.subscribe(() => {
    if (apply()) stop()
  })
  state.unsubscribe.push(stop)
}

/** The host moves the playhead to an exact instant (FL-1545), to the nearest frame of the timeline. */
function seekTo(at: { num: number; den: number }) {
  if (!(at.den > 0) || at.num < 0) return
  const cadence = cadenceFromDecimal(useTimelineSettingsStore.getState().fps || 30)
  if (cadence) usePlaybackStore.getState().setCurrentFrame(nearestTimelineFrame(at, cadence))
}

/** The playhead, as an exact rational instant, for review comments pinned in the host (FL-93). */
function watchPlayhead(state: Session) {
  let last = -1
  state.unsubscribe.push(
    usePlaybackStore.subscribe((playback) => {
      if (playback.isPlaying || playback.currentFrame === last) return
      last = playback.currentFrame
      const time = frameToTime(last, useTimelineSettingsStore.getState().fps || 30)
      if (time) post({ type: 'playhead', time })
    }),
  )
}

/**
 * The transport, for the host's streamed server playback (FL-96): playback starting and stopping,
 * and the playhead jumping, as exact rational instants. Not every frame played: while playing, the
 * playhead advancing by about the frame rate is playback, anything else is a seek. While paused
 * every move is a seek.
 */
function watchTransport(state: Session) {
  let playing = false
  let lastFrame = -1
  let lastAt = 0
  let checking = false
  let permitted = false
  state.unsubscribe.push(
    usePlaybackStore.subscribe((playback) => {
      if (
        playback.isPlaying &&
        !playing &&
        (state.context.generatedMedia?.length ?? 0) > 0 &&
        !permitted
      ) {
        playback.pause()
        if (!checking) {
          checking = true
          void call('authorizeGeneratedMedia')
            .then((allowed) => {
              if (allowed && !state.disposed) {
                permitted = true
                usePlaybackStore.getState().play()
              }
            })
            .catch(() => {
              /* A closed host cannot authorize playback. */
            })
            .finally(() => {
              checking = false
            })
        }
        return
      }
      if (!playback.isPlaying) permitted = false
      const fps = useTimelineSettingsStore.getState().fps || 30
      const now = performance.now()
      const frame = playback.currentFrame
      if (playback.isPlaying !== playing) {
        playing = playback.isPlaying
        post({ type: 'transport', playing, time: frameToTime(frame, fps), seek: false })
      } else if (frame !== lastFrame && lastFrame >= 0) {
        const expected = playing ? lastFrame + ((now - lastAt) / 1000) * fps : lastFrame
        if (!playing || Math.abs(frame - expected) > Math.max(3, fps / 2)) {
          post({ type: 'transport', playing, time: frameToTime(frame, fps), seek: true })
        }
      }
      lastFrame = frame
      lastAt = now
    }),
  )
}

/** Tell the host what its Undo and Redo buttons can do, and save what they do (FL-2495). */
function watchHistory(state: Session) {
  let sent = ''
  const report = () => {
    const { canUndo, canRedo } = useTimelineCommandStore.getState()
    const next = `${canUndo}${canRedo}`
    if (next === sent) return
    sent = next
    post({ type: 'history', canUndo, canRedo })
  }
  report()
  state.unsubscribe.push(useTimelineCommandStore.subscribe(report), saveHistorySteps())
}

addTitleFonts()

let generatedRevoked = false

async function mount(context: StudioHostContext): Promise<void> {
  applyTheme(context)
  applyNumberLocale(context)
  applyStudioMode(context)
  applyStoryboard(context)
  setRestoreOpen(context.restoreOpen === true, context.assets)
  await i18nReady
  await changeAppLanguage(context.auth.locale).catch(() => undefined)
  applyHostEngineStrings(i18n, context.strings)
  spellAmerican(i18n, context.storyboard === true)

  if (generatedRevoked) throw new Error('Generated media was revoked')
  const workspace = new VirtualWorkspace()
  const handle = workspace.handle()
  setWorkspaceRoot(handle)
  await bootstrapWorkspace(handle)
  if (generatedRevoked) {
    workspace.dispose()
    setWorkspaceRoot(null)
    throw new Error('Generated media was revoked')
  }

  const container = document.getElementById('root')
  if (!container) throw new Error('The editor document has no root element')

  const engineProjectId = engineProjectIdOf(context)
  const state: Session = {
    context,
    workspace,
    vectors: createClosedVectorSources(),
    media: createLibraryMediaSeeder({
      workspace,
      projectId: () => state.mount.projectId,
      onChange: () => void useMediaLibraryStore.getState().loadMediaItems(),
      onAvailabilityChange: (mediaId, available) => state.vectors.availability(mediaId, available),
    }),
    root: createRoot(container),
    engineProjectId,
    hostContent: contentOf(context.project.graph),
    mount: {
      generation: 0,
      projectId: engineProjectId,
      revision: context.project.revision,
      graphVersion: graphVersionOf(context),
      loaded: false,
    },
    render: () => undefined,
    unsubscribe: [],
    mountTimers: new Set(),
    retiredProjectIds: new Set(),
    renderedGeneration: 0,
    pendingSend: false,
    pendingSuperseded: false,
    disposed: false,
  }
  session = state
  forgetFilmTracks()
  reconcileVectors(state)
  // FL-636: search the whole library from the bin; results are adopted through the host.
  const libraryFinder = createLibraryFinder({
    searchLibrary: (query) => call('searchLibrary', query),
    libraryFacets: () => call('libraryFacets'),
    addLibraryAssets: (assetIds) => call('addLibraryAssets', assetIds),
    seed: (assets) => (state.disposed ? Promise.resolve() : state.media.restore(assets)),
  })
  state.libraryFinder = libraryFinder
  libraryFinder.update(context)
  state.unsubscribe.push(() => libraryFinder.dispose())
  usePreviewBridgeStore.setState({ scopeOwner: null })
  const first = state.mount
  // Every Freecut save is judged when it starts (see `shims/timeline-persistence.ts`).
  setPersistenceGate({
    mayStartSave: (projectId) => !state.relinkCommitting && saveMayStart(state, projectId),
    loadFinished: (projectId, error) => onLoadFinished(state, projectId, error),
  })

  // The bin first (the handoff needs frame rates), then the project that uses it.
  await state.media.seed([...context.assets, ...(context.generatedMedia ?? [])])
  if (state.disposed) return
  // FL-103 / FL-105: files kept with the project, under the media ids their clips use.
  await state.media.seedImports(context.projectImports ?? [])
  if (state.disposed) return
  await seedProject(state, first)
  if (state.disposed) return

  state.render = () =>
    state.root.render(
      <StrictMode>
        <EditorApp key={state.mount.generation} state={state} projectId={state.mount.projectId} />
      </StrictMode>,
    )
  state.render()
  // FL-638: Stabilise queues its analysis for the project this editor is showing.
  // The route takes the Studio project's id (a UUID), not the engine's; an unsaved draft has none.
  // While a remount loads another graph the old instance stays editable, so nothing is queued until
  // the new instance renders with its own project.
  state.stabiliseProjectId = studioProjectUuidOf(context)
  state.unsubscribe.push(
    registerStabiliseHost(() =>
      state.disposed || state.mount.generation !== state.renderedGeneration
        ? null
        : (state.stabiliseProjectId ?? null),
    ),
  )
  watchDrafts(state)
  watchImports(state)
  watchLocalImportsFor(state)
  keepImportedLuts(state)
  keepAddedFonts(state)
  // FL-637: the voice clean-up card talks to this project's server and puts its result in this bin.
  registerVoiceCleanupHost({
    projectId: () => (session === state && !state.disposed ? state.context.project.id : null),
    seedImport: (ref) => state.media.seedImports([ref]),
  })
  installMediaRelink(state)
  watchDirty(state)
  watchPlayhead(state)
  watchTransport(state)
  watchHistory(state)
  startAtHandoffPlayhead(state, context.handoffPlayhead ?? null)
}

async function update(context: StudioHostContext): Promise<void> {
  // The mode is the store's, not the session's: a switch made while the editor mounts still counts.
  applyStudioMode(context)
  applyStoryboard(context)
  setRestoreOpen(context.restoreOpen === true, context.assets)
  applyNumberLocale(context)
  const state = session
  if (!state || state.disposed) return
  if (vectorIdentity(state.context) !== vectorIdentity(context)) state.vectors.invalidate()
  const previous = state.context
  const changedOrigin = context.auth.userId !== previous.auth.userId || context.project.id !== previous.project.id ||
    graphVersionOf(context) !== graphVersionOf(previous) || context.project.hasLease !== previous.project.hasLease ||
    context.online !== previous.online
  if (changedOrigin) {
    state.relinkEpoch = (state.relinkEpoch ?? 0) + 1
    state.relinkController?.abort()
  }
  state.context = context
  applyTheme(context)
  if (context.seekRequest && context.seekRequest.id !== previous.seekRequest?.id) {
    seekTo(context.seekRequest)
  }
  if (context.historyRequest && context.historyRequest.id !== previous.historyRequest?.id) {
    useTimelineCommandStore.getState()[context.historyRequest.kind]()
  }
  if ((state.relinkCommitting || state.relinkGuarded) && !changedOrigin) return
  if (changedOrigin) { state.relinkGuarded = false; state.relinkGuardStop?.(); state.relinkGuardStop = undefined }
  if ((context.generatedMedia?.length ?? 0) > 0) {
    await state.media.seed(context.generatedMedia ?? [], { background: true })
    if (state.disposed) return
  }
  // The graph is settled first, so the echo of a save is not held up behind video probing; the
  // mount rules keep this correct whatever the order.
  const incoming = contentOf(context.project.graph)
  const current = contentOf(await currentGraph(state))
  if (state.disposed) return
  // Updates are not queued: a newer one that overtook this one during the awaits has judged the
  // newer graph, and judging this older one now would remount the editor back onto it.
  const superseded = state.context !== context
  const outcome =
    context.project.graph && !superseded
      ? reconcileHostGraph(state, {
          incoming,
          current,
          draftHeld: context.draftHeld === true,
          graphVersion: graphVersionOf(context),
        })
      : 'hold'
  if (outcome !== 'remount' && !state.context.draftHeld) reconcileVectors(state)
  // FL-638: the instance on screen keeps editing this context's project (a save as a copy can echo
  // without a remount), so Stabilise follows it; a remount records its own project when it renders.
  if (outcome !== 'remount' && !superseded) state.stabiliseProjectId = studioProjectUuidOf(context)
  if (outcome === 'remount') {
    // A revision this editor did not write: a restore, a reload after a conflict, or a canonical
    // command applied by the host. A fresh editor instance loads it.
    await remount(state, context, incoming)
  } else if (outcome === 'echo') {
    state.hostContent = incoming
    confirmEcho(state, incoming, current, context.project.revision)
    const owner = usePreviewBridgeStore.getState().scopeOwner
    if (owner?.baseRevision !== state.mount.revision || owner.graphVersion !== state.mount.graphVersion) {
      const confirmedGraph = JSON.parse(incoming) as { timeline?: unknown } | null
      publishScopeOwner(state, timelineEditContent, scopeTimelineContent(confirmedGraph?.timeline))
    }
  }
  if (context.auth.locale !== previous.auth.locale)
    await changeAppLanguage(context.auth.locale).catch(() => undefined)
  // A newer update may have run during the awaits above: the words follow the latest one, not this one.
  applyHostEngineStrings(i18n, state.context.strings)
  spellAmerican(i18n, state.context.storyboard === true)
  // An update can resume after dispose, when the finder must not register the view again, or after a
  // newer update ran during the awaits above, so the finder follows the latest context, not this one.
  if (!state.disposed) state.libraryFinder?.update(state.context)
  await state.media.seed([...context.assets, ...(context.generatedMedia ?? [])])
  await state.media.seedImports(context.projectImports ?? [])
  // A project saved for the first time (or a host that can keep files again) takes what was
  // imported before it could.
  if (
    context.project.id !== previous.project.id ||
    context.project.hasLease !== previous.project.hasLease
  ) {
    void state.localImports?.retry()
  }
  sendFirstDraft(state)
  if (
    shouldResendDraft({
      pending: state.pendingSend,
      online: context.online,
      hasLease: context.project.hasLease,
    })
  ) {
    void sendDraft(state, state.mount)
  }
  state.render()
}

async function currentGraph(state: Session): Promise<unknown> {
  const text = await state.workspace.readText(projectJsonPath(state.mount.projectId))
  try {
    return text ? storeGeneratedMedia(JSON.parse(text)) : null
  } catch {
    return null
  }
}

async function dispose(): Promise<void> {
  usePreviewBridgeStore.setState({ scopeOwner: null })
  const state = session
  session = null
  if (!state || state.disposed) return
  state.disposed = true
  registerVoiceCleanupHost(null)
  state.vectors.dispose()
  state.relinkController?.abort()
  setPersistenceGate({ mayStartSave: () => false, loadFinished: () => undefined })
  releaseMountTimers(state.mountTimers)
  for (const stop of state.unsubscribe.splice(0)) stop()
  usePlaybackStore.getState().pause()
  state.root.unmount()
  state.vectors.unmount()
  state.media.dispose()
  blobUrlManager.releaseAll()
  state.workspace.dispose()
  setWorkspaceRoot(null)
}

/** Capture the current timeline without thumbnail/file I/O, then release every media consumer. */
async function revokeGenerated(): Promise<void> {
  const state = session
  if (!state || state.disposed) return
  const mount = state.mount
  const currentProject = useProjectStore.getState().currentProject
  const project =
    currentProject?.id === mount.projectId ? currentProject : state.context.project.graph
  let graph: unknown = null
  try {
    graph =
      mount.loaded &&
      (useTimelineSettingsStore.getState().isDirty || state.writePending || state.pendingSend)
      ? storeGeneratedMedia({
          ...(project as object),
          id: state.engineProjectId,
          timeline: buildTimelineFromStores(),
        })
      : null
  } finally {
    await dispose()
  }
  if (graph) {
    try {
      const result = await call(
        'stageDraft',
        graph,
        ['editor.save'],
        mount.revision,
        mount.graphVersion,
      )
      if (result.status !== 'staged') post({ type: 'dirty', dirty: true })
    } catch (error) {
      post({ type: 'dirty', dirty: true })
      post({
        type: 'notify',
        message: error instanceof Error ? error.message : String(error),
        tone: 'error',
      })
    }
  }
}

/* ------------------------------------------------------------------ */
/* Connection                                                           */
/* ------------------------------------------------------------------ */

async function onHostMessage(message: StudioHostToFrameMessage) {
  switch (message.type) {
    case 'mount': {
      if (message.protocolVersion !== STUDIO_FRAME_PROTOCOL_VERSION) {
        post({
          type: 'mount-failed',
          error: `Protocol ${message.protocolVersion} is not supported`,
        })
        return
      }
      try {
        await mount(message.context)
        post({ type: 'mounted', support: localPreviewSupport() })
      } catch (error) {
        // The host is sent the message alone; the stack is only known here (FL-2063).
        console.error('Studio could not start', error)
        post({
          type: 'mount-failed',
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }
    case 'update': {
      await update(message.context).catch((error: unknown) => {
        console.error('Studio stopped', error)
        post({ type: 'fatal', error: error instanceof Error ? error.message : String(error) })
      })
      return
    }
    case 'revoke-sources': {
      session?.vectors.invalidate()
      return
    }
    case 'revoke-generated': {
      generatedRevoked = true
      await revokeGenerated().finally(() => post({ type: 'disposed' }))
      return
    }
    case 'dispose': {
      await dispose()
      post({ type: 'disposed' })
      return
    }
    default:
      return
  }
}

// FL-641: caption translation goes to the host, which translates on the processing order.
setCaptionTranslator((request) => call('translateCaptions', request))

connectToHost('editor', (message) => void onHostMessage(message))
