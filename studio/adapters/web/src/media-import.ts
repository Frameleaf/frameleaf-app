/**
 * "Import media" opens the browser's plain file chooser. The File System Access pickers are hidden
 * from the editor (`hideFileSystemPickers`) and Freecut's own action has no other way to ask for a
 * file, so it is replaced. The chosen files take the path dropped files take (`importHandles`), and
 * are therefore copied into the workspace and kept with the project (`watchLocalImports`).
 */
import { useMediaLibraryStore } from '@/features/media-library/stores/media-library-store'
import { openMediaFileChooser } from './media-file-relink'

/** Freecut imports handles; this one only gives its file, and is never a way back to the disk. */
const handleOf = (file: File) =>
  ({
    kind: 'file',
    name: file.name,
    getFile: async () => file,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
  }) as unknown as FileSystemFileHandle

export function installMediaImport(): void {
  useMediaLibraryStore.setState({
    importMedia: async () => {
      const files = await openMediaFileChooser({ multiple: true })
      if (files.length === 0) return []
      // Always a copy: there is no lasting handle to link to.
      return useMediaLibraryStore
        .getState()
        .importHandles(files.map(handleOf), { storageMode: 'copy' })
    },
  })
}
