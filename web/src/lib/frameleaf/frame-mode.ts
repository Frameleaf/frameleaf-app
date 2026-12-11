import { isHttpError, type FrameFeedResponseDto, type FrameItemDto } from '@frameleaf/sdk';
import type { FrameOptions } from '$lib/frameleaf/frame-options';

/** FL-848: the logic of frame mode, kept apart from the page so it can be tested. */

export const CONTROLS_TIMEOUT_MS = 4000;
export const WAKE_MS = 60_000;
export const RELOAD_MS = 24 * 60 * 60 * 1000;
export const PRELOAD_SLIDES = 3;
export const CACHE_LIMIT = 50;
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

export const isUnauthorized = (error: unknown) =>
  (isHttpError(error) && error.status === 401) || (error as { status?: number } | undefined)?.status === 401;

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

export type FeedPage = (cursor?: string) => Promise<FrameFeedResponseDto>;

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

  constructor(private page: FeedPage) {}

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
    this.#loading ??= this.#fill(count).finally(() => (this.#loading = undefined));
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
  async read() {
    if (this.cursor === null) {
      return 0;
    }
    const result = await this.page(this.cursor);
    this.items.push(...result.items);
    this.cursor = result.nextCursor;
    return result.items.length;
  }

  /** The photos of the slide starting at `index`. */
  slideAt(index: number, wide: boolean, twoUp: boolean) {
    const first = this.items[index];
    if (!first) {
      return [];
    }
    const second = this.items[index + 1];
    return wide && twoUp && first.isPortrait && second?.isPortrait ? [first, second] : [first];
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

const CACHE_NAME = 'frameleaf-frame';
const SAVED_KEY = 'frameleaf-frame-saved';

type Saved = { item: FrameItemDto; url: string };

/**
 * The last 50 photos shown, kept in the Cache API (and their details in local storage) so the frame
 * carries on through a network blip. Pictures are drawn from object URLs made here.
 */
export class FrameImageCache {
  #objectUrls = new Map<string, string>();
  #saved: Saved[] = [];

  constructor(private limit = CACHE_LIMIT) {
    try {
      this.#saved = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]') as Saved[];
    } catch {
      this.#saved = [];
    }
  }

  /** Photos saved on this frame, oldest first. */
  get saved() {
    return this.#saved.map(({ item }) => item);
  }

  /** An object URL for the picture; from the network, else from the saved copy. */
  async load(item: FrameItemDto, url: string): Promise<string> {
    const known = this.#objectUrls.get(item.assetId);
    if (known) {
      return known;
    }
    const blob = await this.#fetch(url);
    const objectUrl = this.#objectUrls.get(item.assetId) ?? URL.createObjectURL(blob);
    this.#objectUrls.set(item.assetId, objectUrl);
    this.#remember(item, url);
    return objectUrl;
  }

  /** A saved photo's picture, without the network. */
  async loadSaved(item: FrameItemDto): Promise<string> {
    const saved = this.#saved.find((entry) => entry.item.assetId === item.assetId);
    if (!saved) {
      throw new Error('Not saved');
    }
    return this.load(item, saved.url);
  }

  async #fetch(url: string) {
    let failure: unknown;
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (response.ok) {
        await this.#store(url, response.clone());
        return await response.blob();
      }
      failure = Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      if (response.status === 401) {
        throw failure;
      }
    } catch (error) {
      if (isUnauthorized(error)) {
        throw error;
      }
      failure = error;
    }
    const cached = await this.#match(url);
    if (cached) {
      return cached.blob();
    }
    throw failure;
  }

  async #open() {
    return 'caches' in globalThis ? caches.open(CACHE_NAME) : undefined;
  }

  async #store(url: string, response: Response) {
    try {
      await (await this.#open())?.put(url, response);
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
    this.#saved = [...this.#saved.filter((entry) => entry.item.assetId !== item.assetId), { item, url }];
    const evicted = this.#saved.splice(0, Math.max(0, this.#saved.length - this.limit));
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
      localStorage.setItem(SAVED_KEY, JSON.stringify(this.#saved));
    } catch {
      // Storage full: the pictures stay cached for this visit.
    }
  }

  /** Lets go of the object URLs; the saved copies stay. */
  release() {
    for (const objectUrl of this.#objectUrls.values()) {
      URL.revokeObjectURL(objectUrl);
    }
    this.#objectUrls.clear();
  }
}
