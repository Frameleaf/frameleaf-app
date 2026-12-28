import type { CaptureState } from './queue';
import type { MediaProblem } from './media-api';
import type { MediaReplyData, MediaRequest } from './media-background';
import type { CapturePreview } from './preview';
import type {
  ConnectionStatus,
  RecentServer,
  SignInNotice,
  SignInProblem,
} from './settings';
import {
  CaptureFailure,
  normalizeServerAddress,
  serverPermissionPattern,
} from './api';

export type ExtensionRequest =
  | {
      type:
        | 'status'
        | 'refresh'
        | 'disconnect'
        | 'discover'
        | 'bookmark'
        | 'queue'
        | 'wake-queue';
    }
  | {
      type:
        'preview' | 'retry-capture' | 'cancel-capture' | 'release-screenshot';
      id: string;
    }
  | { type: 'screenshot'; mode: 'visible' | 'area' | 'whole' }
  | { type: 'create-album'; previewId: string; name: string; parentId?: string }
  | { type: 'release-candidates'; id: string; candidateIds: string[] }
  | {
      type: 'connect';
      address: string;
      token: string;
      allowLocalhost?: boolean;
    }
  // FL-655: sign in with your Frameleaf account; `switching` signs out of the current server first
  | {
      type: 'sign-in';
      address: string;
      allowLocalhost?: boolean;
      switching?: boolean;
      /** FL-1427: also ask for media downloads, for the server and account already signed in to. */
      grant?: 'media';
    }
  // FL-1427: media downloads, connected sites and creator subscriptions
  | MediaRequest
  | { type: 'sign-in-state' | 'dismiss-notice' }
  // FL-655: sign out of this browser only, leaving the access listed in Frameleaf
  | { type: 'disconnect'; localOnly: true }
  /** FL-2476: move the current connection from its plain home address to its secure one. */
  | { type: 'use-secure-address'; address: string }
  /** The "Ask before downloading" setting. */
  | { type: 'ask-first'; on: boolean };
export interface QueueItem {
  id: string;
  label: string;
  state: CaptureState;
  offset: number;
  total?: number;
  retryAt?: number;
  error?: string;
  /** `media` and `subscription` are work your Library does; the others are sent from here. */
  kind: 'image' | 'link' | 'media' | 'subscription';
  albumId: string;
  updatedAt: number;
  /** How your Library says its work stands, shown instead of the saving words. */
  detail?: string;
  /** The saved item (or the collection media was saved to), once the server has confirmed it. */
  itemId?: string;
  itemKind?: 'asset' | 'bookmark' | 'collection';
  cancelling: boolean;
  canRetry: boolean;
  canCancel: boolean;
}
export interface QueueProgress {
  items: QueueItem[];
  unfinished: number;
  hasMore: boolean;
  error?: string;
}
export type ExtensionReply =
  | {
      ok: true;
      connection: ConnectionStatus | null;
      preview?: CapturePreview;
      queue?: QueueProgress;
      albumId?: string;
      recent?: RecentServer[];
      notice?: SignInNotice | null;
      media?: MediaReplyData;
    }
  | {
      ok: false;
      error: string;
      connection?: ConnectionStatus | null;
      problem?: SignInProblem;
      mediaProblem?: MediaProblem;
    };
export const trustedStorage = () => chrome.storage.local;
export function trustedSender(
  sender: chrome.runtime.MessageSender,
  pages = ['/options.html', '/popup.html'],
): boolean {
  try {
    const url = new URL(sender.url ?? '');
    return (
      sender.id === chrome.runtime.id &&
      url.protocol === 'chrome-extension:' &&
      url.hostname === chrome.runtime.id &&
      pages.includes(url.pathname)
    );
  } catch {
    return false;
  }
}
export const hasServerAccess = (origin: string) =>
  chrome.permissions.contains({ origins: [serverPermissionPattern(origin)] });
export async function requestServerAccess(
  raw: string,
  allowLocalhost: boolean,
) {
  const origin = normalizeServerAddress(raw, allowLocalhost);
  if (
    !(await chrome.permissions.request({
      origins: [serverPermissionPattern(origin)],
    }))
  )
    throw new CaptureFailure('permission');
  return origin;
}
export const sendRequest = (
  request: ExtensionRequest,
): Promise<ExtensionReply> => chrome.runtime.sendMessage(request);
export const openOptions = () => chrome.runtime.openOptionsPage();

