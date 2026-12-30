/**
 * Library media in the editor's bin (FL-88).
 *
 * The host hands the editor `StudioAssetRef`s: an id, a name, a kind and URLs it already authorized
 * with the session's own credentials. Each becomes a Freecut media record whose id **is the library
 * asset id**, so a clip the person places carries `mediaId: <asset uuid>` into the graph and the
 * server's resource resolver (FL-90) recognises it as a library asset, applies the owner, sharing
 * and Locked checks, and issues read grants for it. Nothing is copied: playback resolves through
 * `blobUrlManager.registerUrl`, which mediabunny reads with HTTP range requests, exactly as Freecut's
 * own headless renderer does, and the source file in the workspace is a lazy file fetched only if
 * the engine asks for the bytes.
 *
 * Offline originals are never registered as a source, so the engine treats them as missing media
 * rather than cutting with something that will not render.
 */
import type { Input } from 'mediabunny'
import type { MediaMetadata } from '@/types/storage'
import { blobUrlManager } from '@/infrastructure/browser/blob-url-manager'
import {
  associateMediaWithProject,
  createMedia,
  getMedia,
  getProjectMediaIds,
  removeMediaFromProject,
  saveThumbnail,
  updateMedia,
} from '@/infrastructure/storage'
import { mediaDir, projectMediaLinksPath } from '@/infrastructure/storage/workspace-fs/paths'
import { registerHdrSourceUrl } from '@/features/export/utils/hdr-video-sources'
import type {
  StudioAssetRef,
  StudioProjectImportRef,
  RetainedProcessingProvenance,
} from '@frameleaf/host/host-contract'
import type { VirtualWorkspace } from './virtual-workspace'

/**
 * Broadcast rates, the NTSC ones (FL-1560: 47.952 and 119.88 too) as the exact `x/1001` float
 * rather than a three-place decimal (FL-93): Freecut counts source frames in this unit, and `29.97` drifts a tenth of a frame from
 * a 30000/1001 source over an hour.
 */
const COMMON_FRAME_RATES: readonly [number, ...number[]] = [
  24_000 / 1001,
  24,
  25,
  30_000 / 1001,
  30,
  48_000 / 1001,
  48,
  50,
  60_000 / 1001,
  60,
  120_000 / 1001,
  120,
]

/** How many library items are probed at once while Studio opens. */
const PROBE_CONCURRENCY = 4

/** Snap a measured packet rate to the nearest broadcast rate, as Freecut's own importer does. */
export const snapFrameRate = (fps: number): number => {
  if (!Number.isFinite(fps) || fps <= 0) return 30
  let best = COMMON_FRAME_RATES[0]
  for (const rate of COMMON_FRAME_RATES) {
    if (Math.abs(rate - fps) < Math.abs(best - fps)) best = rate
  }
  return Math.abs(best - fps) <= 0.5 ? best : Math.round(fps * 1000) / 1000
}

const durationSeconds = (asset: StudioAssetRef): number =>
  asset.duration ? asset.duration.num / asset.duration.den : 0

/** The URL the engine plays: the transcoded playback stream for video, the preview for stills. */
export const sourceUrlOf = (asset: StudioAssetRef): string =>
  asset.kind === 'video' && asset.playbackUrl ? asset.playbackUrl : asset.previewUrl

