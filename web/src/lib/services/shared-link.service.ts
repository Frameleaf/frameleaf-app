import {
  createSharedLink,
  isHttpError,
  updateSharedLink,
  type SharedLinkCreateDto,
  type SharedLinkEditDto,
  type SharedLinkResponseDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { withBase } from '$lib/utils/base-path';
import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

interface SharedLinkSaveOptions {
  /** Invoked instead of a generic error toast when the chosen slug is already taken. */
  onSlugTaken?: () => void;
}

/** Server error message returned when a custom shared-link slug conflicts with an existing link. */
export const SHARED_LINK_SLUG_TAKEN = 'Shared link slug is already in use';

const parseSafeHttpUrl = (candidate: string | null | undefined, base?: string): URL | undefined => {
  if (!candidate) {
    return undefined;
  }

  try {
    const parsed = new URL(candidate, base);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const resolveOriginBase = (): string =>
  (parseSafeHttpUrl(serverConfigManager.value.externalDomain) ?? new URL(location.origin)).href;

/** Resolve the full web URL for a shared link, rejecting non-HTTP(S) schemes. */
export const asUrl = (sharedLink: SharedLinkResponseDto): string => {
  const serverUrl = parseSafeHttpUrl(sharedLink.url);
  if (serverUrl) {
    return serverUrl.href;
  }

  return new URL(Route.viewSharedLink(sharedLink), resolveOriginBase()).href;
};

/** Resolve the direct image embed URL for a single-photo link, or empty string when unavailable. */
export const asDirectImageUrl = (sharedLink: SharedLinkResponseDto): string => {
  const directPath = sharedLink.directUrl ? withBase(sharedLink.directUrl) : undefined;
  return parseSafeHttpUrl(directPath, resolveOriginBase())?.href ?? '';
};

export const isSlugTakenError = (error: unknown): boolean =>
  isHttpError(error) && error.status === 400 && getServerErrorMessage(error) === SHARED_LINK_SLUG_TAKEN;

export const handleCreateSharedLink = async (
  dto: SharedLinkCreateDto,
  options?: SharedLinkSaveOptions,
): Promise<SharedLinkResponseDto | undefined> => {
  const $t = await getFormatter();

  try {
    const created = await createSharedLink({ sharedLinkCreateDto: dto });
    eventManager.emit('SharedLinkCreate', created);
    return created;
  } catch (error) {
    if (options?.onSlugTaken && isSlugTakenError(error)) {
      options.onSlugTaken();
      return undefined;
    }
    handleError(error, $t('errors.failed_to_create_shared_link'));
  }
};

export const handleUpdateSharedLink = async (
  sharedLink: SharedLinkResponseDto,
  dto: SharedLinkEditDto,
  options?: SharedLinkSaveOptions,
): Promise<boolean> => {
  const $t = await getFormatter();

  try {
    const updated = await updateSharedLink({ id: sharedLink.id, sharedLinkEditDto: dto });
    eventManager.emit('SharedLinkUpdate', { album: sharedLink.album, ...updated });
    toastManager.primary($t('saved'));
    return true;
  } catch (error) {
    if (options?.onSlugTaken && isSlugTakenError(error)) {
      options.onSlugTaken();
      return false;
    }
    handleError(error, $t('errors.failed_to_edit_shared_link'));
    return false;
  }
};
