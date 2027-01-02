<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import DesignColors from '$lib/components/frameleaf/prints/designer/DesignColors.svelte';
  import { t } from '$lib/frameleaf/american';
  import { INKS, printsSoft, type DesignImage, type DesignText } from '$lib/frameleaf/prints/design';
  import type { DesignEditor } from '$lib/frameleaf/prints/design.svelte';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiCheckCircleOutline, mdiTrashCanOutline } from '@mdi/js';

  /** What can be changed about the selected photo or words (mock `props`). */
  let {
    editor,
    photos,
    unprintable,
  }: {
    editor: DesignEditor;
    photos: Record<string, PrintPhoto | undefined>;
    /** The characters of this side no lettering has, as the server found them at the last save. */
    unprintable: string;
  } = $props();

  const MAX_WORDS = 500;
  const element = $derived(editor.element);
  const photo = $derived(element?.t === 'image' && element.assetId ? photos[element.assetId] : undefined);
  const soft = $derived(element?.t === 'image' && !!photo && printsSoft(element, editor.area, photo));
  const missing = $derived(
    element?.t === 'text' ? [...unprintable].filter((character) => element.text.includes(character)).join('') : '',
  );
  const image = (work: (element: DesignImage) => void, group?: string) =>
    editor.edit((entry) => work(entry as DesignImage), group);
  const words = (work: (element: DesignText) => void) => editor.edit((entry) => work(entry as DesignText));
</script>

<div class="pb-selected">
  {#if !element}
    <p class="pb-muted">{$t('frameleaf_prints_design_select_hint')}</p>
  {:else if element.t === 'text'}
    <label class="pb-field">
      {$t('frameleaf_prints_design_words')}
      <textarea
        rows="2"
        maxlength={MAX_WORDS}
        value={element.text}
        oninput={(event) => editor.setText(event.currentTarget.value)}
        onchange={() => editor.settle()}></textarea>
    </label>
    {#if missing}
      <p class="pb-warn" role="status">
        {$t('frameleaf_prints_design_characters', { values: { characters: missing } })}
      </p>
    {/if}
    <label class="pb-slide">
      {$t('frameleaf_prints_design_text_size')}
      <input
        type="range"
        min="0.03"
        max="0.3"
        step="0.005"
        value={element.size}
        oninput={(event) => editor.resize(Number(event.currentTarget.value), 'size')}
        onchange={() => editor.settle()}
      />
    </label>
    <PrintsChoice
      wrap
      label={$t('frameleaf_prints_design_font')}
      value={element.font}
      options={(['sans', 'serif', 'script'] as const).map((value) => ({
        value,
        label: $t(`frameleaf_prints_design_font_${value}`),
      }))}
      onChange={(font) => words((entry) => (entry.font = font))}
    />
    <DesignColors
      label={$t('frameleaf_prints_design_color')}
      colors={INKS}
      value={element.color}
      onChange={(color) => words((entry) => (entry.color = color))}
    />
  {:else}
    {#if photo}
      <p class="pb-sharp" class:is-soft={soft}>
        <Icon icon={soft ? mdiAlertCircleOutline : mdiCheckCircleOutline} size="20" aria-hidden={true} />
        {soft ? $t('frameleaf_prints_design_soft') : $t('frameleaf_prints_design_sharp')}
      </p>
      <label class="pb-slide">
        {$t('frameleaf_prints_design_zoom')}
        <input
          type="range"
          min="1"
          max="4"
          step="0.01"
          value={element.zoom}
          oninput={(event) => {
            const zoom = Number(event.currentTarget.value);
            image((entry) => (entry.zoom = zoom), 'zoom');
          }}
          onchange={() => editor.settle()}
        />
      </label>
    {/if}
    {#if editor.free}
      <label class="pb-slide">
        {$t('frameleaf_prints_design_size_on_product')}
        <input
          type="range"
          min="0.2"
          max="1"
          step="0.01"
          value={element.box[2]}
          oninput={(event) => editor.resize(Number(event.currentTarget.value), 'width')}
          onchange={() => editor.settle()}
        />
      </label>
      <PrintsChoice
        wrap
        label={$t('frameleaf_prints_design_shape')}
        value={element.shape}
        options={(['rect', 'round', 'circle', 'heart'] as const).map((value) => ({
          value,
          label: $t(`frameleaf_prints_design_shape_${value}`),
        }))}
        onChange={(shape) => image((entry) => (entry.shape = shape))}
      />
    {/if}
  {/if}
  {#if element}
    <div class="pb-row">
      {#if photo}
        <Button onclick={() => editor.turn()}>{$t('frameleaf_prints_design_turn')}</Button>
        {#if !editor.free}
          <Button onclick={() => editor.showWhole(photo)}
            >{editor.whole ? $t('frameleaf_prints_design_fill_space') : $t('frameleaf_prints_design_whole')}</Button
          >
        {/if}
      {/if}
      {#if photo || element.t === 'text'}
        <Button onclick={() => editor.centre()}>{$t('frameleaf_prints_design_centre')}</Button>
      {/if}
      <Button onclick={() => editor.remove()}
        ><Icon icon={mdiTrashCanOutline} size="18" aria-hidden={true} />{element.t === 'text'
          ? $t('frameleaf_prints_design_remove')
          : element.assetId
            ? $t('frameleaf_prints_design_remove_photo')
            : $t('frameleaf_prints_design_remove_space')}</Button
      >
    </div>
  {/if}
</div>
