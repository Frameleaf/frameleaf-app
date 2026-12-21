import { on } from 'svelte/events';
import { browser } from '$app/env';

const supportsWakeLock = browser && 'wakeLock' in navigator;

// Shared holder registry so concurrent features (uploads, slideshows) coordinate one screen lock.
const activeHolders = new Set<string>();
let currentLock: WakeLockSentinel | undefined;
let acquisitionInFlight = false;
let pendingReacquire = false;

async function disposeLock(lock: WakeLockSentinel): Promise<void> {
  try {
    await lock.release();
  } catch (error) {
    console.warn('Failed to release wake lock:', error);
  }
}

const hasLiveLock = (): boolean => Boolean(currentLock && !currentLock.released);

export async function acquireWakeLock(holder = 'default'): Promise<void> {
  activeHolders.add(holder);
  if (!supportsWakeLock || hasLiveLock()) {
    return;
  }

  if (acquisitionInFlight) {
    pendingReacquire = true;
    return;
  }

  acquisitionInFlight = true;
  try {
    do {
      pendingReacquire = false;
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (activeHolders.size === 0) {
          await disposeLock(lock);
        } else {
          currentLock = lock;
        }
      } catch (error) {
        console.warn('Failed to acquire wake lock:', error);
      }
    } while (pendingReacquire && activeHolders.size > 0 && !hasLiveLock());
  } finally {
    acquisitionInFlight = false;
  }
}

export async function releaseWakeLock(holder = 'default'): Promise<void> {
  activeHolders.delete(holder);
  if (activeHolders.size > 0 || !currentLock) {
    return;
  }

  const lockToRelease = currentLock;
  currentLock = undefined;
  await disposeLock(lockToRelease);
}

if (supportsWakeLock) {
  on(globalThis, 'visibilitychange', () => {
    const firstHolder = activeHolders.values().next().value;
    if (firstHolder !== undefined && document.visibilityState === 'visible') {
      void acquireWakeLock(firstHolder);
    }
  });
}
