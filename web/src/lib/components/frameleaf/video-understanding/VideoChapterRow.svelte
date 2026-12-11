<script lang="ts">
  /**
   * One chapter in Info: its picture, start time, title and caption; the playing one is tinted and
   * marked "Playing". A pencil (on hover or focus, always on touch) renames the title only (owner
   * decision 3); a renamed chapter offers "Use Frameleaf’s title".
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import VideoFrame from '$lib/components/frameleaf/video-understanding/VideoFrame.svelte';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import type { VideoChapterDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiPencilOutline } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    assetId: string;
    chapter: VideoChapterDto;
    playing: boolean;
    canRename: boolean;
    onseek: (ms: number) => void;
  };

  let { assetId, chapter, playing, canRename, onseek }: Props = $props();

  let editing = $state(false);
  let text = $state('');
  let saving = $state(false);
  let field = $state<HTMLInputElement>();

  const edit = async () => {
    text = chapter.title;
    editing = true;
    await tick();
    field?.focus();
    field?.select();
  };

  const save = async (title: string | null) => {
    if (saving) {
      return;
    }
    saving = true;
    try {
      await videoUnderstanding.rename(assetId, chapter.id, title);
      editing = false;
    } catch (error) {
      handleError(error, $t('frameleaf_video_rename_failed'));
    } finally {
      saving = false;
    }
  };

  const onkeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && text.trim()) {
      event.preventDefault();
      event.stopPropagation();
      void save(text.trim());
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      editing = false;
    }
  };
</script>

{#if editing}
  <li class="chapter is-editing">
    <label>
      <span>{$t('frameleaf_video_chapter_title')}</span>
      <input bind:this={field} bind:value={text} type="text" maxlength="200" {onkeydown} />
    </label>
    <div class="actions">
      <Button variant="primary" disabled={!text.trim() || saving} onclick={() => void save(text.trim())}>
        {$t('save')}
      </Button>
      <Button onclick={() => (editing = false)}>{$t('cancel')}</Button>
      {#if chapter.renamed}
        <Button variant="quiet" disabled={saving} onclick={() => void save(null)}>
          {$t('frameleaf_video_use_frameleaf_title')}
        </Button>
      {/if}
    </div>
  </li>
{:else}
  <li class="chapter" class:is-current={playing}>
    <button
      type="button"
      class="main"
      aria-current={playing ? 'true' : undefined}
      onclick={() => onseek(chapter.startMs)}
    >
      <span class="picture"><VideoFrame {assetId} ms={chapter.startMs + 2000} /></span>
      <span class="text">
        <span class="meta">
          {formatMomentTime(chapter.startMs)}
          {#if playing}<em>{$t('frameleaf_video_playing')}</em>{/if}
        </span>
        <strong>{chapter.title}</strong>
        {#if chapter.caption}<small>{chapter.caption}</small>{/if}
      </span>
    </button>
    {#if canRename}
      <button
        type="button"
        class="rename"
        aria-label={$t('frameleaf_video_rename_chapter_named', { values: { title: chapter.title } })}
        title={$t('frameleaf_video_rename_chapter')}
        onclick={() => void edit()}
      >
        <Icon icon={mdiPencilOutline} size="16" aria-hidden />
      </button>
    {/if}
  </li>
{/if}

<style>
  .chapter {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-1);
    margin-inline: calc(var(--fl-space-2) * -1);
    border-radius: var(--fl-radius-card);
  }
  .chapter:hover {
    background: color-mix(in srgb, var(--fl-text) 5%, transparent);
  }
  .chapter.is-current {
    background: var(--fl-accent-soft);
  }
  .main {
    display: flex;
    flex: 1;
    align-items: flex-start;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-card);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .picture {
    flex: none;
    width: 88px;
    aspect-ratio: 16 / 9;
    overflow: hidden;
    border-radius: var(--fl-radius-sm);
  }
  .text {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .meta {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .meta em {
    color: var(--fl-accent);
    font-style: normal;
    font-weight: 600;
  }
  .text strong {
    font-weight: 600;
    line-height: 1.35;
  }
  .text small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  .rename {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    margin: var(--fl-space-2) var(--fl-space-1) 0 0;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-muted);
    cursor: pointer;
    opacity: 0;
  }
  .rename:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .chapter:hover .rename,
  .chapter:focus-within .rename {
    opacity: 1;
  }
  @media (hover: none) {
    .rename {
      opacity: 1;
    }
  }
  .main:focus-visible,
  .rename:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .chapter.is-editing {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    background: color-mix(in srgb, var(--fl-text) 5%, transparent);
  }
  label {
    display: grid;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  input {
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
  }
  input:focus {
    outline: 0;
    border-color: var(--fl-accent);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  @media (max-width: 700px) {
    .rename {
      width: 44px;
      height: 44px;
      margin-top: var(--fl-space-1);
    }
    input {
      min-height: 44px;
    }
  }
</style>
