import 'chromecast-caf-sender';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { CastDestinationType, CastState, type ICastDestination } from '$lib/managers/cast-manager.svelte';

const CAST_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const SDK_LOAD_TIMEOUT_MS = 3000;

enum DiscoverySource {
  LoadMedia,
  ActiveSession,
}

export class GCastDestination implements ICastDestination {
  type = CastDestinationType.GCAST;
  isAvailable = $state<boolean>(false);
  isConnected = $state<boolean>(false);
  currentTime = $state<number | null>(null);
  duration = $state<number | null>(null);
  castState = $state<CastState>(CastState.IDLE);
  receiverName = $state<string | null>(null);

  private remotePlayer: cast.framework.RemotePlayer | null = null;
  private session: chrome.cast.Session | null = null;
  private currentMedia: chrome.cast.media.Media | null = null;
  private currentUrl: string | null = null;
  private loadSequence = 0;

  private canUseCast(): boolean {
    if (!authManager.authenticated) {
      return false;
    }
    const { gCastEnabled, adminDisabled } = authManager.preferences.cast;
    return gCastEnabled && !adminDisabled;
  }

  private waitForSdkReady(): Promise<boolean> {
    if (this.isAvailable) {
      return Promise.resolve(true);
    }

    const ready = new Promise<boolean>((resolve) => {
      // eslint-disable-next-line unicorn/no-global-object-property-assignment
      window['__onGCastApiAvailable'] = (available: boolean) => resolve(available);

      if (!document.querySelector(`script[src="${CSS.escape(CAST_SDK_URL)}"]`)) {
        const script = document.createElement('script');
        script.src = CAST_SDK_URL;
        document.body.append(script);
      }
    });

    const timeout = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), SDK_LOAD_TIMEOUT_MS);
    });

    return Promise.race([ready, timeout]);
  }

  async initialize(): Promise<boolean> {
    // FL-77: skip loading the Cast SDK entirely when disabled by user preference or administrator policy.
    if (!this.canUseCast()) {
      this.isAvailable = false;
      return false;
    }

    this.isAvailable = await this.waitForSdkReady();
    if (!this.isAvailable) {
      return false;
    }

    const context = cast.framework.CastContext.getInstance();
    this.remotePlayer = new cast.framework.RemotePlayer();

    context.setOptions({
      receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
      autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
    });

    context.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (event) =>
      this.handleSessionStateChanged(event),
    );
    context.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, (event) =>
      this.handleCastStateChanged(event),
    );

    const controller = new cast.framework.RemotePlayerController(this.remotePlayer);
    controller.addEventListener(cast.framework.RemotePlayerEventType.ANY_CHANGE, (event) =>
      this.handleRemotePlayerChange(event),
    );

    return true;
  }

  async loadMedia(mediaUrl: string, sessionKey: string, reload = false): Promise<void> {
    const token = ++this.loadSequence;
    const activeSession = this.session;
    if (!this.isAvailable || !this.isConnected || !activeSession) {
      return;
    }

    if (this.currentUrl === mediaUrl && !reload) {
      return;
    }

    const isCurrentAuthSession = authManager.captureSession();
    const isStillRelevant = (): boolean =>
      token === this.loadSequence &&
      this.session === activeSession &&
      this.isAvailable &&
      this.isConnected &&
      isCurrentAuthSession();

    const headResponse = await fetch(mediaUrl, { method: 'HEAD' });
    if (!isStillRelevant()) {
      return;
    }

    const contentType = headResponse.headers.get('content-type');
    if (!contentType) {
      throw new Error('No content type found for media url');
    }

    const authenticatedUrl = new URL(mediaUrl, location.href);
    authenticatedUrl.searchParams.set('sessionKey', sessionKey);

    const mediaInfo = new chrome.cast.media.MediaInfo(authenticatedUrl.href, contentType);
    const queueItem = new chrome.cast.media.QueueItem(mediaInfo);
    const loadRequest = new chrome.cast.media.QueueLoadRequest([queueItem]);
    loadRequest.repeatMode = chrome.cast.media.RepeatMode.SINGLE;

    this.currentUrl = mediaUrl;
    return activeSession.queueLoad(
      loadRequest,
      (media: chrome.cast.media.Media) => {
        if (isStillRelevant()) {
          this.applyDiscoveredMedia(DiscoverySource.LoadMedia, media);
        }
      },
      this.onError.bind(this),
    );
  }

  play(): void {
    if (!this.currentMedia) {
      return;
    }
    this.currentMedia.play(new chrome.cast.media.PlayRequest(), () => {}, this.onError.bind(this));
  }

  pause(): void {
    if (!this.currentMedia) {
      return;
    }
    this.currentMedia.pause(new chrome.cast.media.PauseRequest(), () => {}, this.onError.bind(this));
  }

  seekTo(time: number): void {
    const player = new cast.framework.RemotePlayer();
    const controller = new cast.framework.RemotePlayerController(player);
    player.currentTime = time;
    controller.seek();
  }

  disconnect(): void {
    this.loadSequence += 1;
    this.session?.leave(() => {
      this.session = null;
      this.castState = CastState.IDLE;
      this.isConnected = false;
      this.receiverName = null;
    }, this.onError.bind(this));
  }

  onError(error: chrome.cast.Error): void {
    console.error('Google Cast Error:', error);
  }

  private handleSessionStateChanged(event: cast.framework.SessionStateEventData): void {
    switch (event.sessionState) {
      case cast.framework.SessionState.NO_SESSION:
      case cast.framework.SessionState.SESSION_ENDED: {
        this.session = null;
        break;
      }
      case cast.framework.SessionState.SESSION_RESUMED:
      case cast.framework.SessionState.SESSION_STARTED: {
        this.session = event.session.getSessionObj();
        break;
      }
      case cast.framework.SessionState.SESSION_START_FAILED: {
        console.error('Google Cast failed to start session:', event.errorCode);
        break;
      }
      case cast.framework.SessionState.SESSION_STARTING:
      case cast.framework.SessionState.SESSION_ENDING: {
        break;
      }
    }
  }

  private handleCastStateChanged(event: cast.framework.CastStateEventData): void {
    this.isConnected = event.castState === cast.framework.CastState.CONNECTED;
    this.receiverName = this.session?.receiver.friendlyName ?? null;
    if (event.castState === cast.framework.CastState.NOT_CONNECTED) {
      this.currentMedia = null;
      this.currentUrl = null;
    }
  }

  private handleRemotePlayerChange(event: cast.framework.RemotePlayerChangedEvent): void {
    switch (event.field) {
      case 'isConnected': {
        this.isConnected = event.value;
        break;
      }
      case 'remotePlayer': {
        this.remotePlayer = event.value;
        break;
      }
      case 'duration': {
        this.duration = event.value;
        break;
      }
      case 'currentTime': {
        this.currentTime = event.value;
        break;
      }
      case 'playerState': {
        this.castState = event.value;
        break;
      }
    }
  }

  private applyDiscoveredMedia(source: DiscoverySource, media: chrome.cast.media.Media): void {
    this.currentMedia = media;
    if (source === DiscoverySource.LoadMedia) {
      this.castState = CastState.PLAYING;
    } else if (source === DiscoverySource.ActiveSession) {
      this.castState = media.playerState as unknown as CastState;
    }
  }

  static async showCastDialog(): Promise<void> {
    try {
      await cast.framework.CastContext.getInstance().requestSession();
    } catch {
      // Closing the Cast picker dialog rejects; treat dismissal as a normal no-op.
    }
  }
}
