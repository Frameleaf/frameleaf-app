import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { MediaMetadata } from '@/types/storage'
import type { TimelineItem } from '@/types/timeline'
import type { Project } from '@/types/project'
import {
  associateMediaWithProject,
  createMedia,
  createProject,
  deleteMedia,
  getMedia,
  getMediaForProject,
  getProject,
  getProjectMediaIds,
  getProjectsUsingMedia,
  removeMediaFromProject,
} from '@/infrastructure/storage'
import { writeJsonAtomic } from '@/infrastructure/storage/workspace-fs/fs-primitives'
import { projectJsonPath, projectMediaLinksPath } from '@/infrastructure/storage/workspace-fs/paths'
import { setWorkspaceRoot } from '@/infrastructure/storage/workspace-fs/root'
import { createProjectObject } from '@/features/projects/utils/project-helpers'
import { validateProjectMediaReferences } from '@/features/timeline/utils/media-validation'
import type { StudioAssetRef } from '@frameleaf/host/host-contract'
import {
  createLibraryMediaSeeder,
  followRetiredImports,
  initialMediaRecord,
  isProjectFontImport,
  isLutImport,
  isSubjectMatteImport,
  retireProject,
  snapFrameRate,
  type LibraryMediaSeeder,
} from '../src/library-media'
import { VirtualWorkspace } from '../src/virtual-workspace'
import { blobUrlManager } from '@/infrastructure/browser/blob-url-manager'
import { getHdrSourceUrl } from '@/features/export/utils/hdr-video-sources'

// Folder handles for imported files live in IndexedDB, which jsdom does not have; none are used here.
vi.mock('@/infrastructure/storage/handles-db', () => ({
  getHandle: vi.fn(async () => undefined),
  saveHandle: vi.fn(async () => undefined),
  deleteHandle: vi.fn(async () => undefined),
}))

// Freecut's media library service answers `getMediaForProject` straight from storage
// (`media-library-service.ts`); the orphaned-clip check reads it through this loader. The rest of the
// service (workers, probing) is not needed to decide which clips are orphaned.
vi.mock('@/features/timeline/deps/media-library-service', async () => {
  const storage = await import('@/infrastructure/storage')
  return {
    importMediaLibraryService: async () => ({
      mediaLibraryService: { getMediaForProject: storage.getMediaForProject },
    }),
  }
})

// jsdom's Blob predates `text()` and `arrayBuffer()`; browsers have both.
if (!Blob.prototype.arrayBuffer) {
  Blob.prototype.arrayBuffer = function (this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(this)
    })
  }
}
if (!Blob.prototype.text) {
  Blob.prototype.text = async function (this: Blob) {
    return new TextDecoder().decode(await this.arrayBuffer())
  }
}

const LIBRARY = '0198a1c2-0000-7000-8000-00000000000a'
const IMPORTED = 'b7c1d2e3-0000-4000-8000-000000000001'
const UNUSED = 'b7c1d2e3-0000-4000-8000-000000000002'
const LATE = 'b7c1d2e3-0000-4000-8000-000000000003'

const libraryAsset: StudioAssetRef = {
  id: LIBRARY,
  kind: 'image',
  name: 'summit.jpg',
  duration: null,
  thumbnailUrl: '/api/assets/a/thumbnail',
  previewUrl: '/api/assets/a/thumbnail?size=preview',
  playbackUrl: null,
  isOffline: false,
  width: 4000,
  height: 3000,
  mimeType: 'image/jpeg',
}

/** A file the person imported inside the editor, as Freecut's importer records it. */
const imported = (id: string, fileName: string): MediaMetadata => ({
  id,
  storageType: 'workspace',
  fileName,
  fileSize: 1024,
  mimeType: 'video/mp4',
  duration: 4,
  width: 1920,
  height: 1080,
  fps: 30,
  codec: 'avc1.64002a',
  bitrate: 1,
  tags: [],
  createdAt: 0,
  updatedAt: 0,
})

const clip = (id: string, mediaId: string, type: 'video' | 'image', from: number) =>
  ({
    id,
    type,
    trackId: 'track-v1',
    mediaId,
    label: id,
    from,
    durationInFrames: 60,
  }) as unknown as TimelineItem

const clips = [
  clip('clip-library', LIBRARY, 'image', 0),
  clip('clip-imported', IMPORTED, 'video', 60),
]

