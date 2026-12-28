import type { CaptureCatalogDto } from '@frameleaf/sdk';
import {
  CaptureFailure,
  sameBinding,
  normalizeServerAddress,
  type ServerBinding,
} from './api';
import { trustedStorage } from './platform';
import { isSecureAddressOf } from './secure-address';

/**
 * FL-655: how this browser got its access. `sign-in`: Save to Frameleaf signed in with your
 * Frameleaf account and the server listed it in API keys (`apiKeyId`). `key`: a key pasted by hand
 * (the fallback). A connection saved before sign-in existed has no method and is a key connection,
 * so it keeps working without signing in again.
 */
export type ConnectionMethod = 'sign-in' | 'key';
/**
 * FL-1427: what a signed-in access was allowed. `capture` saves into Boards; `media` also asks
 * your Library to download media, connect sites and follow creators. An access from before this
 * existed has none recorded and is `capture`.
 */
export type AccessGrant = 'capture' | 'media';
type Connection = {
  version: 1;
  binding: ServerBinding;
  token?: string;
  status: 'connected' | 'needs-attention';
  catalog: CaptureCatalogDto | null;
  method?: ConnectionMethod;
  apiKeyId?: string;
  grant?: AccessGrant;
  /**
   * FL-655: a paused sign-in access keeps its key only so Sign out can still remove it on the
   * server; it is never used to save (credentialFor needs a connected status).
   */
  pausedToken?: string;
};
export type ConnectionStatus = Omit<
  Connection,
  'version' | 'token' | 'apiKeyId' | 'pausedToken'
>;
const key = 'frameleafConnectionV1';
let secured: Promise<void> | undefined;
export function initializeStorage() {
  return (secured ??= trustedStorage().setAccessLevel({
    accessLevel: 'TRUSTED_CONTEXTS',
  }));
}
async function read(): Promise<Connection | null> {
  await initializeStorage();
  const value = (await trustedStorage().get(key))[key] as
    Partial<Connection> | undefined;
  if (value === undefined) return null;
  const binding = value?.binding;
  const catalog = value?.catalog;
  if (
    value?.version !== 1 ||
    !binding ||
    !(['serverId', 'userId', 'origin', 'credentialId'] as const).every(
      (field) =>
        typeof binding[field] === 'string' && binding[field].length > 0,
    ) ||
    !['connected', 'needs-attention'].includes(value.status ?? '') ||
    (value.status === 'connected' &&
      (typeof value.token !== 'string' || !value.token)) ||
    !(
      catalog === null ||
      (catalog && Array.isArray(catalog.albums) && Array.isArray(catalog.tags))
    ) ||
    !(
      value.method === undefined || ['sign-in', 'key'].includes(value.method)
    ) ||
    !(value.apiKeyId === undefined || typeof value.apiKeyId === 'string') ||
    !(
      value.grant === undefined || ['capture', 'media'].includes(value.grant)
    ) ||
    !(value.pausedToken === undefined || typeof value.pausedToken === 'string')
  )
    throw new CaptureFailure('credential');
  try {
    if (normalizeServerAddress(binding.origin, true) !== binding.origin)
      throw new Error();
  } catch {
    throw new CaptureFailure('credential');
  }
  return value as Connection;
}
export async function connectionStatus(): Promise<ConnectionStatus | null> {
  const value = await read();
  return value
    ? {
        binding: value.binding,
        status: value.status,
        catalog: value.catalog,
        method: value.method ?? 'key',
        ...(value.grant && { grant: value.grant }),
      }
    : null;
}
// Only the background's serialized trusted-message handler writes settings.
export async function saveConnection(
  binding: ServerBinding,
  token: string,
  access: {
    method: ConnectionMethod;
    apiKeyId?: string;
    grant?: AccessGrant;
  } = { method: 'key' },
) {
  await initializeStorage();
  await trustedStorage().set({
    [key]: {
      version: 1,
      binding,
      token,
      status: 'connected',
      catalog: null,
      method: access.method,
      ...(access.apiKeyId && { apiKeyId: access.apiKeyId }),
      ...(access.grant && { grant: access.grant }),
    } satisfies Connection,
  });
}
/**
 * FL-2476: the same server and account at its secure address: the access, what it may do and the
 * collections stay as they are. False when the connection changed meanwhile.
 */
