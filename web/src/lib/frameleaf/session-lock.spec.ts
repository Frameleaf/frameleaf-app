import { lockAuthSession } from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateAll } from '$app/navigation';
import { releaseSessionLock, sessionAccess, setSessionLockPending } from '$lib/frameleaf/session-access.svelte';
import { POST_LOCK_CLEANUP_TIMEOUT_MS, requestSessionLock, watchSessionLockOwner } from '$lib/frameleaf/session-lock';
import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { clearSessionMedia, revokeSessionView } from '$lib/utils/session-privacy';

vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<object>()), lockAuthSession: vi.fn() }));
vi.mock('$lib/frameleaf/session-access.svelte', async (original) => {
  const actual = await original<typeof import('$lib/frameleaf/session-access.svelte')>();
  return { ...actual, releaseSessionLock: vi.fn(actual.releaseSessionLock) };
});
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn().mockResolvedValue(undefined) }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/photos'), params: {} } }));
vi.mock('$lib/managers/AssetCacheManager.svelte', () => ({
  assetCacheManager: { invalidate: vi.fn(), revoke: vi.fn() },
}));
vi.mock('$lib/utils/session-privacy', () => ({ clearSessionMedia: vi.fn(), revokeSessionView: vi.fn() }));
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

const sdkStatus = async (status: number) => {
  const sdk = await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk');
  return sdk.lockAuthSession({ fetch: async () => Response.json({ message: 'nope' }, { status }) });
};

describe('requestSessionLock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSessionLockPending(false);
    sessionAccess.lockStatus = 'idle';
    document.documentElement.removeAttribute('style');
  });

  it('keeps the barrier and reports the failure in the shield when the lock fails', async () => {
    vi.mocked(lockAuthSession).mockImplementationOnce(() => sdkStatus(503));
    const locking = requestSessionLock();
    expect(sessionAccess.lockStatus).toBe('locking');
    await locking;
    expect(sessionAccess.lockPending).toBe(true);
    expect(sessionAccess.lockStatus).toBe('failed');
    expect(sessionStorage.getItem('frameleaf:session-lock-pending')).toBe('true');
    expect(revokeSessionView).not.toHaveBeenCalled();
  });

  it('treats a 401 as final: drops the barrier and signs out', async () => {
    vi.mocked(lockAuthSession).mockImplementationOnce(() => sdkStatus(401));
    await requestSessionLock();
    expect(sessionAccess.lockPending).toBe(false);
    expect(sessionAccess.lockStatus).toBe('idle');
    expect(sessionStorage.getItem('frameleaf:session-lock-pending')).toBeNull();
    expect(revokeSessionView).toHaveBeenCalledExactlyOnceWith('/auth/logout');
    expect(handleError).not.toHaveBeenCalled();
  });

  it.each(['AuthLogout', 'AuthLogin'] as const)('drops a stale pending lock on %s', (event) => {
    const stop = watchSessionLockOwner();
    setSessionLockPending(true);
    sessionAccess.lockStatus = 'failed';
    if (event === 'AuthLogout') {
      eventManager.emit('AuthLogout');
    } else {
      eventManager.emit('AuthLogin', {} as never);
    }
    expect(sessionAccess.lockPending).toBe(false);
    expect(sessionAccess.lockStatus).toBe('idle');
    expect(sessionStorage.getItem('frameleaf:session-lock-pending')).toBeNull();
    stop();
  });

  it('releases the barrier once the server confirms the lock', async () => {
    sessionStorage.setItem('frameleaf:library:tab:v1:user-1', '{"selection":["locked-id"]}');
    vi.mocked(lockAuthSession).mockResolvedValueOnce(undefined as never);
    await requestSessionLock();
    expect(sessionAccess.lockPending).toBe(false);
    expect(sessionAccess.lockStatus).toBe('idle');
    expect(revokeSessionView).toHaveBeenCalledWith('/photos');
    expect(sessionStorage.getItem('frameleaf:library:tab:v1:user-1')).toBeNull();
    // an access boundary: fetches still in flight must be rejected, not just uncached
    expect(assetCacheManager.revoke).toHaveBeenCalled();
    expect(assetCacheManager.invalidate).not.toHaveBeenCalled();
  });

  it('reads nothing for the document it is about to replace, and hides it before the shield lifts', async () => {
    const heard = vi.fn();
    const stop = eventManager.on({ SessionLocked: heard, SessionAccessChanged: heard });
    let displayAtRelease: string | undefined;
    const release = vi.mocked(releaseSessionLock).getMockImplementation()!;
    vi.mocked(releaseSessionLock).mockImplementationOnce(() => {
      displayAtRelease = document.documentElement.style.display;
      return release();
    });
    vi.mocked(lockAuthSession).mockResolvedValueOnce(undefined as never);

    await requestSessionLock();

    stop();
    expect(invalidateAll).not.toHaveBeenCalled();
    expect(heard).not.toHaveBeenCalled();
    expect(document.documentElement.style.display).toBe('none');
    expect(displayAtRelease).toBe('none');
    expect(revokeSessionView).toHaveBeenCalledExactlyOnceWith('/photos');
  });

  it('shows the shield again, to retry from, when a dialog will not close at the end', async () => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    dialog.close = () => {
      throw new Error('stuck');
    };
    document.body.append(dialog);
    vi.mocked(lockAuthSession).mockResolvedValueOnce(undefined as never);

    await requestSessionLock();

    dialog.remove();
    expect(sessionAccess.lockStatus).toBe('failed');
    expect(sessionAccess.lockPending).toBe(true);
    expect(document.documentElement.style.display).toBe('');
    expect(revokeSessionView).not.toHaveBeenCalled();
  });

  it('still reloads when playing media never stops', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(lockAuthSession).mockResolvedValueOnce(undefined as never);
      vi.mocked(clearSessionMedia).mockReturnValueOnce(new Promise(() => {}));

      const locking = requestSessionLock();
      await vi.advanceTimersByTimeAsync(POST_LOCK_CLEANUP_TIMEOUT_MS + 10);
      await locking;

      expect(sessionAccess.lockStatus).toBe('idle');
      expect(revokeSessionView).toHaveBeenCalledWith('/photos');
    } finally {
      vi.useRealTimers();
    }
  });
});
