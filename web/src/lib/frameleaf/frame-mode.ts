import { getBaseUrl, isHttpError, type FrameFeedResponseDto, type FrameItemDto } from '@frameleaf/sdk';
import type { FrameOptions } from '$lib/frameleaf/frame-options';
import { FRAME_TOKEN_KEY } from '$lib/frameleaf/private-browser-state';

/** FL-848: the logic of frame mode, kept apart from the page so it can be tested. */

export const CONTROLS_TIMEOUT_MS = 4000;
export const WAKE_MS = 60_000;
export const RELOAD_MS = 24 * 60 * 60 * 1000;
/** How often a running frame asks how it should look (and, paired, says it is still here). */
export const LOOK_MS = 5 * 60 * 1000;
export const PRELOAD_SLIDES = 3;
export const CACHE_LIMIT = 50;
/** Refused photos passed over in a row before the frame waits for the next turn. */
export const MAX_SKIPS = 10;
const HISTORY_LIMIT = 200;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;

/** Minutes since midnight of an HH:MM time. */
const minutesOf = (time: string) => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

/** Whether `now` falls inside night hours that may run past midnight, by the device clock. */
export const isNightTime = (now: Date, from: string, to: string) => {
  const start = minutesOf(from);
  const end = minutesOf(to);
  if (start === end) {
    return false;
  }
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end ? current >= start && current < end : current >= start || current < end;
};

export type NightPhase = 'day' | 'dim' | 'asleep';

/** What the frame shows now: photos, dimmed photos, or a sleeping screen (woken for a minute by a tap). */
export const nightPhase = (now: Date, options: FrameOptions, wokenUntil = 0): NightPhase => {
  if (!options.night || !isNightTime(now, options.nightFrom, options.nightTo)) {
    return 'day';
  }
  if (options.nightStyle === 'dim' || now.getTime() < wokenUntil) {
    return 'dim';
  }
  return 'asleep';
};

/** A Date for an HH:MM time today, for formatting. */
export const timeToday = (time: string) => {
  const date = new Date();
  date.setHours(Math.floor(minutesOf(time) / 60), minutesOf(time) % 60, 0, 0);
  return date;
};

/** Wait before the next try at the server: doubles each failure, up to five minutes. */
export const backoffDelay = (failures: number) =>
  Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.max(0, failures - 1));

/** The HTTP status of a failed request; undefined when the server was not reached. */
export const statusOf = (error: unknown) =>
  isHttpError(error) ? error.status : (error as { status?: number } | undefined)?.status;

/** The server's own code for a refusal, when it gave one. */
export const codeOf = (error: unknown) => (error as { data?: { code?: string } } | undefined)?.data?.code;

export const isUnauthorized = (error: unknown) => statusOf(error) === 401;