const fileNameOf = (asset: StudioAssetRef): string => {
  const cleaned = asset.name.replace(/[\\/:*?"<>|]/g, '_').trim()
  return cleaned.length > 0 ? cleaned : asset.id
}

/** What the library already knows, before any probe. */
export const initialMediaRecord = (asset: StudioAssetRef, now: number): MediaMetadata => ({
  id: asset.id,
  storageType: 'workspace',
  fileName: fileNameOf(asset),
  fileSize: 0,
  mimeType: asset.mimeType ?? (asset.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
  duration: durationSeconds(asset),
  width: asset.width ?? 0,
  height: asset.height ?? 0,
  fps: asset.frameRate ? asset.frameRate.num / asset.frameRate.den : asset.kind === 'video' ? 30 : 0,
  codec: 'unknown',
  bitrate: 0,
  // FL-97: the server knows the original's transfer; the playback stream cannot tell.
  ...(asset.hdr ? { colorTransfer: 'hdr' as const } : {}),
  // FL-1560: the camera's timecode, which the playback stream does not carry.
  ...(asset.sourceTimecode ? { sourceTimecode: asset.sourceTimecode } : {}),
  videoCodecSupported: true,
  audioCodecSupported: true,
  tags: [],
  createdAt: now,
  updatedAt: now,
})

/**
 * How long a file plays. `computeDuration` is the time its last track ends, and a camcorder's MPEG-TS starts
 * at about 1.4 s, so its clip was that much too long (FL-2511). The start comes off exactly where the server
 * moves the file to zero (`readableVideo` in the render worker): anything else plays gap and all.
 */
export async function clipLength(
  input: Input,
  { MPEG_TS, MATROSKA, WEBM }: Pick<typeof import('mediabunny'), 'MPEG_TS' | 'MATROSKA' | 'WEBM'>,
): Promise<number> {
  const end = await input.computeDuration()
  const format = await input.getFormat()
  const video = await input.getPrimaryVideoTrack()
  const moved = format === MPEG_TS ? !!video : (format === MATROSKA || format === WEBM) && video?.codec === 'avc'
  return moved ? end - Math.max(0, await input.getFirstTimestamp()) : end
}

export interface ProbedMedia {
  width: number
  height: number
  fps: number
  duration: number
  codec: string
  audioCodec?: string
}

/**
 * Read the header of a video through range requests: size, duration, codec and frame rate. The
 * frame rate matters: Freecut converts trims to source frames with it, so a guessed rate would
 * move every cut.
 */
export async function probeVideo(url: string, signal: AbortSignal): Promise<ProbedMedia | null> {
  const mb = await import('mediabunny')
  if (signal.aborted) return null
  const input = new mb.Input({ source: new mb.UrlSource(url), formats: mb.ALL_FORMATS })
  const abort = () => input.dispose()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const video = await input.getPrimaryVideoTrack()
    if (!video) return null
    const audio = await input.getPrimaryAudioTrack()
    const stats = await video.computePacketStats(120)
    return {
      width: video.displayWidth,
      height: video.displayHeight,
      fps: snapFrameRate(stats.averagePacketRate),
      duration: await clipLength(input, mb),
      codec: (await video.getCodecParameterString()) ?? video.codec ?? 'unknown',
      audioCodec: audio ? ((await audio.getCodecParameterString()) ?? audio.codec ?? undefined) : undefined,
    }
  } catch {
    return null
  } finally {
    signal.removeEventListener('abort', abort)
    input.dispose()
  }
}

/**
 * FL-103 / FL-105: read what a kept file is, for a bin record the editor can place: its length,
 * picture size, cadence and codecs for sound and video, its size for a still, its canvas and
 * length for a Lottie animation. Nothing is guessed: a file that cannot be read stays in the bin
 * with no length and the editor treats it as it treats any unreadable media.
 */
export async function probeProjectImport(
  item: StudioProjectImportRef,
  signal: AbortSignal,
): Promise<Partial<MediaMetadata>> {
  if (item.kind === 'image' || (item.kind === 'vector' && item.mimeType === 'image/svg+xml')) {
    return (await probeImage(item.url, signal)) ?? {}
  }
  if (item.kind === 'vector') {
    try {
      const lottie = JSON.parse(await (await fetchBlob(item.url, signal)).text()) as {
        w?: unknown
        h?: unknown
        fr?: unknown
        ip?: unknown
        op?: unknown
      }
      const fps = typeof lottie.fr === 'number' && lottie.fr > 0 ? lottie.fr : 0
      const frames = typeof lottie.op === 'number' && typeof lottie.ip === 'number' ? lottie.op - lottie.ip : 0
      return {
        width: typeof lottie.w === 'number' ? lottie.w : 0,
        height: typeof lottie.h === 'number' ? lottie.h : 0,
        fps,
        duration: fps > 0 && frames > 0 ? frames / fps : 0,
      }
    } catch {
      return {}
    }
  }
  const mb = await import('mediabunny')
  if (signal.aborted) return {}
  const input = new mb.Input({ source: new mb.UrlSource(item.url), formats: mb.ALL_FORMATS })
  const abort = () => input.dispose()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const duration = await clipLength(input, mb)
    const audio = await input.getPrimaryAudioTrack()
    const audioCodec = audio ? ((await audio.getCodecParameterString()) ?? audio.codec ?? undefined) : undefined
    const video = item.kind === 'video' ? await input.getPrimaryVideoTrack() : null
    if (!video) {
      // A recording comes back as video/webm: without a picture it belongs with the sounds (FL-2511).
      const mimeType = audio ? item.mimeType.replace(/^video\//, 'audio/') : item.mimeType
      return { mimeType, duration, codec: audioCodec ?? 'unknown', audioCodec, audioCodecSupported: !!audio }
    }
    const stats = await video.computePacketStats(120)
    return {
      duration,
      width: video.displayWidth,
      height: video.displayHeight,
      fps: snapFrameRate(stats.averagePacketRate),
      codec: (await video.getCodecParameterString()) ?? video.codec ?? 'unknown',
      audioCodec,
    }
  } catch {
    return {}
  } finally {
    signal.removeEventListener('abort', abort)
    input.dispose()
  }
}

/** The bin record of a file kept with the project, before anything is probed. */
type RetainedMediaMetadata = MediaMetadata & { processingProvenance?: RetainedProcessingProvenance }
export const projectImportRecord = (item: StudioProjectImportRef, now: number): RetainedMediaMetadata => ({
  id: item.id,
  storageType: 'workspace',
  fileName: item.name.replace(/[\\/:*?"<>|]/g, '_').trim() || item.id,
  fileSize: item.sizeBytes,
  contentHash: item.checksum,
  ...(item.processingProvenance ? { processingProvenance: item.processingProvenance } : {}),
  mimeType: item.mimeType,
  duration: 0,
  width: 0,
  height: 0,
  fps: 0,
  codec: 'unknown',
  bitrate: 0,
  videoCodecSupported: true,
  audioCodecSupported: true,
  tags: [],
  createdAt: now,
  updatedAt: now,
})

async function probeImage(url: string, signal: AbortSignal): Promise<{ width: number; height: number } | null> {
  try {
    const response = await fetch(url, { signal, credentials: 'same-origin' })
    if (!response.ok) return null
    const bitmap = await createImageBitmap(await response.blob())
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size
  } catch {
    return null
  }
}

async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal, credentials: 'same-origin' })
  if (!response.ok) {
    throw new Error(`Library media request failed with HTTP ${response.status}`)
  }
  return response.blob()
}

export interface LibraryMediaSeeder {
  /**
   * Make these assets available to the project; already-seeded ids are left alone. Resolves after
   * their probes too, unless `background` is set.
   */
  seed(assets: readonly StudioAssetRef[], options?: { background?: boolean }): Promise<void>
  /**
   * FL-103 / FL-105: offer the files kept with the project under the media ids their clips use. A
   * file this document already holds (imported here, then kept) is left as the editor made it.
   */
  seedImports(imports: readonly StudioProjectImportRef[]): Promise<void>
  /** Whether a media id is one the host gave (library, restored, generated or kept file). */
  known(mediaId: string): boolean
  /** A file imported here is now kept with the project; it is not sent again. */
  kept(mediaId: string): void
  /**
   * Link the bin to another project (a remounted editor has its own project id): every seeded
   * library asset and, with `from`, every media that project held, which includes what the person
   * imported inside the editor (FL-174). Without it an imported file leaves the bin on a remount.
   */
  associate(projectId: string, from?: string): Promise<void>
  /** The person removed this media from the bin (FL-174): no remount or late import links it again. */
  forget(mediaId: string): void
  /** The media is in the current bin again (imported again, or linked again by Freecut). */
  remember(mediaId: string): void
  /**
   * FL-636: the person asked for these again from the bin's Library view. Offer each afresh, even one
   * they removed from the bin earlier, which `seed` alone would leave out.
   */
  restore(assets: readonly StudioAssetRef[]): Promise<void>
  /** What this seeder linked to `projectId`: the bin it put there, before anyone else changed it. */
  linked(projectId: string): ReadonlySet<string>
  /** Stop probing and release every registered URL. */
  dispose(): void
}

/**
 * FL-639: the server keeps a cut-out's matte with the project under this file name. It is project
 * data for the renderer, not media the person placed, so it stays out of the bin.
 */
export const SUBJECT_MATTE_FILE_PREFIX = 'frameleaf-subject-matte-'
export const isSubjectMatteImport = (item: Pick<StudioProjectImportRef, 'name' | 'mimeType'>): boolean =>
  item.mimeType === 'image/png' && item.name.startsWith(SUBJECT_MATTE_FILE_PREFIX)

/**
 * FL-1562: a font kept with the project is read by the titles whose family `metadata.fonts` maps
 * to it, by its id, never offered in the bin.
 */
export const isProjectFontImport = (item: Pick<StudioProjectImportRef, 'kind'>): boolean =>
  item.kind === 'font'

/**
 * FL-1558: a `.cube` LUT kept with the project is read by the effect that names it (`lutId`), never
 * offered in the bin.
 */
export const isLutImport = (item: Pick<StudioProjectImportRef, 'kind'>): boolean => item.kind === 'lut'

export function createLibraryMediaSeeder(options: {
  workspace: VirtualWorkspace
  /** The project new assets are linked to: the current editor mount's. */
  projectId: () => string
  /** Called after a record changes, so the bin can re-read it. */
  onChange: () => void
  onAvailabilityChange?: (mediaId: string, available: boolean) => void
}): LibraryMediaSeeder {
  const { workspace, projectId, onChange } = options
  const seeded = new Set<string>()
  /** Assets already recorded as HDR originals (FL-97). */
  const hdrMarked = new Set<string>()
  /** The source timecode already recorded on each asset (FL-1930). */
  const timecodeMarked = new Map<string, string>()
  /** Seeds run one at a time, each over what is still unseeded once the previous one settles. */
  let seeding: Promise<void> = Promise.resolve()
  /** Removed from the bin by the person; never carried to another mount. */
  const removed = new Set<string>()
  /** What was linked to each recent mount's project here (the last few mounts only). */
  const linkedTo = new Map<string, Set<string>>()
  const link = async (target: string, id: string) => {
    await associateMediaWithProject(target, id)
    let ids = linkedTo.get(target)
    if (!ids) {
      ids = new Set()
      linkedTo.set(target, ids)
      for (const key of linkedTo.keys()) {
        if (linkedTo.size <= 4) break
        linkedTo.delete(key)
      }
    }
    ids.add(id)
  }
  const controller = new AbortController()
  let probing: Promise<void> = Promise.resolve()

  const enrich = async (asset: StudioAssetRef) => {
    if (controller.signal.aborted) return
    const url = sourceUrlOf(asset)
    const updates: Partial<MediaMetadata> = {}
    if (asset.kind === 'video') {
      const probed = await probeVideo(url, controller.signal)
      if (!probed) {
        updates.videoCodecSupported = false
      } else {
        Object.assign(updates, probed, { audioCodecSupported: true })
      }
    } else if (!asset.width || !asset.height) {
      const size = await probeImage(url, controller.signal)
      if (size) Object.assign(updates, size)
    }
    if (asset.thumbnailUrl)
      try {
        const thumbnail = await fetchBlob(asset.thumbnailUrl, controller.signal)
        const thumbnailId = `thumb-${asset.id}`
        await saveThumbnail({
          id: thumbnailId,
          mediaId: asset.id,
          blob: thumbnail,
          timestamp: 0,
          width: 320,
          height: 180,
        })
        updates.thumbnailId = thumbnailId
      } catch {
        // The bin falls back to its own placeholder.
      }
    if (controller.signal.aborted || Object.keys(updates).length === 0) return
    await updateMedia(asset.id, { ...updates, updatedAt: Date.now() })
    onChange()
  }

  /** One seed pass; `seed` queues these so overlapping calls never share an asset (FL-722). */
  const seedNow = async (assets: readonly StudioAssetRef[]) => {
    if (controller.signal.aborted) return
    const fresh = assets.filter((asset) => !seeded.has(asset.id) && !asset.isOffline)
    const freshIds = new Set(fresh.map((asset) => asset.id))
    for (const id of freshIds) seeded.add(id)
    const now = Date.now()
    // FL-97: an HDR project reads the original's HDR intermediate once the server has one.
    for (const asset of assets) registerHdrSourceUrl(asset.id, asset.hdrSourceUrl)
    let started = 0
    try {
      for (const asset of fresh) {
        started++
        if (asset.hdr) hdrMarked.add(asset.id)
        if (controller.signal.aborted) return
        const record = initialMediaRecord(asset, now)
        if (!(await getMedia(asset.id))) {
          await createMedia(record)
        }
        if (controller.signal.aborted) return
        // Media bytes stay on the server until something actually reads them.
        workspace.putLazyFile(
          [...mediaDir(asset.id), record.fileName],
          () => fetchBlob(sourceUrlOf(asset), controller.signal),
          record.mimeType,
        )
        blobUrlManager.registerUrl(asset.id, sourceUrlOf(asset))
        await link(projectId(), asset.id)
      }
    } finally {
      // Assets this seed never started stay free for the next seed; started ones keep their reservation.
      for (const asset of fresh.slice(started)) seeded.delete(asset.id)
    }
    if (fresh.length > 0) onChange()
    // FL-97: the server names HDR originals once they are placed; record it on media the bin
    // already holds, so the project becomes HDR without a remount.
    let marked = false
    for (const asset of assets) {
      if (!asset.hdr || freshIds.has(asset.id) || !seeded.has(asset.id) || hdrMarked.has(asset.id)) continue
      if (await getMedia(asset.id)) {
        await updateMedia(asset.id, { colorTransfer: 'hdr', updatedAt: now })
        hdrMarked.add(asset.id)
        marked = true
      }
    }
    // FL-1930: likewise a video's own timecode, also on a record the saved project already held.
    for (const asset of assets) {
      const { id, sourceTimecode } = asset
      if (!sourceTimecode || !seeded.has(id) || timecodeMarked.get(id) === sourceTimecode) continue
      const record = await getMedia(id)
      if (!record) continue
      if (record.sourceTimecode !== sourceTimecode) {
        await updateMedia(id, { sourceTimecode, updatedAt: now })
        marked = true
      }
      timecodeMarked.set(id, sourceTimecode)
    }
    if (marked) onChange()
    // Probe in the background, a few at a time, started in handoff order: it is the starting cut.
    // Opening still waits for every probe (a clip placed before its probe uses a guessed frame
    // rate), so overlapping them shortens that wait without placing anything early.
    probing = probing.then(async () => {
      let next = 0
      const worker = async () => {
        for (let asset = fresh[next++]; asset; asset = fresh[next++]) await enrich(asset)
      }
      await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, fresh.length) }, worker))
    })
  }

  return {
    async seed(assets, seedOptions) {
      const run = seeding.then(() => seedNow(assets))
      seeding = run.catch(() => {})
      await run
      // Probing runs in the background, outside the queue, so it never holds up the next seed.
      if (!seedOptions?.background) await probing
    },
    async associate(target, from) {
      const ids = new Set(seeded)
      if (from && from !== target) {
        for (const id of await getProjectMediaIds(from)) ids.add(id)
      }
      const linked: string[] = []
      for (const id of ids) {
        if (removed.has(id)) continue
        await link(target, id)
        linked.push(id)
      }
      // Removed from the bin while this ran (Freecut's removal of the current mount): not linked
      // after all, so the removal stands.
      for (const id of linked) {
        if (removed.has(id)) await removeMediaFromProject(target, id)
      }
      onChange()
    },
    async seedImports(all) {
      if (controller.signal.aborted) return
      // FL-639: a cut-out matte is read by the renderer by its id, never offered in the bin; so is
      // a font (FL-1562) or a LUT (FL-1558) kept with the project.
      const imports: StudioProjectImportRef[] = []
      for (const item of all) {
        if (!isSubjectMatteImport(item) && !isProjectFontImport(item) && !isLutImport(item)) imports.push(item)
        else if (!seeded.has(item.id)) {
          seeded.add(item.id)
          blobUrlManager.registerUrl(item.id, item.url)
        }
      }
      // A canonical reload wins over stale workspace metadata, including records already seeded.
      for (const item of imports) {
        if (removed.has(item.id) || !item.processingProvenance) continue
        if (await getMedia(item.id)) {
          const canonical: Partial<RetainedMediaMetadata> = {
            processingProvenance: item.processingProvenance,
            contentHash: item.checksum,
            updatedAt: Date.now(),
          }
          await updateMedia(item.id, canonical)
          onChange()
        }
      }
      const fresh = imports.filter((item) => !seeded.has(item.id) && !removed.has(item.id))
      const added: StudioProjectImportRef[] = []
      const now = Date.now()
      for (const item of fresh) {
        seeded.add(item.id)
        if (controller.signal.aborted) return
        if (await getMedia(item.id)) continue
        const record = projectImportRecord(item, now)
        await createMedia(record)
        if (controller.signal.aborted) return
        workspace.putLazyFile(
          [...mediaDir(item.id), record.fileName],
          () => fetchBlob(item.url, controller.signal),
          record.mimeType,
        )
        blobUrlManager.registerUrl(item.id, item.url)
        await link(projectId(), item.id)
        added.push(item)
      }
      if (added.length > 0) onChange()
      probing = probing.then(async () => {
        for (const item of added) {
          const updates = await probeProjectImport(item, controller.signal)
          if (controller.signal.aborted || Object.keys(updates).length === 0) continue
          await updateMedia(item.id, { ...updates, updatedAt: Date.now() })
          onChange()
        }
      })
      await probing
    },
    known(mediaId) {
      return seeded.has(mediaId)
    },
    kept(mediaId) {
      seeded.add(mediaId)
      options.onAvailabilityChange?.(mediaId, true)
    },
    forget(mediaId) {
      removed.add(mediaId)
      options.onAvailabilityChange?.(mediaId, false)
    },
    remember(mediaId) {
      removed.delete(mediaId)
      options.onAvailabilityChange?.(mediaId, true)
    },
    restore(assets) {
      for (const asset of assets) {
        if (removed.delete(asset.id)) options.onAvailabilityChange?.(asset.id, true)
        seeded.delete(asset.id)
        // A restored record starts afresh, so a later HDR or timecode report marks it again.
        hdrMarked.delete(asset.id)
        timecodeMarked.delete(asset.id)
      }
      return this.seed(assets)
    },
    linked(projectId) {
      return linkedTo.get(projectId) ?? new Set()
    },
    dispose() {
      controller.abort()
      for (const id of seeded) blobUrlManager.release(id)
      seeded.clear()
    },
  }
}

