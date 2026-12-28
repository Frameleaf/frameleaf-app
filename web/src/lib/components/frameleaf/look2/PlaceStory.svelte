<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PageCover from '$lib/components/frameleaf/look2/PageCover.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import { goto } from '$app/navigation';
  import { altitudeWords, daysWords, landmarkItem, nearItem, townItem, type AtlasItem } from '$lib/frameleaf/atlas';
  import { atlas } from '$lib/frameleaf/atlas.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, getPeopleThumbnailUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    getMapAttractions,
    getMapPlace,
    getMapThenAndNow,
    MapPlaceStopRelation,
    type MapPlaceResponseDto,
    type MapPlaceVisitDto,
    type MapThenAndNowResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiDotsHorizontal, mdiImageMultipleOutline, mdiMapOutline } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount, type Snippet } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  /**
   * One place (FL-2489, prototype `PlaceStory.jsx`): when you were there, who with, what is inside it and what is
   * close by. It fills the page in Everyday; in Advanced it takes the list's side, next to the working map.
   */
  let {
    item,
    kind,
    everyday,
    hasMap,
    tile,
    pair,
    closeBy,
    still,
    menu,
    onOpenAsset,
    onMap,
  }: {
    item: AtlasItem;
    /** What kind of attraction it is, in words. */
    kind: string;
    everyday: boolean;
    hasMap: boolean;
    tile: Snippet<[AtlasItem]>;
    pair: Snippet<[MapThenAndNowResponseDto]>;
    closeBy: Snippet<[AtlasItem[]]>;
    still: Snippet;
    menu: Snippet;
    onOpenAsset: (id: string, ids?: string[]) => void;
    onMap: () => void;
  } = $props();

  /** The place's towns, map and what is close by come after the visits, so a town with hundreds shows the latest ones. */
  const FIRST_VISITS = 12;
  let everyVisit = $state(false);
  let place = $state.raw<MapPlaceResponseDto>();
  let photos = $state.raw<MapThenAndNowResponseDto>();
  let near = $state.raw<AtlasItem[]>([]);
  let failed = $state(false);
  let retrying = $state(false);
  let gone = false;
  const lang = $derived($locale ?? undefined);

  // The page is made again for another place, and when the library locks or unlocks.
  const load = async () => {
    const { choice } = item;
    void getMapThenAndNow({ ...choice, take: 1 })
      .then((pairs) => !gone && (photos = pairs[0]))
      .catch(() => {});
    if (hasMap) {
      void getMapAttractions({ ...choice, take: 4 })
        .then((list) => {
          if (!gone) {
            near = list.map((attraction) => nearItem(attraction));
            atlas.meet(near);
          }
        })
        .catch(() => {});
    }
    try {
      const found = await getMapPlace(choice);
      if (!gone) {
        place = found;
        failed = false;
      }
    } catch {
      failed = true;
    }
  };
  onMount(() => {
    void load();
    return () => (gone = true);
  });
  // A photo of it was trashed, locked or changed: what is here stays until the answer.
  let seen = atlas.changes;
  $effect(() => {
    if (atlas.changes > seen) {
      seen = atlas.changes;
      void load();
    }
  });
  const kept = (id: string) => !atlas.gone.has(id);
  const cover = $derived([place?.coverAssetId, item.coverId].find((id) => id && kept(id)));
  const retry = async () => {
    retrying = true;
    await load();
    retrying = false;
  };

  const known = (other: AtlasItem) => atlas.find(other.id) ?? other;
  const inside = $derived(
    [
      ...(place?.landmarks ?? []).map((landmark) => known(landmarkItem(landmark))),
      ...(item.kind === 'landmark' || item.kind === 'yours' ? (place?.towns ?? []) : []).map((town) =>
        known(townItem(town)),
      ),
      ...(item.kind === 'city'
        ? atlas.communities.filter(
            ({ choice }) =>
              choice.city === item.choice.city &&
              choice.state === item.choice.state &&
              choice.country === item.choice.country,
          )
        : []),
    ].filter(({ id }) => id !== item.id),
  );
  const count = $derived(place?.assetCount ?? item.count);
  const line = $derived(
    [
      kind,
      item.where,
      place && place.visits.length > 1
        ? $t('frameleaf_places_visits', { values: { count: place.visits.length } })
        : place?.visits[0] && daysWords(place.visits[0].startDate, place.visits[0].endDate),
    ]
      .filter(Boolean)
      .join(' · '),
  );
  const altitude = $derived.by(() => {
    if (typeof place?.lowest !== 'number' || typeof place.highest !== 'number') {
      return '';
    }
    const [from, to] = [altitudeWords(place.lowest, lang), altitudeWords(place.highest, lang)];
    return from === to ? from : `${from} – ${to}`;
  });
  const visitHref = ({ startDate, endDate }: MapPlaceVisitDto) =>
    Route.search({
      filter: {
        ...item.filter,
        localDateTime: {
          gte: `${startDate.slice(0, 10)}T00:00:00.000Z`,
          lt: `${DateTime.fromISO(endDate.slice(0, 10), { zone: 'utc' }).plus({ days: 1 }).toISODate()}T00:00:00.000Z`,
        },
      },
    });
  /** A photo's own shape, once it is here: the server's answer has only its id. */
  const shape = (event: Event) => {
    const image = event.currentTarget as HTMLImageElement;
    const ratio = Math.min(1.8, image.naturalWidth / (image.naturalHeight || 1) || 1.5);
    image.parentElement?.style.setProperty('--ratio', String(ratio));
  };