const graphWith = (id: string): Project => {
  const project = createProjectObject({ name: 'Surf', width: 1920, height: 1080, fps: 30 }, id)
  return {
    ...project,
    timeline: { tracks: [], items: clips, transitions: [], keyframes: [] },
  } as unknown as Project
}

const deferred = <T>() => {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

/** Let the watcher's reads run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * Freecut's `deleteMediaFromProject` (`media-library-service.ts`), step for step on the same storage
 * calls: unlink, then free the record once no project links it (`cleanupMediaIfUnreferenced`). The
 * real service is not loaded here: importing it starts its OPFS, proxy, transcription and worker
 * services, which jsdom cannot host, and its cleanup of those caches is not what this test is about.
 * The frame passes the real one (`editor-frame.tsx`).
 */
const freecutRelease = async (projectId: string, mediaId: string) => {
  await removeMediaFromProject(projectId, mediaId)
  if ((await getProjectsUsingMedia(mediaId)).length === 0) await deleteMedia(mediaId)
}

/** Let the write listener's relinking finish. */
const eventually = async (check: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return false
}

/**
 * FL-174: media the person imports inside the editor (not from the library) follows the editor from
 * one mount to the next. Each remount reads the host's graph under a new Freecut project id
 * (`<id>-m<n>`); without its links, the bin loses the import and Freecut's orphaned-clip check at load
 * is left to guess.
 */
describe('FL-1560: timecode and rates of library media', () => {
  it("records the original's own timecode, which the playback stream does not carry", () => {
    const video: StudioAssetRef = { ...libraryAsset, kind: 'video', sourceTimecode: '14:22:31;07' }
    expect(initialMediaRecord(video, 1).sourceTimecode).toBe('14:22:31;07')
    expect(initialMediaRecord(libraryAsset, 1)).not.toHaveProperty('sourceTimecode')
  })

  it('keeps 47.952 and 119.88 fps at their exact x/1001 rate', () => {
    expect(snapFrameRate(47.952)).toBe(48_000 / 1001)
    expect(snapFrameRate(48.001)).toBe(48)
    expect(snapFrameRate(119.88)).toBe(120_000 / 1001)
    expect(snapFrameRate(29.97)).toBe(30_000 / 1001)
  })
})

describe('library media across editor remounts', () => {
  let workspace: VirtualWorkspace

  beforeEach(() => {
    workspace = new VirtualWorkspace()
    setWorkspaceRoot(workspace.handle())
    // Library thumbnails and previews are not served here; the bin falls back to placeholders.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 404 })),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    setWorkspaceRoot(null)
    workspace.dispose()
  })

  it('offers a library item again when it is asked for from the Library view after a removal (FL-636)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-lib', onChange: () => {} })
    try {
      await media.seed([libraryAsset])
      expect(await getProjectMediaIds('fl-lib')).toContain(LIBRARY)
      // The person removes it from the bin; an ordinary host update does not bring it back.
      await removeMediaFromProject('fl-lib', LIBRARY)
      await deleteMedia(LIBRARY)
      media.forget(LIBRARY)
      await media.seed([libraryAsset])
      expect(await getMedia(LIBRARY)).toBeUndefined()
      // Asking for it again from the Library view does.
      await media.restore([libraryAsset])
      expect(await getMedia(LIBRARY)).toBeDefined()
      expect(await getProjectMediaIds('fl-lib')).toContain(LIBRARY)
    } finally {
      media.dispose()
    }
  })

  it('processes an asset once when two seeds overlap', async () => {
    let single = 0
    const first = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-once', onChange: () => single++ })
    let overlapping = 0
    const second = createLibraryMediaSeeder({
      workspace,
      projectId: () => 'fl-overlap',
      onChange: () => overlapping++,
    })
    // The second asset is still unprocessed when the first await of the first seed yields.
    const assets = [libraryAsset, { ...libraryAsset, id: IMPORTED }]
    try {
      await first.seed(assets)
      await Promise.all([second.seed(assets), second.seed(assets)])
      expect(overlapping).toBe(single)
      expect((await getProjectMediaIds('fl-overlap')).toSorted()).toEqual([LIBRARY, IMPORTED].toSorted())
    } finally {
      first.dispose()
      second.dispose()
    }
  })

  it('lets an overlapping seed return only once the records it skipped exist', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-wait', onChange: () => {} })
    const assets = [libraryAsset, { ...libraryAsset, id: IMPORTED }]
    try {
      const first = media.seed(assets)
      await media.seed(assets)
      expect(await getMedia(IMPORTED)).toBeDefined()
      expect((await getProjectMediaIds('fl-wait')).toSorted()).toEqual([LIBRARY, IMPORTED].toSorted())
      await first
    } finally {
      media.dispose()
    }
  })

  it('records HDR reported by an overlapping seed while another seed creates the record', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-hdr-overlap', onChange: () => {} })
    try {
      await Promise.all([media.seed([libraryAsset]), media.seed([{ ...libraryAsset, hdr: true }])])
      expect((await getMedia(LIBRARY))?.colorTransfer).toBe('hdr')
    } finally {
      media.dispose()
    }
  })

  it('records a source timecode the server names only after the video is placed', async () => {
    const onChange = vi.fn()
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-late-timecode', onChange })
    try {
      await media.seed([libraryAsset])
      expect(await getMedia(LIBRARY)).not.toHaveProperty('sourceTimecode')
      onChange.mockClear()
      await media.seed([{ ...libraryAsset, sourceTimecode: '14:22:31;07' }])
      expect((await getMedia(LIBRARY))?.sourceTimecode).toBe('14:22:31;07')
      expect(onChange).toHaveBeenCalledTimes(1)
      await media.seed([{ ...libraryAsset, sourceTimecode: '14:22:31;07' }])
      expect(onChange).toHaveBeenCalledTimes(1)
    } finally {
      media.dispose()
    }
  })

  it('frees the assets a failed seed never started, so a later seed adds them', async () => {
    let fail = true
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => {
        if (fail) throw new Error('project unavailable')
        return 'fl-retry'
      },
      onChange: () => {},
    })
    const assets = [libraryAsset, { ...libraryAsset, id: IMPORTED }]
    try {
      await expect(media.seed(assets)).rejects.toThrow('project unavailable')
      fail = false
      await media.seed(assets)
      // The asset that failed keeps its reservation; the one never started is added now.
      expect(await getProjectMediaIds('fl-retry')).toEqual([IMPORTED])
    } finally {
      media.dispose()
    }
  })

  it('adds the assets a failing overlapping seed released before the waiting seed returns', async () => {
    let fail = true
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => {
        if (fail) {
          fail = false
          throw new Error('project unavailable')
        }
        return 'fl-overlap-retry'
      },
      onChange: () => {},
    })
    const assets = [libraryAsset, { ...libraryAsset, id: IMPORTED }]
    try {
      const failing = media.seed(assets)
      const waiting = media.seed(assets)
      await expect(failing).rejects.toThrow('project unavailable')
      await waiting
      // The failed asset keeps its reservation; the one the failing seed never started is added.
      expect(await getProjectMediaIds('fl-overlap-retry')).toEqual([IMPORTED])
    } finally {
      media.dispose()
    }
  })

  it('records the source timecode again on an item restored after a removal', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-lib-timecode', onChange: () => {} })
    const withTimecode = { ...libraryAsset, sourceTimecode: '14:22:31;07' }
    try {
      await media.seed([withTimecode])
      await removeMediaFromProject('fl-lib-timecode', LIBRARY)
      await deleteMedia(LIBRARY)
      media.forget(LIBRARY)
      // The Library view offers it without a timecode; the next host update names it again.
      await media.restore([libraryAsset])
      expect(await getMedia(LIBRARY)).not.toHaveProperty('sourceTimecode')
      await media.seed([withTimecode])
      expect((await getMedia(LIBRARY))?.sourceTimecode).toBe('14:22:31;07')
    } finally {
      media.dispose()
    }
  })

  it('marks a restored item as HDR again when the server reports it after the restore (FL-636)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-lib-hdr', onChange: () => {} })
    try {
      await media.seed([{ ...libraryAsset, hdr: true }])
      expect((await getMedia(LIBRARY))?.colorTransfer).toBe('hdr')
      await removeMediaFromProject('fl-lib-hdr', LIBRARY)
      await deleteMedia(LIBRARY)
      media.forget(LIBRARY)
      // Restored before the server names it HDR again: a plain record.
      await media.restore([libraryAsset])
      expect((await getMedia(LIBRARY))?.colorTransfer).toBeUndefined()
      // The next report marks it.
      await media.seed([{ ...libraryAsset, hdr: true }])
      expect((await getMedia(LIBRARY))?.colorTransfer).toBe('hdr')
    } finally {
      media.dispose()
    }
  })

  it('records a library original the server reports as HDR, also after it was seeded (FL-97)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-hdr', onChange: () => {} })
    try {
      const hdrVideo: StudioAssetRef = { ...libraryAsset, id: IMPORTED, hdr: true }
      await media.seed([libraryAsset, hdrVideo])
      expect((await getMedia(IMPORTED))?.colorTransfer).toBe('hdr')
      expect((await getMedia(LIBRARY))?.colorTransfer).toBeUndefined()

      // The server names a placed original as HDR after its first save.
      await media.seed([{ ...libraryAsset, hdr: true }, hdrVideo])
      expect((await getMedia(LIBRARY))?.colorTransfer).toBe('hdr')

      // Its HDR intermediate is registered for the engine once the server made it.
      expect(getHdrSourceUrl(LIBRARY)).toBeUndefined()
      const hdrUrl = `/api/assets/${LIBRARY}/video/studio-hdr`
      await media.seed([{ ...libraryAsset, hdr: true, hdrSourceUrl: hdrUrl }, hdrVideo])
      expect(getHdrSourceUrl(LIBRARY)).toBe(hdrUrl)
      expect(getHdrSourceUrl(IMPORTED)).toBeUndefined()
    } finally {
      media.dispose()
    }
  })

  it('hands a cut-out matte to the renderer by its id, never to the bin (FL-639)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-cutout', onChange: () => {} })
    try {
      const matte = {
        id: UNUSED,
        kind: 'image' as const,
        name: `frameleaf-subject-matte-${UNUSED}.png`,
        mimeType: 'image/png',
        sizeBytes: 2048,
        url: `/api/studio/projects/p/imports/${UNUSED}`,
      }
      expect(isSubjectMatteImport(matte)).toBe(true)
      expect(isSubjectMatteImport({ ...matte, name: 'holiday.png' })).toBe(false)
      await media.seedImports([matte])
      expect(blobUrlManager.get(UNUSED)).toBe(matte.url)
      expect(await getMedia(UNUSED)).toBeUndefined()
      expect(await getProjectMediaIds('fl-cutout')).not.toContain(UNUSED)
      expect(media.known(UNUSED)).toBe(true)
    } finally {
      media.dispose()
    }
  })

  it('hands a font kept with the project to its titles by id, never to the bin (FL-1562)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-font', onChange: () => {} })
    try {
      const font = {
        id: UNUSED,
        kind: 'font' as const,
        name: 'Brand-Bold.woff2',
        mimeType: 'font/woff2',
        sizeBytes: 40_000,
        url: `/api/studio/projects/p/imports/${UNUSED}/file`,
      }
      expect(isProjectFontImport(font)).toBe(true)
      expect(isProjectFontImport({ ...font, kind: 'image' })).toBe(false)
      await media.seedImports([font])
      expect(blobUrlManager.get(UNUSED)).toBe(font.url)
      expect(await getMedia(UNUSED)).toBeUndefined()
      expect(await getProjectMediaIds('fl-font')).not.toContain(UNUSED)
      expect(media.known(UNUSED)).toBe(true)
    } finally {
      media.dispose()
    }
  })

  it('hands a LUT kept with the project to its effect by id, never to the bin (FL-1558)', async () => {
    const media = createLibraryMediaSeeder({ workspace, projectId: () => 'fl-lut', onChange: () => {} })
    try {
      const lut = {
        id: UNUSED,
        kind: 'lut' as const,
        name: 'Show LUT.cube',
        mimeType: 'text/x-cube-lut',
        sizeBytes: 900,
        url: `/api/studio/projects/p/imports/${UNUSED}/file`,
      }
      expect(isLutImport(lut)).toBe(true)
      expect(isLutImport({ ...lut, kind: 'image' })).toBe(false)
      await media.seedImports([lut])
      expect(blobUrlManager.get(UNUSED)).toBe(lut.url)
      expect(await getMedia(UNUSED)).toBeUndefined()
      expect(await getProjectMediaIds('fl-lut')).not.toContain(UNUSED)
      expect(media.known(UNUSED)).toBe(true)
    } finally {
      media.dispose()
    }
  })

  it('keeps a locally imported clip on the new mount without an orphaned-clip prompt', async () => {
    let current = 'fl-p'
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => current,
      onChange: () => undefined,
    })
    await media.seed([libraryAsset])
    await createProject(graphWith('fl-p'))
    // Freecut's importer: the record, then the link to the project the editor has open.
    await createMedia(imported(IMPORTED, 'wave.mp4'))
    await associateMediaWithProject('fl-p', IMPORTED)
    await createMedia(imported(UNUSED, 'b-roll.mp4'))
    await associateMediaWithProject('fl-p', UNUSED)

    // A remount (`remount` in editor-frame.tsx): the same graph under the new mount's id, then the links.
    current = 'fl-p-m1'
    workspace.putFile(
      projectJsonPath(current),
      JSON.stringify({ ...graphWith('fl-p'), id: current }, null, 2),
    )
    expect(await getProject(current)).toBeTruthy()
    await media.associate(current, 'fl-p')

    // Linked before the new instance loads: the bin keeps the import, used or not.
    expect(await getProjectMediaIds(current)).toEqual(
      expect.arrayContaining([LIBRARY, IMPORTED, UNUSED]),
    )
    expect((await getMediaForProject(current)).map((entry) => entry.id)).toEqual(
      expect.arrayContaining([LIBRARY, IMPORTED, UNUSED]),
    )
    // The check `loadTimeline` runs after a load: nothing is orphaned, so no prompt opens.
    expect(
      await validateProjectMediaReferences({
        rootItems: clips,
        compositions: [],
        projectId: current,
      }),
    ).toEqual([])

    // And again on the next remount, from the mount before it.
    current = 'fl-p-m2'
    workspace.putFile(
      projectJsonPath(current),
      JSON.stringify({ ...graphWith('fl-p'), id: current }, null, 2),
    )
    await media.associate(current, 'fl-p-m1')
    expect(await getProjectMediaIds(current)).toEqual(
      expect.arrayContaining([LIBRARY, IMPORTED, UNUSED]),
    )
    expect(
      await validateProjectMediaReferences({
        rootItems: clips,
        compositions: [],
        projectId: current,
      }),
    ).toEqual([])
    media.dispose()
  })

  it('carries an import the replaced instance finishes after the remount, and only that', async () => {
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => 'fl-p-m1',
      onChange: () => undefined,
    })
    const associate = vi.spyOn(media, 'associate')
    const onError = vi.fn()
    const stop = followRetiredImports({
      workspace,
      media,
      retired: new Set(['fl-p']),
      current: () => 'fl-p-m1',
      release: vi.fn(async () => undefined),
      onError,
    })

    // The old instance's import was still running: it links to the old mount's project.
    await createMedia(imported(LATE, 'late.mp4'))
    await associateMediaWithProject('fl-p', LATE)
    expect(await eventually(async () => (await getProjectMediaIds('fl-p-m1')).includes(LATE))).toBe(
      true,
    )
    expect(associate).toHaveBeenCalledWith('fl-p-m1', 'fl-p')

    // The current mount's own links are not replayed.
    associate.mockClear()
    await associateMediaWithProject('fl-p-m1', UNUSED)
    expect(associate).not.toHaveBeenCalled()

    stop()
    await associateMediaWithProject('fl-p', UNUSED)
    expect(associate).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    media.dispose()
  })

  it('forgets media the person removes and frees it from replaced mounts, so it never comes back', async () => {
    await createMedia(imported(IMPORTED, 'wave.mp4'))
    // As after a remount: the replaced mount's project and the current one both link the import.
    await associateMediaWithProject('fl-p', IMPORTED)
    await associateMediaWithProject('fl-p-m1', IMPORTED)
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => 'fl-p-m1',
      onChange: () => undefined,
    })
    const release = vi.fn(freecutRelease)
    const onError = vi.fn()
    const stop = followRetiredImports({
      workspace,
      media,
      retired: new Set(['fl-p']),
      current: () => 'fl-p-m1',
      release,
      onError,
    })
    await tick()
    await tick()

    // The person removes it from the bin: Freecut unlinks it from the current project only, and keeps
    // the record because the replaced project still links it.
    await removeMediaFromProject('fl-p-m1', IMPORTED)
    expect(await eventually(async () => (await getMedia(IMPORTED)) === undefined)).toBe(true)
    expect(release).toHaveBeenCalledWith('fl-p', IMPORTED)
    expect(await getProjectMediaIds('fl-p')).not.toContain(IMPORTED)

    // A late import in the replaced instance carries its own media, not the removed one.
    await createMedia(imported(LATE, 'late.mp4'))
    await associateMediaWithProject('fl-p', LATE)
    expect(await eventually(async () => (await getProjectMediaIds('fl-p-m1')).includes(LATE))).toBe(
      true,
    )
    expect(await getProjectMediaIds('fl-p-m1')).not.toContain(IMPORTED)

    // Nor does the next remount, even from a project that still names it.
    await associateMediaWithProject('fl-p', IMPORTED)
    await media.associate('fl-p-m2', 'fl-p')
    expect(await getProjectMediaIds('fl-p-m2')).toEqual(expect.arrayContaining([LATE]))
    expect(await getProjectMediaIds('fl-p-m2')).not.toContain(IMPORTED)

    // Imported again, it is the person's again.
    media.remember(IMPORTED)
    await media.associate('fl-p-m3', 'fl-p')
    expect(await getProjectMediaIds('fl-p-m3')).toContain(IMPORTED)
    expect(onError).not.toHaveBeenCalled()
    stop()
    media.dispose()
  })

  it('keeps a removal that lands while a remount is linking the bin', async () => {
    await createMedia(imported(IMPORTED, 'wave.mp4'))
    await associateMediaWithProject('fl-p', IMPORTED)
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => 'fl-p-m1',
      onChange: () => undefined,
    })
    // The person removes it from the new bin the moment it is linked there.
    const stop = workspace.onWrite((path) => {
      if (path.join('/') === projectMediaLinksPath('fl-p-m1').join('/')) media.forget(IMPORTED)
    })
    await media.associate('fl-p-m1', 'fl-p')
    stop()
    expect(await getProjectMediaIds('fl-p-m1')).not.toContain(IMPORTED)
    media.dispose()
  })

  it('counts a removal made before the first read of the bin as a removal', async () => {
    await createMedia(imported(IMPORTED, 'wave.mp4'))
    await associateMediaWithProject('fl-p', IMPORTED)
    const media = createLibraryMediaSeeder({
      workspace,
      projectId: () => 'fl-p-m1',
      onChange: () => undefined,
    })
    await media.associate('fl-p-m1', 'fl-p')
    const release = vi.fn(freecutRelease)
    const stop = followRetiredImports({
      workspace,
      media,
      retired: new Set(['fl-p']),
      current: () => 'fl-p-m1',
      release,
      onError: vi.fn(),
    })
    // No tick: the removal lands before the watcher has read the current bin.
    await removeMediaFromProject('fl-p-m1', IMPORTED)
    expect(await eventually(async () => release.mock.calls.length > 0)).toBe(true)
    expect(release).toHaveBeenCalledWith('fl-p', IMPORTED)
    await media.associate('fl-p-m2', 'fl-p-m1')
    expect(await getProjectMediaIds('fl-p-m2')).not.toContain(IMPORTED)
    stop()
    media.dispose()
  })

  it('runs one association at a time per replaced project, with one more for a burst', async () => {
    const running = deferred<void>()
    const media: LibraryMediaSeeder = {
      seed: vi.fn(async () => undefined),
      associate: vi.fn(() => running.promise),
      forget: vi.fn(),
      remember: vi.fn(),
      linked: vi.fn(() => new Set<string>()),
      dispose: vi.fn(),
    }
    const stop = followRetiredImports({
      workspace,
      media,
      retired: new Set(['fl-p']),
      current: () => 'fl-p-m1',
      release: vi.fn(async () => undefined),
      onError: vi.fn(),
    })
    const root = workspace.handle()
    for (let write = 0; write < 3; write += 1) {
      await writeJsonAtomic(root, projectMediaLinksPath('fl-p'), { version: '1.0', mediaIds: [] })
    }
    expect(media.associate).toHaveBeenCalledTimes(1)
    running.resolve()
    expect(await eventually(async () => vi.mocked(media.associate).mock.calls.length === 2)).toBe(
      true,
    )
    await tick()
    expect(media.associate).toHaveBeenCalledTimes(2)
    stop()
  })

  it('follows only the most recently replaced mounts', () => {
    const retired = new Set<string>()
    for (const projectId of ['p', 'p-m1', 'p-m2', 'p-m3', 'p-m4']) retireProject(retired, projectId)
    expect([...retired]).toEqual(['p-m2', 'p-m3', 'p-m4'])
    retireProject(retired, 'p-m5', 1)
    expect([...retired]).toEqual(['p-m5'])
  })
})
