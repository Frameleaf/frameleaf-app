import type {
  AlbumResponseDto,
  ServerAboutResponseDto,
  ServerStorageResponseDto,
  ServerVersionHistoryResponseDto,
} from '@frameleaf/sdk';
import { eventManager } from '$lib/managers/event-manager.svelte';

export interface UserInteractions {
  recentAlbums?: AlbumResponseDto[];
  versions?: ServerVersionHistoryResponseDto[];
  aboutInfo?: ServerAboutResponseDto;
  serverInfo?: ServerStorageResponseDto;
}

const createEmptyInteractions = (): UserInteractions => ({
  recentAlbums: undefined,
  versions: undefined,
  aboutInfo: undefined,
  serverInfo: undefined,
});

export const userInteraction = $state<UserInteractions>(createEmptyInteractions());

const invalidateRecentAlbums = (): void => {
  userInteraction.recentAlbums = undefined;
};

const clearUserInteractions = (): void => {
  Object.assign(userInteraction, createEmptyInteractions());
};

// eslint-disable-next-line unicorn/no-top-level-side-effects
eventManager.on({
  AlbumCreate: invalidateRecentAlbums,
  AlbumUpdate: invalidateRecentAlbums,
  AlbumDelete: invalidateRecentAlbums,
  AuthLogout: clearUserInteractions,
});