</script>

{#snippet actions()}
  <div class="fl2-pl-actions">
    {#if count > 0}
      <Button variant="primary" onclick={() => void goto(Route.search({ filter: item.filter }))}>
        <Icon icon={mdiImageMultipleOutline} size="20" />
        {$t('frameleaf_places_show_items', { values: { count } })}
      </Button>
    {/if}
    {#if everyday && hasMap && item.latitude !== null}
      <Button onclick={onMap}><Icon icon={mdiMapOutline} size="20" />{$t('frameleaf_places_view_on_map')}</Button>
    {/if}
    <Menu label={$t('automation_more_named', { values: { name: item.name } })}>
      {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" />{/snippet}
      {@render menu()}
    </Menu>
  </div>
{/snippet}

<section class="fl2-place" aria-label={item.name}>
  <a class="fl2-pl-back" href={Route.places()}><Icon icon={mdiArrowLeft} size="20" />{$t('places')}</a>
  {#if everyday}
    <PageCover assetId={cover} title={item.name} {line}>
      {@render actions()}
    </PageCover>
  {:else}
    <header class="fl2-pl-head">
      <h1>{item.name}</h1>
      {#if line}<p>{line}</p>{/if}
      {@render actions()}
    </header>
  {/if}

  {#if place}
    {#if place.people.length > 0 || place.stops.length > 0 || altitude}
      <div class="fl2-pl-facts">
        {#if place.people.length > 0}
          <div>
            <h2>{$t('frameleaf_places_who')}</h2>
            <ul class="fl2-pl-people">
              {#each place.people as person (person.id)}
                <li>
                  <a href={Route.viewPerson(person)}>
                    <img src={getPeopleThumbnailUrl(person)} alt="" loading="lazy" />
                    <span>{person.name}</span>
                  </a>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        {#if place.stops.length > 0}
          <div>
            <h2>{$t('frameleaf_places_stops')}</h2>
            <ul class="fl2-pl-spots">
              {#each place.stops as spot, index (index)}
                <li>
                  <button type="button" onclick={() => onOpenAsset(spot.coverAssetId)}>
                    {#if kept(spot.coverAssetId)}
                      <img
                        src={getAssetMediaUrl({ id: spot.coverAssetId, size: AssetMediaSize.Thumbnail })}
                        alt=""
                        loading="lazy"
                      />
                    {/if}
                    <span>
                      {spot.relation === MapPlaceStopRelation.Near
                        ? $t('frameleaf_location_insight_near', { values: { name: spot.name } })
                        : spot.name}
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
        {#if altitude}
          <div>
            <h2>{$t('frameleaf_places_altitude')}</h2>
            <p class="fl2-pl-height">{altitude}</p>
          </div>
        {/if}
      </div>
    {/if}
    {#if photos}{@render pair(photos)}{/if}
    {#each everyVisit ? place.visits : place.visits.slice(0, FIRST_VISITS) as visit (visit.startDate)}
      {@const days = daysWords(visit.startDate, visit.endDate)}
      {@const shots = visit.assetIds.filter((id) => kept(id))}
      <section class="fl2-pl-section" aria-label={days}>
        <h2>
          {days}
          {#if visit.assetCount > visit.assetIds.length}
            <a href={visitHref(visit)}>{$t('frameleaf_places_show_items', { values: { count: visit.assetCount } })}</a>
          {/if}
        </h2>
        <div class="fl2-pl-photos">
          {#each shots as id, index (id)}
            <button
              type="button"
              aria-label={$t('frameleaf_map_open_named', { values: { name: `${days} (${index + 1})` } })}
              onclick={() => onOpenAsset(id, shots)}
            >
              <img
                src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })}
                alt=""
                loading="lazy"
                onload={shape}
              />
            </button>
          {/each}
        </div>
      </section>
    {/each}
    {#if place.visits.length > FIRST_VISITS && !everyVisit}
      <button type="button" class="fl2-al-all" onclick={() => (everyVisit = true)}>
        {$t('frameleaf_albums_show_all', { values: { count: place.visits.length } })}
      </button>
    {/if}
    {#if count === 0}<p class="fl2-al-bare">{$t('frameleaf_map_search_no_items')}</p>{/if}
    {#if inside.length > 0}
      <section class="fl2-pl-section" aria-label={$t('frameleaf_places_inside', { values: { name: item.name } })}>
        <h2>{$t('frameleaf_places_inside', { values: { name: item.name } })}</h2>
        <div class="fl2-al-grid">
          {#each inside as other (other.id)}{@render tile(other)}{/each}
        </div>
      </section>
    {/if}
    {#if everyday && hasMap && item.latitude !== null}
      <div class="fl2-pl-hero fl2-pl-section">
        <div inert>{@render still()}</div>
        <button
          type="button"
          aria-label={$t('frameleaf_places_show_on_map', { values: { name: item.name } })}
          onclick={onMap}
        ></button>
      </div>
    {/if}
    {#if near.length > 0}{@render closeBy(near)}{/if}
  {:else if failed}
    <InlineError
      title={$t('frameleaf_places_failed_title')}
      message={$t('frameleaf_places_failed_body')}
      onRetry={retry}
      {retrying}
    />
  {:else}
    <ListSkeleton />
  {/if}
</section>
