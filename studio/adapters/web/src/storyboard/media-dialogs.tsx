/**
 * The editor's questions about files that are gone or whose sound it cannot play (FL-2495). They live in
 * its media bin, which the storyboard opens only to add something; a project can ask at any time.
 */
import { MissingMediaDialog } from '@/features/media-library/components/missing-media-dialog'
import { OrphanedClipsDialog } from '@/features/media-library/components/orphaned-clips-dialog'
import { UnsupportedAudioCodecDialog } from '@/features/media-library/components/unsupported-audio-codec-dialog'
import { useMediaLibraryStore } from '@/features/editor/deps/media-library'

export function MediaDialogs() {
  const open = useMediaLibraryStore((state) => state.showUnsupportedCodecDialog)
  const files = useMediaLibraryStore((state) => state.unsupportedCodecFiles)
  const answer = useMediaLibraryStore((state) => state.resolveUnsupportedCodecDialog)
  return (
    <>
      <MissingMediaDialog />
      <OrphanedClipsDialog />
      <UnsupportedAudioCodecDialog
        open={open}
        files={files.map(({ fileName, audioCodec }) => ({ fileName, audioCodec }))}
        onConfirm={() => answer(true)}
        onCancel={() => answer(false)}
      />
    </>
  )
}
