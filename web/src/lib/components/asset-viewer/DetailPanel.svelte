<script lang="ts">
  /**
   * Asset viewer Information panel (FL-36, FL-1811, VIEWER-P7).
   * Renders open primary bands (Captured, Rating, People, Pets, Albums, Tags, Description)
   * followed by persistent collapsible folds (File & Camera, Credits, Scan, Text).
   *
   * Frameleaf 2.0 (FL-2490) shows the same facts in its own order, with People and Pets as one section:
   * Everyday starts with the description and folds the title, rating, tags and technical details away;
   * Advanced keeps them open. The Library's Work layout shows this panel too.
   */
  import { goto } from '$app/navigation';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import AssetSources from '$lib/components/frameleaf/AssetSources.svelte';
  import DocumentTextSection from '$lib/components/frameleaf/DocumentTextSection.svelte';
  import VideoMomentsPanel from '$lib/components/frameleaf/VideoMomentsPanel.svelte';
  import ViewerDetailRows from '$lib/components/frameleaf/ViewerDetailRows.svelte';
  import VideoUnderstandingInfo from '$lib/components/frameleaf/video-understanding/VideoUnderstandingInfo.svelte';
  import { timeToLoadTheMap } from '$lib/constants';
  import { coordinatesOf, ownerLine, type DescriptionReview } from '$lib/frameleaf/info-panel';
  import { look } from '$lib/frameleaf/look.svelte';
  import { originOwnerName, originSpaceName } from '$lib/frameleaf/partner-sharing';
  import { canEditAssetDetails, spaceDetails } from '$lib/frameleaf/space-details.svelte';
  import { isRead, videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { faceManager } from '$lib/stores/face.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { delay } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { placeNames } from '$lib/utils/place-names';
  import {
    AssetMediaSize,
    AssetTypeEnum,
    AssetVisibility,
    LibraryScope,
    getAllAlbums,
    getAssetInfo,
    type AlbumResponseDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, Link, LoadingSpinner, Text } from '@frameleaf/ui';
  import { mdiAccountArrowLeftOutline, mdiAccountOutline, mdiChevronRight, mdiImageAlbum } from '@mdi/js';
  import { untrack, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import AlbumListItemDetails from './AlbumListItemDetails.svelte';
  import DetailPanelAllMetadata from './DetailPanelAllMetadata.svelte';
  import DetailPanelCameraIdentification from './DetailPanelCameraIdentification.svelte';
  import DetailPanelClassification from './DetailPanelClassification.svelte';
  import DetailPanelContentCredentials from './DetailPanelContentCredentials.svelte';
  import DetailPanelCreditField from './DetailPanelCreditField.svelte';
  import DetailPanelDate from './DetailPanelDate.svelte';
  import DetailPanelDescription from './DetailPanelDescription.svelte';
  import DetailPanelFold, { openFold } from './DetailPanelFold.svelte';
  import DetailPanelImageEnrichment from './DetailPanelImageEnrichment.svelte';
  import DetailPanelLocation from './DetailPanelLocation.svelte';
  import DetailPanelPeople from './DetailPanelPeople.svelte';
  import DetailPanelPets from './DetailPanelPets.svelte';
  import DetailPanelPrintBack from './DetailPanelPrintBack.svelte';
  import DetailPanelReplaceSidecar from './DetailPanelReplaceSidecar.svelte';
  import DetailPanelScanSplit from './DetailPanelScanSplit.svelte';
  import DetailPanelStarRating from './DetailPanelStarRating.svelte';
  import DetailPanelTags from './DetailPanelTags.svelte';

  type DetailPanelProps = {
    asset: AssetResponseDto;
    currentAlbum?: AlbumResponseDto | null;
    onAssetSuppressed?: (asset: AssetResponseDto) => void | Promise<void>;
    onAssetUpdate?: (asset: AssetResponseDto) => void;
    /** Only the people and pets, for the Work panel's People tab. */
    part?: 'all' | 'people';
    /** What the Work panel puts above the photo's own facts. */
    lead?: Snippet;
    /** Tagging a person needs the photo on screen; a panel beside the grid opens it first. */
    onAddPerson?: () => void;
  };

  const {
    asset,
    currentAlbum = null,
    onAssetSuppressed,
    onAssetUpdate,
    part = 'all',
    lead,
    onAddPerson,
  }: DetailPanelProps = $props();

  const everyday = $derived(look.isV2 && !look.isAdvanced);
  let peopleCount = $state(0);

  // The key for tags goes to a field that Everyday keeps in a fold.
  $effect.pre(() => {
    if (everyday && assetViewerManager.focusRequest === 'tags') {
      untrack(() => openFold('keywords'));
    }
  });

  const isOwner = $derived(authManager.authenticated && authManager.user.id === asset.ownerId);
  // FL-794: owner or authorized shared-space collaborator may edit date, location, and description.
  const canEditDetails = $derived(canEditAssetDetails(asset));

  let spaceChangesVersion = $state(0);
  let descriptionReview = $state<DescriptionReview | null>(null);

  const ownerSummary = $derived(
    ownerLine(asset, authManager.authenticated ? authManager.user.id : undefined, {
      sharedAlbum: Boolean(currentAlbum && currentAlbum.albumUsers.length > 1),
    }),
  );

  // FL-326: name the source library or shared space for synced/copied items.
  const spaceOriginName = $derived(originSpaceName(asset.origin));
  const partnerOriginName = $derived(originOwnerName(asset.origin));

  const mapCoords = $derived.by(() => {
    const point = coordinatesOf(asset.exifInfo);
    if (!point) {
      return undefined;
    }
    return {
      lat: Number(point.lat.toFixed(7)),
      lng: Number(point.lng.toFixed(7)),
    };
  });

  const returnRoute = $derived(currentAlbum?.id ? Route.viewAlbum(currentAlbum) : Route.photos());

  async function loadAssetAlbums(assetId: string) {
    if (authManager.isSharedLink) {
      return [];
    }
    try {
      return await getAllAlbums({ assetId });
    } catch (error) {
      handleError(error, $t('frameleaf_preservation_albums_error'));
      return [];
    }
  }

  let albumsPromise = $derived(loadAssetAlbums(asset.id));

  // FL-1051 / FL-1054: load video understanding details when enabled for authenticated viewers.
  const canReadVideo = $derived(
    featureFlagsManager.value.videoUnderstanding &&
      asset.type === AssetTypeEnum.Video &&
      authManager.authenticated &&
      !authManager.isSharedLink,
  );

  $effect(() => {
    if (canReadVideo) {
      void videoUnderstanding.load(asset.id);
    }
  });

  const videoInsights = $derived(canReadVideo ? videoUnderstanding.entry(asset.id)?.data : undefined);

  const videoRead = $derived(videoInsights && isRead(videoInsights) ? videoInsights : undefined);

  const hasBoardSources = $derived(
    asset.libraryScope === LibraryScope.Design || asset.libraryScope === LibraryScope.Both,
  );

  const showCreditsFold = $derived(
    asset.hasMetadata &&
      (isOwner || (!authManager.isSharedLink && Boolean(asset.exifInfo?.artist)) || Boolean(asset.exifInfo?.copyright)),
  );

  let mounted = true;
  let viewEpoch = 0;
  let trackedAssetId: string | undefined;

  $effect(() => () => {
    mounted = false;
  });

  $effect.pre(() => {
    const currentId = asset.id;
    if (trackedAssetId === undefined) {
      trackedAssetId = currentId;
      return;
    }
    if (currentId === trackedAssetId) {
      return;
    }
    trackedAssetId = currentId;
    viewEpoch += 1;
    descriptionReview = null;
  });

  function notifyDetailsChanged(updatedAsset: AssetResponseDto) {
    spaceChangesVersion += 1;
    onAssetUpdate?.(updatedAsset);
  }

  async function refreshPeopleAndFaces() {
    const assetId = asset.id;
    const epoch = viewEpoch;
    const isSameSession = authManager.captureSession();
    const updatedAsset = await getAssetInfo({ id: assetId });
    if (!mounted || epoch !== viewEpoch || !isSameSession()) {
      return;
    }
    onAssetUpdate?.(updatedAsset);
    faceManager.clear();
    await faceManager.getAssetFaces(assetId);
  }
</script>

<OnEvents onAlbumAddAssets={() => (albumsPromise = loadAssetAlbums(asset.id))} />

<!-- The parts of the panel, each once; the classic look and the two 2.0 views put them in a different order. -->
{#snippet captured()}
  <section>
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('frameleaf_info_captured')}</h3>
    </div>

    {#if !asset.exifInfo}
      <Text size="small" color="muted">{$t('no_exif_info_available')}</Text>
    {/if}

    <DetailPanelDate {asset} onAssetRefresh={notifyDetailsChanged} />

    <DetailPanelLocation {isOwner} canEdit={canEditDetails} {asset} onAssetRefresh={notifyDetailsChanged} />

    {#if mapCoords && featureFlagsManager.value.map}
      <div class="fl-info-map h-90">
        {#await import('$lib/components/shared-components/map/Map.svelte')}
          {#await delay(timeToLoadTheMap) then}
            <div class="flex size-full items-center justify-center">
              <LoadingSpinner />
            </div>
          {/await}
        {:then { default: Map }}
          <Map
            mapMarkers={[
              {
                lat: mapCoords.lat,
                lon: mapCoords.lng,
                id: asset.id,
                ...placeNames(asset.exifInfo),
              },
            ]}
            center={mapCoords}
            zoom={12.5}
            simplified
            useLocationPin
            showSimpleControls
            onOpenInMapView={() => goto(Route.map({ ...mapCoords, zoom: 12.5 }))}
          >
            {#snippet popup({ marker })}
              {@const { lat, lon } = marker}
              <div class="flex flex-col items-center gap-1">
                <Text fontWeight="bold">{lat.toPrecision(6)}, {lon.toPrecision(6)}</Text>
                <Link
                  href="https://www.openstreetmap.org/?mlat={lat}&mlon={lon}&zoom=13#map=15/{lat}/{lon}"
                  class="text-primary"
                >
                  {$t('open_in_openstreetmap')}
                </Link>
              </div>
            {/snippet}
          </Map>
        {/await}
      </div>
    {/if}
  </section>
{/snippet}

{#snippet spaceChanges()}
  {#if spaceDetails.spaceId}
    {#if !spaceDetails.canEditDetails}
      <p class="fl-space-viewer-line">
        {$t('frameleaf_spaces_viewer_line', { values: { space: spaceDetails.spaceName } })}
      </p>
    {/if}
    {#await import('$lib/components/frameleaf/SharedSpaceChanges.svelte') then { default: SharedSpaceChanges }}
      <SharedSpaceChanges
        spaceId={spaceDetails.spaceId}
        assetId={asset.id}
        title={$t('frameleaf_space_changes_item')}
        version={spaceChangesVersion}
        onUndone={async () => onAssetUpdate?.(await getAssetInfo({ id: asset.id }))}
      />
    {/await}
  {/if}
{/snippet}

{#snippet rating()}
  <DetailPanelStarRating {asset} {isOwner} onAssetRefresh={(updated) => onAssetUpdate?.(updated)} />
{/snippet}

{#snippet source()}
  <AssetSources assetId={asset.id} canRead={isOwner} added={asset.createdAt} headingClass="fl-info-heading" />
{/snippet}

{#snippet people()}
  {#if videoInsights && isRead(videoInsights)}
    <DetailPanelPeople
      {asset}
      {isOwner}
      previousRoute={returnRoute}
      onFacesChanged={refreshPeopleAndFaces}
      foundPersonIds={videoInsights.people.flatMap((person) => (person.personId ? [person.personId] : []))}
    />
    <VideoUnderstandingInfo assetId={asset.id} data={videoInsights} canEdit={isOwner} />
  {:else}
    <DetailPanelPeople {asset} {isOwner} previousRoute={returnRoute} onFacesChanged={refreshPeopleAndFaces} />
    {#if videoInsights}
      <VideoUnderstandingInfo assetId={asset.id} data={videoInsights} canEdit={isOwner} />
    {/if}
  {/if}
{/snippet}

{#snippet peopleAndPets()}
  <DetailPanelPets
    {asset}
    {isOwner}
    peopleCount={peopleCount + (videoRead?.people.length ?? 0)}
    onAddPerson={() => (onAddPerson ? onAddPerson() : assetViewerManager.toggleFaceEditMode())}
  >
    {#snippet people()}
      {#if videoRead}
        <VideoUnderstandingInfo assetId={asset.id} data={videoRead} canEdit={isOwner} part="people" />
      {/if}
      <DetailPanelPeople
        {asset}
        {isOwner}
        previousRoute={returnRoute}
        onFacesChanged={refreshPeopleAndFaces}
        foundPersonIds={videoRead?.people.flatMap((person) => (person.personId ? [person.personId] : []))}
        bare
        bind:count={peopleCount}
      />
    {/snippet}
  </DetailPanelPets>
  {#if videoInsights}
    <VideoUnderstandingInfo assetId={asset.id} data={videoInsights} canEdit={isOwner} part="rest" />
  {/if}
{/snippet}

{#snippet albums()}
  {#await albumsPromise then albumList}
    {#if albumList.length > 0}
      <section>
        <div class="fl-info-heading-row">
          <h3 class="fl-info-heading">{$t(look.isV2 ? 'albums' : 'appears_in')}</h3>
        </div>
        <div class="fl-info-albums">
          {#each albumList as album (album.id)}
            <a href={Route.viewAlbum(album)}>
              {#if album.albumThumbnailAssetId}
                <img
                  alt=""
                  src={getAssetMediaUrl({ id: album.albumThumbnailAssetId, size: AssetMediaSize.Preview })}
                  draggable="false"
                />
              {:else}
                <Icon icon={mdiImageAlbum} size="20" aria-hidden />
              {/if}
              <span>
                <strong>{album.albumName}</strong>
                <small><AlbumListItemDetails {album} /></small>
              </span>
              <Icon icon={mdiChevronRight} size="18" aria-hidden />
            </a>
          {/each}
        </div>
      </section>
    {/if}
  {/await}
{/snippet}

{#snippet smartAlbums()}
  {#if authManager.authenticated}
    <DetailPanelClassification {asset} {isOwner} />
  {/if}
{/snippet}

{#snippet tags()}
  {#if authManager.authenticated && authManager.preferences.tags.enabled}
    <DetailPanelTags {asset} {isOwner} onAssetRefresh={(updated) => onAssetUpdate?.(updated)} />
  {/if}
{/snippet}

{#snippet title()}
  {#if asset.hasMetadata && (isOwner || asset.exifInfo?.title)}
    <section>
      <h2>{$t('frameleaf_metadata_title')}</h2>
      {#key asset.id}
        <DetailPanelCreditField
          {asset}
          field="title"
          label={$t('frameleaf_metadata_title')}
          isOwner={isOwner && !authManager.isSharedLink}
          onAssetRefresh={onAssetUpdate}
        />
      {/key}
    </section>
  {/if}
{/snippet}

{#snippet technical()}
  <DetailPanelFold
    id="details"
    label={$t(look.isV2 ? 'frameleaf_info2_file_camera' : 'frameleaf_info_fold_file_camera')}
  >
    <ViewerDetailRows {asset} {isOwner} />
    <DetailPanelCameraIdentification {asset} {isOwner} />
    {#if isOwner && !authManager.isSharedLink && asset.type === AssetTypeEnum.Image && !asset.isOffline && asset.visibility !== AssetVisibility.Locked}
      {#key asset.id}<DetailPanelReplaceSidecar {asset} />{/key}
    {/if}
    {#if !asset.isOffline && (!authManager.isSharedLink || asset.hasMetadata)}
      {#key asset.id}<DetailPanelAllMetadata {asset} />{/key}
    {/if}
  </DetailPanelFold>
{/snippet}

{#snippet credits()}
  {#if showCreditsFold}
    <DetailPanelFold id="credits" label={$t('frameleaf_metadata_credits')}>
      <section>
        {#key asset.id}
          {#if !authManager.isSharedLink && (isOwner || asset.exifInfo?.artist)}
            <h3>{$t('frameleaf_metadata_artist')}</h3>
            <DetailPanelCreditField
              {asset}
              field="artist"
              label={$t('frameleaf_metadata_artist')}
              {isOwner}
              onAssetRefresh={onAssetUpdate}
            />
          {/if}
          {#if isOwner || asset.exifInfo?.copyright}
            <h3>{$t('frameleaf_metadata_copyright')}</h3>
            <DetailPanelCreditField
              {asset}
              field="copyright"
              label={$t('frameleaf_metadata_copyright')}
              isOwner={isOwner && !authManager.isSharedLink}
              onAssetRefresh={onAssetUpdate}
            />
          {/if}
        {/key}
      </section>
    </DetailPanelFold>
  {/if}
{/snippet}

{#snippet description()}
  <DetailPanelImageEnrichment
    {asset}
    {isOwner}
    onAssetRefresh={(updated) => onAssetUpdate?.(updated)}
    {onAssetSuppressed}
    localDraft={!everyday}
    onDescriptionReview={(review) => (descriptionReview = review)}
  >
    {#snippet descriptionEditor(evidence, headingAction)}
      <DetailPanelDescription
        {asset}
        isOwner={canEditDetails}
        review={descriptionReview}
        {evidence}
        {headingAction}
        onAssetRefresh={notifyDetailsChanged}
      />
    {/snippet}

    {#snippet beforeSensitivity()}
      {#if everyday}
        {@render peopleAndPets()}
      {/if}
      <VideoMomentsPanel {asset} {isOwner} />
      {#if everyday}
        {@render albums()}
        {@render smartAlbums()}
        {@render spaceChanges()}
        <DetailPanelFold id="keywords" label={$t('frameleaf_info2_title_rating_tags')} headings>
          {@render title()}
          {@render rating()}
          {@render tags()}
        </DetailPanelFold>
      {/if}

      {@render technical()}
      {#if look.isV2}
        {#if !authManager.isSharedLink && (isOwner || hasBoardSources)}
          <DetailPanelFold id="source" label={$t('frameleaf_boards_source')} lazy>
            {@render source()}
          </DetailPanelFold>
        {/if}
        {@render credits()}
        <DetailPanelFold id="credentials" label={$t('frameleaf_info2_content_credentials')}>
          <DetailPanelContentCredentials {asset} />
        </DetailPanelFold>
      {:else}
        <DetailPanelContentCredentials {asset} />
        {@render credits()}
      {/if}
    {/snippet}
  </DetailPanelImageEnrichment>
{/snippet}

<div class="fl-info">
  {#if part === 'people'}
    {@render peopleAndPets()}
  {:else}
    {@render lead?.()}
    {@render captured()}
    {#if everyday}
      {@render description()}
    {:else}
      {@render spaceChanges()}
      {@render rating()}
      {#if look.isV2}
        {@render peopleAndPets()}
      {:else}
        {#if hasBoardSources}
          {@render source()}
        {/if}
        {@render people()}
        <DetailPanelPets {asset} {isOwner} />
      {/if}
      {@render albums()}
      {@render smartAlbums()}
      {@render tags()}
      {@render title()}
      {@render description()}
    {/if}

    <DetailPanelFold id="scan" label={$t(look.isV2 ? 'frameleaf_info2_scan' : 'frameleaf_info_fold_scan')} headings>
      {#if isOwner && !authManager.isSharedLink && asset.type === AssetTypeEnum.Image}
        <DetailPanelScanSplit {asset} />
      {/if}
      {#if !authManager.isSharedLink && asset.type === AssetTypeEnum.Image}
        <DetailPanelPrintBack {asset} {isOwner} />
      {/if}
    </DetailPanelFold>

    <DetailPanelFold id="text" label={$t(look.isV2 ? 'frameleaf_info2_text' : 'frameleaf_documents_text_in_photo')}>
      <DocumentTextSection {asset} />
    </DetailPanelFold>

    {#if ownerSummary}
      <p class="fl-owner" data-testid="detail-panel-owner">
        <Icon icon={mdiAccountOutline} size="16" aria-hidden />
        {ownerSummary.kind === 'shared'
          ? $t('frameleaf_info_shared_by', { values: { name: ownerSummary.name } })
          : $t('frameleaf_info_owned_by', { values: { name: ownerSummary.name } })}
      </p>
    {/if}

    {#if spaceOriginName || partnerOriginName}
      <p class="fl-owner" data-testid="detail-panel-origin">
        <Icon icon={mdiAccountArrowLeftOutline} size="16" aria-hidden />
        {spaceOriginName
          ? $t('frameleaf_space_origin', { values: { name: spaceOriginName } })
          : $t('frameleaf_partner_origin', { values: { name: partnerOriginName ?? '' } })}
      </p>
    {/if}
  {/if}
</div>

<style>
  .fl-info {
    padding: var(--fl-space-1) var(--fl-space-6) var(--fl-space-12);
  }

  .fl-info > :global(section) {
    margin: 0;
    padding: var(--fl-space-4) 0;
    border-bottom: 1px solid var(--fl-viewer-border);
  }

  .fl-info-map {
    margin-top: var(--fl-space-4);
    overflow: hidden;
    border-radius: var(--fl-radius-card);
  }

  .fl-info :global(.fl-info-heading-row) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    min-height: 24px;
    margin-bottom: var(--fl-space-2);
  }

  .fl-info :global(.fl-info-heading) {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
    font-weight: 550;
    letter-spacing: 0.05em;
    line-height: 1.3;
    text-transform: uppercase;
  }

  .fl-info-albums {
    display: grid;
    gap: var(--fl-space-1);
  }

  .fl-info-albums a {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: calc(100% + 16px);
    min-height: 52px;
    margin: 0 calc(-1 * var(--fl-space-2));
    padding: var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    color: var(--fl-viewer-text);
    text-decoration: none;
  }

  .fl-info-albums a:hover {
    background: var(--fl-viewer-raised);
  }

  .fl-info-albums img {
    flex-shrink: 0;
    width: 40px;
    height: 40px;
    border-radius: var(--fl-radius-control);
    object-fit: cover;
  }

  .fl-info-albums a > :global(svg) {
    flex-shrink: 0;
    color: var(--fl-viewer-muted);
  }

  .fl-info-albums span {
    display: grid;
    flex: 1;
    gap: var(--fl-space-half);
    min-width: 0;
  }

  .fl-info-albums strong {
    overflow: hidden;
    font-size: var(--fl-font-size);
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .fl-info-albums small {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  .fl-owner {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    padding: var(--fl-space-4) 0;
    border-bottom: 1px solid var(--fl-viewer-border, rgb(255 255 255 / 8%));
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
  }
  .fl-space-viewer-line {
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
</style>
