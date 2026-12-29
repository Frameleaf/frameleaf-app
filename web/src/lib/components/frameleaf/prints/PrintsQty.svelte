<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiMinus, mdiPlus } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /** A count with one-fewer and one-more buttons (mock `Qty`). */
  let {
    value,
    onChange,
    label,
    min = 1,
    max = 99,
    step = 1,
    lessLabel,
    moreLabel,
  }: {
    value: number;
    onChange: (value: number) => void;
    label: string;
    min?: number;
    max?: number;
    step?: number;
    lessLabel?: string;
    moreLabel?: string;
  } = $props();
</script>

<span class="pb-qty" role="group" aria-label={label}>
  <button
    type="button"
    aria-label={lessLabel ?? $t('frameleaf_prints_one_fewer')}
    disabled={value <= min}
    onclick={() => onChange(Math.max(min, value - step))}><Icon icon={mdiMinus} size="16" aria-hidden={true} /></button
  >
  <output aria-live="polite">{value}</output>
  <button
    type="button"
    aria-label={moreLabel ?? $t('frameleaf_prints_one_more')}
    disabled={value >= max}
    onclick={() => onChange(Math.min(max, value + step))}><Icon icon={mdiPlus} size="16" aria-hidden={true} /></button
  >
</span>
