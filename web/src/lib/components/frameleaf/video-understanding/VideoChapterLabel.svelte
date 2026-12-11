<script lang="ts">
  /** Beside the time: the chapter that is playing, on a pill that opens Info at the chapter list. */
  import type { VideoChapterDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiFormatListBulleted, mdiProgressClock } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    chapter: VideoChapterDto | null;
    /** While the video is still being read and no chapter is found here yet: how far it has got, 0 to 1. */
    readingProgress?: number | null;
    onopen: () => void;
  };

  let { chapter, readingProgress = null, onopen }: Props = $props();
</script>

{#if chapter}
  <button
    type="button"
    class="label"
    title={$t('frameleaf_video_show_chapters')}
    aria-label={$t('frameleaf_video_chapter_show', { values: { title: chapter.title } })}
    onclick={onopen}
  >
    <Icon icon={mdiFormatListBulleted} size="16" aria-hidden />
    <span>{chapter.title}</span>
  </button>
{:else if readingProgress !== null}
  <span class="note">
    <Icon icon={mdiProgressClock} size="16" aria-hidden />
    {$t('frameleaf_video_bar_reading', { values: { percent: Math.round(readingProgress * 100) } })}
  </span>
{/if}

<style>
  .label {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
    max-width: 22rem;
    min-height: 32px;
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: rgb(255 255 255 / 12%);
    color: var(--fl-viewer-text);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .label:hover {
    background: rgb(255 255 255 / 20%);
  }
  .label:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .label > :global(svg) {
    flex: none;
    opacity: 0.8;
  }
  .label > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    opacity: 0.85;
    white-space: nowrap;
  }
  @media (max-width: 700px) {
    .label {
      flex: 1 1 0;
      justify-content: center;
      max-width: none;
      min-height: 44px;
    }
  }
</style>
