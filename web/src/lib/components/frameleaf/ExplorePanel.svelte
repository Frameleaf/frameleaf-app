<script lang="ts">
  /**
   * Frameleaf Explore destination (FL-50, T-12).
   *
   * Ported from the approved prototype (`design/frameleaf/template/src/ExploreLibrary.jsx`,
   * `explore-library.css`, the snapping carousels of `apple-style.css` "#5"), but every section
   * below is real, already-accessible data the route loader (`explore/+page.ts`) gathered from
   * production endpoints: `POST /search/facets` counts People, Places and "Things in your photos"
   * in the same scope as the search each card opens, `BestPhotosService.getBestPhotos` gives the
   * quality-score highlight, `AssetService`/`SearchService` statistics the shortcut counts, the
   * memory manager "Days to revisit", the albums endpoint "From your albums", and a capture-date
   * metadata search "Recent captures". There is no local sample array and no rating-based fallback
   * for Best Photos.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { goto } from '$app/navigation';
  import AlbumCover from '$lib/components/album-page/AlbumCover.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import MakeMovieSheet from '$lib/components/frameleaf/MakeMovieSheet.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import WildlifeChips from '$lib/components/frameleaf/wildlife/WildlifeChips.svelte';
  import type {
    ExploreBestPhotosPreview,
    ExploreCoverCard,
    ExplorePersonCard,
    ExploreShortcutCounts,
  } from '$lib/frameleaf/explore';
  import {
    buildExploreRecentDays,
    buildExploreShortcuts,
    buildExploreTogether,
    EXPLORE_HIDDEN_GEMS_HREF,
    exploreColorsWithMatches,
    EXPLORE_PLACE_LIMIT,
    EXPLORE_VISUAL_THEMES,
  } from '$lib/frameleaf/explore';
  import {
    createLandmarkAlbum,
    dismissLandmarkAlbum,
    type LandmarkAlbumSuggestion,
  } from '$lib/frameleaf/landmark-albums';
  import { look } from '$lib/frameleaf/look.svelte';
  import { landmarkKind, type LandmarkCard } from '$lib/frameleaf/landmarks';
  import { studioTemplateById, type StudioTemplateId } from '$lib/frameleaf/memory-intelligence';
  import { formatLocalDateRange } from '$lib/frameleaf/memory-stories';
  import { makeMovieSourceKey, type MakeMovieSource } from '$lib/frameleaf/studio/make-movie';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetMediaSize, type AlbumResponseDto, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCameraOutline,
    mdiChevronRight,
    mdiClockOutline,
    mdiCreation,
    mdiDiamondStone,
    mdiHistory,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiMovieOpenOutline,
    mdiMovieOpenPlayOutline,
    mdiPaw,
    mdiShuffleVariant,
    mdiStarOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /** The sections that load on their own request and can therefore fail on their own. */
  export type ExploreSection = 'people' | 'places' | 'landmarks' | 'things' | 'memories' | 'albums' | 'recents';

  export interface ExploreMemoryCard {
    id: string;
    title: string;
    subtitle?: string;
    href: string;
    alt: string;
    src: string;
    count: number;
    coverIds?: string[];
    isTrip?: boolean;
    isMadeForYou?: boolean;
    templateId?: StudioTemplateId;
    places?: string[];
  }

  interface Props {
    people: ExplorePersonCard[];
    pets?: ExploreCoverCard[];
    /** FL-1335: People and Places arrive after the page opens; their rows are held meanwhile. */
    pending?: boolean;
    places: ExploreCoverCard[];
    /** FL-354: landmarks and attractions the account has photos at. */
    landmarks?: LandmarkCard[];
    /** FL-357: one visit to a landmark worth an album, offered under the landmarks. */
    albumSuggestion?: LandmarkAlbumSuggestion | null;
    things: ExploreCoverCard[];
    /** FL-1284: the capture kinds the library has (slow motion, panoramas, bursts …). */
    mediaKinds?: ExploreCoverCard[];
    cameras?: ExploreCoverCard[];
    /** Newest captures first (not uploads). */
    recents: AssetResponseDto[];
    memories: ExploreMemoryCard[];
    albums: AlbumResponseDto[];
    bestPhotos: ExploreBestPhotosPreview;
    /** FL-1886: false when the account turned Best Photos off; its card goes and the shortcuts take the row. */
    showBestPhotos?: boolean;
    /** False when the account opted out of "Made for you movies" (`memories.autoMovies === false`). */
    autoMovies?: boolean;
    shortcutCounts: ExploreShortcutCounts;
    /** FL-2294/FL-2300: photos rated four stars or more; 0 leaves the Hidden gems card out, null keeps it. */
    hiddenGemsTotal?: number | null;
    /** 2.0: one of them, for the card's photo. */
    hiddenGemsCoverId?: string;
    /** FL-2295: matches per colour card id; a card with 0 is left out, and none show until they arrive. */
    colorCounts?: Record<string, number | null> | null;
    /** FL-2293: photos each "Together" pair shares, by pair id; a pair with 0 is left out. */
    togetherCounts?: Record<string, number | null>;
    /** Items the account can see in the library, when known; 0 shows the empty state. */
    libraryTotal?: number | null;
    /** Sections whose request failed: each shows its heading and a retry instead of vanishing. */
    failed?: Partial<Record<ExploreSection, boolean>>;
    onRetry?: () => unknown;
    retrying?: boolean;
    onViewAsset: (id: string) => void;
  }

  let {
    people,
    pets = [],
    pending = false,
    places,
    landmarks = [],
    albumSuggestion = null,
    things,
    mediaKinds = [],
    cameras = [],
    recents,
    memories,
    albums,
    bestPhotos,
    showBestPhotos = true,
    autoMovies,
    shortcutCounts,
    hiddenGemsTotal = null,
    hiddenGemsCoverId,
    colorCounts = null,
    togetherCounts = {},
    libraryTotal = null,
    failed = {},
    onRetry,
    retrying = false,
    onViewAsset,
  }: Props = $props();

  const shortcuts = $derived(buildExploreShortcuts(shortcutCounts));
  const togetherPairs = $derived(buildExploreTogether(people, 4, togetherCounts));
  const colorMoods = $derived(exploreColorsWithMatches(colorCounts));
  const autoMoviesEnabled = $derived(
    autoMovies ??
      (authManager.authenticated
        ? ((authManager.preferences?.memories as { autoMovies?: boolean } | undefined)?.autoMovies ?? true)
        : true),
  );
  const tripMemories = $derived(memories.filter((memory) => memory.isTrip).slice(0, 4));
  const madeForYouCount = $derived(autoMoviesEnabled ? memories.filter((memory) => memory.isMadeForYou).length : 0);
  /** 2.0: the story on the Studio Creations card. */
  const leadCreation = $derived(autoMoviesEnabled ? memories.find((memory) => memory.isMadeForYou) : undefined);
  const recentDays = $derived(buildExploreRecentDays(recents, 6));

  let movieOpen = $state(false);
  let movieSource = $state<MakeMovieSource | null>(null);
  const openTripMovie = (trip: ExploreMemoryCard) => {
    movieSource = {
      kind: 'memory',
      memoryId: trip.id,
      name: trip.title,
      itemCount: trip.count,
      previewIds: trip.coverIds?.slice(0, 3),
      styleTemplate: trip.templateId,
    };
    movieOpen = true;
  };

  const surpriseMe = () => {
    if (memories.length > 0) {
      const pick = memories[Math.floor(Math.random() * memories.length)];
      void goto(pick.href);
      return;
    }
    if (recents.length > 0) {
      const pick = recents[Math.floor(Math.random() * recents.length)];
      onViewAsset(pick.id);
      return;
    }
    if (places.length > 0) {
      const pick = places[Math.floor(Math.random() * places.length)];
      void goto(pick.href);
    }
  };

  // FL-357: the suggestion is answered once. "Not now" puts it away; "Create album" gathers the visit.
  let suggestionState = $state<'open' | 'creating' | 'created' | 'dismissed'>('open');
  const createSuggestedAlbum = async () => {
    if (!albumSuggestion) {
      return;
    }
    const { landmark, startDate, endDate } = albumSuggestion;
    suggestionState = 'creating';
    try {
      await createLandmarkAlbum({ landmarkId: landmark.id, startDate, endDate, albumName: landmark.label });
      suggestionState = 'created';
    } catch (error) {
      suggestionState = 'open';
      handleError(error, $t('errors.something_went_wrong'));
    }
  };
  const dismissSuggestedAlbum = () => {
    if (albumSuggestion) {
      dismissLandmarkAlbum(albumSuggestion);
    }
    suggestionState = 'dismissed';
  };

  // A failed section is never "an empty library": the empty state is only for a library that
  // answered and has nothing in it.
  const anyFailed = $derived(Object.values(failed).some(Boolean));
  const hasAnything = $derived(
    libraryTotal === null
      ? pending ||
          anyFailed ||
          people.length > 0 ||
          places.length > 0 ||
          landmarks.length > 0 ||
          things.length > 0 ||
          mediaKinds.length > 0 ||
          recents.length > 0 ||
          memories.length > 0 ||
          albums.length > 0
      : libraryTotal > 0,
  );

  const countLabel = (count: number) => $t('frameleaf_explore_item_count', { values: { count } });
  const thumbnail = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
