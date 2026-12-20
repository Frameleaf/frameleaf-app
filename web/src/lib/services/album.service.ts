import {
  addAssetsToAlbum as sdkAddAssetsToAlbum,
  addAssetsToAlbums as sdkAddAssetsToAlbums,
  addUsersToAlbum,
  AlbumUserRole,
  BulkIdErrorReason,
  createAlbum,
  deleteAlbum,
  LibraryScope,
  moveAlbumToCollection,
  removeUserFromAlbum,
  setAlbumOrder,
  updateAlbumInfo,
  updateAlbumUser,
  type AlbumResponseDto,
  type AlbumsAddAssetsResponseDto,
  type AlbumUserCreateDto,
  type AssetResponseDto,
  type BulkIdResponseDto,
  type CreateAlbumDto,
  type UpdateAlbumDto,
  type UserResponseDto,
} from '@frameleaf/sdk';
import { toastManager, type ActionItem } from '@frameleaf/ui';
import { mdiImageOutline, mdiUpload } from '@mdi/js';
import type { MessageFormatter } from 'svelte-i18n';
import { goto } from '$app/navigation';
import type { AlbumDetailsDraft } from '$lib/frameleaf/album-directory';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { downloadArchive } from '$lib/utils/asset-utils';
import { openFileUploadDialog } from '$lib/utils/file-uploader';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const LOCAL_LEAVE_TTL_MS = 60_000;
const recentSelfLeaves = new Map<string, number>();

interface AuthAuthoritySnapshot {
  ownerId: string | undefined;
  isSharedLink: boolean;
  params: typeof authManager.params;
  isStillValid: () => boolean;
}

const captureAuthAuthority = (): AuthAuthoritySnapshot => {
  const ownerId = authManager.authenticated ? authManager.user.id : undefined;
  const isSharedLink = authManager.isSharedLink;
  const params = { ...authManager.params };

  return {
    ownerId,
    isSharedLink,
    params,
    isStillValid: () => {
      const activeOwnerId = authManager.authenticated ? authManager.user.id : undefined;
      return (
        ownerId === activeOwnerId &&
        isSharedLink === authManager.isSharedLink &&
        params.key === authManager.params.key &&
        params.slug === authManager.params.slug
      );
    },
  };
};

const showSingleAlbumAddToast = (
  $t: MessageFormatter,
  albumId: string,
  totalCount: number,
  outcomes: BulkIdResponseDto[],
) => {
  let added = 0;
  let duplicates = 0;

  for (const outcome of outcomes) {
    if (outcome.success) {
      added += 1;
    } else if (outcome.error === BulkIdErrorReason.Duplicate) {
      duplicates += 1;
    }
  }

  const presentCount = added + duplicates;
  const actionButton = {
    label: $t('view_album'),
    onclick: () => goto(Route.viewAlbum({ id: albumId })),
  };

  let successDescription: string | undefined;
  if (duplicates === totalCount) {
    successDescription = $t('assets_were_part_of_album_count', { values: { count: duplicates } });
  } else if (presentCount === totalCount) {
    successDescription = $t('assets_added_to_album_count', { values: { count: presentCount } });
  } else if (presentCount > 0) {
    successDescription = $t('assets_added_to_album_partial_count', {
      values: { successCount: presentCount, totalCount },
    });
  }

  if (successDescription) {
    toastManager.primary({ description: successDescription, button: actionButton }, { timeout: 5000 });
    return;
  }

  toastManager.danger(
    {
      description: $t('assets_cannot_be_added_to_album_count', { values: { count: totalCount } }),
      button: actionButton,
    },
    { timeout: 5000 },
  );
};

const showMultiAlbumAddToast = (
  $t: MessageFormatter,
  albumCount: number,
  assetCount: number,
  outcome: AlbumsAddAssetsResponseDto,
) => {
  if (outcome.error === BulkIdErrorReason.Duplicate) {
    toastManager.info($t('assets_were_part_of_albums_count', { values: { count: assetCount } }));
    return;
  }

  if (outcome.error) {
    toastManager.warning($t('assets_cannot_be_added_to_albums', { values: { count: assetCount } }));
    return;
  }

  toastManager.primary(
    $t('assets_added_to_albums_count', {
      values: { albumTotal: albumCount, assetTotal: assetCount },
    }),
  );
};

const updateAlbumCover = async (album: AlbumResponseDto, assetId: string) => {
  const $t = await getFormatter();

  try {
    const updated = await updateAlbumInfo({
      id: album.id,
      updateAlbumDto: { albumThumbnailAssetId: assetId },
    });
    eventManager.emit('AlbumUpdate', updated);
    toastManager.primary($t('album_cover_updated'));
  } catch (error) {
    handleError(error, $t('errors.unable_to_update_album_cover'));
  }
};

export const getAlbumAssetActions = ($t: MessageFormatter, album: AlbumResponseDto, asset: AssetResponseDto) => {
  const SetCover: ActionItem = {
    title: $t('set_as_album_cover'),
    icon: mdiImageOutline,
    onAction: () => updateAlbumCover(album, asset.id),
  };

  return { SetCover };
};

