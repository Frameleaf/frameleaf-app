<script lang="ts">
  /** The times someone appears, as chips that jump there; past `max` a "+n" chip shows the rest. */
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { timeChips } from '$lib/frameleaf/video-understanding.svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    times: number[];
    max?: number;
    /** "Jump to 0:12" in the viewer, "Open at 0:12" where it opens the video. */
    opens?: boolean;
    onpick: (ms: number) => void;
  };

  let { times, max = Infinity, opens = false, onpick }: Props = $props();

  let all = $state(false);
  // a different list of times starts folded again
  const timesKey = $derived(times.join(','));
  $effect.pre(() => {
    void timesKey;
    all = false;
  });
  const chips = $derived(timeChips(times, all ? Infinity : max));
</script>

<span class="chips">
  {#each chips.shown as ms, index (`${ms}:${index}`)}
    {@const time = formatMomentTime(ms)}
    <button
      type="button"
      class="chip"
      aria-label={$t(opens ? 'frameleaf_video_open_at' : 'frameleaf_video_jump_to', { values: { time } })}
      onclick={(event) => {
        event.stopPropagation();
        onpick(ms);
      }}>{time}</button
    >
  {/each}
  {#if chips.more > 0}
    <button
      type="button"
      class="chip more"
      aria-label={$t('frameleaf_video_more_times', { values: { count: chips.more } })}
      onclick={(event) => {
        event.stopPropagation();
        all = true;
      }}>+{chips.more}</button
    >
  {/if}
</span>

<style>
  .chips {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .chip {
    min-width: 44px;
    min-height: 28px;
    padding: 0 var(--fl-space-2);
    border: 1px solid var(--vu-line, var(--fl-border));
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--vu-text, var(--fl-text));
    font: inherit;
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition:
      background-color var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  .chip:hover {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
  }
  .chip.more {
    color: var(--vu-muted, var(--fl-muted));
  }
  .chip:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  @media (max-width: 700px) {
    .chip {
      min-width: 52px;
      min-height: 44px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .chip {
      transition: none;
    }
  }
</style>
