<script lang="ts">
  import type { Translations } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import ProductOptions from '$lib/components/frameleaf/prints/ProductOptions.svelte';
  import DesignColors from '$lib/components/frameleaf/prints/designer/DesignColors.svelte';
  import { t } from '$lib/frameleaf/american';
  import { designPhotoIds, LAYOUTS, PAPERS } from '$lib/frameleaf/prints/design';
  import type { DesignEditor } from '$lib/frameleaf/prints/design.svelte';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { monthNames } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiAutoFix, mdiCheck, mdiPlus } from '@mdi/js';

  /** Photos, layout, text, background, and size and options (mock `panel`). */
  let {
    editor,
    photos,
    unitSystem,
    regions,
    onOpenLibrary,
  }: {
    editor: DesignEditor;
    photos: PrintPhoto[];
    unitSystem: string;
    /** Whose holidays a calendar of this design's year can show; the first is none. */
    regions: string[];
    onOpenLibrary: () => void;
  } = $props();

  type Tab = 'photos' | 'layout' | 'text' | 'background' | 'size';
  const id = $props.id();
  let tab = $state<Tab>('photos');
  const tabs = $derived<Tab[]>(
    editor.free ? ['photos', 'layout', 'text', 'size'] : ['photos', 'layout', 'text', 'background', 'size'],
  );
  const used = $derived(new Set(designPhotoIds(editor.design)));
  const current = $derived(editor.element?.t === 'image' ? editor.element.assetId : undefined);
  const hasEmpty = $derived(editor.side.elements.some((element) => element.t === 'image' && !element.assetId));
  const hasWords = $derived(editor.side.elements.some((element) => element.t === 'text'));
  const wide = $derived(editor.layoutKind === 'wrap' || editor.layoutKind === 'spread');
  const canTurn = $derived(
    editor.product.canTurn && editor.variant.areas.some(({ widthMm, heightMm }) => widthMm !== heightMm),
  );
  const calendar = $derived(editor.design.calendar);
  const years = $derived.by(() => {
    const now = new Date().getFullYear();
    return [...new Set([calendar?.year ?? now, now, now + 1])].sort((a, b) => a - b);
  });

  function onkeydown(event: KeyboardEvent) {
    const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (by) {
      event.preventDefault();
      tab = tabs[(tabs.indexOf(tab) + by + tabs.length) % tabs.length];
      const list = event.currentTarget as HTMLElement;
      queueMicrotask(() => list.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
    }
  }
</script>

<div class="pb-tools">
  <div class="pb-tool-tabs" role="tablist" tabindex="-1" aria-label={$t('frameleaf_prints_design_tools')} {onkeydown}>
    {#each tabs as name (name)}
      <button
        type="button"
        role="tab"
        id="{id}-{name}"
        aria-selected={tab === name}
        aria-controls="{id}-panel"
        tabindex={tab === name ? 0 : -1}
        onclick={() => (tab = name)}>{$t(`frameleaf_prints_design_tab_${name}`)}</button
      >
    {/each}
  </div>
  <div class="pb-tool-panel" role="tabpanel" id="{id}-panel" aria-labelledby="{id}-{tab}">
    {#if tab === 'photos'}
      <p class="pb-muted">
        {editor.element?.t === 'image'
          ? $t('frameleaf_prints_design_photos_space')
          : $t('frameleaf_prints_design_photos_add')}
      </p>
      <div class="pb-tool-photos">
        {#each photos as photo (photo.id)}
          {@const has = used.has(photo.id)}
          <button
            type="button"
            aria-pressed={current === photo.id}
            aria-label={has ? $t('frameleaf_prints_design_photo_used', { values: { name: photo.name } }) : photo.name}
            onclick={() => editor.addPhoto(photo.id)}
          >
            <img src={photo.thumb} alt="" loading="lazy" />
            {#if has}<Icon icon={mdiCheck} size="18" aria-hidden={true} />{/if}
          </button>
        {/each}
      </div>
      <button type="button" class="pb-link" onclick={onOpenLibrary}>{$t('frameleaf_prints_store_open_library')}</button>
    {:else if tab === 'layout'}
      {@const [w, h] = wide ? [100, 48] : [60, 72]}
      <div class="pb-tool-layouts">
        {#each LAYOUTS[editor.layoutKind] as [name, boxes] (name)}
          <button type="button" aria-pressed={editor.side.layout === name} onclick={() => editor.setLayout(name)}>
            <svg viewBox="0 0 {w} {h}" aria-hidden="true">
              {#each boxes as box, at (at)}
                <rect x={box[0] * w + 1} y={box[1] * h + 1} width={box[2] * w - 2} height={box[3] * h - 2} rx="1.5" />
              {/each}
            </svg>
            {$t(`frameleaf_prints_layout_${name.replaceAll('-', '_')}` as Translations)}
          </button>
        {/each}
      </div>
      {#if canTurn}
        {@const direction = editor.area.widthMm > editor.area.heightMm ? 'sideways' : 'upright'}
        <div class="pb-pick">
          <b>{$t('frameleaf_prints_design_direction')}</b>
          <PrintsChoice
            label={$t('frameleaf_prints_design_direction')}
            value={direction}
            options={[
              { value: 'upright', label: $t('frameleaf_prints_design_upright') },
              { value: 'sideways', label: $t('frameleaf_prints_design_sideways') },
            ]}
            onChange={(next) => next !== direction && editor.setTurned(!editor.design.turned)}
          />
        </div>
      {/if}
      {#if hasEmpty}
        <Button onclick={() => editor.fill(photos.map((photo) => photo.id))}
          ><Icon icon={mdiAutoFix} size="18" aria-hidden={true} />{$t('frameleaf_prints_design_fill')}</Button
        >
      {/if}
    {:else if tab === 'text'}
      <Button onclick={() => editor.addText($t('frameleaf_prints_design_your_words'), true)}
        ><Icon icon={mdiPlus} size="18" aria-hidden={true} />{$t('frameleaf_prints_design_add_words')}</Button
      >
      {#if editor.element?.t !== 'text'}
        <p class="pb-muted">
          {hasWords ? $t('frameleaf_prints_design_words_select') : $t('frameleaf_prints_design_words_hint')}
        </p>
      {/if}
    {:else if tab === 'background'}
      <p class="pb-muted">{$t('frameleaf_prints_design_background_hint')}</p>
      <DesignColors
        label={$t('frameleaf_prints_design_tab_background')}
        colors={PAPERS}
        value={editor.side.background}
        onChange={(color) => editor.setBackground(color)}
      />
    {:else}
      <ProductOptions
        product={editor.product}
        variant={editor.variant}
        {unitSystem}
        onVariant={(variant) => editor.setVariant(variant)}
      />
      {#if calendar}
        <label class="pb-field">
          {$t('frameleaf_prints_design_starts_in')}
          <select
            class="pb-select"
            value={calendar.start}
            onchange={(event) => editor.setCalendar({ start: Number(event.currentTarget.value) })}
          >
            {#each monthNames($locale) as name, index (index)}<option value={index}>{name}</option>{/each}
          </select>
        </label>
        <label class="pb-field">
          {$t('frameleaf_prints_design_year')}
          <select
            class="pb-select"
            value={calendar.year}
            onchange={(event) => editor.setCalendar({ year: Number(event.currentTarget.value) })}
          >
            {#each years as year (year)}<option value={year}>{year}</option>{/each}
          </select>
        </label>
        <label class="pb-field">
          {$t('frameleaf_prints_calendar_holidays')}
          <select
            class="pb-select"
            value={calendar.region}
            onchange={(event) => editor.setCalendar({ region: event.currentTarget.value })}
          >
            {#each regions as region, index (region)}
              <option value={region}>{index ? region : $t('frameleaf_prints_calendar_no_holidays')}</option>
            {/each}
          </select>
        </label>
        <div class="pb-pick">
          <b>{$t('frameleaf_prints_calendar_week_starts')}</b>
          <PrintsChoice
            label={$t('frameleaf_prints_calendar_week_starts')}
            value={String(calendar.weekStart)}
            options={[
              { value: '0', label: $t('frameleaf_prints_calendar_sunday') },
              { value: '1', label: $t('frameleaf_prints_calendar_monday') },
            ]}
            onChange={(value) => editor.setCalendar({ weekStart: value === '1' ? 1 : 0 })}
          />
        </div>
      {/if}
    {/if}
  </div>
</div>