export const getAlbumAssetsActions = ($t: MessageFormatter, album: AlbumResponseDto, libraryScope?: LibraryScope) => {
  const resolvedScope = libraryScope ?? (album.libraryScope === LibraryScope.Design ? LibraryScope.Design : undefined);

  const Upload: ActionItem = {
    title: $t('select_from_computer'),
    description: $t('album_upload_assets'),
    icon: mdiUpload,
    onAction: () =>
      void openFileUploadDialog({
        albumId: album.id,
        libraryScope: resolvedScope,
      }),
  };

  return { Upload };
};

export const addAssetsToAlbums = async (
  albumIds: string[],
  assetIds: string[],
  { notify }: { notify: boolean },
): Promise<boolean> => {
  const authority = captureAuthAuthority();
  const $t = await getFormatter();

  // Confirm locked-album authorization before adding when triggered interactively.
  if (notify && authority.ownerId && !authority.isSharedLink) {
    const { mayAddToAlbums } = await import('$lib/frameleaf/locked-access');
    if (!(await mayAddToAlbums(albumIds))) {
      return false;
    }
  }

  if (!authority.isStillValid()) {
    return false;
  }

  try {
    if (albumIds.length === 1) {
      const [targetAlbumId] = albumIds;
      const results = await sdkAddAssetsToAlbum({
        ...authority.params,
        id: targetAlbumId,
        bulkIdsDto: { ids: assetIds },
      });
      if (!authority.isStillValid()) {
        return false;
      }
      if (notify) {
        showSingleAlbumAddToast($t, targetAlbumId, assetIds.length, results);
      }
    } else if (albumIds.length > 1) {
      const result = await sdkAddAssetsToAlbums({
        ...authority.params,
        albumsAddAssetsDto: { albumIds, assetIds },
      });
      if (!authority.isStillValid()) {
        return false;
      }
      if (notify) {
        showMultiAlbumAddToast($t, albumIds.length, assetIds.length, result);
      }
    }

    eventManager.emit('AlbumAddAssets', { assetIds, albumIds });
    return true;
  } catch (error) {
    if (!authority.isStillValid()) {
      return false;
    }
    handleError(error, $t('errors.error_adding_assets_to_album'));
    return false;
  }
};

export const handleUpdateUserAlbumRole = async ({
  albumId,
  userId,
  role,
  includeSubAlbums,
}: {
  albumId: string;
  userId: string;
  role: AlbumUserRole;
  includeSubAlbums?: boolean;
}) => {
  const $t = await getFormatter();

  try {
    await updateAlbumUser({
      id: albumId,
      userId,
      updateAlbumUserDto: { role, includeSubAlbums },
    });
    eventManager.emit('AlbumUserUpdate', { albumId, userId, role });
  } catch (error) {
    handleError(error, $t('errors.unable_to_change_album_user_role'));
  }
};

export const handleAddUsersToAlbum = async (album: AlbumResponseDto, users: UserResponseDto[]) => {
  const $t = await getFormatter();

  try {
    await addUsersToAlbum({
      id: album.id,
      addUsersDto: { albumUsers: users.map(({ id }) => ({ userId: id })) },
    });
    eventManager.emit('AlbumShare');
    return true;
  } catch (error) {
    handleError(error, $t('errors.error_adding_users_to_album'));
  }
};

/** Invite members to an album, collection, or shared space with explicit roles. */
export const handleInviteAlbumUsers = async (
  album: AlbumResponseDto,
  albumUsers: AlbumUserCreateDto[],
  options?: { includeSubAlbums?: boolean },
): Promise<boolean> => {
  const $t = await getFormatter();

  try {
    await addUsersToAlbum({
      id: album.id,
      addUsersDto: {
        albumUsers,
        ...(options?.includeSubAlbums && { includeSubAlbums: true }),
      },
    });
    eventManager.emit('AlbumShare');
    return true;
  } catch (error) {
    handleError(error, $t('errors.error_adding_users_to_album'));
    return false;
  }
};

/** Remove an existing member from an album, collection, or shared space. */
export const handleRemoveUserFromAlbum = async (
  album: AlbumResponseDto,
  albumUser: UserResponseDto,
): Promise<boolean> => {
  const $t = await getFormatter();

  try {
    await removeUserFromAlbum({ id: album.id, userId: albumUser.id });
    eventManager.emit('AlbumUserDelete', { albumId: album.id, userId: albumUser.id });
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_remove_album_users'));
    return false;
  }
};

/** Returns true if this tab recently initiated leaving the given album. */
export const leftLocally = (albumId: string, now = Date.now()): boolean => {
  const recordedAt = recentSelfLeaves.get(albumId);
  return recordedAt !== undefined && now - recordedAt < LOCAL_LEAVE_TTL_MS;
};

/** Leave an album, collection, or shared space as the current user. */
export const handleLeaveAlbum = async (album: AlbumResponseDto): Promise<boolean> => {
  const $t = await getFormatter();

  recentSelfLeaves.set(album.id, Date.now());
  try {
    await removeUserFromAlbum({ id: album.id, userId: 'me' });
    eventManager.emit('AlbumUserDelete', { albumId: album.id, userId: authManager.user.id });
    return true;
  } catch (error) {
    recentSelfLeaves.delete(album.id);
    handleError(error, $t('errors.unable_to_remove_album_users'));
    return false;
  }
};

