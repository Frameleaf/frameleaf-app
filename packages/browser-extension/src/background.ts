import {
  takeScreenshot,
  ScreenshotFailure,
  type ScreenshotPreview,
} from './capture';
import { takeWholePage } from './whole-page-capture';
import {
  initializeCaptureMenus,
  registerCaptureMenus,
  discoverMenuPage,
} from './context-menus';
import {
  wakeDelivery,
  stopDelivery,
  deliveryError,
  onDeliverySettled,
} from './delivery';
import { showBadge } from './badge';
import {
  listCaptures,
  retryCapture,
  cancelQueuedCapture,
  followHomeServer,
  requestCaptureCancellation,
  QueueFailure,
} from './queue';
import type { ServerBinding } from './api';
import type { QueueItem, QueueProgress } from './platform';
import { LibraryFailure } from './media-api';
import { handleMedia, registerMediaWatch } from './media-background';
import { mediaUrl } from './media-discovery';
import { pageChoice } from './media-panel';
import { autoRequest, ToolbarClicks } from './toolbar';
import {
  listMediaReceipts,
  mediaReceiptDone,
  mediaReceiptPending,
  requestMediaCancel,
  requestMediaRetry,
  type MediaReceipt,
} from './media-queue';
import {
  DiscoveryFailure,
  discoverActivePage,
  type PageDiscovery,
} from './discovery';
import {
  clearPreview,
  createPreview,
  readPreview,
  releaseCandidates,
  releaseScreenshot,
} from './preview';
import { sameBinding } from './api';
import { isSecureAddressOf } from './secure-address';
import {
  CaptureFailure,
  connectServer,
  createAlbum,
  getCatalog,
  normalizeServerAddress,
} from './api';
import {
  allowPageUrl,
  checkServer,
  codeChallenge,
  exchangeCode,
  type ExchangedAccess,
  randomText,
  readReturn,
  removeAccess,
  SIGN_IN_WINDOW_MS,
  SignInFailure,
  windowClosed,
} from './sign-in';
import {
  browserClient,
  hasServerAccess,
  launchSignInWindow,
  signInRedirectUri,
  openOptions,
  ensureDeliveryAlarm,
  registerDeliveryAlarm,
  openCapturePreview,
  registerBackground,
  registerStartup,
  trustedSender,
  type ExtensionReply,
} from './platform';
import {
  accessFor,
  addPendingRemoval,
  askFirst,
  setAskFirst,
  connectionStatus,
  pendingRemovals,
  setPendingRemovals,
  installationId,
  credentialFor,
  disconnect,
  recentServers,
  rememberServer,
  setSignInNotice,
  signInNotice,
  type SignInProblem,
  initializeStorage,
  moveConnection,
  pauseConnection,
  saveCatalog,
  saveConnection,
} from './settings';