export async function moveConnection(from: ServerBinding, to: ServerBinding) {
  const value = await read();
  if (
    value?.status !== 'connected' ||
    !sameBinding(value.binding, from) ||
    from.serverId !== to.serverId ||
    from.userId !== to.userId
  )
    return false;
  const last = await lastCollection(from.origin);
  await trustedStorage().set({ [key]: { ...value, binding: to } });
  if (last) await rememberCollection(to.origin, last);
  return true;
}
/** FL-655: the key and its access id, for signing out on the server. */
export async function accessFor(binding: ServerBinding) {
  const value = await read();
  const token = value?.token ?? value?.pausedToken;
  if (!value || !token || !sameBinding(value.binding, binding)) return null;
  return {
    token,
    method: value.method ?? 'key',
    apiKeyId: value.apiKeyId,
  };
}
export async function credentialFor(binding: ServerBinding): Promise<string> {
  const value = await read();
  if (
    !value ||
    value.status !== 'connected' ||
    !value.token ||
    !sameBinding(value.binding, binding)
  )
    throw new CaptureFailure('credential');
  return value.token;
}
export async function saveCatalog(
  binding: ServerBinding,
  catalog: CaptureCatalogDto,
) {
  const value = await read();
  if (
    value &&
    value.status === 'connected' &&
    sameBinding(value.binding, binding)
  )
    await trustedStorage().set({ [key]: { ...value, catalog } });
}
export async function pauseConnection(binding: ServerBinding) {
  const value = await read();
  if (value && sameBinding(value.binding, binding))
    await trustedStorage().set({
      [key]: {
        version: 1,
        binding: value.binding,
        status: 'needs-attention',
        catalog: null,
        ...(value.method && { method: value.method }),
        ...(value.grant && { grant: value.grant }),
        ...(value.method === 'sign-in' &&
          (value.token ?? value.pausedToken) && {
            pausedToken: value.token ?? value.pausedToken,
          }),
      } satisfies Connection,
    });
}
export async function disconnect() {
  await initializeStorage();
  await trustedStorage().remove(key);
}

/** FL-655: a server this browser signed in to before. It holds no password or key. */
export type RecentServer = { origin: string; account?: string; usedAt: number };
const recentKey = 'frameleafRecentServersV1';
const MAX_RECENT = 5;
const validRecent = (value: unknown): value is RecentServer => {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<RecentServer>;
  try {
    return (
      typeof item.origin === 'string' &&
      normalizeServerAddress(item.origin, true) === item.origin &&
      Number.isSafeInteger(item.usedAt) &&
      (item.account === undefined ||
        (typeof item.account === 'string' && item.account.length <= 200))
    );
  } catch {
    return false;
  }
};
/**
 * Servers signed in to before, newest first. A connection saved before this list existed is
 * offered too, so nobody has to type their server again after the update.
 */
export async function recentServers(): Promise<RecentServer[]> {
  await initializeStorage();
  const stored = (await trustedStorage().get(recentKey))[recentKey];
  const list = Array.isArray(stored) ? stored.filter(validRecent) : [];
  if (list.length === 0) {
    const current = await read().catch(() => null);
    if (current)
      return [
        {
          origin: current.binding.origin,
          account: current.binding.userName,
          usedAt: 0,
        },
      ];
  }
  return list.toSorted((a, b) => b.usedAt - a.usedAt).slice(0, MAX_RECENT);
}
export async function rememberServer(origin: string, account?: string) {
  const others = (await recentServers()).filter(
    // a server's secure address takes the place of its plain one (FL-2476)
    (item) => item.origin !== origin && !isSecureAddressOf(origin, item.origin),
  );
  await trustedStorage().set({
    [recentKey]: [
      { origin, ...(account && { account }), usedAt: Date.now() },
      ...others,
    ].slice(0, MAX_RECENT),
  });
}

/** The collection last saved into on each server, chosen first next time. */
const lastCollectionKey = 'frameleafLastCollectionV1';
async function lastCollections(): Promise<Record<string, string>> {
  await initializeStorage();
  const stored = (await trustedStorage().get(lastCollectionKey))[
    lastCollectionKey
  ];
  return stored && typeof stored === 'object'
    ? (stored as Record<string, string>)
    : {};
}
export async function lastCollection(origin: string): Promise<string> {
  const id = (await lastCollections())[origin];
  return typeof id === 'string' ? id : '';
}
export async function rememberCollection(origin: string, albumId: string) {
  const all = await lastCollections();
  if (all[origin] === albumId) return;
  await trustedStorage().set({
    [lastCollectionKey]: { ...all, [origin]: albumId },
  });
}