/** The server answered and refused, so a saved copy must not stand in (429 only means wait). */
export const isRefused = (error: unknown) => {
  const status = statusOf(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
};

/** A failure of the feed request itself, as opposed to one photo. */
export class FeedError extends Error {
  readonly status: number | undefined;

  constructor(readonly reason: unknown) {
    super('Feed request failed');
    this.status = statusOf(reason);
  }
}

/** A request dropped because frame mode was left. */
export const isAborted = (error: unknown) => (error as { name?: string } | undefined)?.name === 'AbortError';

/** Shows the controls on activity and hides them after four seconds of none. */
export class ControlsTimer {
  visible = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private onChange: (visible: boolean) => void,
    private timeout = CONTROLS_TIMEOUT_MS,
  ) {}

  poke() {
    clearTimeout(this.#timer);
    this.#set(true);
    this.#timer = setTimeout(() => this.#set(false), this.timeout);
  }

  stop() {
    clearTimeout(this.#timer);
  }

  #set(visible: boolean) {
    if (this.visible !== visible) {
      this.visible = visible;
      this.onChange(visible);
    }
  }
}

/** Time left of a photo's turn, by the clock: it runs on through a reload, the night and a device's sleep. */
export const turnLeft = (turnAt: number, intervalSeconds: number, now = Date.now()) =>
  Math.min(intervalSeconds * 1000, Math.max(0, turnAt + intervalSeconds * 1000 - now));

export type FeedPage = (cursor?: string) => Promise<FrameFeedResponseDto>;

/** Where a frame is in its feed: the page it reads, the photos on screen and those of the page shown before. */
export type FeedPlace = { cursor?: string; current: string[]; seen: string[] };

/**
 * The photos of the feed in order, read a page at a time. A slide is one photo, or two upright
 * photos side by side when the screen is wide and two-up is on.
 */
export class FrameQueue {
  items: FrameItemDto[] = [];
  /** Index of the first photo on screen. */
  position = 0;
  /** Undefined before the first page; null when the feed is empty. */
  cursor: string | null | undefined;
  #slides: number[] = [];
  #loading: Promise<void> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #restarts = 0;

  #page: FeedPage;
  #resume: FeedPlace | undefined;
  #pages = new WeakMap<FrameItemDto, { cursor?: string; seen: string[] }>();

  /** `resume`: the first read takes up the feed there, as after the daily reload. */
  constructor(page: FeedPage, resume?: FeedPlace) {
    this.#resume = resume;
    this.#page = async (cursor) => {
      try {
        return await page(cursor);
      } catch (error) {
        throw isAborted(error) ? error : new FeedError(error);
      }
    };
  }

  get empty() {
    return this.cursor === null && this.items.length === 0;
  }

  get started() {
    return this.cursor !== undefined;
  }

  get ahead() {
    return this.items.length - this.position;
  }

  /** Reads pages until `count` photos wait from the current one; a failure is thrown. */
  fill(count: number): Promise<void> {
    if (!this.#loading) {
      const loading: Promise<void> = this.#fill(count).finally(() => {
        // a restart may have handed the slot to a newer load already
        if (this.#loading === loading) {
          this.#loading = undefined;
        }
      });
      this.#loading = loading;
    }
    return this.#loading;
  }

  async #fill(count: number) {
    while (this.ahead < count && this.cursor !== null) {
      if ((await this.read()) === 0) {
        break;
      }
    }
  }

  /** Reads one page; returns how many photos it held. */
  read() {
    return this.#serial(() => this.#read());
  }

  // Every request runs after the one before, so two never read (and add) the same page.
  #serial<T>(run: () => Promise<T>) {
    const next = this.#tail.then(run);
    this.#tail = next.catch(() => {});
    return next;
  }

  async #read(): Promise<number> {
    const { cursor } = this;
    if (cursor === null) {
      return 0;
    }
    const restarts = this.#restarts;
    const resume = this.#resume;
    const from = resume ? resume.cursor : cursor;
    const result = await this.#page(from);
    // a restart while it was on its way drops the page
    if (restarts !== this.#restarts) {
      return 0;
    }
    this.#resume = undefined;
    if (resume?.cursor && result.items.length === 0) {
      // the feed no longer reaches that far: from its start
      return this.#read();
    }
    let { items } = result;
    let seen: string[] = [];
    if (resume) {
      // the page is ranked anew each day, so what was shown of it is told by name
      const left = [
        ...items.filter(({ assetId }) => resume.current.includes(assetId)),
        ...items.filter(({ assetId }) => !resume.current.includes(assetId) && !resume.seen.includes(assetId)),
      ];
      if (left.length > 0) {
        items = left;
        seen = resume.seen;
      }
    }
    const page = { cursor: from, seen };
    for (const item of items) {
      this.#pages.set(item, page);
    }
    this.items.push(...items);
    this.cursor = result.nextCursor;
    return items.length;
  }

  /** The place of the slide on screen, to take the feed up from later. */
  place(wide: boolean, twoUp: boolean): FeedPlace | undefined {
    const slide = this.current(wide, twoUp);
    const page = slide[0] && this.#pages.get(slide[0]);
    if (!page) {
      return;
    }
    const shown = this.items.slice(0, this.position).filter((item) => this.#pages.get(item) === page);
    return {
      cursor: page.cursor,
      current: slide.map(({ assetId }) => assetId),
      seen: [...page.seen, ...shown.map(({ assetId }) => assetId)],
    };
  }

  /** Starts the feed over with no cursor, as after the server refused one. */
  restart() {
    this.#restarts++;
    // a load from before the restart no longer counts as this feed's load
    this.#loading = undefined;
    this.#resume = undefined;
    this.items = [];
    this.position = 0;
    this.cursor = undefined;
    this.#slides = [];
  }

  /** A real request, from the start once the feed ran out, to learn the server can be reached. */
  probe() {
    return this.#serial(async () => {
      if (this.cursor === null) {
        await this.#page();
        return 0;
      }
      return this.#read();
    });
  }

  /** The photos of the slide starting at `index`. */
  slideAt(index: number, wide: boolean, twoUp: boolean) {
    const first = this.items[index];
    if (!first) {
      return [];
    }
    const second = this.items[index + 1];
    // never a photo beside itself (a short feed repeats)
    return wide && twoUp && first.isPortrait && second?.isPortrait && second.assetId !== first.assetId
      ? [first, second]
      : [first];
  }

  current(wide: boolean, twoUp: boolean) {
    return this.slideAt(this.position, wide, twoUp);
  }

  /** The next `count` slides after the current one, for preloading. */
  upcoming(count: number, wide: boolean, twoUp: boolean) {
    const slides: FrameItemDto[][] = [];
    let index = this.position + this.current(wide, twoUp).length;
    while (slides.length < count && index < this.items.length) {
      const slide = this.slideAt(index, wide, twoUp);
      slides.push(slide);
      index += slide.length;
    }
    return slides;
  }

  /** Moves to the next slide; false when it has not been read yet. A feed with no more pages starts over. */
  next(wide: boolean, twoUp: boolean) {
    const step = this.current(wide, twoUp).length;
    if (step === 0) {
      return false;
    }
    if (this.position + step >= this.items.length) {
      if (this.cursor !== null || this.position === 0) {
        return false;
      }
      this.#slides = [];
      this.position = 0;
      return true;
    }
    this.#slides.push(step);
    this.position += step;
    this.#trim();
    return true;
  }

  previous() {
    const step = this.#slides.pop();
    if (step === undefined) {
      return false;
    }
    this.position = Math.max(0, this.position - step);
    return true;
  }

  #trim() {
    const extra = this.position - HISTORY_LIMIT;
    if (extra > 0) {
      this.items.splice(0, extra);
      this.position -= extra;
      let dropped = extra;
      while (dropped > 0 && this.#slides.length > 0) {
        dropped -= this.#slides.shift()!;
      }
    }
  }
}

