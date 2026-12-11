/**
 * Which Studio windows of this browser hold a project's write lease (FL-2060).
 *
 * The server knows only that some instance of the account holds the lease until it lapses. When a
 * window closes without its release landing (a crash, a killed browser), the next window here
 * would sit in review for up to a lease length. This browser can tell more: a holder records the
 * lease in `localStorage`, and the windows answer for the leases they hold over a
 * `BroadcastChannel`. A live lease recorded here that no window answers for belonged to a window
 * that is gone, so taking it over takes it from nobody. A window that gives its lease up says so,
 * and a window waiting in review takes it at once.
 */
export interface StudioLeasePresence {
  /** This window holds the lease of `projectId` until `expiresAt`, and answers for it. */
  hold(projectId: string, expiresAt: string | null): void;
  /** This window no longer holds the lease; with `announce`, the other windows here hear it is free. */
  drop(projectId: string, announce: boolean): void;
  /** True when the live lease of `projectId` was recorded here and no window here answers for it. */
  holderGone(projectId: string): Promise<boolean>;
  /** Called when another window here gives a lease up. */
  listen(listener: (projectId: string) => void): void;
  close(): void;
}

type Message = { kind: 'who' | 'here' | 'released'; projectId: string };

const CHANNEL = 'frameleaf-studio-lease';
const storageKey = (projectId: string) => `frameleaf-studio-lease:${projectId}`;

/** How long a live holder has to answer; a busy main thread can delay it, so this is generous. */
export const STUDIO_LEASE_ANSWER_MS = 1500;

export const createStudioLeasePresence = (
  clientId: string,
  answerMs = STUDIO_LEASE_ANSWER_MS,
  now: () => number = Date.now,
): StudioLeasePresence | undefined => {
  if (typeof BroadcastChannel !== 'function' || typeof localStorage === 'undefined') {
    return undefined;
  }

  const channel = new BroadcastChannel(CHANNEL);
  const holding = new Set<string>();
  const waiting = new Map<string, () => void>();
  let listener: ((projectId: string) => void) | undefined;

  // Storage can refuse (private mode, quota); without it this window simply never takes over.
  const read = (projectId: string): { clientId: string; expiresAt: number } | undefined => {
    try {
      const [holder, expiresAt] = (localStorage.getItem(storageKey(projectId)) ?? '').split(' ');
      return holder ? { clientId: holder, expiresAt: Number(expiresAt) || 0 } : undefined;
    } catch {
      return undefined;
    }
  };

  channel.addEventListener('message', ({ data }: MessageEvent<Message>) => {
    if (data.kind === 'who' && holding.has(data.projectId)) {
      channel.postMessage({ kind: 'here', projectId: data.projectId } satisfies Message);
    } else if (data.kind === 'here') {
      waiting.get(data.projectId)?.();
    } else if (data.kind === 'released') {
      listener?.(data.projectId);
    }
  });

  return {
    hold(projectId, expiresAt) {
      holding.add(projectId);
      try {
        localStorage.setItem(storageKey(projectId), `${clientId} ${Date.parse(expiresAt ?? '') || 0}`);
      } catch {
        // See `read`.
      }
    },

    drop(projectId, announce) {
      if (!holding.delete(projectId)) {
        return;
      }
      // Another window here may have taken the lease over since; its record stays.
      if (read(projectId)?.clientId === clientId) {
        try {
          localStorage.removeItem(storageKey(projectId));
        } catch {
          // See `read`.
        }
      }
      if (announce) {
        channel.postMessage({ kind: 'released', projectId } satisfies Message);
      }
    },

    holderGone(projectId) {
      const record = read(projectId);
      if (!record || record.clientId === clientId || record.expiresAt <= now()) {
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(projectId);
          resolve(true);
        }, answerMs);
        waiting.set(projectId, () => {
          clearTimeout(timer);
          waiting.delete(projectId);
          resolve(false);
        });
        channel.postMessage({ kind: 'who', projectId } satisfies Message);
      });
    },

    listen(next) {
      listener = next;
    },

    close() {
      listener = undefined;
      channel.close();
    },
  };
};