/** How many replaced mounts are followed for late imports (FL-174); older ones are let go. */
export const RETIRED_MOUNTS_FOLLOWED = 3

/** Record a replaced mount's project id, keeping only the most recent `RETIRED_MOUNTS_FOLLOWED`. */
export function retireProject(retired: Set<string>, projectId: string, keep = RETIRED_MOUNTS_FOLLOWED): void {
  retired.delete(projectId)
  retired.add(projectId)
  for (const oldest of retired) {
    if (retired.size <= keep) break
    retired.delete(oldest)
  }
}

/**
 * Keep the bin of the current editor mount whole across remounts (FL-174).
 *
 * - **Late imports.** Media the person imports inside the editor is linked to the current mount's
 *   project. An import still running in a replaced instance links it to that instance's project
 *   after the remount carried the links over; this carries it again, so the bin and Freecut's
 *   orphaned-clip check of the current mount see it. Bursts of writes to one replaced project run
 *   one association at a time, with at most one more after it.
 * - **Removals.** When the person removes media from the current bin, it is forgotten (no remount or
 *   late import links it again) and unlinked from every followed replaced project through `release`,
 *   Freecut's own removal, which frees the record once no project links it. Otherwise the replaced
 *   projects' links would keep it alive and bring it back.
 *
 * Writes to the current mount's links are never carried anywhere. Returns the unsubscribe.
 */