const CACHE_PREFIX = 'frameleaf-frame';

/** Per-account names, so another account on this browser never sees them. */
export const frameStorageKeys = (userId: string) => ({
  cache: `${CACHE_PREFIX}:${userId}`,
  saved: `${CACHE_PREFIX}-saved:${userId}`,
  favorites: `${CACHE_PREFIX}-favorites:${userId}`,
  place: `${CACHE_PREFIX}-place:${userId}`,
});

/** Where this frame was in its feed and when that photo's turn began, so a reload carries on from there. */
export const framePlace = {
  read: (userId: string): (FeedPlace & { turnAt: number }) | undefined => {
    try {
      return JSON.parse(localStorage.getItem(frameStorageKeys(userId).place) ?? 'null') ?? undefined;
    } catch {
      return undefined;
    }
  },
  write: (userId: string, place: FeedPlace & { turnAt: number }) => {
    try {
      localStorage.setItem(frameStorageKeys(userId).place, JSON.stringify(place));
    } catch {
      // Storage full: the next reload starts the feed over.
    }
  },
};

/** Favourites set from this frame, so the heart survives a reload. */
export const frameFavorites = {
  read: (userId: string): string[] => {
    try {
      return JSON.parse(localStorage.getItem(frameStorageKeys(userId).favorites) ?? '[]') as string[];
    } catch {
      return [];
    }
  },
  write: (userId: string, ids: Iterable<string>) => {
    try {
      localStorage.setItem(frameStorageKeys(userId).favorites, JSON.stringify([...ids]));
    } catch {
      // Storage full: the heart resets on the next reload.
    }
  },
};

