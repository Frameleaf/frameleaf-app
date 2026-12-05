import { goto } from '$app/navigation';
import { toastAction } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import {
  copyAssetsToLibrary,
  type AssetCopyToLibraryDto,
  type AssetCopyToLibraryResponseDto,
  type SharedLinkResponseDto,
} from '@frameleaf/sdk';
import { toastManager, type ToastShow } from '@frameleaf/ui';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';

/**
 * "Add to my library" (FL-837, prototype `notes/sharing-scope` §5): a signed-in person keeps their
 * own copy of items they see in someone else's album, space or link. The copy is a new item in their
 * library on the same stored file (`POST /assets/copy-to-library`), so it stays theirs if the owner
 * removes the original or stops sharing. Locked items never travel this way; the server leaves them out.
 */

/** Where the items were seen. An album or a space needs nothing more: the person's own access decides. */
export type AddToLibrarySource = Pick<AssetCopyToLibraryDto, 'sharedLinkKey' | 'sharedLinkSlug'>;

/** The link the items were seen through, as the server finds it again. */
export const linkSource = (link: Pick<SharedLinkResponseDto, 'key' | 'slug'>): AddToLibrarySource =>
  link.slug ? { sharedLinkSlug: link.slug } : { sharedLinkKey: link.key };

/**
 * What a public link offers for Add to my library:
 * - `add`: the button, for a signed-in visitor who does not own the link;
 * - `sign-in`: "Sign in to add to your library", for a visitor who isn't signed in;
 * - `downloads-off`: the note that the owner turned downloads off;
 * - `none`: nothing (the link's owner, or a link the server never copies from: one with a password,
 *   which is proven through its own session, or one limited to web-size copies).
 */
export type LinkAddOffer = 'add' | 'sign-in' | 'downloads-off' | 'none';

export const linkAddOffer = (
  link: Pick<SharedLinkResponseDto, 'allowDownload' | 'password' | 'webSizeOnly' | 'userId'>,
  viewerId: string | undefined,
): LinkAddOffer => {
  if (viewerId && viewerId === link.userId) {
    return 'none';
  }
  if (link.password || link.webSizeOnly) {
    return 'none';
  }
  if (!link.allowDownload) {
    return viewerId ? 'downloads-off' : 'none';
  }
  return viewerId ? 'add' : 'sign-in';
};

/** The sign-in page, coming back to this link afterwards. */
export const signInToAddHref = (url: URL): string => Route.login({ continue: url.pathname + url.search });

export type AddToLibraryOutcome =
  | { kind: 'done'; added: number; already: number; notAdded: number }
  | { kind: 'no-space' }
  | { kind: 'failed' };

/** Reads the server's answer; a refusal leaves nothing copied, whatever the reason. */
export const toOutcome = (response: AssetCopyToLibraryResponseDto): AddToLibraryOutcome => ({
  kind: 'done',
  added: response.added.length,
  already: response.alreadyInLibrary.length,
  notAdded: response.notAdded.length,
});

/** The server's refusal of a request that doesn't fit the person's storage (an HTTP 400 that says so). */
const isNoSpace = (error: unknown) => {
  const refusal = error as { status?: unknown; data?: { message?: unknown } } | null;
  return refusal?.status === 400 && /not enough space/i.test(String(refusal.data?.message ?? ''));
};

/** The toast text for a finished add, or null when there is nothing to say beyond the failure toast. */
export const outcomeMessage = (outcome: AddToLibraryOutcome, $t = get(t)): string => {
  if (outcome.kind === 'no-space') {
    return $t('frameleaf_add_to_library_no_space');
  }
  if (outcome.kind === 'failed') {
    return $t('frameleaf_add_to_library_failed');
  }
  const { added, already, notAdded } = outcome;
  const parts: string[] = [];
  if (added > 0) {
    parts.push($t('frameleaf_add_to_library_added', { values: { count: added } }));
    if (already > 0) {
      parts.push($t('frameleaf_add_to_library_already_some', { values: { count: already } }));
    }
  } else if (already > 0) {
    parts.push($t('frameleaf_add_to_library_already_all', { values: { count: already } }));
  }
  if (notAdded > 0) {
    parts.push($t('frameleaf_add_to_library_not_added', { values: { count: notAdded } }));
  }
  return parts.join(' ');
};

export type AddToLibraryDeps = {
  copy: typeof copyAssetsToLibrary;
  /** "Show in my library": the copies are the newest additions. */
  show: () => unknown;
};

const defaultDeps = (): AddToLibraryDeps => ({
  copy: copyAssetsToLibrary,
  show: () => goto(Route.recentlyAdded()),
});

/** Sends the request; every refusal is an outcome, never a thrown error. */
export const addToLibrary = async (
  ids: readonly string[],
  source: AddToLibrarySource = {},
  copy: AddToLibraryDeps['copy'] = copyAssetsToLibrary,
): Promise<AddToLibraryOutcome> => {
  try {
    return toOutcome(await copy({ assetCopyToLibraryDto: { assetIds: [...ids], ...source } }));
  } catch (error) {
    return isNoSpace(error) ? { kind: 'no-space' } : { kind: 'failed' };
  }
};

let adding = false;

/**
 * The selection bar's and the public link's action: one add at a time, "Adding n items…" while it
 * runs, then what happened. A failure offers Try again; a success offers Show in my library.
 */
export const addToLibraryWithFeedback = async (
  ids: readonly string[],
  source: AddToLibrarySource = {},
  overrides: Partial<AddToLibraryDeps> = {},
): Promise<AddToLibraryOutcome | undefined> => {
  const unique = [...new Set(ids)];
  if (adding || unique.length === 0) {
    return;
  }
  adding = true;
  const deps = { ...defaultDeps(), ...overrides };
  const $t = get(t);
  const isCurrent = authManager.captureSession();
  const progress: ToastShow & { onClose?: () => void } = {
    color: 'info',
    description: $t('frameleaf_add_to_library_adding', { values: { count: unique.length } }),
  };
  toastManager.show(progress, { timeout: 0 });
  let outcome: AddToLibraryOutcome;
  try {
    outcome = await addToLibrary(unique, source, deps.copy);
  } finally {
    progress.onClose?.();
    adding = false;
  }
  if (!isCurrent()) {
    return outcome;
  }
  const message = outcomeMessage(outcome, $t);
  if (outcome.kind === 'failed') {
    toastAction(message, {
      label: $t('frameleaf_add_to_library_try_again'),
      tone: 'danger',
      onAction: () => addToLibraryWithFeedback(unique, source, overrides),
    });
  } else if (outcome.kind === 'no-space') {
    toastManager.warning(message);
  } else if (outcome.added > 0) {
    toastAction(message, { label: $t('frameleaf_add_to_library_show'), onAction: deps.show });
  } else {
    toastManager.info(message);
  }
  return outcome;
};
