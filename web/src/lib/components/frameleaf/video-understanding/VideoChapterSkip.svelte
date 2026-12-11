<script lang="ts">
  /** Previous or next chapter, after Play (owner decisions 9 and 10). Next is dimmed on the last chapter. */
  import { nextChapterStart, previousChapterStart } from '$lib/frameleaf/video-understanding.svelte';
  import type { VideoChapterDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiSkipNext, mdiSkipPrevious } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    direction: 'previous' | 'next';
    chapters: VideoChapterDto[];
    timeMs: number;
    onseek: (ms: number) => void;
  };

  let { direction, chapters, timeMs, onseek }: Props = $props();

  const target = $derived(
    direction === 'next' ? nextChapterStart(chapters, timeMs) : previousChapterStart(chapters, timeMs),
  );
  const label = $derived(
    $t(direction === 'next' ? 'frameleaf_video_next_chapter' : 'frameleaf_video_previous_chapter'),
  );
</script>

<button
  type="button"
  class="skip"
  aria-label={label}
  title="{label} ({direction === 'next' ? 'Shift + →' : 'Shift + ←'})"
  disabled={target === null}
  onclick={() => target !== null && onseek(target)}
>
  <Icon icon={direction === 'next' ? mdiSkipNext : mdiSkipPrevious} size="20" aria-hidden />
</button>

<style>
  .skip {
    display: grid;
    flex: none;
    place-items: center;
    width: 36px;
    height: 36px;
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--media-primary-color, var(--fl-viewer-text));
    cursor: pointer;
  }
  .skip:hover:not(:disabled) {
    background: var(--media-control-hover-background, rgb(255 255 255 / 12%));
  }
  .skip:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .skip:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  @media (max-width: 700px), (pointer: coarse) {
    .skip {
      width: 44px;
      height: 44px;
    }
  }
</style>
