<script lang="ts">
  /**
   * On-video Spoken Words & Moments Overlay with a persistent preference toggle.
   *
   * Reads real server video moments via `getVideoMoments({ id: assetId })`, renders a quiet floating
   * caption + clickable cue strip above the video scrubber when enabled, and persists the on/off
   * toggle in localStorage across all videos without affecting the info panel.
   */
  import {
    buildSpokenOverlayCues,
    formatCueTime,
    readSpokenOverlayEnabled,
    SPOKEN_OVERLAY_EVENT,
    writeSpokenOverlayEnabled,
    type SpokenOverlayCue,
  } from '$lib/frameleaf/video-spoken-overlay';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getVideoMoments } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClosedCaption, mdiClosedCaptionOutline, mdiCreation } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    assetId: string;
    currentTime?: number;
    onSeek: (seconds: number) => void;
    /** Renders either the floating strip over the scrubber or the compact toggle button in the control bar. */
    slot: 'strip' | 'toggle';
  };

  let { assetId, currentTime = 0, onSeek, slot }: Props = $props();

  let enabled = $state(readSpokenOverlayEnabled());
  let cues = $state<SpokenOverlayCue[]>([]);
  let activeCueId = $state<string | null>(null);
  let activeCueFromTime: number | null = null;

  onMount(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      enabled = typeof detail === 'boolean' ? detail : readSpokenOverlayEnabled();
    };
    addEventListener(SPOKEN_OVERLAY_EVENT, sync);
    addEventListener('storage', sync);
    return () => {
      removeEventListener(SPOKEN_OVERLAY_EVENT, sync);
      removeEventListener('storage', sync);
    };
  });

  $effect(() => {
    const isSharedLink = Boolean(authManager.params?.key || authManager.params?.slug);
    if (slot !== 'strip' || !assetId || !enabled || !authManager.authenticated || isSharedLink) {
      cues = [];
      activeCueId = null;
      activeCueFromTime = null;
      return;
    }
    let alive = true;
    cues = [];
    activeCueId = null;
    activeCueFromTime = null;
    void getVideoMoments({ id: assetId })
      .then((response) => {
        if (!alive) {
          return;
        }
        cues = buildSpokenOverlayCues(response.moments);
      })
      .catch(() => {
        if (alive) {
          cues = [];
        }
      });
    return () => {
      alive = false;
    };
  });

  const timeBasedCue = $derived.by(() => {
    if (cues.length === 0) {
      return null;
    }
    let latest: SpokenOverlayCue = cues[0];
    for (const cue of cues) {
      if (cue.timeSeconds <= currentTime + 0.5) {
        latest = cue;
      }
    }
    return latest;
  });

  $effect(() => {
    const selectedId = activeCueId;
    const now = currentTime;
    const natural = timeBasedCue;
    if (!selectedId || now === activeCueFromTime) {
      return;
    }
    const clicked = cues.find((cue) => cue.id === selectedId);
    if (!clicked || natural?.id === selectedId || Math.abs(now - clicked.timeSeconds) > 0.75) {
      activeCueId = null;
      activeCueFromTime = null;
    }
  });

  const currentCue = $derived.by(() => {
    if (cues.length === 0) {
      return null;
    }
    if (activeCueId) {
      const explicit = cues.find((cue) => cue.id === activeCueId);
      if (explicit) {
        return explicit;
      }
    }
    return timeBasedCue;
  });

  const toggle = () => {
    const next = !enabled;
    enabled = next;
    writeSpokenOverlayEnabled(next);
  };
</script>

{#if slot === 'toggle'}
  <button
    type="button"
    class="fl-spoken-toggle"
    class:is-on={enabled}
    aria-pressed={enabled}
    aria-label={enabled ? $t('frameleaf_video_spoken_hide') : $t('frameleaf_video_spoken_show')}
    title={enabled ? $t('frameleaf_video_spoken_hide') : $t('frameleaf_video_spoken_show')}
    data-testid="frameleaf-video-spoken-toggle"
    onclick={toggle}
  >
    <Icon icon={enabled ? mdiClosedCaption : mdiClosedCaptionOutline} size="18" aria-hidden />
    <span>{$t('frameleaf_video_spoken_words')}</span>
  </button>
{:else if enabled && cues.length > 0}
  <div
    class="fl-spoken-strip"
    aria-label={$t('frameleaf_video_spoken_strip')}
    data-testid="frameleaf-video-spoken-strip"
  >
    {#if currentCue}
      <div class="fl-spoken-subtitle" role="status">
        {currentCue.quote}
      </div>
    {/if}
    <div class="fl-spoken-chips">
      {#each cues as cue (cue.id)}
        {@const active = currentCue?.id === cue.id}
        <button
          type="button"
          class="fl-spoken-chip"
          class:is-moment={cue.isMoment}
          class:is-active={active}
          onclick={() => {
            activeCueId = cue.id;
            activeCueFromTime = currentTime;
            onSeek(cue.timeSeconds);
          }}
        >
          {#if cue.isMoment}
            <Icon icon={mdiCreation} size="12" aria-hidden />
          {/if}
          <span>{formatCueTime(cue.timeSeconds)} · {cue.label}</span>
        </button>
      {/each}
    </div>
  </div>
{/if}

<style>
  .fl-spoken-strip {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-2);
  }
  .fl-spoken-subtitle {
    align-self: center;
    max-width: 90%;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 84%, transparent);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    font-weight: 500;
    text-align: center;
  }
  .fl-spoken-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .fl-spoken-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1) var(--fl-space-2);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-control-compact);
    background: color-mix(in srgb, var(--fl-viewer-panel) 84%, transparent);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }
  .fl-spoken-chip.is-active {
    background: var(--fl-accent-soft);
    border-color: var(--fl-accent);
    color: var(--fl-on-material-accent);
  }
  .fl-spoken-chip.is-moment {
    background: var(--fl-ai-soft);
    border-color: var(--fl-ai);
    color: var(--fl-ai-ink);
  }
  .fl-spoken-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 30px;
    min-height: 0;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-panel) 72%, transparent);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background-color var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-spoken-toggle.is-on {
    background: var(--fl-accent-soft);
    border-color: var(--fl-accent);
    color: var(--fl-on-material-accent);
  }
  /* A phone's control row has no room for the label; the button keeps its spoken name. */
  @media (max-width: 700px) {
    .fl-spoken-toggle {
      padding: 0 var(--fl-space-2);
    }
    .fl-spoken-toggle span {
      display: none;
    }
  }
</style>
