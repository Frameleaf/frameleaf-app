<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsOrderRow from '$lib/components/frameleaf/prints/PrintsOrderRow.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import PrintsProjectCard from '$lib/components/frameleaf/prints/PrintsProjectCard.svelte';
  import { printsApi, type PrintCatalogue, type PrintOrder, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printPhoto, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { AssetOrder, AssetTypeEnum, searchAssets } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiShieldCheckOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** The Create tab (mock `Home`): what you can make, drafts to pick up, the latest order. */
  let {
    catalogue,
    go,
    unlinked,
    onMakeBook,
    onMakeCalendar,
  }: {
    catalogue: PrintCatalogue;
    go: (route: PrintsRoute) => void;
    unlinked: boolean;
    onMakeBook: () => void;
    onMakeCalendar: () => void;
  } = $props();

  let picking = $state(false);
  let projects = $state<PrintProject[]>([]);
  let latest = $state<PrintOrder>();
  let art = $state<PrintPhoto[]>([]);

  const money = (cents: number) => formatMoney(cents, catalogue.currency, $locale);
  const lowest = (values: number[]) => (values.length > 0 ? Math.min(...values) : 0);
  const currencyName = $derived(
    new Intl.DisplayNames($locale ?? undefined, { type: 'currency' }).of(catalogue.currency) ?? catalogue.currency,
  );

  onMount(() => {
    void searchAssets({ metadataSearchDto: { size: 4, type: AssetTypeEnum.Image, order: AssetOrder.Desc } })
      .then((found) => (art = found.assets.items.map((asset) => printPhoto(asset))))
      .catch(() => {});
    void printsApi
      .projects()
      .then((list) => (projects = list.projects.slice(0, 3)))
      .catch(() => {});
    void printsApi
      .orders()
      .then((list) => (latest = list.orders[0]))
      .catch(() => {});
  });

  const openProject = (project: PrintProject) =>
    go(
      project.kind === 'calendar'
        ? { view: 'calendar', project: project.id, month: '1' }
        : { view: 'book', project: project.id, step: 'edit', spread: 'cover' },
    );
</script>

<section class="pb-starts" aria-label={$t('frameleaf_prints_what_you_can_make')}>
  <article class="pb-start">
    <span class="pb-art is-prints" aria-hidden="true">
      {#each art.slice(0, 3) as photo (photo.id)}<img src={photo.thumb} alt="" />{/each}
    </span>
    <div class="pb-start-text">
      <h2>{$headingName($t('frameleaf_prints_start_prints_title'))}</h2>
      <p>{$t('frameleaf_prints_start_prints_text')}</p>
      <span class="pb-from"
        >{$t('frameleaf_prints_from', {
          values: {
            price: money(lowest(catalogue.products.flatMap((product) => product.sizes.map((size) => size.price)))),
          },
        })}</span
      >
    </div>
    <Button variant="primary" onclick={() => (picking = true)}>{$t('frameleaf_prints_choose_photos')}</Button>
  </article>
  <article class="pb-start">
    <span class="pb-art is-book" aria-hidden="true">
      {#if art[1]}<img src={art[1].thumb} alt="" />{/if}
      <b>{$t('frameleaf_prints_photo_book')}</b>
    </span>
    <div class="pb-start-text">
      <h2>{$headingName($t('frameleaf_prints_photo_book'))}</h2>
      <p>{$t('frameleaf_prints_start_book_text')}</p>
      <span class="pb-from"
        >{$t('frameleaf_prints_from', {
          values: { price: money(lowest(catalogue.bookSizes.map((size) => size.softPrice))) },
        })}</span
      >
    </div>
    <Button onclick={onMakeBook}>{$t('frameleaf_prints_make_book')}</Button>
  </article>
  <article class="pb-start">
    <span class="pb-art is-calendar" aria-hidden="true">
      {#if art[2]}<img src={art[2].thumb} alt="" />{/if}
      <b>{$t('frameleaf_prints_calendar')}</b>
      <i></i>
    </span>
    <div class="pb-start-text">
      <h2>{$headingName($t('frameleaf_prints_calendar'))}</h2>
      <p>{$t('frameleaf_prints_start_calendar_text')}</p>
      <span class="pb-from"
        >{$t('frameleaf_prints_from', {
          values: { price: money(lowest(catalogue.calendarSizes.map((size) => size.price))) },
        })}</span
      >
    </div>
    <Button onclick={onMakeCalendar}>{$t('frameleaf_prints_make_calendar')}</Button>
  </article>
</section>

{#if !unlinked && projects.length > 0}
  <section class="pb-section" aria-labelledby="pb-continue">
    <div class="pb-section-head">
      <h2 id="pb-continue">{$headingName($t('frameleaf_prints_pick_up'))}</h2>
      <button type="button" class="pb-link" onclick={() => go({ view: 'projects' })}
        >{$t('frameleaf_prints_all_projects')}</button
      >
    </div>
    <div class="pb-projects">
      {#each projects as project (project.id)}
        <PrintsProjectCard {project} {catalogue} onOpen={() => openProject(project)} />
      {/each}
    </div>
  </section>
{/if}
{#if !unlinked && latest}
  <section class="pb-section" aria-labelledby="pb-latest">
    <div class="pb-section-head">
      <h2 id="pb-latest">{$headingName($t('frameleaf_prints_latest_order'))}</h2>
      <button type="button" class="pb-link" onclick={() => go({ view: 'orders' })}
        >{$t('frameleaf_prints_all_orders')}</button
      >
    </div>
    <PrintsOrderRow order={latest} {go} />
  </section>
{/if}
<p class="pb-foot">
  <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden={true} />
  {$t('frameleaf_prints_home_foot', { values: { currency: currencyName } })}
</p>

{#if picking}
  <PrintsPhotoPicker
    multiple
    title={$t('frameleaf_prints_choose_photos_to_print')}
    printable={catalogue}
    onPick={(photos) => go({ view: 'order', step: 'product', photos: photos.map((photo) => photo.id).join(',') })}
    onClose={() => (picking = false)}
  />
{/if}
