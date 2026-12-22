<script lang="ts">
  /**
   * The video player's one slider (viewer rewrite, design sections 4 and 5), used for the seek bar and
   * the volume. A pointer drags it; the keyboard steps it only when the keyboard focused it, and a
   * pointer press hands focus back to the viewer frame on release, so the next arrow key moves
   * between items instead of nudging the slider.
   */
  import { returnFocusToViewer } from '$lib/frameleaf/video-controls';
  import type { Snippet } from 'svelte';

  /** Keys held this long without another press end a keyboard change (a streamed video seeks then). */
  const KEY_COMMIT_MS = 750;

  interface Props {
    value: number;
    max: number;
    label: string;
    valuetext: string;
    /** One arrow key press. */
    step: number;
    /** One Page Up or Page Down press. */
    pageStep?: number;
    variant?: 'seek' | 'volume';
    /** Every change while dragging or stepping. */
    oninput: (value: number) => void;
    /** The end of a drag, or of a run of key presses. */
    oncommit?: (value: number) => void;
    /** Where the pointer is over the slider, or null once it leaves. */
    onhover?: (value: number | null) => void;
    /** A pointer or focus reaches the slider (the seek bar reads its preview thumbnails then). */
    onapproach?: () => void;
    /** A change drops an arrow-key value still waiting to commit (the media under the bar changed). */
    resetKey?: unknown;
    children?: Snippet;
  }

  const {
    value,
    max,
    label,
    valuetext,
    step,
    pageStep = step * 10,
    variant = 'seek',
    oninput,
    oncommit,
    onhover,
    onapproach,
    resetKey,
    children,
  }: Props = $props();

  let track = $state<HTMLElement>();
  let dragPointer: number | null = null;
  let pointerPressed = false;
  let keyboardFocused = $state(false);
  let keyTimer: ReturnType<typeof setTimeout> | undefined;
  let keyValue: number | undefined;

  const clamp = (next: number) => Math.min(Math.max(next, 0), Math.max(max, 0));
  const percent = $derived(max > 0 ? (clamp(value) / max) * 100 : 0);

  const valueAt = (clientX: number) => {
    const box = track?.getBoundingClientRect();
    if (!box || box.width <= 0) {
      return clamp(value);
    }
    return clamp(((clientX - box.left) / box.width) * max);
  };

  const onpointerdown = (event: PointerEvent) => {
    if (event.button > 0) {
      return;
    }
    clearTimeout(keyTimer);
    keyTimer = undefined;
    keyValue = undefined;
    pointerPressed = true;
    dragPointer = event.pointerId;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    oninput(valueAt(event.clientX));
  };

  const onpointermove = (event: PointerEvent) => {
    const at = valueAt(event.clientX);
    onhover?.(at);
    if (dragPointer === event.pointerId) {
      oninput(at);
    }
  };

  const endDrag = (event: PointerEvent) => {
    if (dragPointer !== event.pointerId) {
      return;
    }
    const element = event.currentTarget as HTMLElement;
    dragPointer = null;
    pointerPressed = false;
    element.releasePointerCapture?.(event.pointerId);
    oncommit?.(event.type === 'pointercancel' ? clamp(value) : valueAt(event.clientX));
    if (event.pointerType !== 'mouse') {
      onhover?.(null);
    }
    returnFocusToViewer(element);
  };

  const commitKeys = () => {
    clearTimeout(keyTimer);
    keyTimer = undefined;
    if (keyValue !== undefined) {
      const committed = keyValue;
      keyValue = undefined;
      oncommit?.(committed);
    }
  };

  const onkeydown = (event: KeyboardEvent) => {
    if (!keyboardFocused || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const from = keyValue ?? clamp(value);
    const next = (
      {
        ArrowLeft: from - step,
        ArrowDown: from - step,
        ArrowRight: from + step,
        ArrowUp: from + step,
        PageDown: from - pageStep,
        PageUp: from + pageStep,
        Home: 0,
        End: max,
      } as Record<string, number>
    )[event.key];
    if (next === undefined) {
      return;
    }
    // the slider's keys are its own: not the viewer's arrows, nor the video's Shift + arrow steps
    event.preventDefault();
    event.stopPropagation();
    keyValue = clamp(next);
    oninput(keyValue);
    clearTimeout(keyTimer);
    keyTimer = setTimeout(commitKeys, KEY_COMMIT_MS);
  };

  const onfocus = () => {
    keyboardFocused = !pointerPressed;
    onapproach?.();
  };

  const onblur = () => {
    keyboardFocused = false;
    commitKeys();
  };

  $effect(() => () => clearTimeout(keyTimer));
  $effect(() => {
    void resetKey;
    clearTimeout(keyTimer);
    keyTimer = undefined;
    keyValue = undefined;
  });
</script>

<div
  class="fl-video-slider {variant}"
  class:keyboard={keyboardFocused}
  role="slider"
  tabindex="0"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={Math.round(max)}
  aria-valuenow={Math.round(clamp(value))}
  aria-valuetext={valuetext}
  aria-orientation="horizontal"
  {onpointerdown}
  {onpointermove}
  onpointerup={endDrag}
  onpointercancel={endDrag}
  onpointerenter={() => onapproach?.()}
  onpointerleave={() => dragPointer === null && onhover?.(null)}
  {onkeydown}
  {onfocus}
  {onblur}
>
  <div class="track" bind:this={track}>
    <div class="fill" style:width="{percent}%"></div>
    <div class="thumb" style:left="{percent}%"></div>
  </div>
  {@render children?.()}
</div>

<style>
  /* Mock `video-controls.css` `.vc-seek input`: a 4px track, white played part, a 14px thumb. */
  .fl-video-slider {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    height: 24px;
    padding-inline: var(--fl-space-2);
    cursor: pointer;
    touch-action: none;
    outline: none;
  }

  .fl-video-slider.volume {
    width: 84px;
  }

  .track {
    position: relative;
    width: 100%;
    height: 4px;
    border-radius: var(--fl-radius-xs);
    background: rgb(255 255 255 / 30%);
    transition: height var(--fl-motion-fast) ease;
  }

  .fl-video-slider:hover .track {
    height: 6px;
  }

  .fill {
    height: 100%;
    border-radius: inherit;
    background: var(--fl-viewer-text);
  }

  .thumb {
    position: absolute;
    top: 50%;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--fl-viewer-text);
    box-shadow: 0 1px 3px rgb(0 0 0 / 40%);
    transform: translate(-50%, -50%);
  }

  .fl-video-slider.keyboard:focus-visible .track {
    outline: 2px solid var(--fl-viewer-text);
    outline-offset: var(--fl-space-1);
  }

  @media (pointer: coarse) {
    .fl-video-slider.seek {
      height: var(--fl-control-height);
    }
  }
</style>