/**
 * FL-655: what the popup says about the last sign-in when it opens again (Chrome closes the popup
 * while the sign-in window is open): "You're signed in" once, or the problem, with its server.
 */
export type SignInProblem =
  | 'address'
  | 'unreachable'
  | 'cancelled'
  | 'expired'
  | 'old-server'
  | 'permission'
  | 'busy'
  | 'window'
  | 'sign-out'
  | 'failed';
export type SignInNotice =
  | { kind: 'welcome' }
  | { kind: 'problem'; problem: SignInProblem; origin: string };
const noticeKey = 'frameleafSignInNoticeV1';
const PROBLEMS: SignInProblem[] = [
  'address',
  'unreachable',
  'cancelled',
  'expired',
  'old-server',
  'permission',
  'busy',
  'window',
  'sign-out',
  'failed',
];
export async function signInNotice(): Promise<SignInNotice | null> {
  await initializeStorage();
  const value = (await trustedStorage().get(noticeKey))[noticeKey] as
    | Partial<{ kind: string; problem: SignInProblem; origin: string }>
    | undefined;
  if (value?.kind === 'welcome') return { kind: 'welcome' };
  if (
    value?.kind === 'problem' &&
    PROBLEMS.includes(value.problem as SignInProblem) &&
    typeof value.origin === 'string'
  )
    return { kind: 'problem', problem: value.problem!, origin: value.origin };
  return null;
}
export async function setSignInNotice(notice: SignInNotice | null) {
  await initializeStorage();
  if (notice) await trustedStorage().set({ [noticeKey]: notice });
  else await trustedStorage().remove(noticeKey);
}

/**
 * FL-655: a random id this installation of the extension makes once. Signing in sends it, so the
 * server replaces only this installation's access, never another browser's.
 */
const installationKey = 'frameleafInstallationV1';
export async function installationId(): Promise<string> {
  await initializeStorage();
  const stored = (await trustedStorage().get(installationKey))[installationKey];
  if (typeof stored === 'string' && /^[\w-]{16,128}$/.test(stored))
    return stored;
  const values = crypto.getRandomValues(new Uint8Array(24));
  const id = Array.from(values, (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
  await trustedStorage().set({ [installationKey]: id });
  return id;
}

/**
 * FL-655: accesses this browser must still remove on the server (a sign-in it couldn't keep, or a
 * paused access signed out while the server couldn't be reached). Each is retried on startup, on
 * the delivery alarm and after the next sign-in, until the server removes it or says it is gone.
 * Bounded: at most 10, and none kept longer than 30 days.
 */
export type PendingRemoval = { origin: string; token: string; at: number };
const removalsKey = 'frameleafPendingRemovalsV1';
const MAX_REMOVALS = 10;
const REMOVAL_DAYS = 30;
export async function pendingRemovals(): Promise<PendingRemoval[]> {
  await initializeStorage();
  const stored = (await trustedStorage().get(removalsKey))[removalsKey];
  const oldest = Date.now() - REMOVAL_DAYS * 24 * 60 * 60 * 1000;
  return (Array.isArray(stored) ? stored : []).filter(
    (item): item is PendingRemoval =>
      !!item &&
      typeof item.origin === 'string' &&
      typeof item.token === 'string' &&
      item.token.length > 0 &&
      item.token.length <= 4096 &&
      Number.isSafeInteger(item.at) &&
      item.at >= oldest,
  );
}
export async function setPendingRemovals(list: PendingRemoval[]) {
  await initializeStorage();
  if (list.length === 0) await trustedStorage().remove(removalsKey);
  else await trustedStorage().set({ [removalsKey]: list.slice(-MAX_REMOVALS) });
}
export async function addPendingRemoval(origin: string, token: string) {
  const list = (await pendingRemovals()).filter((item) => item.token !== token);
  await setPendingRemovals([...list, { origin, token, at: Date.now() }]);
}

/**
 * Whether the toolbar button opens its window on every click. Off (the default): one click saves a
 * video or post, or follows a channel or profile, and the window opens only when it has to ask.
 */
const askFirstKey = 'frameleafAskFirstV1';
export async function askFirst(): Promise<boolean> {
  await initializeStorage();
  return (await trustedStorage().get(askFirstKey))[askFirstKey] === true;
}
export async function setAskFirst(on: boolean) {
  await initializeStorage();
  await trustedStorage().set({ [askFirstKey]: on });
}