/** Stands in for the account in the names a paired frame stores its photos under. */
export const PAIRED_FRAME_ID = 'paired';

/** FL-858: this browser's own frame token, once it was paired with a code. Signing out here forgets it too. */
export const pairedFrame = {
  read: (): string | undefined => {
    try {
      return localStorage.getItem(FRAME_TOKEN_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  },
  write: (token: string) => {
    // a new pairing may be someone else's library: nothing of the last one stays
    new FrameImageCache(PAIRED_FRAME_ID).forget();
    try {
      localStorage.setItem(FRAME_TOKEN_KEY, token);
    } catch {
      // Blocked storage: the frame runs until the page is left, then asks for a code again.
    }
  },
  forget: () => {
    try {
      localStorage.removeItem(FRAME_TOKEN_KEY);
    } catch {
      // Blocked storage keeps nothing.
    }
  },
  /** Read with the token in its header, so never an image address by itself. */
  imageUrl: (assetId: string) => `${getBaseUrl()}/frames/v1/assets/${assetId}/image?size=preview`,
};

type Saved = { item: FrameItemDto; url: string };

type CacheOptions = {
  limit?: number;
  /** Sent with each picture: a paired frame's token. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** The network answered with the picture. */
  onNetwork?: () => void;
  /** The network failed and the saved copy stood in. */
  onOffline?: () => void;
};

/**
 * The last 50 photos shown, kept in the Cache API (and their details in local storage) so the frame
 * carries on through a network blip. Only the slides on screen and preloaded hold object URLs (`keep`);
 * any other is drawn again from the saved copy when needed.
 */
export class FrameImageCache {
  #objectUrls = new Map<string, string>();
  #saved: Saved[] = [];
  #released = false;
  #keys: ReturnType<typeof frameStorageKeys>;
  #limit: number;
  #headers?: Record<string, string>;
  #signal?: AbortSignal;
  #onNetwork?: () => void;
  #onOffline?: () => void;

  constructor(userId: string, { limit = CACHE_LIMIT, headers, signal, onNetwork, onOffline }: CacheOptions = {}) {
    this.#keys = frameStorageKeys(userId);
    this.#limit = limit;
    this.#headers = headers;
    this.#signal = signal;
    this.#onNetwork = onNetwork;
    this.#onOffline = onOffline;
    try {
      this.#saved = JSON.parse(localStorage.getItem(this.#keys.saved) ?? '[]') as Saved[];
    } catch {
      this.#saved = [];
    }
  }

  /** Photos saved on this frame, oldest first. */
  get saved() {
    return this.#saved.map(({ item }) => item);
  }

  /** How many object URLs are held. */
  get held() {
    return this.#objectUrls.size;
  }

  /**
   * An object URL for the picture: from the network, else from the saved copy when the server can’t be
   * reached or fails. `fromSaved` tries the saved copy first, for a photo shown before.
   */
  async load(item: FrameItemDto, url: string, fromSaved = false): Promise<string> {
    const known = this.#objectUrls.get(item.assetId);
    if (known) {
      return known;
    }
    const cached = fromSaved ? await this.#match(url) : undefined;
    const blob = cached ? await cached.blob() : await this.#fetch(url);
    return this.#hold(item, blob, url);
  }

  /** A saved photo’s picture, without the network. */
  async loadSaved(item: FrameItemDto): Promise<string> {
    const saved = this.#saved.find((entry) => entry.item.assetId === item.assetId);
    const cached = saved ? await this.#match(saved.url) : undefined;
    if (!cached) {
      throw new Error('Not saved');
    }
    return this.#hold(item, await cached.blob());
  }

  /** Revokes the object URLs of every photo but these. */
  keep(assetIds: Iterable<string>) {
    const wanted = new Set(assetIds);
    for (const [assetId, objectUrl] of this.#objectUrls) {
      if (!wanted.has(assetId)) {
        URL.revokeObjectURL(objectUrl);
        this.#objectUrls.delete(assetId);
      }
    }
  }

  #hold(item: FrameItemDto, blob: Blob, url?: string) {
    if (this.#released) {
      throw new DOMException('Frame mode was left', 'AbortError');
    }
    let objectUrl = this.#objectUrls.get(item.assetId);
    if (!objectUrl) {
      objectUrl = URL.createObjectURL(blob);
      this.#objectUrls.set(item.assetId, objectUrl);
    }
    if (url) {
      this.#remember(item, url);
    }
    return objectUrl;
  }

  async #fetch(url: string) {
    let failure: unknown;
    try {
      const response = await fetch(url, { headers: this.#headers, signal: this.#signal });
      if (response.ok) {
        await this.#store(url, response.clone());
        const blob = await response.blob();
        this.#onNetwork?.();
        return blob;
      }
      failure = Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    } catch (error) {
      failure = error;
    }
    // A refused photo is never shown from the saved copy; only an unreachable or failing server is.
    if (isAborted(failure) || isRefused(failure)) {
      throw failure;
    }
    const cached = await this.#match(url);
    if (cached) {
      this.#onOffline?.();
      return cached.blob();
    }
    throw failure;
  }

  async #open() {
    return 'caches' in globalThis ? caches.open(this.#keys.cache) : undefined;
  }

  async #store(url: string, response: Response) {
    // nothing is written (nor the cache made again) once the frame was left or signed out
    if (this.#released) {
      return;
    }
    try {
      const cache = await this.#open();
      if (!this.#released) {
        await cache?.put(url, response);
      }
    } catch {
      // A full or missing cache only loses the offline copy.
    }
  }

  async #match(url: string) {
    try {
      return await (await this.#open())?.match(url);
    } catch {
      return undefined;
    }
  }

  #remember(item: FrameItemDto, url: string) {
    if (this.#released) {
      return;
    }
    this.#saved = [...this.#saved.filter((entry) => entry.item.assetId !== item.assetId), { item, url }];
    const evicted = this.#saved.splice(0, Math.max(0, this.#saved.length - this.#limit));
    for (const { item: old, url: oldUrl } of evicted) {
      const objectUrl = this.#objectUrls.get(old.assetId);
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        this.#objectUrls.delete(old.assetId);
      }
      void this.#open()
        .then((cache) => cache?.delete(oldUrl))
        .catch(() => {});
    }
    try {
      localStorage.setItem(this.#keys.saved, JSON.stringify(this.#saved));
    } catch {
      // Storage full: the pictures stay cached for this visit.
    }
  }

  /** Forgets this account’s photos here (object URLs, the lists, its place and the cache) and saves nothing more. */
  forget() {
    this.release();
    this.#saved = [];
    try {
      for (const key of [this.#keys.saved, this.#keys.favorites, this.#keys.place]) {
        localStorage.removeItem(key);
      }
    } catch {
      // Blocked storage keeps nothing.
    }
    if ('caches' in globalThis) {
      void caches.delete(this.#keys.cache).catch(() => {});
    }
  }

  /** Lets go of the object URLs for good; no new one is made after this. The saved copies stay. */
  release() {
    this.#released = true;
    this.keep([]);
  }
}
