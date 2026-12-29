<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import PrintsCropFrame from '$lib/components/frameleaf/prints/PrintsCropFrame.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import type { PrintCrop, PrintProduct } from '$lib/frameleaf/prints/api';
  import { DEFAULT_CROP } from '$lib/frameleaf/prints/prints';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { Icon } from '@frameleaf/ui';
  import { mdiFitToPageOutline, mdiPhoneRotateLandscape } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  type LineChange = Partial<{ sizeId: string; optionId: string; quantity: number; crop: PrintCrop }>;

  /** Crop, fit, turn, size, finish and copies for one photo (the mock's crop step and basket Edit dialog). */
  let {
    photo,
    product,
    line,
    money,
    centre = false,
    copies = true,
    onChange,
  }: {
    photo: Pick<PrintPhoto, 'image' | 'name' | 'width' | 'height'>;
    product: PrintProduct;
    line: { sizeId?: string; optionId?: string; quantity: number; crop?: PrintCrop };
    money: (cents: number) => string;
    centre?: boolean;
    copies?: boolean;
    onChange: (change: LineChange) => void;
  } = $props();

  const crop = $derived(line.crop ?? DEFAULT_CROP);
  const size = $derived(product.sizes.find((entry) => entry.id === line.sizeId) ?? product.sizes[0]);
  const setCrop = (change: Partial<PrintCrop>) => onChange({ crop: { ...crop, ...change } });
  const ids = $props.id();
</script>

{#if size}
  <PrintsCropFrame
    src={photo.image}
    alt={photo.name}
    width={photo.width}
    height={photo.height}
    paper={size}
    {crop}
    onChange={setCrop}
  />
{/if}
<div class="pb-crop-tools">
  <PrintsChoice
    label={$t('frameleaf_prints_fit_label')}
    value={crop.fit}
    onChange={(fit) => setCrop({ fit })}
    options={[
      { value: 'fill', label: $t('frameleaf_prints_fill_paper') },
      { value: 'fit', label: $t('frameleaf_prints_fit_whole') },
    ]}
  />
  <Button onclick={() => setCrop({ turn: crop.turn ? 0 : 90, x: 50, y: 50 })}
    ><Icon icon={mdiPhoneRotateLandscape} size="18" aria-hidden={true} />{$t('frameleaf_prints_turn_paper')}</Button
  >
  {#if centre}
    <Button onclick={() => setCrop({ x: 50, y: 50 })}
      ><Icon icon={mdiFitToPageOutline} size="18" aria-hidden={true} />{$t('frameleaf_prints_centre')}</Button
    >
  {/if}
</div>
<div class="pb-line-options">
  <label for="{ids}-size"
    >{$t('frameleaf_prints_size')}
    <select
      id="{ids}-size"
      value={line.sizeId ?? size?.id}
      onchange={(event) => onChange({ sizeId: event.currentTarget.value })}
    >
      {#each product.sizes as entry (entry.id)}
        <option value={entry.id}>{entry.label} · {money(entry.price)}</option>
      {/each}
    </select>
  </label>
  <label for="{ids}-option"
    >{product.optionLabel}
    <select
      id="{ids}-option"
      value={line.optionId ?? product.options[0]?.id}
      onchange={(event) => onChange({ optionId: event.currentTarget.value })}
    >
      {#each product.options as entry (entry.id)}
        <option value={entry.id}>{entry.label}</option>
      {/each}
    </select>
  </label>
  {#if copies}
    <div class="pb-field">
      <span>{$t('frameleaf_prints_copies')}</span>
      <PrintsQty
        value={line.quantity}
        onChange={(quantity) => onChange({ quantity })}
        label={$t('frameleaf_prints_copies')}
      />
    </div>
  {/if}
</div>