export function followRetiredImports(options: {
  workspace: VirtualWorkspace
  media: LibraryMediaSeeder
  /** Project ids of replaced editor mounts (bounded by `retireProject`). */
  retired: ReadonlySet<string>
  current: () => string
  /** Unlink `mediaId` from `projectId` and free the record once nothing links it. */
  release: (projectId: string, mediaId: string) => Promise<void>
  onError: (error: unknown) => void
}): () => void {
  const { workspace, media, retired, current, release, onError } = options
  const pathOf = (projectId: string) => projectMediaLinksPath(projectId).join('/')

  const running = new Set<string>()
  const again = new Set<string>()
  const carry = (projectId: string) => {
    if (running.has(projectId)) {
      again.add(projectId)
      return
    }
    running.add(projectId)
    void (async () => {
      do {
        again.delete(projectId)
        const target = current()
        if (target !== projectId && retired.has(projectId)) await media.associate(target, projectId)
      } while (again.has(projectId))
    })()
      .catch(onError)
      .finally(() => running.delete(projectId))
  }

  /** The current mount's links as last read, per mount project, to tell a removal from an addition. */
  const known = new Map<string, Set<string>>()
  const reconcile = async (projectId: string) => {
    // Before the first read of this mount's links, what the seeder had put there when this read began
    // is the baseline, so a removal that lands before that read still counts.
    const seededBefore = new Set(media.linked(projectId))
    const now = new Set(await getProjectMediaIds(projectId))
    const before = known.get(projectId) ?? seededBefore
    // Only the current mount's links are compared; a replaced mount's are let go.
    known.clear()
    known.set(projectId, now)
    for (const id of now) {
      if (!before.has(id)) media.remember(id)
    }
    for (const id of before) {
      if (now.has(id)) continue
      media.forget(id)
      for (const retiredId of [...retired]) {
        if (!(await getProjectMediaIds(retiredId)).includes(id)) continue
        // Already freed, or freed by Freecut meanwhile: nothing left to release.
        await release(retiredId, id).catch(() => undefined)
      }
    }
  }
  // Reads run in order, so each compares with the one before it.
  let reconciling: Promise<void> = Promise.resolve()
  const track = (projectId: string) => {
    reconciling = reconciling.then(() => reconcile(projectId)).catch(onError)
  }
  track(current())

  return workspace.onWrite((path) => {
    const written = path.join('/')
    const target = current()
    if (written === pathOf(target)) {
      track(target)
      return
    }
    for (const projectId of retired) {
      if (written === pathOf(projectId)) {
        carry(projectId)
        return
      }
    }
  })
}
