import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { webcrypto } from 'node:crypto'
import { getMediaForProject } from '@/infrastructure/storage'
import { setWorkspaceRoot } from '@/infrastructure/storage/workspace-fs/root'
import { useMediaLibraryStore } from '@/features/media-library/stores/media-library-store'
import type { StudioProjectImportUpload } from '@frameleaf/host/host-contract'
import { hideFileSystemPickers } from '../src/browser-shims'
import { installMediaImport } from '../src/media-import'
import { watchLocalImports } from '../src/project-imports'
import { VirtualWorkspace } from '../src/virtual-workspace'

vi.mock('@/infrastructure/storage/handles-db', () => ({
  getHandle: vi.fn(async () => undefined),
  saveHandle: vi.fn(async () => undefined),
  deleteHandle: vi.fn(async () => undefined),
}))
// Probing runs in a worker, which jsdom does not have; everything after it is the engine's own import.
vi.mock('@/features/media-library/services/media-processor-service', () => ({
  mediaProcessorService: {
    processMedia: vi.fn(async () => ({
      metadata: { type: 'image', width: 4, height: 4 },
    })),
    hasUnsupportedAudioCodec: () => ({ unsupported: false }),
  },
}))
if (!Blob.prototype.arrayBuffer)
  Blob.prototype.arrayBuffer = function () {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(this)
    })
  }
if (!Blob.prototype.text)
  Blob.prototype.text = async function () {
    return new TextDecoder().decode(await this.arrayBuffer())
  }

const PROJECT = 'b7c1d2e3-0000-4000-8000-0000000000aa'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const png = (name: string) => new File([PNG, name], name, { type: 'image/png' })

/** The browser's own chooser: the person picks these files, or closes it without choosing. */
const choose = (files: File[] | null) => {
  const opened: HTMLInputElement[] = []
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
    this: HTMLInputElement,
  ) {
    opened.push(this)
    if (files) Object.defineProperty(this, 'files', { value: files })
    this.dispatchEvent(new Event(files ? 'change' : 'cancel'))
  })
  return opened
}

describe('Import media opens a plain file chooser', () => {
  let workspace: VirtualWorkspace
  const uploads: StudioProjectImportUpload[] = []
  let stop: () => void

  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto)
    vi.stubGlobal('showOpenFilePicker', vi.fn())
    hideFileSystemPickers(window)
    workspace = new VirtualWorkspace()
    setWorkspaceRoot(workspace.handle())
    uploads.length = 0
    const known = new Set<string>()
    stop = watchLocalImports({
      workspace,
      media: { known: (id) => known.has(id), kept: (id) => known.add(id) },
      upload: async (upload) => {
        uploads.push(upload)
        return {
          id: upload.id,
          kind: 'image',
          name: upload.fileName,
          mimeType: 'image/png',
          sizeBytes: upload.file.size,
          url: `/kept/${upload.id}`,
        }
      },
      refused: () => undefined,
    }).stop
    installMediaImport()
    useMediaLibraryStore.setState({
      currentProjectId: PROJECT,
      mediaItems: [],
      error: null,
      errorLink: null,
    })
  })
  afterEach(() => {
    stop()
    workspace.dispose()
    setWorkspaceRoot(null)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('imports every chosen file and sends it to be kept with the project', async () => {
    const opened = choose([png('one.png'), png('second.png')])
    const imported = await useMediaLibraryStore.getState().importMedia({ storageMode: 'copy' })

    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ type: 'file', multiple: true })
    expect(opened[0]!.accept).toContain('.mov')
    expect(opened[0]!.isConnected).toBe(false)
    expect(useMediaLibraryStore.getState().error).toBeNull()
    expect(imported.map((media) => media.fileName).sort()).toEqual(['one.png', 'second.png'])
    expect((await getMediaForProject(PROJECT)).map((media) => media.storageType)).toEqual([
      'workspace',
      'workspace',
    ])
    expect(uploads.map((upload) => upload.fileName).sort()).toEqual(['one.png', 'second.png'])
    expect(uploads.map((upload) => upload.id).sort()).toEqual(
      imported.map((media) => media.id).sort(),
    )
    expect(window.showOpenFilePicker).toBeUndefined()
  })

  it('does nothing when the chooser is closed', async () => {
    const opened = choose(null)
    await expect(useMediaLibraryStore.getState().importMedia()).resolves.toEqual([])
    expect(opened).toHaveLength(1)
    expect(useMediaLibraryStore.getState()).toMatchObject({ mediaItems: [], error: null })
    expect(uploads).toEqual([])
  })
})