/** Persist album metadata from the detail view and return the stored album. */
export const handleUpdateAlbumInfo = async (
  id: string,
  dto: UpdateAlbumDto,
  options?: { message?: string },
): Promise<AlbumResponseDto | undefined> => {
  const $t = await getFormatter();

  try {
    const updated = await updateAlbumInfo({ id, updateAlbumDto: dto });
    eventManager.emit('AlbumUpdate', updated);
    if (options?.message) {
      toastManager.primary(options.message);
    }
    return updated;
  } catch (error) {
    handleError(error, $t('errors.unable_to_update_album_info'));
  }
};

export const handleUpdateAlbum = async ({ id }: { id: string }, dto: UpdateAlbumDto) => {
  const $t = await getFormatter();

  try {
    const updated = await updateAlbumInfo({ id, updateAlbumDto: dto });
    eventManager.emit('AlbumUpdate', updated);
    toastManager.primary({
      description: $t('album_info_updated'),
      button: { label: $t('view_album'), onclick: () => goto(Route.viewAlbum({ id })) },
    });
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_update_album_info'));
  }
};

/**
 * Save album details and, when requested and changed, move the album to its new collection.
 * Emits the updated details even if the follow-up collection move fails.
 */
export const handleEditAlbumDetails = async (
  album: AlbumResponseDto,
  draft: AlbumDetailsDraft,
): Promise<AlbumResponseDto | undefined> => {
  const $t = await getFormatter();
  const { parentId, ...metadata } = draft;

  let persisted: AlbumResponseDto;
  try {
    persisted = await updateAlbumInfo({ id: album.id, updateAlbumDto: metadata });
  } catch (error) {
    handleError(error, $t('errors.unable_to_update_album_info'));
    return undefined;
  }

  const unchangedParent = parentId === undefined || parentId === (album.parentId ?? null);
  if (unchangedParent) {
    eventManager.emit('AlbumUpdate', persisted);
    return persisted;
  }

  try {
    const moved = await moveAlbumToCollection({
      id: album.id,
      moveAlbumDto: { collectionId: parentId, expectedParentId: album.parentId },
    });
    eventManager.emit('AlbumUpdate', moved);
    return moved;
  } catch (error) {
    eventManager.emit('AlbumUpdate', persisted);
    handleError(error, $t('frameleaf_albums_move_failed'));
    return undefined;
  }
};

/** Detects HTTP 409 conflicts indicating the client's album directory view is stale. */
export const isStaleDirectoryError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 409;

/** Move an album into or out of a collection, returning `'stale'` on 409 conflict. */
export const handleMoveAlbumToCollection = async (album: AlbumResponseDto, collectionId: string | null) => {
  const $t = await getFormatter();

  try {
    const moved = await moveAlbumToCollection({
      id: album.id,
      moveAlbumDto: { collectionId, expectedParentId: album.parentId },
    });
    eventManager.emit('AlbumUpdate', moved);
    return moved;
  } catch (error) {
    if (isStaleDirectoryError(error)) {
      return 'stale' as const;
    }
    handleError(error, $t('errors.unable_to_update_album_info'));
  }
};

/** Persist custom album ordering within a parent group, returning `'stale'` on 409 conflict. */
export const handleSetAlbumOrder = async (parentId: string | null, albumIds: string[]) => {
  const $t = await getFormatter();

  try {
    await setAlbumOrder({ albumOrderDto: { parentId, albumIds, hierarchy: true } });
    return true;
  } catch (error) {
    if (isStaleDirectoryError(error)) {
      return 'stale' as const;
    }
    handleError(error, $t('frameleaf_albums_order_failed'));
    return false;
  }
};

/** Create a new album, collection, or shared space entry. */
export const handleCreateAlbumEntry = async (dto: CreateAlbumDto) => {
  const $t = await getFormatter();

  try {
    const created = await createAlbum({ createAlbumDto: dto });
    eventManager.emit('AlbumCreate', created);
    return created;
  } catch (error) {
    handleError(error, $t('errors.failed_to_create_album'));
  }
};

/** Delete an album, collection, or shared space after caller confirmation. */
export const handleDeleteAlbum = async (album: AlbumResponseDto, options?: { notify?: boolean }): Promise<boolean> => {
  const $t = await getFormatter();
  const notify = options?.notify ?? true;

  try {
    await deleteAlbum({ id: album.id });
    eventManager.emit('AlbumDelete', album);
    if (notify) {
      toastManager.primary();
    }
    return true;
  } catch (error) {
    handleError(error, $t('errors.unable_to_delete_album'), { notify });
    return false;
  }
};

export const handleDownloadAlbum = async (album: AlbumResponseDto): Promise<void> => {
  // Download panel surfaces cancellation and retry states; suppress unhandled rejection for fire-and-forget callers.
  await downloadArchive(album.albumName, { albumId: album.id }).catch(() => undefined);
};
