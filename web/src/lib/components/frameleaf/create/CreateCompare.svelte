<script lang="ts">
  /**
   * FL-1082: before and after (prototype `Compare`). Drag the divider, or hold the button to see the original.
   * `after` is the style's stand-in while choosing, and the restyled photo once it is made.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeftRight, mdiEyeOutline } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let { beforeSrc, after }: { beforeSrc: string; after: Snippet } = $props();

  let at = $state(50);
  let original = $state(false);
  const show = () => (original = true);
  const hide = () => (original = false);
</script>

<div class="crt-compare-wrap">
  <div class="crt-compare" class:is-original={original} style:--cr-at="{at}%">
    {@render after()}
    <span class="crt-compare-before"><img src={beforeSrc} alt="" draggable="false" /></span>
    {#if original}
      <span class="crt-compare-tag is-before">{$t('frameleaf_create_compare_original')}</span>
    {:else}
      <span class="crt-compare-tag is-before">{$t('frameleaf_create_compare_before')}</span>
      <span class="crt-compare-tag is-after">{$t('frameleaf_create_compare_after')}</span>
      <span class="crt-compare-line" aria-hidden="true">
        <span><Icon icon={mdiArrowLeftRight} size="16" aria-hidden /></span>
      </span>
    {/if}
    <input type="range" min="0" max="100" bind:value={at} aria-label={$t('frameleaf_create_compare_label')} />
  </div>
  <button
    type="button"
    class="crt-hold"
    aria-pressed={original}
    onpointerdown={show}
    onpointerup={hide}
    onpointerleave={hide}
    onpointercancel={hide}
    onkeydown={(event) => {
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        show();
      }
    }}
    onkeyup={hide}
    onblur={hide}
  >
    <Icon icon={mdiEyeOutline} size="16" aria-hidden />
    {$t('frameleaf_create_hold_original')}
  </button>
</div>
