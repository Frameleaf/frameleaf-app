<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiCheck } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** A flow's heading: the way back, the title and its numbered steps (mock `FlowHead`). */
  let {
    back,
    backLabel,
    title,
    steps = [],
    at = 0,
    children,
  }: {
    back: () => void;
    backLabel: string;
    title: string;
    steps?: string[];
    at?: number;
    children?: Snippet;
  } = $props();
</script>

<header class="pb-flow-head">
  <button type="button" class="pb-back" onclick={back}
    ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{backLabel}</button
  >
  <div class="pb-flow-title">
    <h1>{title}</h1>
    {#if steps.length > 0}
      <ol class="pb-steps" aria-label={$t('frameleaf_prints_steps')}>
        {#each steps as label, index (label)}
          <li aria-current={index === at ? 'step' : undefined} class:is-done={index < at}>
            <span
              >{#if index < at}<Icon icon={mdiCheck} size="14" aria-hidden={true} />{:else}{index + 1}{/if}</span
            >{label}
          </li>
        {/each}
      </ol>
    {/if}
    {@render children?.()}
  </div>
</header>
