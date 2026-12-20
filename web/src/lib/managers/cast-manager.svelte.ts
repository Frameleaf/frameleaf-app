import { createSession, type SessionCreateResponseDto } from '@frameleaf/sdk';
import { DateTime, Duration } from 'luxon';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { GCastDestination } from '$lib/utils/cast/gcast-destination.svelte';

const CAST_SESSION_DURATION_SECONDS = Duration.fromObject({ minutes: 15 }).as('seconds');
const TOKEN_EXPIRY_BUFFER_SECONDS = 10;

export enum CastState {
  IDLE = 'IDLE',
  PLAYING = 'PLAYING',
  PAUSED = 'PAUSED',
  BUFFERING = 'BUFFERING',
}

export enum CastDestinationType {
  GCAST = 'GCAST',
}

export interface ICastDestination {
  initialize(): Promise<boolean>;
  type: CastDestinationType;

  isAvailable: boolean;
  isConnected: boolean;

  currentTime: number | null;
  duration: number | null;

  receiverName: string | null;
  castState: CastState;

  loadMedia(mediaUrl: string, sessionKey: string, reload: boolean): Promise<void>;

  play(): void;
  pause(): void;
  seekTo(time: number): void;
  disconnect(): void;
}

type PendingSessionRequest = {
  isCurrent: () => boolean;
  promise: Promise<SessionCreateResponseDto>;
};

class CastManager {
  // Retained as TypeScript `private` properties for direct unit-test destination injection.
  private castDestinations = $state<ICastDestination[]>([new GCastDestination()]);
  #activeDestination = $derived<ICastDestination | null>(
    this.castDestinations.find((destination) => destination.isConnected) ?? null,
  );

  availableDestinations = $state<ICastDestination[]>([]);
  initialized = $state(false);
  #initPromise?: Promise<void>;

  isCasting = $derived<boolean>(this.#activeDestination?.isConnected ?? false);
  receiverName = $derived<string | null>(this.#activeDestination?.receiverName ?? null);
  castState = $derived<CastState | null>(this.#activeDestination?.castState ?? null);
  currentTime = $derived<number | null>(this.#activeDestination?.currentTime ?? null);
  duration = $derived<number | null>(this.#activeDestination?.duration ?? null);

  #cachedSession: SessionCreateResponseDto | null = null;
  #cachedSessionGuard?: () => boolean;
  #pendingSession?: PendingSessionRequest;

  constructor() {
    eventManager.on({
      AppInit: () => void this.initialize().catch((error) => console.error('Failed to initialize casting', error)),
    });
  }

  private initialize(): Promise<void> {
    if (this.initialized) {
      return Promise.resolve();
    }

    this.#initPromise ??= this.#discoverDestinations().finally(() => {
      this.#initPromise = undefined;
    });

    return this.#initPromise;
  }

  async loadMedia(mediaUrl: string, reload = false): Promise<void> {
    const destination = this.#activeDestination;
    if (!destination) {
      throw new Error('No active cast destination');
    }

    const isCurrentSession = authManager.captureSession();
    const session = await this.#ensureSessionToken();
    if (!isCurrentSession() || this.#activeDestination !== destination || !destination.isConnected) {
      return;
    }

    if (!session) {
      throw new Error('No session key available');
    }

    await destination.loadMedia(mediaUrl, session.token, reload);
  }

  play(): void {
    this.#activeDestination?.play();
  }

  pause(): void {
    this.#activeDestination?.pause();
  }

  seekTo(time: number): void {
    this.#activeDestination?.seekTo(time);
  }

  disconnect(): void {
    this.#activeDestination?.disconnect();
  }

  async #discoverDestinations(): Promise<void> {
    const discovered: ICastDestination[] = [];
    for (const destination of this.castDestinations) {
      if (await destination.initialize()) {
        discovered.push(destination);
      }
    }

    this.availableDestinations.push(...discovered);
    this.initialized = true;
  }

  #hasUsableSessionToken(): boolean {
    if (!this.#cachedSessionGuard?.() || !this.#cachedSession?.expiresAt) {
      return false;
    }

    const cutoff = DateTime.fromISO(this.#cachedSession.expiresAt).minus({ seconds: TOKEN_EXPIRY_BUFFER_SECONDS });
    return cutoff > DateTime.now();
  }

  async #ensureSessionToken(): Promise<SessionCreateResponseDto | null> {
    if (this.#hasUsableSessionToken()) {
      return this.#cachedSession;
    }

    if (this.#pendingSession?.isCurrent()) {
      return this.#pendingSession.promise;
    }

    const request: PendingSessionRequest = {
      isCurrent: authManager.captureSession(),
      promise: createSession({
        sessionCreateDto: {
          duration: CAST_SESSION_DURATION_SECONDS,
          deviceOS: 'Google Cast',
          deviceType: 'Cast',
        },
      }),
    };

    this.#pendingSession = request;
    try {
      const created = await request.promise;
      if (request.isCurrent()) {
        this.#cachedSession = created;
        this.#cachedSessionGuard = request.isCurrent;
      }
      return created;
    } finally {
      if (this.#pendingSession === request) {
        this.#pendingSession = undefined;
      }
    }
  }
}

const getOrCreateCastManager = (): CastManager => {
  if (import.meta.hot?.data) {
    import.meta.hot.data.castManager ??= new CastManager();
    return import.meta.hot.data.castManager as CastManager;
  }

  return new CastManager();
};

export const castManager = getOrCreateCastManager();
