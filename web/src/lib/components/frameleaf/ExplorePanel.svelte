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
  import AlbumCover from '$lib/components/album-page/AlbumCover.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import WildlifeChips from '$lib/components/frameleaf/wildlife/WildlifeChips.svelte';
  import type {
    ExploreBestPhotosPreview,
    ExploreCoverCard,
    ExplorePersonCard,
    ExploreShortcutCounts,
  } from '$lib/frameleaf/explore';
  import { buildExploreShortcuts, captureDayLabel, EXPLORE_PLACE_LIMIT, isVideoAsset } from '$lib/frameleaf/explore';
  import {
    createLandmarkAlbum,
    dismissLandmarkAlbum,
    type LandmarkAlbumSuggestion,
  } from '$lib/frameleaf/landmark-albums';
  import { landmarkKind, type LandmarkCard } from '$lib/frameleaf/landmarks';
  import { formatLocalDateRange } from '$lib/frameleaf/memory-stories';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetMediaSize, type AlbumResponseDto, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronRight,
    mdiClockOutline,
    mdiHistory,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiMovieOpenOutline,
    mdiStarOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /** The sections that load on their own request and can therefore fail on their own. */
  export type ExploreSection = 'people' | 'places' | 'landmarks' | 'things' | 'memories' | 'albums' | 'recents';

  export interface ExploreMemoryCard {
    id: string;
    title: string;
    href: string;
    alt: string;
    src: string;
    count: number;
  }

  interface Props {
    people: ExplorePersonCard[];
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
    /** Newest captures first (not uploads). */
    recents: AssetResponseDto[];
    memories: ExploreMemoryCard[];
    albums: AlbumResponseDto[];
    bestPhotos: ExploreBestPhotosPreview;
    /** FL-1886: false when the account turned Best Photos off; its card goes and the shortcuts take the row. */
    showBestPhotos?: boolean;
    shortcutCounts: ExploreShortcutCounts;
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
    pending = false,
    places,
    landmarks = [],
    albumSuggestion = null,
    things,
    mediaKinds = [],
    recents,
    memories,
    albums,
    bestPhotos,
    showBestPhotos = true,
    shortcutCounts,
    libraryTotal = null,
    failed = {},
    onRetry,
    retrying = false,
    onViewAsset,
  }: Props = $props();

  const shortcuts = $derived(buildExploreShortcuts(shortcutCounts));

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
  const nameOf = (asset: AssetResponseDto) => asset.originalFileName;
</script>

{#snippet heading(id: string, title: string, href?: string)}
  <div class="el-section-heading">
    <h2 {id}>{title}</h2>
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

<div class="explore-library">
  <header class="el-header">
    <h1>{$t('explore')}</h1>
    <p>{$t('frameleaf_explore_intro')}</p>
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
    {:else if pending || people.length > 0}
      <section class="el-section el-rise" style="--i: 0" aria-labelledby="explore-people-heading">
        {@render heading('explore-people-heading', $t('people'), Route.people())}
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
          {/if}
        </div>
      </section>
    {/if}

    <section class="el-section el-rise" style="--i: 1" aria-label={$t('frameleaf_explore_highlights_label')}>
      <div class="el-highlights" class:is-plain={!showBestPhotos}>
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
    </section>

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

    {#if failed.recents}
      {@render failure('recents', $t('frameleaf_explore_recent_captures'), 6)}
    {:else if recents.length > 0}
      <section class="el-section el-rise" style="--i: 6" aria-labelledby="explore-recent-heading">
        {@render heading('explore-recent-heading', $t('frameleaf_explore_recent_captures'))}
        <div class="el-recent">
          {#each recents as asset (asset.id)}
            <button
              type="button"
              data-asset-id={asset.id}
              onclick={() => onViewAsset(asset.id)}
              aria-label={$t('frameleaf_explore_open_item', { values: { name: nameOf(asset) } })}
            >
              <img src={thumbnail(asset.id)} alt="" loading="lazy" />
              <span>{nameOf(asset)}</span>
              {#if isVideoAsset(asset)}
                <span class="el-media-label">
                  <Icon icon={mdiMovieOpenOutline} size="14" aria-hidden="true" />
                  {$t('video')}
                </span>
              {/if}
              <small>{captureDayLabel(asset) ?? $t('frameleaf_explore_date_unknown')}</small>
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
    padding: var(--fl-space-1) var(--fl-space-1) var(--fl-space-3);
  }
  .el-person {
    display: flex;
    flex: 0 0 92px;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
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
  .el-recent {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--fl-space-4);
  }
  .el-recent button {
    position: relative;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    text-align: start;
  }
  .el-recent img {
    display: block;
    width: 100%;
    aspect-ratio: 1.45;
    object-fit: cover;
    border-radius: var(--fl-radius);
  }
  .el-recent button > span:not(.el-media-label) {
    display: block;
    margin-top: var(--fl-space-2);
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .el-recent small {
    display: block;
    margin-top: var(--fl-space-1);
  }
  .el-media-label {
    position: absolute;
    top: 7px;
    right: 7px;
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: 3px;
    background: rgb(0 0 0 / 65%);
    color: white;
    font-size: 10px;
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
    .el-recent {
      grid-template-columns: 1fr 1fr;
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
</style>
