import { tick } from 'svelte';
import { persisted } from 'svelte-persisted-store';
import { get, writable, type Readable } from 'svelte/store';
import {
  DEFAULT_SLIDESHOW_TRANSITION,
  slideshowTransitionSerializer,
  type SlideshowTransition,
} from '$lib/frameleaf/slideshow-transitions';

export enum SlideshowState {
  PlaySlideshow = 'play-slideshow',
  PauseSlideshow = 'pause-slideshow',
  StopSlideshow = 'stop-slideshow',
  None = 'none',
}

export enum SlideshowNavigation {
  Shuffle = 'shuffle',
  AscendingOrder = 'ascending-order',
  DescendingOrder = 'descending-order',
}

export enum SlideshowLook {
  Contain = 'contain',
  Cover = 'cover',
  BlurredBackground = 'blurred-background',
}

export enum SlideshowMetadataOverlayMode {
  DescriptionOnly = 'description-only',
  Full = 'full',
}

interface PulseSignalStore extends Readable<boolean> {
  set: (trigger: boolean) => void;
}

/** One-shot boolean signal store that pulses `true` then immediately resets to `false`. */
function createPulseSignal(): PulseSignalStore {
  const signal = writable<boolean>(false);
  return {
    subscribe: signal.subscribe,
    set(trigger: boolean) {
      if (!trigger) {
        return;
      }
      signal.set(true);
      signal.set(false);
    },
  };
}

/** Manages the slideshow settings popover visibility and focus restoration on close. */
function createSettingsSheetController() {
  const open = writable<boolean>(false);
  let returnFocusTarget: HTMLElement | undefined;

  const openSettings = (returnFocus?: HTMLElement | null): void => {
    const activeEl = typeof document === 'undefined' ? null : document.activeElement;
    returnFocusTarget = returnFocus ?? (activeEl instanceof HTMLElement ? activeEl : undefined);
    open.set(true);
  };

  const closeSettings = async ({ restoreFocus = true }: { restoreFocus?: boolean } = {}): Promise<void> => {
    const target = returnFocusTarget;
    returnFocusTarget = undefined;
    open.set(false);
    if (!restoreFocus) {
      return;
    }
    await tick();
    if (target?.isConnected) {
      target.focus();
    }
  };

  const toggleSettings = (returnFocus?: HTMLElement | null): void => {
    if (get(open)) {
      void closeSettings();
    } else {
      openSettings(returnFocus);
    }
  };

  return {
    settingsOpen: { subscribe: open.subscribe },
    openSettings,
    closeSettings,
    toggleSettings,
  };
}

function createSlideshowStore() {
  const settingsSheet = createSettingsSheetController();

  return {
    ...settingsSheet,
    restartProgress: createPulseSignal(),
    stopProgress: createPulseSignal(),
    slideshowNavigation: persisted<SlideshowNavigation>('slideshow-navigation', SlideshowNavigation.DescendingOrder),
    slideshowLook: persisted<SlideshowLook>('slideshow-look', SlideshowLook.Contain),
    slideshowState: writable<SlideshowState>(SlideshowState.None),
    slideshowDelay: persisted<number>('slideshow-delay', 5),
    showProgressBar: persisted<boolean>('slideshow-show-progressbar', true),
    slideshowTransition: persisted<SlideshowTransition>('slideshow-transition', DEFAULT_SLIDESHOW_TRANSITION, {
      serializer: slideshowTransitionSerializer,
    }),
    slideshowAutoplay: persisted<boolean>('slideshow-autoplay', true),
    slideshowRepeat: persisted<boolean>('slideshow-repeat', false),
    slideshowShowMetadataOverlay: persisted<boolean>('slideshow-show-metadata-overlay', false),
    slideshowMetadataOverlayMode: persisted<SlideshowMetadataOverlayMode>(
      'slideshow-metadata-overlay-mode',
      SlideshowMetadataOverlayMode.Full,
    ),
  };
}

export const slideshowStore = createSlideshowStore();
