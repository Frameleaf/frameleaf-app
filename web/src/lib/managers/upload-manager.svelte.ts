import { getSupportedMediaTypes, type ServerMediaTypesResponseDto } from '@frameleaf/sdk';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { uploadAssetsStore } from '$lib/stores/upload';
import { cancelUploadRequests } from '$lib/utils';
import { clearAllUnfinished } from '$lib/utils/upload-resume';

const EMPTY_MEDIA_TYPES: ServerMediaTypesResponseDto = {
  image: [],
  sidecar: [],
  video: [],
  font: [],
};

class UploadManager {
  mediaTypes = $state<ServerMediaTypesResponseDto>({ ...EMPTY_MEDIA_TYPES });

  constructor() {
    eventManager.on({
      AppInit: () => void this.#fetchSupportedMediaTypes(),
      AuthLogout: () => {
        this.reset();
        clearAllUnfinished();
      },
    });
  }

  reset(): void {
    cancelUploadRequests();
    uploadAssetsStore.reset();
  }

  getExtensions(): string[] {
    return [...this.mediaTypes.image, ...this.mediaTypes.video];
  }

  /** FL-1359: Boards also accepts fonts and, when supported, arbitrary original files. */
  getBoardsExtensions(): string[] {
    return [
      ...this.getExtensions(),
      ...(this.mediaTypes.font ?? []),
      ...(this.mediaTypes.boardsOriginals ? ['*'] : []),
    ];
  }

  async #fetchSupportedMediaTypes(): Promise<void> {
    try {
      this.mediaTypes = await getSupportedMediaTypes();
    } catch {
      console.error('Failed to load supported media types');
    }
  }
}

export const uploadManager = new UploadManager();