</script>

{#snippet heading(id: string, title: string, href?: string)}
  <div class="el-section-heading">
    <h2 {id}>{$headingName(title)}</h2>
    {#if href}
      <a {href}>
        {$t('frameleaf_explore_view_all')}
        <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
      </a>
    {/if}
  </div>
{/snippet}

{#snippet failure(section: ExploreSection, title: string, index: number)}
  <section class="el-section el-rise" style="--i: {index}" aria-labelledby="explore-{section}-heading">
    {@render heading(`explore-${section}-heading`, title)}
    <InlineError compact message={$t('frameleaf_explore_section_failed')} {onRetry} {retrying} />
  </section>
{/snippet}

{#snippet cover(assetId: string | null | undefined, size: AssetMediaSize = AssetMediaSize.Thumbnail)}
  {#if assetId}
    <img src={getAssetMediaUrl({ id: assetId, size })} alt="" loading="lazy" />
  {:else}
    <span class="el-cover-empty"><Icon icon={mdiImageMultipleOutline} size="28" aria-hidden="true" /></span>
  {/if}
{/snippet}

{#snippet petLinks()}
  {#each pets as pet (pet.id)}
    <a href={pet.href} class="el-person">
      <span class="el-pet">
        <span class="el-pet-avatar fl-squircle">
          {@render cover(pet.coverAssetId)}
        </span>
        {#if look.isV2}<span class="el-pet-badge"><Icon icon={mdiPaw} size="14" aria-hidden="true" /></span>{/if}
      </span>
      <strong>{pet.label || $t('frameleaf_pets_unnamed')}</strong>
      <small>{countLabel(pet.count)}</small>
    </a>
  {/each}
{/snippet}

{#snippet photoCard(card: {
  href: string;
  src: string;
  icon: string;
  name: string;
  title: string;
  note: string;
  ai?: boolean;
})}
  <a class="el-mini" href={card.href}>
    <img src={card.src} alt="" loading="lazy" />
    <span class="el-cover-shade"></span>
    <span class="el-mini-copy">
      <span class="el-mini-pill" class:is-ai={card.ai}
        ><Icon icon={card.icon} size="12" aria-hidden="true" />{card.name}</span
      >
      <strong>{card.title}</strong>
      {#if card.note}<small>{card.note}</small>{/if}
    </span>
  </a>
{/snippet}

<div class="explore-library fl2-page">
  <header class="el-header fl2-head">
    <div>
      <h1>{$headingName($t('explore'))}</h1>
      <p>{$t('frameleaf_explore_intro')}</p>
    </div>
    {#if hasAnything && (memories.length > 0 || recents.length > 0 || places.length > 0)}
      <button type="button" class="el-surprise" onclick={surpriseMe}>
        <Icon icon={mdiShuffleVariant} size="16" aria-hidden="true" />
        {$t('frameleaf_explore_surprise_me')}
      </button>
    {/if}
  </header>

  {#if !hasAnything}
    <!-- FL-1412 (M13): production Explore is only ever empty with an empty library. -->
    <EmptyState
      icon={mdiImageSearchOutline}
      title={$t('frameleaf_explore_empty_title')}
      message={$t('frameleaf_explore_empty_body')}
    />
  {:else}
    {#if failed.people && people.length === 0}
      {@render failure('people', $t('people'), 0)}
    {:else if pending || people.length > 0 || (look.isV2 && pets.length > 0)}
      <section class="el-section el-rise" style="--i: 0" aria-labelledby="explore-people-heading">
        {@render heading(
          'explore-people-heading',
          look.isV2 ? $t('frameleaf_look_name_people_pets') : $t('people'),
          Route.people(),
        )}
        <div class="el-people" aria-busy={pending}>
          {#if pending}
            <!-- The row's own size, so the cards below do not move when the people arrive. -->
            {#each Array.from({ length: 8 }, (_, index) => index) as index (index)}
              <span class="el-person" aria-hidden="true">
                <span class="el-person-placeholder fl-squircle"></span>
                <strong>&nbsp;</strong>
                <small>&nbsp;</small>
              </span>
            {/each}
          {:else}
            {#each people as item (item.id)}
              <a href={item.href} class="el-person">
                <PersonAvatar person={item.person} size={88} />
                <strong>{item.label}</strong>
                <small>{countLabel(item.count)}</small>
              </a>
            {/each}
            {#if look.isV2}{@render petLinks()}{/if}
          {/if}
        </div>
        {#if !pending && togetherPairs.length > 0}
          <div class="el-together" aria-label={$t('frameleaf_explore_together')}>
            <span class="el-together-label">{$t('frameleaf_explore_together')}</span>
            <div class="el-together-pills">
              {#each togetherPairs as pair (pair.id)}
                <a class="el-together-pill" href={pair.href}>
                  <span class="el-together-avatars" aria-hidden="true">
                    <PersonAvatar person={pair.people[0].person} size={look.isV2 ? 26 : 22} />
                    <PersonAvatar person={pair.people[1].person} size={look.isV2 ? 26 : 22} />
                  </span>
                  {#if look.isV2}
                    {@const shared = togetherCounts[pair.id]}
                    <span class="el-together-name">
                      <strong>{pair.label}</strong>
                      {#if shared}<small>{countLabel(shared)}</small>{/if}
                    </span>
                    <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
                  {:else}
                    <span>{pair.label}</span>
                  {/if}
                </a>
              {/each}
            </div>
          </div>
        {/if}
      </section>
    {/if}

    <!-- 2.0 has them in the row above, unless the people could not be read. -->
    {#if !pending && pets.length > 0 && (!look.isV2 || (failed.people && people.length === 0))}
      <section class="el-section el-rise" style="--i: 0" aria-labelledby="explore-pets-heading">
        {@render heading('explore-pets-heading', $t('frameleaf_pets_title'), Route.pets())}
        <div class="el-people">
          {@render petLinks()}
        </div>
      </section>
    {/if}

    <section
      class="el-section el-rise"
      class:el-hub-room={look.isV2}
      style="--i: 1"
      aria-label={$t('frameleaf_explore_highlights_label')}
    >
      <div class="el-highlights" class:is-plain={!showBestPhotos} class:is-hub={look.isV2}>
        {#if showBestPhotos}
          <a class="el-best fl-continuous-corners" href={Route.bestPhotos()}>
            <!-- The one wide card: a thumbnail stretched across it would be soft. -->
            {@render cover(bestPhotos.cover?.id, AssetMediaSize.Preview)}
            <span class="el-cover-shade"></span>
            <span class="el-best-copy">
              <span class="el-overline"
                ><Icon icon={mdiStarOutline} size="16" aria-hidden="true" /> {$t('best_photos')}</span
              >
              <strong>{$t('frameleaf_explore_highlight_copy')}</strong>
              <!--
              The page's data has arrived by the time this renders, so a missing total is a count
              that could not be read, never one still loading: the card keeps its invitation.
            -->
              <small>
                {#if bestPhotos.total !== null && bestPhotos.total > 0}
                  {$t('frameleaf_explore_highlight_ready', { values: { count: bestPhotos.total } })}
                {:else}
                  {$t('frameleaf_explore_highlight_empty')}
                {/if}
              </small>
            </span>
            <span class="el-cover-arrow"><Icon icon={mdiChevronRight} aria-hidden="true" /></span>
          </a>
        {/if}
        <div class="el-hub-side">
          <div class="el-hub-cards">
            {#if hiddenGemsTotal !== 0}
              {#if look.isV2 && hiddenGemsCoverId}
                {@render photoCard({
                  href: EXPLORE_HIDDEN_GEMS_HREF,
                  src: thumbnail(hiddenGemsCoverId),
                  icon: mdiDiamondStone,
                  name: $headingName($t('frameleaf_explore_hidden_gems')),
                  title: $t('frameleaf_explore_hidden_gems_note'),
                  note: hiddenGemsTotal ? countLabel(hiddenGemsTotal) : '',
                })}
              {:else}
                <a class="el-hub-card" href={EXPLORE_HIDDEN_GEMS_HREF}>
                  <span class="el-hub-icon is-gems"><Icon icon={mdiDiamondStone} size="18" aria-hidden="true" /></span>
                  <span>
                    <strong>{$t('frameleaf_explore_hidden_gems')}</strong>
                    <small>{$t('frameleaf_explore_hidden_gems_note')}</small>
                  </span>
                  <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
                </a>
              {/if}
            {/if}
            {#if look.isV2 && leadCreation}
              {@render photoCard({
                href: leadCreation.href,
                src: leadCreation.src,
                icon: mdiCreation,
                name: $t('frameleaf_explore_studio_creations'),
                title: leadCreation.title,
                note: $t('frameleaf_library_highlights_story_count', { values: { count: madeForYouCount } }),
                ai: true,
              })}
            {:else}
              <a class="el-hub-card" href={Route.memories()}>
                <span class="el-hub-icon is-studio"><Icon icon={mdiCreation} size="18" aria-hidden="true" /></span>
                <span>
                  <strong>{$t('frameleaf_explore_studio_creations')}</strong>
                  <small>
                    {madeForYouCount > 0
                      ? $t('frameleaf_library_highlights_story_count', { values: { count: madeForYouCount } })
                      : $t('frameleaf_explore_studio_creations_note')}
                  </small>
                </span>
                <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
              </a>
            {/if}
          </div>
          <div class="el-shortcuts">
            {#each shortcuts as shortcut (shortcut.id)}
              <a class="el-shortcut" href={shortcut.href}>
                <span class="el-shortcut-icon"><Icon icon={shortcut.icon} size="20" aria-hidden="true" /></span>
                <span>
                  <strong>{$t(shortcut.labelKey)}</strong>
                  {#if shortcut.count !== null}
                    <small>{countLabel(shortcut.count)}</small>
                  {/if}
                </span>
                <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
              </a>
            {/each}
          </div>
        </div>
      </div>
    </section>

    {#if tripMemories.length > 0}
      <section class="el-section el-rise" style="--i: 1" aria-labelledby="explore-trips-heading">
        {@render heading('explore-trips-heading', $t('frameleaf_explore_trips_heading'), Route.memories())}
        <div class="el-trips">
          {#each tripMemories as trip (trip.id)}
            {@const covers = trip.coverIds && trip.coverIds.length >= 3 ? trip.coverIds : null}
            <article class="el-trip">
              <a href={trip.href} class="el-trip-link">
                {#if covers}
                  <span class="el-trip-triptych" aria-hidden="true">
                    <img
                      src={getAssetMediaUrl({ id: covers[0], size: AssetMediaSize.Preview })}
                      alt=""
                      loading="lazy"
                    />
                    <span class="el-trip-triptych-side">
                      <img src={thumbnail(covers[1])} alt="" loading="lazy" />
                      <img src={thumbnail(covers[2])} alt="" loading="lazy" />
                    </span>
                  </span>
                {:else}
                  <img class="el-trip-single" src={trip.src} alt={trip.alt} loading="lazy" />
                {/if}
                <span class="el-cover-shade"></span>
                <span class="el-trip-copy">
                  <strong>{trip.title}</strong>
                  <small>
                    {countLabel(trip.count)}
                    {#if trip.places && trip.places.length > 1}
                      · {trip.places.slice(0, 2).join(' → ')}
                    {/if}
                  </small>
                </span>
              </a>
              <button
                type="button"
                class="el-trip-movie"
                aria-label={$t('frameleaf_library_highlights_make_movie_for', {
                  values: { title: trip.title, template: $t(studioTemplateById(trip.templateId).labelKey) },
                })}
                onclick={() => openTripMovie(trip)}
              >
                <Icon icon={mdiMovieOpenPlayOutline} size="15" aria-hidden="true" />
                {$t('frameleaf_movie_make')}
              </button>
            </article>
          {/each}
        </div>
      </section>
    {/if}

    {#if failed.places}
      {@render failure('places', $t('places'), 2)}
    {:else if pending || places.length > 0}
      <section class="el-section el-rise" style="--i: 2" aria-labelledby="explore-places-heading">
        {@render heading('explore-places-heading', $t('places'), Route.places())}
        <div class="el-places" aria-busy={pending}>
          {#if pending}
            {#each Array.from({ length: EXPLORE_PLACE_LIMIT }, (_, index) => index) as index (index)}
              <span class="el-place fl-continuous-corners" aria-hidden="true"></span>
            {/each}
          {:else}
            {#each places as place (place.id)}
              <a href={place.href} class="el-place fl-continuous-corners">
                {@render cover(place.coverAssetId)}
                <span class="el-cover-shade"></span>
                <span>
                  <strong>{place.label}</strong>
                  <small>{countLabel(place.count)}</small>
                </span>
              </a>
            {/each}
          {/if}
        </div>
      </section>
    {/if}

    {#if failed.landmarks}
      {@render failure('landmarks', $t('frameleaf_landmarks_title'), 3)}
    {:else if landmarks.length > 0}
      <section class="el-section el-rise" style="--i: 3" aria-labelledby="explore-landmarks-heading">
        {@render heading('explore-landmarks-heading', $t('frameleaf_landmarks_title'), Route.places())}
        <div class="el-places">
          {#each landmarks as landmark (landmark.id)}
            {@const kind = $t(landmarkKind(landmark.kind).labelKey)}
            <a
              href={landmark.href}
              class="el-place fl-continuous-corners"
              aria-label={$t('frameleaf_landmarks_card_label', {
                values: { name: landmark.label, kind, count: landmark.count },
              })}
            >
              {@render cover(landmark.coverAssetId)}
              <span class="el-cover-shade"></span>
              <span class="el-landmark-kind">
                <LandmarkBadge {landmark} size={24} />
                {kind}
              </span>
              <span>
                <strong>{landmark.label}</strong>
                <small>
                  {countLabel(landmark.count)} · {formatLocalDateRange(
                    landmark.firstDay,
                    landmark.lastDay,
                    $locale ?? undefined,
                  )}
                </small>
              </span>
            </a>
          {/each}
        </div>
        {#if albumSuggestion && suggestionState !== 'dismissed'}
          {@const created = suggestionState === 'created'}
          {@const place = albumSuggestion.landmark}
          <!-- ExploreLibrary.jsx `.lm-suggestion`: a visit offered as an album, answered once. -->
          <div class="lm-suggestion" role="group" aria-label={$t('frameleaf_landmarks_album_suggested')}>
            <span class="lm-thumb">
              <img src={getAssetMediaUrl({ id: place.coverAssetId, size: AssetMediaSize.Thumbnail })} alt="" />
              <span class="lm-thumb-badge"><LandmarkBadge landmark={place} size={24} /></span>
            </span>
            <span class="lm-copy">
              <strong>
                {created
                  ? $t('frameleaf_landmarks_album_created', { values: { name: place.label } })
                  : $t('frameleaf_landmarks_album_photos_at', {
                      values: { count: albumSuggestion.count, name: place.label },
                    })}
              </strong>
              <small role={created ? 'status' : undefined}>
                {created
                  ? $t('frameleaf_landmarks_album_find')
                  : $t('frameleaf_landmarks_album_ask', {
                      values: {
                        dates: formatLocalDateRange(
                          albumSuggestion.startDate,
                          albumSuggestion.endDate,
                          $locale ?? undefined,
                        ),
                      },
                    })}
              </small>
            </span>
            {#if !created}
              <span class="lm-actions">
                <Button onclick={dismissSuggestedAlbum}>{$t('frameleaf_landmarks_album_not_now')}</Button>
                <Button
                  variant="primary"
                  disabled={suggestionState === 'creating'}
                  onclick={() => void createSuggestedAlbum()}
                >
                  {$t('create_album')}
                </Button>
              </span>
            {/if}
          </div>
        {/if}
      </section>
    {/if}

    {#if failed.memories}
      {@render failure('memories', $t('frameleaf_explore_days_to_revisit'), 3)}
    {:else if memories.length > 0}
      <section class="el-section el-rise" style="--i: 3" aria-labelledby="explore-memories-heading">
        {@render heading('explore-memories-heading', $t('frameleaf_explore_days_to_revisit'), Route.memories())}
        <div class="el-memory-row">
          {#each memories as memory (memory.id)}
            <a href={memory.href} class="el-memory">
              <img src={memory.src} alt={memory.alt} loading="lazy" data-fl-shared="memory:{memory.id}" />
              <span class="el-cover-shade"></span>
              <span class="el-memory-copy">
                <strong>{memory.title}</strong>
                <small>{countLabel(memory.count)}</small>
              </span>
            </a>
          {/each}
        </div>
      </section>
    {/if}

    {#if failed.things}
      {@render failure('things', $t('frameleaf_explore_things'), 4)}
    {:else if things.length > 0}
      <section class="el-section el-rise" style="--i: 4" aria-labelledby="explore-things-heading">
        {@render heading('explore-things-heading', $t('frameleaf_explore_things'))}
        <div class="el-things">
          {#each things as thing (thing.id)}
            <a href={thing.href}>
              {@render cover(thing.coverAssetId)}
              <span>
                <strong>{thing.label}</strong>
                <small>{countLabel(thing.count)}</small>
              </span>
              <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
            </a>
          {/each}
        </div>
      </section>
    {/if}

    <!-- FL-1002: wildlife names as chips, while "Name birds and wildlife" is on and something is named -->
    <WildlifeChips placement="explore" />

    <!-- FL-1284: the media types the library has, from the same facet request as Places -->
    {#if !failed.places && mediaKinds.length > 0}
      <section class="el-section el-rise" style="--i: 4" aria-labelledby="explore-media-kinds-heading">
        {@render heading('explore-media-kinds-heading', $t('frameleaf_explore_media_types'))}
        <div class="el-places">
          {#each mediaKinds as kind (kind.id)}
            <a href={kind.href} class="el-place fl-continuous-corners">
              {@render cover(kind.coverAssetId)}
              <span class="el-cover-shade"></span>
              <span>
                <strong>{kind.label}</strong>
                <small>{countLabel(kind.count)}</small>
              </span>
            </a>
          {/each}
        </div>
      </section>
    {/if}

    {#if failed.albums}
      {@render failure('albums', $t('frameleaf_explore_from_your_albums'), 5)}
    {:else if albums.length > 0}
      <section class="el-section el-rise" style="--i: 5" aria-labelledby="explore-albums-heading">
        {@render heading('explore-albums-heading', $t('frameleaf_explore_from_your_albums'))}
        <div class="el-collections">
          {#each albums as album (album.id)}
            <a href={Route.viewAlbum({ id: album.id })}>
              <AlbumCover {album} class="el-album-cover" />
              <span>
                <strong>{album.albumName || $t('unnamed_album')}</strong>
                <small>{countLabel(album.assetCount)}</small>
              </span>
              <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
            </a>
          {/each}
        </div>
      </section>
    {/if}

    <!-- Zero-tag semantic Visual Themes & Palette Colors -->
    <section class="el-section el-rise" style="--i: 4" aria-labelledby="explore-themes-heading">
      {@render heading('explore-themes-heading', $t('frameleaf_explore_visual_themes'))}
      <div class="el-themes">
        {#each EXPLORE_VISUAL_THEMES as theme (theme.id)}
          <a href={theme.href} class="el-theme-card" style:--theme-accent={theme.accent}>
            <span class="el-theme-icon"><Icon icon={theme.icon} size="20" aria-hidden="true" /></span>
            <strong>{$t(theme.labelKey)}</strong>
          </a>
        {/each}
      </div>
    </section>

    {#if colorMoods.length > 0}
      <section class="el-section el-rise" style="--i: 4" aria-labelledby="explore-colors-heading">
        {@render heading('explore-colors-heading', $t('frameleaf_explore_colors_moods'))}
        <div class="el-colors">
          {#each colorMoods as mood (mood.id)}
            <a href={mood.href} class="el-color-card">
              <span class="el-color-swatch" style:background={mood.hex} aria-hidden="true"></span>
              <strong>{$t(mood.labelKey)}</strong>
            </a>
          {/each}
        </div>
      </section>
    {/if}

    {#if !failed.places && cameras.length > 0}
      <section class="el-section el-rise" style="--i: 5" aria-labelledby="explore-cameras-heading">
        {@render heading('explore-cameras-heading', $t('frameleaf_explore_shot_with'))}
        <div class="el-things">
          {#each cameras as camera (camera.id)}
            <a href={camera.href}>
              {#if camera.coverAssetId}
                {@render cover(camera.coverAssetId)}
              {:else}
                <span class="el-cover-empty"><Icon icon={mdiCameraOutline} size="22" aria-hidden="true" /></span>
              {/if}
              <span>
                <strong>{camera.label}</strong>
                <small>{countLabel(camera.count)}</small>
              </span>
              <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
            </a>
          {/each}
        </div>
      </section>
    {/if}

    {#if failed.recents}
      {@render failure('recents', $t('frameleaf_explore_recent_days'), 6)}
    {:else if recentDays.length > 0}
      <section class="el-section el-rise" style="--i: 6" aria-labelledby="explore-recent-heading">
        {@render heading('explore-recent-heading', $t('frameleaf_explore_recent_days'))}
        <div class="el-recent-days">
          {#each recentDays as day (day.day)}
            {@const dayTitle = day.label || $t('frameleaf_explore_date_unknown')}
            <button
              type="button"
              class="el-day-card"
              data-asset-id={day.leadAsset.id}
              onclick={() => onViewAsset(day.leadAsset.id)}
              aria-label={$t('frameleaf_explore_open_item', { values: { name: dayTitle } })}
            >
              <span class="el-day-thumb">
                <img src={thumbnail(day.leadAsset.id)} alt="" loading="lazy" />
                {#if day.hasVideo}
                  <span class="el-day-video">
                    <Icon icon={mdiMovieOpenOutline} size="13" aria-hidden="true" />
                    {$t('video')}
                  </span>
                {/if}
              </span>
              <span class="el-day-copy">
                <strong>{dayTitle}</strong>
                <small>
                  {day.city ? `${day.city} · ` : ''}{countLabel(day.count)}
                </small>
              </span>
            </button>
          {/each}
        </div>
      </section>
    {/if}

    <div class="el-more">
      <a href={Route.memories()}>
        <Icon icon={mdiHistory} aria-hidden="true" />
        <span>{$t('memories')}</span>
        <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
      </a>
      <a href={Route.recentlyAdded()}>
        <Icon icon={mdiClockOutline} aria-hidden="true" />
        <span>{$t('recently_added')}</span>
        <Icon icon={mdiChevronRight} size="16" aria-hidden="true" />
      </a>
    </div>
  {/if}
</div>

{#if movieSource}
  {#key makeMovieSourceKey(movieSource)}
    <MakeMovieSheet bind:open={movieOpen} source={movieSource} />
  {/key}
{/if}

<style>
  /* explore-library.css, with apple-style.css's card radius, continuous corners and "#5 snapping carousels". */
  .explore-library {
    width: 100%;
    max-width: 1400px;
    min-width: 0;
    box-sizing: border-box;
    margin: 0 auto;
    /* The one page gutter: the page area's 8px + --fl-page-inline = 24px desktop, 16px phone. */
    padding: var(--fl-space-8) var(--fl-page-inline) var(--fl-space-10);
    color: var(--fl-text);
  }
  .explore-library a,
  .explore-library button {
    font: inherit;
    color: inherit;
    text-decoration: none;
    cursor: pointer;
  }
  .explore-library :focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .explore-library h1 {
    margin: 0;
    font: var(--fl-type-display);
    letter-spacing: var(--fl-tracking-display);
  }
  .el-header {
    margin-bottom: var(--fl-space-8);
  }
  .el-header p {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font-size: 13px;
    line-height: 1.6;
  }
  .el-section {
    min-width: 0;
    margin: 0 0 var(--fl-space-8);
  }
  .el-section-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-4);
  }
  .explore-library h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 580;
  }
  .el-section-heading a {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-2) 0 var(--fl-space-2) var(--fl-space-2);
    color: var(--fl-muted);
    font-size: 12px;
  }
  .el-section-heading a:hover {
    color: var(--fl-text);
  }
  /* FL-1870 (EXP-33): a finger gets the shared touch target; the link looks the same. */
  @media (pointer: coarse) {
    .el-section-heading a {
      min-height: var(--fl-control-height-touch);
    }
  }
  .explore-library strong {
    font-weight: 560;
  }
  /* FL-707 P5: explanatory text is at least 12px. */
  .explore-library small {
    color: var(--fl-muted);
    font-size: 12px;
    font-weight: 400;
  }
  .el-people {
    display: flex;
    gap: var(--fl-space-6);
    overflow: auto;
    scrollbar-width: thin;
    padding: var(--fl-space-1) var(--fl-space-1) var(--fl-space-3);
  }
  .el-person {
    display: flex;
    /* FL-2423: twelve at 92px are 24px too wide for the full page; down to the avatar's width they fit. */
    flex: 0 1 92px;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 88px;
    text-align: center;
  }
  .el-person strong {
    max-width: 100%;
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .el-person small {
    margin-top: calc(-1 * var(--fl-space-half));
  }
  .el-person-placeholder {
    width: 88px;
    height: 88px;
    background: var(--fl-raised);
  }
  .el-highlights {
    display: grid;
    grid-template-columns: minmax(0, 1.25fr) minmax(260px, 1fr);
    gap: var(--fl-space-5);
  }
  .el-highlights.is-plain {
    grid-template-columns: 1fr;
  }
  .el-highlights.is-plain .el-shortcuts {
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  }
  .el-best {
    position: relative;
    display: block;
    min-height: 220px;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    text-align: start;
  }
  .explore-library .el-best {
    color: white;
  }
  .el-best > img,
  .el-place > img,
  .el-best > .el-cover-empty,
  .el-place > .el-cover-empty {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  /* A wide card shows a band of a taller photo: the one a little above centre, where faces usually are. */
  .el-best > img {
    object-position: center 30%;
  }
  /*
   * Best Photos with nothing ranked yet: the mark sits in the card's top corner, clear of the copy
   * below it, on the dark of a photo so the white copy reads in either theme.
   */
  .el-best > .el-cover-empty {
    place-items: start;
    padding: var(--fl-space-6);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-muted);
  }
  .el-cover-shade {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, transparent 20%, rgb(0 0 0 / 72%));
    pointer-events: none;
  }
  /* FL-707 item 16: a real scrim along the bottom and the left, so the white copy reads on any photo. */
  .el-best > .el-cover-shade {
    background:
      linear-gradient(180deg, transparent 25%, rgb(0 0 0 / 45%) 60%, rgb(0 0 0 / 82%)),
      linear-gradient(90deg, rgb(0 0 0 / 40%), transparent 65%);
  }
  .el-best-copy {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    margin: 72px var(--fl-space-6) var(--fl-space-6); /* fl-tokens-allow: layout offset larger than the spacing scale */
    text-shadow: 0 1px 2px rgb(0 0 0 / 45%);
  }
  /*
   * The "Best Photos" label stands clear of the title. It sits high on the card where the scrim is
   * still light, so it carries its own dark backing: white on it stays at least 4.5:1 on a white photo.
   */
  .el-best-copy > .el-overline {
    align-self: flex-start;
    margin-bottom: var(--fl-space-1);
    margin-inline-start: calc(-1 * var(--fl-space-2));
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: 999px;
    background: rgb(0 0 0 / 60%);
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .el-best-copy > strong {
    max-width: 24ch;
    font-size: 23px;
    line-height: 1.2;
    letter-spacing: -0.025em;
  }
  .explore-library .el-best-copy small {
    color: var(--fl-viewer-text);
  }
  .el-overline {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-size: 12px;
  }
  .el-cover-arrow {
    position: absolute;
    right: 15px;
    bottom: 20px;
  }
  .el-shortcuts {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-3);
  }
  .el-shortcut {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    text-align: start;
  }
  .el-shortcut > span:nth-child(2) {
    flex: 1;
    min-width: 0;
  }
  .el-shortcut strong,
  .el-shortcut small {
    display: block;
  }
  .el-shortcut strong {
    font-size: 12px;
  }
  .el-shortcut small {
    margin-top: var(--fl-space-2);
  }
  .el-shortcut-icon {
    display: inline-flex;
    color: var(--fl-muted);
  }
  .el-places {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: var(--fl-space-4);
  }
  .el-place {
    position: relative;
    display: block;
    min-height: 180px;
    overflow: hidden;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    text-align: start;
  }
  .explore-library .el-place {
    color: white;
  }
  .el-place > span:last-child {
    position: absolute;
    right: 16px;
    bottom: 14px;
    left: 16px;
  }
  .el-place strong,
  .el-place small {
    display: block;
  }
  /* FL-357: a visit offered as an album (landmarks.css `.lm-suggestion`). */
  .lm-suggestion {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: 10px;
    background: var(--fl-raised);
  }
  .lm-thumb {
    position: relative;
    flex: none;
  }
  .lm-thumb img {
    display: block;
    width: 56px;
    height: 56px;
    border-radius: 8px;
    object-fit: cover;
  }
  .lm-thumb-badge {
    position: absolute;
    right: -6px;
    bottom: -6px;
    display: grid;
    border-radius: 50%;
    box-shadow: 0 0 0 2px var(--fl-raised);
  }
  .lm-copy {
    flex: 1;
    min-width: 0;
  }
  .lm-copy strong,
  .lm-copy small {
    display: block;
  }
  .lm-copy small {
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
  }
  .lm-actions {
    display: flex;
    gap: var(--fl-space-2);
  }
  /* FL-354: a landmark card names its kind beside its badge, over the cover's top corner. */
  .el-landmark-kind {
    position: absolute;
    top: 10px;
    left: 10px;
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-1);
    border-radius: var(--fl-radius-pill);
    background: rgb(10 14 12 / 62%);
    backdrop-filter: blur(12px);
    font-size: 11px;
    font-weight: 600;
  }
  .el-place strong {
    font-size: 15px;
    text-transform: capitalize;
  }
  .explore-library .el-place small {
    margin-top: var(--fl-space-2);
    color: var(--fl-viewer-text);
  }
  .el-memory-row {
    display: grid;
    grid-auto-columns: minmax(180px, 1fr);
    grid-auto-flow: column;
    gap: var(--fl-space-3);
    overflow-x: auto;
    scrollbar-width: thin;
    padding-bottom: var(--fl-space-2);
  }
  .el-memory {
    position: relative;
    display: block;
    min-height: 205px;
    overflow: hidden;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    text-align: start;
  }
  .el-memory > img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .el-memory-copy {
    position: absolute;
    right: 14px;
    bottom: 16px;
    left: 14px;
    color: white;
  }
  .el-memory-copy strong {
    display: block;
    font-size: 13px;
    line-height: 1.5;
  }
  .explore-library .el-memory-copy small {
    display: block;
    margin-top: var(--fl-space-2);
    color: var(--fl-viewer-text);
  }
  .el-things,
  .el-collections {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(205px, 1fr));
    gap: var(--fl-space-3);
  }
  .el-things a,
  .el-collections a {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    text-align: start;
  }
  .el-things img,
  .el-things .el-cover-empty,
  .el-collections :global(.el-album-cover) {
    flex: 0 0 62px;
    width: 62px;
    height: 62px;
    object-fit: cover;
  }
  .el-things a > span:not(.el-cover-empty),
  .el-collections a > span {
    flex: 1;
    min-width: 0;
  }
  .el-things a > :global(svg),
  .el-collections a > :global(svg) {
    flex: 0 0 auto;
    margin-inline-end: var(--fl-space-3);
    color: var(--fl-muted);
  }
  .el-things strong,
  .el-collections strong {
    display: block;
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .el-things strong {
    text-transform: capitalize;
  }
  .el-things small,
  .el-collections small {
    display: block;
    margin-top: var(--fl-space-1);
  }
  .el-more {
    display: flex;
    gap: var(--fl-space-3);
    padding-top: var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
  }
  .el-more a {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin-inline-end: var(--fl-space-4);
    padding: var(--fl-space-2) 0;
    font-size: 12px;
  }
  .el-cover-empty {
    display: grid;
    place-items: center;
    min-height: 62px;
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .explore-library a:hover,
  .explore-library button:hover {
    filter: brightness(1.08);
  }

  /*
   * Press and hover (apple-style.css "#2 / #4 motion"): a card settles back on the spring after a
   * press, and the cover inside eases forward a touch while the pointer is over it. Movement only;
   * Reduce Motion keeps the brightness change and drops the scale.
   */
  :is(.el-best, .el-place, .el-person, .el-shortcut, .el-memory, .el-things a, .el-collections a, .el-recent button) {
    transition:
      transform var(--fl-duration) var(--fl-spring),
      filter var(--fl-motion) var(--fl-ease);
  }
  :is(
    .el-best,
    .el-place,
    .el-person,
    .el-shortcut,
    .el-memory,
    .el-things a,
    .el-collections a,
    .el-recent button
  ):active {
    transform: scale(0.98);
    transition-duration: var(--fl-duration-press);
  }
  :is(.el-best, .el-place, .el-memory) > img {
    transition: transform var(--fl-duration-hero) var(--fl-ease);
  }
  :is(.el-best, .el-place, .el-memory):is(:hover, :focus-visible) > img {
    transform: scale(1.03);
  }

  /* First paint: sections rise in order, top to bottom, the last few together. */
  .el-rise {
    animation: el-rise var(--fl-duration) var(--fl-spring) backwards;
    animation-delay: calc(min(var(--i, 0), 6) * var(--fl-stagger));
  }
  @keyframes el-rise {
    from {
      opacity: 0;
      transform: translateY(var(--fl-space-2));
    }
  }
  @media (prefers-reduced-motion: reduce) {
    :is(
      .el-best,
      .el-place,
      .el-person,
      .el-shortcut,
      .el-memory,
      .el-things a,
      .el-collections a,
      .el-recent button
    ):active,
    :is(.el-best, .el-place, .el-memory):is(:hover, :focus-visible) > img {
      transform: none;
    }
    .el-rise {
      animation: fl-fade-in var(--fl-duration-reduced) var(--fl-ease) backwards !important;
      animation-delay: 0s !important;
    }
  }

  /* apple-style.css "#5 snapping carousels" */
  :is(.el-memory-row, .el-people, .el-places, .el-highlights) {
    scroll-snap-type: x mandatory;
    scroll-padding-inline: 4px;
    overscroll-behavior-inline: contain;
  }
  :is(.el-memory-row, .el-people, .el-places, .el-highlights) > * {
    scroll-snap-align: start;
  }

  /* apple-style.css:109-135 continuous corners, grown for the squircle */
  @supports (corner-shape: squircle) {
    .el-best,
    .el-place {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }

  @media (max-width: 1050px) {
    .el-highlights {
      grid-template-columns: 1fr;
    }
    .el-shortcuts {
      grid-template-columns: repeat(4, 1fr);
    }
    .el-shortcut {
      gap: var(--fl-space-2);
      padding: var(--fl-space-3);
    }
    .el-shortcut > :global(svg:last-child) {
      display: none;
    }
  }
  @media (max-width: 600px) {
    .explore-library {
      padding-bottom: var(--fl-space-8);
    }
    .explore-library h1 {
      font-size: var(--fl-font-title);
    }
    .el-people {
      gap: var(--fl-space-4);
    }
    .el-shortcuts {
      grid-template-columns: 1fr 1fr;
    }
    .el-places {
      grid-template-columns: 1fr 1fr;
      gap: var(--fl-space-3);
    }
    .el-place {
      min-height: 160px;
    }
    .el-things {
      grid-template-columns: 1fr 1fr;
      gap: var(--fl-space-2);
    }
    .el-things img,
    .el-things .el-cover-empty {
      flex-basis: 45px;
      width: 45px;
      height: 52px;
    }
    .el-things a {
      gap: var(--fl-space-2);
      /* The arrow that ends the card on wider screens is hidden here; the name still stops short of the edge. */
      padding-inline-end: var(--fl-space-3);
    }
    .el-things a > :global(svg) {
      display: none;
    }
    .el-best-copy {
      margin-inline-start: var(--fl-space-5);
    }
    .el-best > .el-cover-empty {
      padding-inline: var(--fl-space-5);
    }
    .el-more a {
      min-height: 40px;
    }
  }
  /* FL-707 P1: one top padding above every library-side page heading (28px, 16px on phones);
     the page area already adds 8px. */
  .explore-library {
    padding-top: calc(var(--fl-page-top) - var(--fl-space-2));
  }
  .el-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
  }
  .el-surprise {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 2.25rem;
    padding: 0 0.875rem;
    border-radius: var(--fl-radius-pill);
    border: 1px solid var(--fl-border);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .el-surprise:hover {
    border-color: var(--fl-accent);
  }
  .el-together {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.625rem;
    margin-block-start: 0.875rem;
  }
  .el-together-label {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 500;
  }
  .el-together-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .el-together-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4375rem;
    min-height: 2.125rem;
    padding: 0.25rem 0.75rem 0.25rem 0.375rem;
    border-radius: var(--fl-radius-pill);
    border: 1px solid var(--fl-border);
    background: var(--fl-panel);
    font-size: var(--fl-font-small);
    font-weight: 500;
  }
  .el-together-pill:hover {
    border-color: var(--fl-accent);
  }
  .el-together-avatars {
    display: inline-flex;
    align-items: center;
  }
  .el-together-avatars > :global(* + *) {
    margin-inline-start: calc(var(--fl-space-1) * -1.5);
  }
  .el-pet-avatar {
    display: block;
    width: 88px;
    height: 88px;
    overflow: hidden;
    background: var(--fl-raised);
  }
  .el-pet-avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .el-pet {
    position: relative;
    display: block;
  }
  .el-pet-badge {
    position: absolute;
    inset-inline-end: var(--fl-space-1);
    bottom: var(--fl-space-1);
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: rgb(0 0 0 / 70%);
    color: var(--fl-viewer-text);
  }
  .el-together-name :is(strong, small) {
    display: block;
    line-height: 1.25;
  }
  .el-together-name small {
    color: var(--fl-muted);
  }
  /* 2.0: Best Photos, the two photo cards over each other, and the shortcuts. */
  .el-hub-room {
    container-type: inline-size;
  }
  .is-hub {
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 2fr);
    gap: var(--fl-space-3);
  }
  .is-hub .el-hub-side {
    display: grid;
    grid-template-columns: minmax(0, 0.85fr) minmax(0, 0.95fr);
  }
  .is-hub .el-shortcuts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .is-hub .el-hub-cards {
    grid-template-columns: minmax(0, 1fr);
  }
  .is-hub .el-hub-card {
    border-color: transparent;
  }
  .el-mini {
    position: relative;
    display: flex;
    align-items: flex-end;
    min-height: 112px;
    overflow: hidden;
    border-radius: var(--fl-shape-card);
    background: var(--fl-viewer-raised);
    color: var(--fl-viewer-text);
  }
  .explore-library .el-mini {
    color: var(--fl-viewer-text);
  }
  .el-mini > img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center 30%;
  }
  .el-mini > .el-cover-shade {
    background: linear-gradient(180deg, rgb(0 0 0 / 20%), rgb(0 0 0 / 82%));
  }
  .el-mini-copy {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-half);
    min-width: 0;
    padding: var(--fl-space-3);
    text-shadow: 0 1px 2px rgb(0 0 0 / 45%);
  }
  .el-mini-copy strong {
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .explore-library .el-mini-copy small {
    color: var(--fl-viewer-text);
  }
  .el-mini-pill {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: var(--fl-space-1);
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: rgb(0 0 0 / 60%);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .el-mini-pill.is-ai {
    background: var(--fl-ai);
    color: var(--fl-ai-text);
    text-shadow: none;
  }
  .el-hub-side {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .el-hub-cards {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--fl-space-3);
  }
  .el-hub-card {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 0.875rem;
    border-radius: var(--fl-radius-card);
    border: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  .el-hub-card:hover {
    border-color: var(--fl-accent);
  }
  .el-hub-card > span:nth-child(2) {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    flex: 1;
    min-width: 0;
  }
  .el-hub-card strong {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .el-hub-card small {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .el-hub-icon {
    display: grid;
    place-items: center;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 0.625rem;
    flex-shrink: 0;
    color: var(--fl-ai-text);
  }
  .el-hub-icon.is-gems {
    color: var(--fl-warning-text);
    background: var(--fl-warning);
  }
  .el-hub-icon.is-studio {
    color: var(--fl-ai-text);
    background: var(--fl-ai);
  }
  .el-trips {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(18rem, 1fr));
    gap: var(--fl-space-4);
  }
  .el-trip {
    position: relative;
    height: 13rem;
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    background: var(--fl-raised);
  }
  .explore-library .el-trip-link {
    position: absolute;
    inset: 0;
    display: block;
    color: var(--fl-viewer-text);
  }
  .el-trip-triptych {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1.5fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    background: var(--fl-viewer-canvas);
  }
  .el-trip-triptych-side {
    display: grid;
    grid-template-rows: 1fr 1fr;
    gap: 2px; /* fl-tokens-allow: 2px triptych photo seam */
    min-height: 0;
  }
  .el-trip-triptych img,
  .el-trip-single {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .el-trip-copy {
    position: absolute;
    inset-inline: 1rem;
    inset-block-end: 0.875rem;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    padding-inline-end: 6.5rem;
  }
  .el-trip-copy strong {
    font-size: 1rem;
    font-weight: 600;
  }
  .el-trip-copy small {
    font-size: var(--fl-font-small);
    color: rgb(255 255 255 / 84%);
  }
  .explore-library .el-trip-movie {
    position: absolute;
    inset-inline-end: 0.75rem;
    inset-block-end: 0.75rem;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 2rem;
    padding: 0 0.625rem;
    border-radius: var(--fl-radius-pill);
    border: 1px solid rgb(255 255 255 / 22%);
    background: rgb(0 0 0 / 56%);
    color: var(--fl-viewer-text);
    font-size: 0.75rem;
    font-weight: 600;
    backdrop-filter: blur(6px);
  }
  .explore-library .el-trip-movie:hover {
    background: rgb(79 70 229 / 90%);
  }
  .el-themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: var(--fl-space-3);
  }
  .el-theme-card {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.75rem 0.875rem;
    border-radius: var(--fl-radius-card);
    border: 1px solid var(--fl-border);
    background: color-mix(in srgb, var(--theme-accent) 9%, var(--fl-panel));
  }
  .el-theme-card:hover {
    border-color: var(--theme-accent);
  }
  .el-theme-icon {
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--theme-accent) 20%, transparent);
    color: var(--theme-accent);
    flex-shrink: 0;
  }
  .el-theme-card strong {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .el-colors {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: var(--fl-space-3);
  }
  .el-color-card {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.625rem 0.75rem;
    border-radius: var(--fl-radius-card);
    border: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  .el-color-card:hover {
    border-color: var(--fl-accent);
  }
  .el-color-swatch {
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    flex-shrink: 0;
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 22%);
  }
  .el-color-card strong {
    font-size: 0.875rem;
    font-weight: 500;
  }
  .el-recent-days {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(12.5rem, 1fr));
    gap: var(--fl-space-3);
  }
  .el-day-card {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    padding: 0;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    text-align: start;
  }
  .el-day-thumb {
    position: relative;
    display: block;
    aspect-ratio: 4 / 3;
    background: var(--fl-raised);
  }
  .el-day-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .el-day-video {
    position: absolute;
    inset-block-end: 0.5rem;
    inset-inline-start: 0.5rem;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.125rem 0.4375rem;
    border-radius: var(--fl-radius-pill);
    background: rgb(0 0 0 / 68%);
    color: var(--fl-viewer-text);
    font-size: 0.6875rem;
    font-weight: 600;
  }
  .el-day-copy {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    padding: 0.625rem 0.75rem;
  }
  .el-day-copy strong {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .el-day-copy small {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  /* By the room the page has, not the window: the sidebar beside it can be dragged wider. */
  @container (max-width: 1080px) {
    .is-hub .el-shortcut {
      gap: var(--fl-space-2);
      padding: var(--fl-space-3);
    }
  }
  @container (max-width: 960px) {
    .is-hub {
      grid-template-columns: minmax(0, 1fr);
    }
    .is-hub .el-hub-side {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @container (max-width: 620px) {
    .is-hub .el-hub-side {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 700px) {
    .el-hub-cards {
      grid-template-columns: 1fr;
    }
  }
</style>