/** FL-655: where the browser's sign-in window hands the result back: `https://<id>.chromiumapp.org/`. */
export const signInRedirectUri = () => chrome.identity.getRedirectURL();
/** FL-655: the browser's own sign-in window, showing the server's pages. */
export const launchSignInWindow = (url: string) =>
  chrome.identity.launchWebAuthFlow({ url, interactive: true });
/** FL-655: which browser this is, for the access name ("Save to Frameleaf · Edge"). */
export const browserClient = (): 'chrome' | 'edge' =>
  /\bEdg\//.test(navigator.userAgent) ? 'edge' : 'chrome';
export function registerBackground(
  handler: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
  ) => Promise<ExtensionReply>,
  initialize: () => Promise<void>,
  permissionsChanged: () => Promise<void>,
) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    void handler(message, sender).then(reply);
    return true;
  });
  const start = () => {
    void initialize().catch(() => {});
  };
  chrome.runtime.onInstalled.addListener(start);
  chrome.runtime.onStartup.addListener(start);
  chrome.permissions.onRemoved.addListener(() => {
    void permissionsChanged().catch(() => {});
  });
  start();
}
/** Runs when the browser starts with the extension already installed. */
export function registerStartup(started: () => void) {
  chrome.runtime.onStartup.addListener(started);
}
export function watchConnection(changed: () => void) {
  const listener = (
    _changes: Record<string, chrome.storage.StorageChange>,
    area: string,
  ) => {
    if (area === 'local') changed();
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

export const openCapturePreview = (id: string) =>
  chrome.tabs.create({
    url: chrome.runtime.getURL(`capture.html?id=${encodeURIComponent(id)}`),
  });

function mediaPermissionPattern(origin: string) {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error('Choose a valid image origin.');
  return `${url.protocol}//${url.hostname}/*`;
}
export const hasMediaAccess = (origin: string) =>
  chrome.permissions.contains({ origins: [mediaPermissionPattern(origin)] });

export function watchMediaAccess(removed: () => void) {
  chrome.permissions.onRemoved.addListener(removed);
  return () => chrome.permissions.onRemoved.removeListener(removed);
}

const deliveryAlarm = 'frameleaf-capture-queue';
export const ensureDeliveryAlarm = () =>
  chrome.alarms.create(deliveryAlarm, { periodInMinutes: 1 });
export function registerDeliveryAlarm(wake: () => void) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === deliveryAlarm) wake();
  });
}

export const requestMediaOrigins = (origins: string[]) =>
  chrome.permissions.request({
    origins: [...new Set(origins.map(mediaPermissionPattern))],
  });

/**
 * FL-1427: each of these is asked for by a press in the popup, for one site, and only when the
 * feature that needs it is used. None is requested at install.
 */
const hostPattern = (origin: string) => {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
};
/** Read one site's sign-in, to share it with your Library when you press Connect. */
export const requestSiteAccess = (origins: string[]) =>
  chrome.permissions.request({
    permissions: ['cookies'],
    origins: origins.map(hostPattern),
  });
/** List the media one page requests while you watch it. */
export const requestMediaWatch = (origin: string) =>
  chrome.permissions.request({
    permissions: ['webRequest'],
    origins: [hostPattern(origin)],
  });
/** Also list media that page loads from these other sites. */
export const requestMediaHosts = (origins: string[]) =>
  chrome.permissions.request({ origins: origins.map(hostPattern) });
/** Opens your Library's own address in a tab, so the browser can show (and you can accept) its certificate. */
export const openLibrary = (origin: string) =>
  chrome.tabs.create({ url: `${normalizeServerAddress(origin, true)}/` });
/**
 * FL-1449: the address of the tab the popup was opened on, so the Page tab can say what it would do
 * with it (follow this channel, download this video). The browser's own record of the tab: the page
 * is not read, and the address goes nowhere.
 */
export async function activeTabAddress(): Promise<string | null> {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return tab?.url ?? null;
}

/**
 * Tells the background the toolbar window is open, for as long as it is. While it is, a click on
 * the toolbar button closes the window (the browser's own behaviour) and saves nothing.
 */
export function holdToolbarWindow() {
  let closed = false;
  let port: chrome.runtime.Port | undefined;
  const connect = () => {
    port = chrome.runtime.connect({ name: 'popup' });
    // the browser put the background to sleep: tell the next one
    port.onDisconnect.addListener(() => {
      if (!closed) connect();
    });
  };
  connect();
  return () => {
    closed = true;
    port?.disconnect();
  };
}
