<script lang="ts">
  /**
   * The top of setup in Frameleaf 2.0: the logo, the language, and the chapters as a row of bars. The bar of the
   * chapter you are in fills up as you go through its steps. The same chapters, steps and way back as the classic rail.
   */
  import Look2Logo from '$lib/components/frameleaf/look2/Look2Logo.svelte';
  import { setupChapters, type SetupStep } from '$lib/frameleaf/first-run-setup';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  type Props = {
    corner?: Snippet;
    /** The way through setup; the welcome and the sign-in before it have none. */
    way?: { steps: readonly SetupStep[]; step: number; reached: number; go: (step: number) => void };
  };
  const { corner, way }: Props = $props();

  const current = $derived(way?.steps[way.step]);
  const here = $derived(setupChapters.findIndex(({ id }) => id === current?.chapter));
</script>

<header class="su2-top">
  <div class="su2-brand">
    <span class="su2-logo" role="img" aria-label="Frameleaf"><Look2Logo /></span>
    {#if corner}<div class="su2-corner">{@render corner()}</div>{/if}
  </div>
  {#if way && current}
    <nav class="su2-chapters" aria-label={$t('frameleaf_setup_chapters')}>
      <ol>
        {#each setupChapters as chapter, position (chapter.id)}
          {@const inside = way.steps.filter((step) => step.chapter === chapter.id)}
          {@const first = way.steps.findIndex((step) => step.chapter === chapter.id)}
          {@const filled = position < here ? 1 : position > here ? 0 : (inside.indexOf(current) + 1) / inside.length}
          <li data-now={position === here || undefined}>
            <button
              type="button"
              aria-current={position === here ? 'step' : undefined}
              disabled={first < 0 || first > way.reached || position === here}
              onclick={() => way.go(first)}
            >
              <i aria-hidden="true"><b style:width="{filled * 100}%"></b></i>
              <span>{$t(chapter.label)}</span>
              {#if position < here}<span class="su2-said">{$t('frameleaf_setup_tool_done')}</span>{/if}
            </button>
            {#if position === here}
              <ul class="su2-said">
                {#each inside.filter(({ id }) => id !== 'welcome' && id !== 'admin-sign-in') as step (step.id)}
                  <li aria-current={step.id === current.id ? 'true' : undefined}>{$t(step.title)}</li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ol>
    </nav>
  {/if}
</header>
