import type { AssetFilmstripResponseDto } from '@frameleaf/sdk';

/**
 * Viewer rewrite slice 5 (design section 5): the pieces of the Frameleaf video controls that need no
 * component, so they can be tested alone. The controls follow the approved mock (frameleaf-prototype
 * `VideoControls.jsx`, `video-controls.css`, `viewer-v3.css`).
 */

/** The speeds the settings menu offers (mock `SPEEDS`). */
export const VIDEO_SPEEDS = [0.5, 1, 1.5, 2] as const;

/** A double tap on the left or right third of the picture skips this far. */
export const VIDEO_SKIP_SECONDS = 10;

/** Two taps closer together than this are a double tap (the same window as the video zoom's). */
export const DOUBLE_TAP_MS = 300;

/** A press that moves further than this is a drag or a swipe, not a tap. */
export const TAP_SLOP_PX = 10;

/** A press held longer than this is not a tap. */
export const TAP_MAX_MS = 500;

/** `1:05`, or `1:02:05` from an hour; never negative. */
export const formatClock = (seconds: number): string => {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
};

export type TapZone = 'back' | 'middle' | 'forward';

/** Which third of the picture a point is in, left to right. */
export const tapZone = (clientX: number, box: Pick<DOMRect, 'left' | 'width'>): TapZone => {
  const at = box.width > 0 ? (clientX - box.left) / box.width : 0.5;
  if (at < 1 / 3) {
    return 'back';
  }
  return at > 2 / 3 ? 'forward' : 'middle';
};

export interface PreviewFrame {
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * FL-650: the seek bar's preview thumbnail at `seconds`, from the video's filmstrip (made ahead of
 * time by the server): one tile per equal slice of the video.
 */
export const filmstripFrameAt = (
  filmstrip: Pick<AssetFilmstripResponseDto, 'durationMs' | 'frames' | 'frameWidth' | 'frameHeight'>,
  spriteUrl: string,
  seconds: number,
): PreviewFrame | undefined => {
  const { durationMs, frames, frameWidth, frameHeight } = filmstrip;
  if (frames.length === 0 || durationMs <= 0) {
    return undefined;
  }
  const slice = durationMs / frames.length;
  const index = Math.min(frames.length - 1, Math.max(0, Math.floor((seconds * 1000) / slice)));
  const frame = frames[index];
  return { url: spriteUrl, x: frame.x, y: frame.y, width: frameWidth, height: frameHeight };
};

export interface TapActions {
  /** Play or pause. */
  toggle: () => void;
  /** Move the playhead by this many seconds. */
  skip: (seconds: number) => void;
}

export interface TapPress {
  pointerId: number;
  pointerType: string;
  clientX: number;
  clientY: number;
  timeStamp: number;
}

export interface TapContext {
  zone: TapZone;
  /** A double tap on a side skips only while the picture is at fit. */
  canSkip: boolean;
  /** A double tap in the middle zooms the picture (the zoom handles it), so a single tap there waits. */
  middleDouble: boolean;
}

/**
 * Tap and double tap on the video picture (design section 4: the player's surface handles only tap to
 * play or pause and double tap on the left or right third to skip 10 seconds).
 *
 * A mouse click plays or pauses at once; a double click on a side then skips and puts the play state
 * back, as other players do. A touch tap waits for a possible second tap where one would mean
 * something, so a double tap never also pauses. Taps that keep coming on the same side keep skipping.
 */
export class VideoTaps {
  #press: TapPress | null = null;
  #last: { time: number; zone: TapZone; skipped: boolean } | null = null;
  #pending: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly actions: TapActions) {}

  down(press: TapPress): void {
    // a second finger makes it a pinch, which is never a tap; a press whose release went elsewhere
    // (a swipe that left the picture) is long past being a tap and is forgotten
    const held = this.#press;
    const pinch = !!held && held.pointerId !== press.pointerId && press.timeStamp - held.timeStamp <= TAP_MAX_MS;
    this.#press = pinch ? null : press;
  }

  /** Forgets a press that turned into something else (a second finger, a swipe taken by the viewer). */
  cancel(): void {
    this.#press = null;
  }

  /** Returns whether the press was a tap. */
  up(release: TapPress, context: TapContext): boolean {
    const press = this.#press;
    if (!press || press.pointerId !== release.pointerId) {
      return false;
    }
    this.#press = null;
    const moved = Math.hypot(release.clientX - press.clientX, release.clientY - press.clientY);
    if (moved > TAP_SLOP_PX || release.timeStamp - press.timeStamp > TAP_MAX_MS) {
      return false;
    }
    this.#tap(release, context);
    return true;
  }

  #tap({ pointerType, timeStamp }: TapPress, { zone, canSkip, middleDouble }: TapContext) {
    const mouse = pointerType === 'mouse';
    const side = zone !== 'middle';
    const doubleMeans = side ? canSkip : middleDouble;
    const last = this.#last;
    const isDouble = doubleMeans && !!last && last.zone === zone && timeStamp - last.time <= DOUBLE_TAP_MS;

    if (isDouble) {
      this.#clearPending();
      if (mouse && !last.skipped) {
        this.actions.toggle(); // the first click played or paused; a double click leaves that as it was
      }
      if (side) {
        this.actions.skip(zone === 'back' ? -VIDEO_SKIP_SECONDS : VIDEO_SKIP_SECONDS);
        this.#last = { time: timeStamp, zone, skipped: true };
      } else {
        this.#last = null;
      }
      return;
    }

    if (this.#pending !== undefined) {
      this.#clearPending();
      this.actions.toggle(); // the earlier single tap still counts
    }
    this.#last = doubleMeans ? { time: timeStamp, zone, skipped: false } : null;
    if (mouse || !doubleMeans) {
      this.actions.toggle();
      return;
    }
    this.#pending = setTimeout(() => {
      this.#pending = undefined;
      this.actions.toggle();
    }, DOUBLE_TAP_MS);
  }

  #clearPending() {
    clearTimeout(this.#pending);
    this.#pending = undefined;
  }

  destroy(): void {
    this.#clearPending();
    this.#press = null;
    this.#last = null;
  }
}

/**
 * After a pointer or touch press on a player control, focus goes back to the viewer frame, so the
 * next arrow key moves between items (design section 4). Outside the viewer the control lets go.
 */
export const returnFocusToViewer = (from: Element): void => {
  const frame = from.closest<HTMLElement>('#frameleaf-asset-viewer');
  if (frame) {
    frame.focus({ preventScroll: true });
    return;
  }
  const active = from.ownerDocument.activeElement;
  if (active instanceof HTMLElement && from.contains(active)) {
    active.blur();
  }
};
