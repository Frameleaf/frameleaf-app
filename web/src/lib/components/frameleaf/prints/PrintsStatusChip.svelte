<script lang="ts">
  import { knownStatus } from '$lib/frameleaf/prints/prints';
  import { t } from '$lib/frameleaf/american';

  let { status }: { status: string } = $props();
  const known = $derived(knownStatus(status));
  const label = $derived(
    {
      ordered: $t('frameleaf_prints_status_ordered'),
      printing: $t('frameleaf_prints_status_printing'),
      shipped: $t('frameleaf_prints_status_shipped'),
      delivered: $t('frameleaf_prints_status_delivered'),
      problem: $t('frameleaf_prints_status_problem'),
      reprint: $t('frameleaf_prints_status_reprint'),
    }[known],
  );
</script>

<span
  class="pb-status"
  class:is-printing={known === 'printing'}
  class:is-shipped={known === 'shipped'}
  class:is-delivered={known === 'delivered'}
  class:is-problem={known === 'problem'}
  class:is-reprint={known === 'reprint'}>{label}</span
>
