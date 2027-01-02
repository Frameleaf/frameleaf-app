<script lang="ts">
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import { pickOption, valueLabel, type StoreProduct, type StoreVariant } from '$lib/frameleaf/prints/design-store';

  /** A product's sizes, colours and finishes; a long list without colours is a menu (phones). */
  let {
    product,
    variant,
    unitSystem,
    onVariant,
  }: { product: StoreProduct; variant: StoreVariant; unitSystem: string; onVariant: (id: string) => void } = $props();

  const MENU = 12;
  const pick = (option: string, value: string) => onVariant(pickOption(product, variant, option, value).id);
</script>

{#each product.options as option (option.id)}
  {@const values = option.values.filter(({ id }) => product.variants.some(({ options }) => options[option.id] === id))}
  {#if values.length === 1}
    <p><b>{option.label}</b> {valueLabel(values[0], unitSystem)[0]}</p>
  {:else if values.length > MENU}
    <label class="pb-field">
      {option.label}
      <select
        class="pb-select"
        value={variant.options[option.id]}
        onchange={(event) => pick(option.id, event.currentTarget.value)}
      >
        {#each values as value (value.id)}<option value={value.id}>{valueLabel(value, unitSystem)[0]}</option>{/each}
      </select>
    </label>
  {:else}
    <div class="pb-pick">
      <b>{option.label}</b>
      <PrintsChoice
        wrap
        label={option.label}
        value={variant.options[option.id]}
        options={values.map((value) => {
          const [label, detail] = valueLabel(value, unitSystem);
          return { value: value.id, label, detail, hex: value.hex };
        })}
        onChange={(value) => pick(option.id, value)}
      />
    </div>
  {/if}
{/each}
