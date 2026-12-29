<script lang="ts">
  import type { PrintOrder } from '$lib/frameleaf/prints/api';
  import { formatDay } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /** The four steps an order goes through (mock `Timeline`), as the server reports them. */
  let { order, compact = false }: { order: PrintOrder; compact?: boolean } = $props();
  const stepLabel = (id: string) =>
    ({
      ordered: $t('frameleaf_prints_status_ordered'),
      printing: $t('frameleaf_prints_status_printing'),
      shipped: $t('frameleaf_prints_status_shipped'),
      delivered: $t('frameleaf_prints_status_delivered'),
    })[id] ?? id;
</script>

<ol
  class="pb-timeline"
  class:is-compact={compact}
  aria-label={$t('frameleaf_prints_order_progress', { values: { number: order.number } })}
>
  {#each order.timeline as step (step.id)}
    <li
      class:is-done={step.state === 'done'}
      class:is-current={step.state === 'current'}
      class:is-waiting={step.state === 'waiting'}
      aria-current={step.state === 'current' ? 'step' : undefined}
    >
      <span class="pb-dot"
        >{#if step.state === 'done'}<Icon icon={mdiCheck} size="12" aria-hidden={true} />{/if}</span
      >
      <strong>{stepLabel(step.id)}</strong>
      {#if !compact}
        <small
          >{step.at ? formatDay(step.at, $locale) : step.state === 'current' ? $t('frameleaf_prints_now') : ''}</small
        >
      {/if}
    </li>
  {/each}
</ol>
