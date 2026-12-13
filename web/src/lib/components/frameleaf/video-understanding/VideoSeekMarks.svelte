<script lang="ts">
  /**
   * Over the seek bar (prototype `VuSeekLayer`): a thin white tick where each chapter after the
   * first starts, the part not read yet hatched, and a green line under the bar where the chosen
   * person is on screen.
   */
  import type { VideoChapterDto, VideoPersonDto } from '@frameleaf/sdk';

  type Props = {
    durationMs: number;
    chapters: VideoChapterDto[];
    /** How far the read has got while it is still going; null once read. */
    readUpToMs: number | null;
    chosen: VideoPersonDto | null;
  };

  let { durationMs, chapters, readUpToMs, chosen }: Props = $props();

  const percent = (ms: number) => `${Math.min(100, Math.max(0, (ms / durationMs) * 100))}%`;
</script>

{#if durationMs > 0}
  <div class="marks" aria-hidden="true">
    {#each chapters.slice(1) as chapter (chapter.id)}
      <span class="tick" style:left={percent(chapter.startMs)}></span>
    {/each}
    {#if readUpToMs !== null}
      <span class="unread" style:left={percent(readUpToMs)} data-testid="video-unread"></span>
    {/if}
    {#if chosen}
      <span class="presence" data-testid="video-presence">
        {#each chosen.appearances as appearance (appearance.startMs)}
          <span
            style:left={percent(appearance.startMs)}
            style:width="max(4px, {((appearance.endMs - appearance.startMs) / durationMs) * 100}%)"
          ></span>
        {/each}
      </span>
    {/if}
  </div>
{/if}

<style>
  .marks {
    position: absolute;
    inset: 0 0.5rem;
    pointer-events: none;
  }
  .tick {
    position: absolute;
    top: 50%;
    width: 2px;
    height: 12px;
    margin: -6px 0 0 -1px; /* fl-tokens-allow: half the tick, to centre it */
    border-radius: 1px;
    background: #fff; /* fl-tokens-allow: sits over the video, in either theme */
    box-shadow: 0 0 0 1px rgb(0 0 0 / 45%); /* fl-tokens-allow: sits over the video, in either theme */
  }
  .unread {
    position: absolute;
    top: 50%;
    right: 0;
    height: 4px;
    margin-top: -2px; /* fl-tokens-allow: half the bar, to centre it */
    /* fl-tokens-allow: sits over the video, in either theme */
    background: repeating-linear-gradient(135deg, rgb(0 0 0 / 60%) 0 3px, transparent 3px 6px);
  }
  .presence {
    position: absolute;
    inset: calc(50% + 8px) 0 auto 0;
    height: 4px;
    border-radius: var(--fl-radius-pill);
    background: rgb(255 255 255 / 14%);
  }
  .presence > span {
    position: absolute;
    top: 0;
    height: 100%;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
  }
</style>