let screenshotController: AbortController | undefined;
function stopScreenshot() {
  screenshotController?.abort();
}
let writes: Promise<unknown> = Promise.resolve();
function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = writes.then(operation);
  writes = result.catch(() => {});
  return result;
}
const wake = () => void wakeDelivery(pauseDeliveryBinding);
function pauseDeliveryBinding(binding: ServerBinding) {
  return serialize(async () => {
    const current = await connectionStatus();
    if (current && sameBinding(current.binding, binding)) {
      stopDelivery();
      stopScreenshot();
      clearPreview();
      await pauseConnection(binding);
    }
  });
}
const uuidPattern =
  /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const MEDIA_WORDS: Record<string, string> = {
  inspecting: 'Your Library is checking it',
  ready: 'Waiting for your Library',
  queued: 'Waiting for your Library',
  downloading: 'Your Library is downloading',
  assembling: 'Your Library is putting the video together',
  importing: 'Your Library is adding it to Boards',
};
/** FL-1449: "Following · your Library checks every hour". */
const MEDIA_INTERVAL_WORDS = {
  15: 'every 15 minutes',
  60: 'every hour',
  360: 'every 6 hours',
  1440: 'once a day',
} as const;
const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? '' : 's'}`;
/** FL-1427: a media receipt as a line in the saving list. */
function mediaQueueItem(receipt: MediaReceipt, paused: boolean): QueueItem {
  const counts = [
    receipt.saved && `${receipt.saved} saved`,
    receipt.skipped && `${receipt.skipped} skipped`,
    receipt.failed && `${receipt.failed} failed`,
  ]
    .filter(Boolean)
    .join(', ');
  const detail = {
    submitting: receipt.error ?? 'Sending to your Library',
    active: [
      MEDIA_WORDS[receipt.remoteState ?? ''] ?? 'Your Library is working on it',
      receipt.discovered > 0 &&
        `${receipt.saved} of ${plural(receipt.discovered, 'item')} saved`,
      receipt.error,
    ]
      .filter(Boolean)
      .join(' · '),
    saved: `Saved by your Library${counts ? ` · ${counts}` : ''}`,
    partial: `Finished with errors${counts ? ` · ${counts}` : ''}`,
    failed:
      receipt.kind === 'download' && receipt.remoteId
        ? `Your Library couldn’t download this.${receipt.error ? ` ${receipt.error}` : ''}`
        : (receipt.error ?? 'Your Library couldn’t accept this.'),
    cancelled: receipt.error ?? 'Cancelled',
    paused: `Paused on your Library${receipt.error ? ` · ${receipt.error}` : ''}`,
    subscribed: `Following · your Library checks ${
      receipt.kind === 'subscription'
        ? MEDIA_INTERVAL_WORDS[receipt.request.intervalMinutes]
        : 'for new posts'
    }`,
  }[receipt.state];
  const state = (
    {
      submitting: 'queued',
      active: 'uploading',
      saved: 'saved',
      subscribed: 'saved',
      partial: 'failed',
      failed: 'failed',
      cancelled: 'cancelled',
      paused: 'needs-attention',
    } as const
  )[receipt.state];
  const download = receipt.kind === 'download';
  const waiting = !!receipt.cancelRequested || !!receipt.retryKey;
  return {
    id: receipt.id,
    label: receipt.label.slice(0, 2000),
    state,
    offset: 0,
    kind: download ? 'media' : 'subscription',
    albumId: receipt.albumId ?? '',
    updatedAt: receipt.updatedAt,
    detail: detail.slice(0, 1000),
    ...(receipt.albumId &&
      uuidPattern.test(receipt.albumId) &&
      (receipt.saved > 0 || receipt.state === 'subscribed') && {
        itemId: receipt.albumId,
        itemKind: 'collection' as const,
      }),
    cancelling: !!receipt.cancelRequested,
    canRetry:
      !paused &&
      !waiting &&
      ((download &&
        !!receipt.remoteId &&
        ['partial', 'failed', 'paused', 'cancelled'].includes(receipt.state)) ||
        (receipt.state === 'submitting' && !!receipt.error)),
    canCancel:
      !paused &&
      // a request your Library has not confirmed can be withdrawn; after that, only a download
      (download || receipt.state === 'submitting') &&
      !mediaReceiptDone(receipt) &&
      !receipt.cancelRequested,
  };
}
let mediaWoken = 0;
async function queueProgress(): Promise<QueueProgress> {
  const current = await connectionStatus();
  const empty: QueueProgress = { items: [], unfinished: 0, hasMore: false };
  if (!current) return empty;
  // A paused connection keeps its waiting items; list them read-only until the user connects again.
  const paused = current.status !== 'connected';
  if (!paused && !(await hasServerAccess(current.binding.origin))) {
    stopDelivery();
    stopScreenshot();
    clearPreview();
    await pauseConnection(current.binding);
    return empty;
  }
  const error = paused ? undefined : deliveryError(current.binding);
  if (error) return { ...empty, error };
  const tasks = await listCaptures(current.binding);
  const done = (state: string) =>
    ['saved', 'duplicate', 'cancelled'].includes(state);
  const unfinished = tasks.filter((task) => !done(task.state));
  const visible = [
    ...unfinished.toReversed().slice(0, 100),
    ...tasks.filter((task) => done(task.state)).slice(0, 20),
  ];
  const now = Date.now();
  // FL-1427: work your Library is doing is listed with what is being sent from here. A saving list
  // that can't be read for media still shows its captures.
  const receipts = await listMediaReceipts(current.binding).catch(() => []);
  // a paused download waits for you, so it is listed but not counted as still going
  const working = receipts.filter(mediaReceiptPending);
  const media = [
    ...working.slice(0, 50),
    ...receipts.filter((receipt) => !mediaReceiptPending(receipt)).slice(0, 10),
  ].map((receipt) => mediaQueueItem(receipt, paused));
  // While the list is open, ask the Library how its work is going every few seconds.
  if (!paused && working.length > 0 && now - mediaWoken > 5000) {
    mediaWoken = now;
    wake();
  }
  const firstDone = visible.findIndex((task) => done(task.state));
  const captures = visible.map((task): QueueItem => {
    const busy = (task.claim?.expiresAt ?? 0) > now;
    const label = task.file?.filename ?? task.bookmark?.title ?? 'Capture';
    return {
      id: task.id,
      label: typeof label === 'string' ? label.slice(0, 2000) : 'Capture',
      state: task.state,
      offset: task.offset,
      total: task.file?.size,
      retryAt: task.retryAt,
      error:
        typeof task.error === 'string' ? task.error.slice(0, 1000) : undefined,
      kind: task.bookmark ? 'link' : 'image',
      albumId: task.albumId,
      updatedAt: task.updatedAt,
      ...(task.receipt &&
        uuidPattern.test(task.receipt.itemId) && {
          itemId: task.receipt.itemId,
          itemKind: task.receipt.kind,
        }),
      cancelling: !!task.cancelRequested,
      canRetry:
        !paused && !done(task.state) && !busy && (task.retryAt ?? 0) <= now,
      canCancel: !paused && !done(task.state) && !task.cancelRequested,
    };
  });
  const split = firstDone === -1 ? captures.length : firstDone;
  return {
    unfinished: unfinished.length + working.length,
    hasMore: unfinished.length > 100,
    // unfinished first (captures, then Library work), then what finished
    items: [
      ...captures.slice(0, split),
      ...media.filter(
        (item) => !['saved', 'failed', 'cancelled'].includes(item.state),
      ),
      ...captures.slice(split),
      ...media.filter((item) =>
        ['saved', 'failed', 'cancelled'].includes(item.state),
      ),
    ],
  };
}
/** FL-1427: the Media tab. Never queued behind other messages: the Library may take a while. */
async function runMedia(message: {
  type: string;
  [key: string]: unknown;
}): Promise<ExtensionReply> {
  let current: Awaited<ReturnType<typeof connectionStatus>> = null;
  try {
    current = await connectionStatus();
    if (!current || current.status !== 'connected')
      throw new CaptureFailure('credential');
    if (!(await hasServerAccess(current.binding.origin)))
      throw new CaptureFailure('permission');
    // Looking whether media downloads exist needs nothing more; using them needs your say-so.
    const open = ['media-state', 'media-check'].includes(message.type);
    const granted = current.method !== 'sign-in' || current.grant === 'media';
    if (!open && !granted) throw new LibraryFailure('grant');
    const media = await handleMedia(message, {
      binding: current.binding,
      token: await credentialFor(current.binding),
      wake,
      granted,
    });
    return {
      ok: true,
      connection: current,
      media: { ...media, ...(open && { granted }) },
    };
  } catch (error) {
    // The address stopped answering as this server and account: stop, exactly as saving does.
    if (
      current &&
      error instanceof CaptureFailure &&
      ['authorization', 'identity', 'unsupported'].includes(error.code)
    )
      await pauseDeliveryBinding(current.binding).catch(() => {});
    return {
      ok: false,
      error:
        error instanceof CaptureFailure ||
        error instanceof LibraryFailure ||
        error instanceof QueueFailure
          ? error.message
          : 'Could not finish that. Try again.',
      ...(error instanceof LibraryFailure && { mediaProblem: error.problem }),
      connection: await connectionStatus().catch(() => null),
    };
  }
}
/** The Page tab's Save this page, and Find images: the active tab, opened as a preview. */
async function previewActivePage(mode: 'bookmark' | 'images') {
  const current = await connectionStatus();
  if (!current || current.status !== 'connected')
    throw new CaptureFailure('credential');
  const discovery = await discoverActivePage(mode);
  const latest = await connectionStatus();
  if (
    !latest ||
    latest.status !== 'connected' ||
    !sameBinding(current.binding, latest.binding)
  )
    throw new CaptureFailure('credential');
  const preview = createPreview(current.binding, discovery);
  await openCapturePreview(preview.id);
}
async function refresh() {
  const current = await connectionStatus();
  if (!current || current.status !== 'connected') return;
  if (!(await hasServerAccess(current.binding.origin))) {
    stopDelivery();
    stopScreenshot();
    clearPreview();
    await pauseConnection(current.binding);
    throw new CaptureFailure('permission');
  }
  // FL-2476: items left waiting at this home server's other address follow you here. Every way of
  // getting there passes this, and one that was interrupted is finished next time.
  await followHomeServer(current.binding).catch(() => {});
  try {
    await saveCatalog(
      current.binding,
      await getCatalog(current.binding, await credentialFor(current.binding)),
    );
  } catch (error) {
    if (
      error instanceof CaptureFailure &&
      ['authorization', 'identity', 'unsupported'].includes(error.code)
    ) {
      stopDelivery();
      stopScreenshot();
      clearPreview();
      await pauseConnection(current.binding);
    }
    throw error;
  }
}
export function handleMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<ExtensionReply> {
  const settingsPage = trustedSender(sender);
  const capturePage = trustedSender(sender, ['/capture.html']);
  if (
    !settingsPage &&
    !(
      capturePage &&
      message &&
      typeof message === 'object' &&
      'type' in message &&
      typeof message.type === 'string' &&
      [
        'preview',
        'status',
        'refresh',
        'queue',
        'wake-queue',
        'retry-capture',
        'cancel-capture',
        'release-candidates',
        'release-screenshot',
        'create-album',
      ].includes(message.type)
    )
  )
    return Promise.resolve({
      ok: false,
      error: 'Open the Frameleaf extension to change its connection.',
    });
  if (message && typeof message === 'object' && 'type' in message) {
    if (
      settingsPage &&
      ['connect', 'disconnect', 'sign-in'].includes(String(message.type))
    )
      stopScreenshot();
    // FL-655: the sign-in window stays open while you sign in, so it never holds the queue of messages.
    if (settingsPage && message.type === 'sign-in') return signIn(message);
    if (typeof message.type === 'string' && message.type.startsWith('media-'))
      return trustedSender(sender, ['/popup.html'])
        ? runMedia(message as { type: string })
        : Promise.resolve({
            ok: false,
            error: 'Open the extension toolbar to download media.',
          });
    if (message.type === 'screenshot') {
      if (
        !trustedSender(sender, ['/popup.html']) ||
        !('mode' in message) ||
        (message.mode !== 'visible' &&
          message.mode !== 'area' &&
          message.mode !== 'whole')
      )
        return Promise.resolve({
          ok: false,
          error: 'Open the extension toolbar to capture a screenshot.',
        });
      return message.mode === 'whole'
        ? startWholeScreenshot()
        : startScreenshot(message.mode);
    }
  }
  return serialize(async (): Promise<ExtensionReply> => {
    try {
      if (!message || typeof message !== 'object' || !('type' in message))
        throw new Error();
      switch (message.type) {
        case 'connect': {
          stopDelivery();
          stopScreenshot();
          if (
            !('address' in message) ||
            !('token' in message) ||
            typeof message.address !== 'string' ||
            typeof message.token !== 'string'
          )
            throw new Error();
          const allowLocalhost =
            'allowLocalhost' in message && message.allowLocalhost === true;
          const origin = normalizeServerAddress(
            message.address,
            allowLocalhost,
          );
          if (!(await hasServerAccess(origin)))
            throw new CaptureFailure('permission');
          const binding = await connectServer(origin, message.token, {
            allowLocalhost,
          });
          if (!(await hasServerAccess(origin)))
            throw new CaptureFailure('permission');
          // FL-655: a key replaces a signed-in access, which is removed on its server
          await revokeSignedIn();
          generation++;
          await saveConnection(binding, message.token);
          await rememberServer(origin, binding.userName);
          await setSignInNotice(null);
          await refresh();
          wake();
          void retryRemovals();
          break;
        }
        case 'refresh':
          await refresh();
          break;
        case 'use-secure-address': {
          if (!('address' in message) || typeof message.address !== 'string')
            throw new Error();
          // finishing that window replaces the access this would move
          if (signingIn)
            throw new QueueFailure(
              'A sign-in window is open. Finish there, or close it, then try again.',
            );
          const origin = normalizeServerAddress(message.address);
          const current = await connectionStatus();
          if (current?.status !== 'connected')
            throw new CaptureFailure('credential');
          if (!isSecureAddressOf(origin, current.binding.origin))
            throw new CaptureFailure('address');
          if (!(await hasServerAccess(origin)))
            throw new CaptureFailure('permission');
          const binding = await connectServer(
            origin,
            await credentialFor(current.binding),
          );
          if (
            binding.serverId !== current.binding.serverId ||
            binding.userId !== current.binding.userId
          )
            throw new QueueFailure(
              'A different server answered at the secure address, so nothing changed.',
            );
          // nothing is sent to the old address while the waiting items move
          stopDelivery();
          stopScreenshot();
          if (!(await moveConnection(current.binding, binding)))
            throw new CaptureFailure('credential');
          generation++;
          await rememberServer(origin, binding.userName);
          // moved already: a collection list that can't be read now is read next time
          await refresh().catch(() => {});
          wake();
          break;
        }
        case 'discover':
        case 'bookmark': {
          if (!trustedSender(sender, ['/popup.html'])) throw new Error();
          await previewActivePage(
            message.type === 'bookmark' ? 'bookmark' : 'images',
          );
          break;
        }
        case 'preview': {
          if (
            !capturePage ||
            !('id' in message) ||
            typeof message.id !== 'string'
          )
            throw new Error();
          const current = await connectionStatus();
          const preview =
            current?.status === 'connected'
              ? readPreview(message.id, current.binding)
              : null;
          if (!preview) {
            if (current?.status !== 'connected') clearPreview();
            return {
              ok: false,
              error:
                'This list of images has expired. Go back to the page and find its images again.',
              connection: current,
            };
          }
          return { ok: true, connection: current, preview };
        }
        case 'create-album': {
          if (
            !capturePage ||
            !('previewId' in message) ||
            typeof message.previewId !== 'string' ||
            !('name' in message) ||
            typeof message.name !== 'string'
          )
            throw new Error();
          const name = message.name.trim();
          if (!name || name.length > 255)
            throw new QueueFailure(
              'Enter a collection name of 1 to 255 characters.',
            );
          const current = await connectionStatus();
          if (
            !current ||
            current.status !== 'connected' ||
            !readPreview(message.previewId, current.binding)
          )
            throw new CaptureFailure('credential');
          if (!(await hasServerAccess(current.binding.origin)))
            throw new CaptureFailure('permission');
          const parentId = 'parentId' in message ? message.parentId : undefined;
          if (
            parentId !== undefined &&
            (typeof parentId !== 'string' ||
              !current.catalog?.albums.some((album) => album.id === parentId))
          )
            throw new QueueFailure(
              'Refresh collections and choose one to create it inside.',
            );
          let album;
          try {
            album = await createAlbum(
              current.binding,
              await credentialFor(current.binding),
              name,
              parentId,
            );
            await refresh();
          } catch (error) {
            if (
              error instanceof CaptureFailure &&
              ['authorization', 'identity', 'unsupported'].includes(error.code)
            ) {
              stopDelivery();
              stopScreenshot();
              clearPreview();
              await pauseConnection(current.binding);
            }
            throw error;
          }
          const latest = await connectionStatus();
          if (
            !latest ||
            latest.status !== 'connected' ||
            !sameBinding(latest.binding, current.binding) ||
            !latest.catalog?.albums.some(
              (value) =>
                value.id === album.id && value.parentId === (parentId ?? null),
            )
          )
            throw new CaptureFailure('album');
          return { ok: true, connection: latest, albumId: album.id };
        }
        case 'release-screenshot': {
          if (
            !capturePage ||
            !('id' in message) ||
            typeof message.id !== 'string'
          )
            throw new Error();
          const current = await connectionStatus();
          if (
            current?.status !== 'connected' ||
            !releaseScreenshot(message.id, current.binding)
          )
            throw new CaptureFailure('credential');
          return { ok: true, connection: current };
        }
        case 'release-candidates': {
          if (
            !capturePage ||
            !('id' in message) ||
            typeof message.id !== 'string' ||
            !('candidateIds' in message) ||
            !Array.isArray(message.candidateIds) ||
            message.candidateIds.length > 100 ||
            !message.candidateIds.every(
              (id) => typeof id === 'string' && /^candidate-\d+$/.test(id),
            )
          )
            throw new Error();
          const current = await connectionStatus();
          if (!current || current.status !== 'connected')
            throw new CaptureFailure('credential');
          const preview = releaseCandidates(
            message.id,
            current.binding,
            message.candidateIds,
          );
          if (!preview)
            throw new QueueFailure(
              'This list of images has expired. Find its images again.',
            );
          return { ok: true, connection: current, preview };
        }
        case 'disconnect': {
          stopDelivery();
          stopScreenshot();
          clearPreview();
          // FL-655: "Sign out of this browser only" leaves the access in Frameleaf on purpose
          const localOnly =
            'localOnly' in message && message.localOnly === true;
          if (!(await signOutCurrent(localOnly)))
            throw new CaptureFailure('signOut');
          generation++;
          await setSignInNotice(null);
          break;
        }
        case 'sign-in-state':
          return {
            ok: true,
            connection: await connectionStatus(),
            recent: await recentServers(),
            notice: await signInNotice(),
          };
        case 'dismiss-notice':
          await setSignInNotice(null);
          break;
        case 'ask-first':
          if (!('on' in message) || typeof message.on !== 'boolean')
            throw new Error();
          await setAskFirst(message.on);
          await applyToolbar();
          break;
        case 'queue': {
          const queue = await queueProgress();
          const current = await connectionStatus();
          return {
            ok: true,
            connection: current ? { ...current, catalog: null } : null,
            queue,
          };
        }
        case 'wake-queue':
          wake();
          break;
        case 'retry-capture':
        case 'cancel-capture': {
          if (
            !('id' in message) ||
            typeof message.id !== 'string' ||
            !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(
              message.id,
            )
          )
            throw new QueueFailure('Choose an item from your saving list.');
          const current = await connectionStatus();
          if (!current || current.status !== 'connected')
            throw new CaptureFailure('credential');
          if (!(await hasServerAccess(current.binding.origin)))
            throw new CaptureFailure('permission');
          const task = (await listCaptures(current.binding)).find(
            (task) => task.id === message.id,
          );
          if (!task) {
            // FL-1427: Library work is cancelled and retried on the Library, not here
            const receipt = (
              await listMediaReceipts(current.binding).catch(() => [])
            ).find((receipt) => receipt.id === message.id);
            if (!receipt)
              throw new QueueFailure(
                'This item isn’t in this account’s saving list.',
              );
            await (message.type === 'retry-capture'
              ? requestMediaRetry(message.id, current.binding)
              : requestMediaCancel(message.id, current.binding));
            wake();
            break;
          }
          if (message.type === 'retry-capture') {
            if ((task.retryAt ?? 0) > Date.now())
              throw new QueueFailure(
                'A retry is already scheduled. Wait until then.',
              );
            await retryCapture(message.id, current.binding);
            wake();
          } else if (task.attempts === 0 && !task.claim)
            await cancelQueuedCapture(message.id, current.binding);
          else {
            await requestCaptureCancellation(message.id, current.binding);
            wake();
          }
          break;
        }
        case 'status':
          break;
        default:
          throw new Error();
      }
      return { ok: true, connection: await connectionStatus() };
    } catch (error) {
      const reason =
        error instanceof CaptureFailure ||
        error instanceof DiscoveryFailure ||
        error instanceof QueueFailure
          ? error.message
          : 'Could not read the connection. Reopen the extension and try again.';
      try {
        return {
          ok: false,
          error: reason,
          connection: await connectionStatus(),
        };
      } catch {
        return { ok: false, error: reason };
      }
    }
  }).finally(updateBadge);
}
/**
 * FL-655: sign out of the current server. An access added by signing in removes itself on the
 * server, so it leaves API keys too; a key pasted by hand is only forgotten here. Waiting items
 * are kept either way, for when you sign in to that server again.
 */
async function signOutCurrent(localOnly = false): Promise<boolean> {
  const current = await connectionStatus().catch(() => null);
  if (current) {
    const access = await accessFor(current.binding).catch(() => null);
    // A paused access can't save any more: sign out here, and remove it on the server now or later.
    if (
      access?.method === 'sign-in' &&
      !localOnly &&
      current.status !== 'connected'
    ) {
      await revoke(current.binding.origin, access.token);
      await disconnect();
      return true;
    }
    if (access?.method === 'sign-in' && !localOnly) {
      // nothing more is sent with the key while it is being removed
      stopDelivery();
      const removed =
        (await hasServerAccess(current.binding.origin)) &&
        (await removeAccess(
          current.binding.origin,
          access.token,
          globalThis.fetch.bind(globalThis),
        ).catch(() => false));
      if (!removed) {
        // still signed in: keep the key, and carry on saving with it
        wake();
        return false;
      }
    }
  }
  await disconnect();
  return true;
}
/**
 * FL-655: counts every change you make to the connection (connect, sign out, a sign-in saved), so a
 * sign-in window that comes back after a newer change is not saved over it.
 */
let generation = 0;
class Superseded extends Error {}
/** Remove an access on the server; if it can't be reached now, keep trying later. */
async function revoke(origin: string, token: string) {
  const removed =
    (await hasServerAccess(origin).catch(() => false)) &&
    (await removeAccess(origin, token, globalThis.fetch.bind(globalThis)).catch(
      () => false,
    ));
  if (!removed) await addPendingRemoval(origin, token);
}
/** A signed-in access about to be replaced by another connection. */
async function revokeSignedIn() {
  const current = await connectionStatus().catch(() => null);
  if (!current) return;
  const access = await accessFor(current.binding).catch(() => null);
  if (access?.method === 'sign-in')
    await revoke(current.binding.origin, access.token);
}
let retrying: Promise<void> | undefined;
/** Retries the removals still owed; each leaves the list once the server removed it or says it's gone. */
export function retryRemovals(): Promise<void> {
  return (retrying ??= (async () => {
    try {
      const removed = new Set<string>();
      for (const item of await pendingRemovals()) {
        const done =
          (await hasServerAccess(item.origin).catch(() => false)) &&
          (await removeAccess(
            item.origin,
            item.token,
            globalThis.fetch.bind(globalThis),
          ).catch(() => false));
        if (done) removed.add(item.token);
      }
      // removals added meanwhile are kept
      await setPendingRemovals(
        (await pendingRemovals()).filter((item) => !removed.has(item.token)),
      );
    } finally {
      retrying = undefined;
    }
  })());
}
let signingIn = false;
/** FL-1427: asking for media downloads, said in the popup's own words (it stays signed in throughout). */
const UPGRADE_WORDS: Partial<Record<SignInProblem, string>> = {
  cancelled:
    'Nothing changed. Media downloads stay off until you allow them on your Library.',
  unreachable:
    'Your Library didn’t answer. Check that it’s turned on and that this browser trusts its certificate.',
  expired: 'That took too long. Press Allow again to start over.',
  busy: 'A sign-in window is already open. Finish there, or close it and try again.',
  'old-server':
    'Your Library needs an update before it can download media. Saving images, links and screenshots still works.',
};
/**
 * FL-655: sign in with your Frameleaf account. The popup closes while the browser's sign-in window
 * is open, so this runs here and leaves a notice ("You're signed in", or what went wrong) for the
 * next time the popup opens.
 */
async function signIn(message: object): Promise<ExtensionReply> {
  if (
    !('address' in message) ||
    typeof message.address !== 'string' ||
    message.address.length > 8192
  )
    return { ok: false, error: new CaptureFailure('address').message };
  const allowLocalhost =
    'allowLocalhost' in message && message.allowLocalhost === true;
  const switching = 'switching' in message && message.switching === true;
  /**
   * FL-1427: allow media downloads for the server and account already signed in to. It goes through
   * the same sign-in window and Allow page, and is kept only if it comes back as that same server
   * and account.
   */
  const upgrade = 'grant' in message && message.grant === 'media';
  let origin: string;
  try {
    origin = normalizeServerAddress(message.address, allowLocalhost);
  } catch {
    return {
      ok: false,
      error: new CaptureFailure('address').message,
      problem: 'address',
    };
  }
  if (signingIn)
    return {
      ok: false,
      error: 'A sign-in window is already open.',
      problem: 'busy',
    };
  signingIn = true;
  const transport = globalThis.fetch.bind(globalThis);
  /** An access the server made that this browser has not kept yet, removed again if it isn't. */
  let exchanged: ExchangedAccess | undefined;

  let saved = false;
  try {
    if (!(await hasServerAccess(origin))) throw new SignInFailure('permission');
    const current = upgrade ? await connectionStatus() : null;
    if (
      upgrade &&
      (current?.status !== 'connected' || current.binding.origin !== origin)
    )
      throw new SignInFailure('failed');
    const { grants } = await checkServer(origin, transport);
    // A Library from before media downloads is never asked for them: its Allow page would refuse.
    if (upgrade && !grants.includes('media'))
      throw new SignInFailure('old-server');
    await setSignInNotice(null);
    if (switching && !upgrade)
      await serialize(async () => {
        stopDelivery();
        stopScreenshot();
        clearPreview();
        if (!(await signOutCurrent())) throw new SignInFailure('sign-out');
        generation++;
      });
    // a sign-out or another connection while the window is open wins over this sign-in
    const before = generation;
    const verifier = randomText(48);
    const state = randomText(24);
    const redirectUri = signInRedirectUri();
    const started = Date.now();
    let returned: string | undefined;
    try {
      returned = await launchSignInWindow(
        allowPageUrl(origin, {
          redirectUri,
          codeChallenge: await codeChallenge(verifier),
          state,
          client: browserClient(),
          installationId: await installationId(),
          ...(upgrade && { grant: 'media' as const }),
        }),
      );
    } catch (error) {
      // closing the window is cancelling; a window left open too long has expired; a window that
      // could not open at all offers the key instead
      throw new SignInFailure(
        Date.now() - started > SIGN_IN_WINDOW_MS
          ? 'expired'
          : windowClosed(error)
            ? 'cancelled'
            : 'window',
      );
    }
    if (Date.now() - started > SIGN_IN_WINDOW_MS)
      throw new SignInFailure('expired');
    const code = readReturn(returned, redirectUri, state);
    // The exchange replaces this browser's access on the server, so nothing is sent with the old
    // one from here on; saving starts again with whichever access is kept.
    if (upgrade) stopDelivery();
    const access = await exchangeCode(
      origin,
      { code, codeVerifier: verifier, redirectUri },
      transport,
    );
    exchanged = access;
    await serialize(async () => {
      stopDelivery();
      stopScreenshot();
      clearPreview();
      if (!(await hasServerAccess(origin)))
        throw new SignInFailure('permission');
      const binding = await connectServer(origin, access.secret, {
        allowLocalhost,
      });
      if (
        binding.serverId !== access.serverId ||
        binding.userId !== access.userId
      )
        throw new SignInFailure('failed');
      // More access is only ever added to the server and account it was asked for.
      if (
        current &&
        (binding.serverId !== current.binding.serverId ||
          binding.userId !== current.binding.userId)
      )
        throw new SignInFailure('failed');
      if (generation !== before) throw new Superseded();
      // the access this replaces, on whichever server, is removed there
      await revokeSignedIn();
      generation++;
      await saveConnection(binding, access.secret, {
        method: 'sign-in',
        apiKeyId: access.apiKeyId,
        // what the server says it allowed, never what was asked for
        grant: access.grant,
      });
      saved = true;
      await rememberServer(origin, binding.userName);
      await setSignInNotice(upgrade ? null : { kind: 'welcome' });
      await refresh().catch(() => {});
      wake();
    });
    void retryRemovals();
    return { ok: true, connection: await connectionStatus() };
  } catch (error) {
    // FL-1427: asking for more access already replaced this browser's old one on the server. If the
    // new one is for the same server and account, it is the only access that still works, so it is
    // kept even though the last check didn't finish or something else changed meanwhile; each later
    // request confirms who answers anyway. Removing it would leave a stored access the server no
    // longer accepts. It is only ever kept over a connection to that same server and account.
    if (upgrade && exchanged && !saved) {
      const access = exchanged;
      const kept = await serialize(async () => {
        const latest = await connectionStatus();
        if (
          !latest ||
          latest.binding.origin !== origin ||
          latest.binding.serverId !== access.serverId ||
          latest.binding.userId !== access.userId
        )
          return false;
        generation++;
        // a new access, so a new credential id: anything checking the old one stops
        await saveConnection(
          { ...latest.binding, credentialId: crypto.randomUUID() },
          access.secret,
          { method: 'sign-in', apiKeyId: access.apiKeyId, grant: access.grant },
        );
        return true;
      }).catch(() => false);
      if (kept) {
        saved = true;
        wake();
        return { ok: true, connection: await connectionStatus() };
      }
    }
    // an access the server made but this browser didn't keep is removed again, now or later
    const stray = !!exchanged && !saved;
    if (exchanged && !saved)
      await revoke(origin, exchanged.secret).catch(() => {});
    if (error instanceof Superseded)
      return {
        ok: false,
        error:
          'You signed out or connected again while signing in, so this sign-in wasn’t kept.',
        connection: await connectionStatus().catch(() => null),
      };
    const problem: SignInProblem =
      error instanceof SignInFailure ? error.problem : 'failed';
    // You stay signed in while asking for more, so this is said in the Media tab, not as a sign-in problem.
    if (upgrade) {
      wake();
      // An access was made and could not be kept: that is a sign-in that failed, and is said so.
      if (stray)
        return {
          ok: false,
          error: problem,
          problem,
          connection: await connectionStatus().catch(() => null),
        };
      return {
        ok: false,
        error:
          UPGRADE_WORDS[problem] ??
          'Media downloads weren’t allowed. Nothing changed; you can try again.',
        connection: await connectionStatus().catch(() => null),
      };
    }
    await setSignInNotice({ kind: 'problem', problem, origin }).catch(() => {});
    return {
      ok: false,
      error: problem,
      problem,
      connection: await connectionStatus().catch(() => null),
    };
  } finally {
    signingIn = false;
  }
}
function connectedForScreenshot() {
  return serialize(async () => {
    const value = await connectionStatus();
    if (value?.status !== 'connected') throw new CaptureFailure('credential');
    if (!(await hasServerAccess(value.binding.origin)))
      throw new CaptureFailure('permission');
    return value;
  });
}
function showScreenshot(
  controller: AbortController,
  binding: ServerBinding,
  result: { discovery: PageDiscovery; screenshot: ScreenshotPreview } | null,
): Promise<ExtensionReply> {
  return serialize(async () => {
    if (controller.signal.aborted) throw new ScreenshotFailure();
    const latest = await connectionStatus();
    if (
      latest?.status !== 'connected' ||
      !sameBinding(latest.binding, binding) ||
      !(await hasServerAccess(binding.origin))
    )
      throw new CaptureFailure('credential');
    if (result) {
      const preview = createPreview(
        binding,
        result.discovery,
        Date.now(),
        result.screenshot,
      );
      await openCapturePreview(preview.id);
    }
    return { ok: true, connection: latest };
  });
}
async function startScreenshot(
  mode: 'visible' | 'area',
): Promise<ExtensionReply> {
  if (screenshotController)
    return {
      ok: false,
      error: 'Finish or cancel the current screenshot first.',
    };
  const controller = new AbortController();
  screenshotController = controller;
  try {
    const current = await connectedForScreenshot();
    const result = await takeScreenshot(mode, controller.signal);
    return await showScreenshot(controller, current.binding, result);
  } catch (error) {
    if (mode === 'area' && !controller.signal.aborted)
      await chrome.tabs
        .create({ url: chrome.runtime.getURL('capture.html?error=screenshot') })
        .catch(() => {});
    return {
      ok: false,
      error:
        error instanceof CaptureFailure
          ? error.message
          : new ScreenshotFailure().message,
    };
  } finally {
    if (screenshotController === controller) screenshotController = undefined;
  }
}
/**
 * Replies as soon as the capture can start, so the popup can close itself and stay out of
 * the picture. Progress and Cancel are shown on the page; the preview opens in a tab.
 */
async function startWholeScreenshot(): Promise<ExtensionReply> {
  if (screenshotController)
    return {
      ok: false,
      error: 'Finish or cancel the current screenshot first.',
    };
  const controller = new AbortController();
  screenshotController = controller;
  let current: Awaited<ReturnType<typeof connectedForScreenshot>>;
  try {
    current = await connectedForScreenshot();
  } catch (error) {
    if (screenshotController === controller) screenshotController = undefined;
    return {
      ok: false,
      error:
        error instanceof CaptureFailure
          ? error.message
          : new ScreenshotFailure().message,
    };
  }
  void runWholeScreenshot(controller, current.binding);
  return { ok: true, connection: current };
}
async function runWholeScreenshot(
  controller: AbortController,
  binding: ServerBinding,
) {
  // A failure in the fallback the person chose is an ordinary screenshot failure, not a whole-page one.
  let failure: 'whole' | 'screenshot' = 'whole';
  try {
    // Give the popup a moment to close before the page starts to scroll.
    await new Promise((done) => setTimeout(done, 300));
    const outcome = await takeWholePage(controller.signal);
    if (outcome.kind === 'cancelled') return;
    if (outcome.kind === 'fallback') failure = 'screenshot';
    const result =
      outcome.kind === 'fallback'
        ? await takeScreenshot(outcome.mode, controller.signal)
        : outcome;
    await showScreenshot(controller, binding, result);
  } catch {
    if (!controller.signal.aborted)
      await chrome.tabs
        .create({ url: chrome.runtime.getURL(`capture.html?error=${failure}`) })
        .catch(() => {});
  } finally {
    if (screenshotController === controller) screenshotController = undefined;
  }
}
async function handleMenu(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
) {
  return serialize(async () => {
    try {
      const current = await connectionStatus();
      if (!current || current.status !== 'connected') {
        await openOptions();
        return;
      }
      if (!(await hasServerAccess(current.binding.origin))) {
        stopDelivery();
        stopScreenshot();
        clearPreview();
        await pauseConnection(current.binding);
        await openOptions();
        return;
      }
      const discovery = await discoverMenuPage(info, tab);
      const latest = await connectionStatus();
      if (
        !latest ||
        latest.status !== 'connected' ||
        !sameBinding(latest.binding, current.binding)
      )
        throw new CaptureFailure('credential');
      const preview = createPreview(current.binding, discovery);
      await openCapturePreview(preview.id);
    } catch {
      await chrome.tabs.create({
        url: chrome.runtime.getURL('capture.html?error=page'),
      });
    }
  });
}
/**
 * FL-1729: the keyboard shortcuts. Opening the toolbar is Chrome's own (_execute_action); these
 * take the same screenshot and page-link paths as the toolbar's buttons.
 */
export async function handleCommand(command: string) {
  if (command !== 'screenshot' && command !== 'save-page-link') return;
  const current = await connectionStatus().catch(() => null);
  if (current?.status !== 'connected') {
    await openOptions();
    return;
  }
  if (command === 'screenshot') {
    const reply = await startScreenshot('visible');
    if (!reply.ok && !screenshotController)
      await chrome.tabs.create({
        url: chrome.runtime.getURL('capture.html?error=screenshot'),
      });
    return;
  }
  await serialize(() => previewActivePage('bookmark')).catch(() =>
    chrome.tabs.create({
      url: chrome.runtime.getURL('capture.html?error=page'),
    }),
  );
}
/**
 * FL-1729: the toolbar badge follows the queue of this server and account. Refreshes run one
 * after another, so an older one can't overwrite a newer count or a signed-out clear.
 */
let badgeRefresh: Promise<void> = Promise.resolve();
function updateBadge() {
  badgeRefresh = badgeRefresh
    .then(async () => showBadge((await connectionStatus())?.binding ?? null))
    .catch(() => {});
}
onDeliverySettled(updateBadge);

/**
 * The toolbar button. With "Ask before downloading" on, or while the window is open, a click is the
 * browser's own: it opens or closes the window. Otherwise clicks come here (see toolbar.ts).
 */
let windowsOpen = 0;
async function applyToolbar() {
  const ask = await askFirst().catch(() => true);
  await chrome.action.setPopup?.({
    popup: ask || windowsOpen > 0 ? 'popup.html' : '',
  });
}
/** Opens the window on the tab that was clicked. */
async function openWindow(tab: chrome.tabs.Tab) {
  await chrome.action.setPopup({ popup: 'popup.html' });
  try {
    const [active] = await chrome.tabs.query({
      active: true,
      windowId: tab.windowId,
    });
    // the window is about the tab in front: it is never opened over another page
    if (active?.id !== tab.id) throw new Error();
    await chrome.action.openPopup({ windowId: tab.windowId });
  } catch {
    // It could not be shown (you moved on). The button now opens the window, and says it needs you.
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setTitle({
      title: 'Save to Frameleaf · click to finish saving',
    });
  }
}
const AUTO_WAIT_MS = 2 * 60 * 1000;
/** One click: what the page is gets saved, or the window opens to ask. */
async function autoSave(tab: chrome.tabs.Tab, stopped: () => boolean) {
  let asked = false;
  const ask = async () => {
    if (stopped()) return;
    asked = true;
    await openWindow(tab);
  };
  const choice = pageChoice(tab.url);
  // Any other site always asks which files, and where they go.
  if (choice.kind === 'other') return ask();
  const state = await runMedia({ type: 'media-state' });
  if (
    !state.ok ||
    !state.media?.capability?.available ||
    state.media.granted === false ||
    state.media.page?.url !== mediaUrl(tab.url)?.href
  )
    return ask();
  try {
    await chrome.action.setBadgeText({ text: '…' });
    let reply = await runMedia({
      type: 'media-inspect',
      mode: choice.kind === 'follow' ? 'subscribe' : 'page',
    });
    const until = Date.now() + AUTO_WAIT_MS;
    while (
      reply.ok &&
      reply.media?.operation?.state === 'inspecting' &&
      !stopped() &&
      Date.now() < until
    ) {
      const { id } = reply.media.operation;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      reply = await runMedia({ type: 'media-poll', id });
    }
    // A second click opened the window, which carries on with this same check.
    if (stopped()) return;
    const request =
      reply.ok && reply.media?.operation
        ? autoRequest(tab.url, tab.title, reply.media.operation)
        : null;
    // Anything unsure asks: a site that wants your sign-in shows its Connect row there.
    if (!request || stopped() || !(await runMedia(request)).ok) await ask();
  } finally {
    // the window's own closing puts the badge back; otherwise the "…" goes now
    if (!asked) updateBadge();
  }
}
const toolbarClicks = new ToolbarClicks<chrome.tabs.Tab>(
  autoSave,
  (tab) => void openWindow(tab),
);
chrome.action.onClicked?.addListener((tab) => toolbarClicks.click(tab));
chrome.runtime.onConnect?.addListener((port) => {
  if (
    port.name !== 'popup' ||
    !port.sender ||
    !trustedSender(port.sender, ['/popup.html'])
  )
    return;
  windowsOpen++;
  void applyToolbar();
  port.onDisconnect.addListener(() => {
    windowsOpen--;
    void applyToolbar();
    updateBadge();
  });
});
chrome.commands.onCommand.addListener((command) => {
  void handleCommand(command).catch(() => {});
});
registerCaptureMenus(handleMenu);
registerMediaWatch();
registerDeliveryAlarm(() => {
  wake();
  void retryRemovals().catch(() => {});
});
// FL-655: removals still owed are retried when the browser starts, on the alarm and after connecting
registerStartup(() => void retryRemovals().catch(() => {}));
registerBackground(
  handleMessage,
  async () => {
    await initializeStorage();
    await ensureDeliveryAlarm();
    await applyToolbar();
    wake();
    await initializeCaptureMenus();
  },
  () => {
    stopDelivery();
    stopScreenshot();
    return serialize(async () => {
      const current = await connectionStatus();
      if (current && !(await hasServerAccess(current.binding.origin))) {
        clearPreview();
        await pauseConnection(current.binding);
      } else wake();
    });
  },
);
