<script lang="ts">
  import { placeNames } from '$lib/utils/place-names';
  import { goto } from '$app/navigation';
  import DetailPanelAllMetadata from '$lib/components/asset-viewer/DetailPanelAllMetadata.svelte';
  import DetailPanelCameraIdentification from '$lib/components/asset-viewer/DetailPanelCameraIdentification.svelte';
  import DetailPanelContentCredentials from '$lib/components/asset-viewer/DetailPanelContentCredentials.svelte';
  import DetailPanelDate from '$lib/components/asset-viewer/DetailPanelDate.svelte';
  import DetailPanelFold from '$lib/components/asset-viewer/DetailPanelFold.svelte';
  import DetailPanelDescription from '$lib/components/asset-viewer/DetailPanelDescription.svelte';
  import DetailPanelImageEnrichment from '$lib/components/asset-viewer/DetailPanelImageEnrichment.svelte';
  import DetailPanelLocation from '$lib/components/asset-viewer/DetailPanelLocation.svelte';
  import DetailPanelPrintBack from '$lib/components/asset-viewer/DetailPanelPrintBack.svelte';
  import DetailPanelReplaceSidecar from '$lib/components/asset-viewer/DetailPanelReplaceSidecar.svelte';
  import DetailPanelScanSplit from '$lib/components/asset-viewer/DetailPanelScanSplit.svelte';
  import DetailPanelRating from '$lib/components/asset-viewer/DetailPanelStarRating.svelte';
  import DetailPanelClassification from '$lib/components/asset-viewer/DetailPanelClassification.svelte';
  import DetailPanelTags from '$lib/components/asset-viewer/DetailPanelTags.svelte';
  import AssetSources from '$lib/components/frameleaf/AssetSources.svelte';
  import DocumentTextSection from '$lib/components/frameleaf/DocumentTextSection.svelte';
  import VideoMomentsPanel from '$lib/components/frameleaf/VideoMomentsPanel.svelte';
  import ViewerDetailRows from '$lib/components/frameleaf/ViewerDetailRows.svelte';
  import VideoUnderstandingInfo from '$lib/components/frameleaf/video-understanding/VideoUnderstandingInfo.svelte';
  import { isRead, videoUnderstanding } from '$lib/frameleaf/video-understanding.svelte';
  import { canEditAssetDetails, spaceDetails } from '$lib/frameleaf/space-details.svelte';
  import { timeToLoadTheMap } from '$lib/constants';
  import { coordinatesOf, ownerLine, type DescriptionReview } from '$lib/frameleaf/info-panel';
  import { originOwnerName } from '$lib/frameleaf/partner-sharing';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { delay } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetTypeEnum,
    AssetVisibility,
    getAllAlbums,
    LibraryScope,
    getAssetInfo,
    type AlbumResponseDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, Link, LoadingSpinner, Text } from '@frameleaf/ui';
  import { mdiAccountArrowLeftOutline, mdiAccountOutline, mdiChevronRight, mdiImageAlbum } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';
  import OnEvents from '../OnEvents.svelte';
  import AlbumListItemDetails from './AlbumListItemDetails.svelte';
  import DetailPanelCreditField from './DetailPanelCreditField.svelte';
  import DetailPanelPeople from '$lib/components/asset-viewer/DetailPanelPeople.svelte';
  import DetailPanelPets from '$lib/components/asset-viewer/DetailPanelPets.svelte';
  import { faceManager } from '$lib/stores/face.svelte';

  interface Props {
    asset: AssetResponseDto;
    currentAlbum?: AlbumResponseDto | null;
    onAssetSuppressed?: (asset: AssetResponseDto) => void | Promise<void>;
    onAssetUpdate?: (asset: AssetResponseDto) => void;
  }

  let { asset, currentAlbum = null, onAssetSuppressed, onAssetUpdate }: Props = $props();

  let isOwner = $derived(authManager.authenticated && authManager.user.id === asset.ownerId);
  // FL-794: opened from a shared space where the person may change details, the date, place and
  // description save for everyone in the space; each change is listed below with Undo.
  const canEditDetails = $derived(canEditAssetDetails(asset));
  let changesVersion = $state(0);
  const onDetailsChanged = (updatedAsset: AssetResponseDto) => {
    changesVersion++;
    onAssetUpdate?.(updatedAsset);
  };
  // A shared link strips the owner from the asset, so it never shows one (the server drops it).
  const owner = $derived(
    ownerLine(asset, authManager.authenticated ? authManager.user.id : undefined, {
      sharedAlbum: !!currentAlbum && currentAlbum.albumUsers.length > 1,
    }),
  );
  // FL-326: a copy partner sharing brought into this library names the library it came from (MediaViewer.jsx .mv-origin)
  const originName = $derived(originOwnerName(asset.origin));
  let latlng = $derived(
    (() => {
      const point = coordinatesOf(asset.exifInfo);
      if (point) {
        return { lat: Number(point.lat.toFixed(7)), lng: Number(point.lng.toFixed(7)) };
      }
    })(),
  );
  let previousId: string | undefined = $state();
  let previousRoute = $derived(currentAlbum?.id ? Route.viewAlbum(currentAlbum) : Route.photos());
  /**
   * FL-36: where the stored description came from, reported by the enrichment card so the
   * editor above can badge it without a second request. Reset per asset, because a
   * provenance carried over from the previous item would be a lie about this one.
   */
  let descriptionReview = $state<DescriptionReview | null>(null);

  const refreshAlbums = async () => {
    if (authManager.isSharedLink) {
      return [];
    }

    try {
      return await getAllAlbums({ assetId: asset.id });
    } catch (error) {
      handleError(error, $t('frameleaf_preservation_albums_error'));
      return [];
    }
  };

  let albums = $derived(refreshAlbums());

  // FL-1051 / FL-1054: what Frameleaf found reading a video; the player loads it too.
  const readsVideo = $derived(
    featureFlagsManager.value.videoUnderstanding &&
      asset.type === AssetTypeEnum.Video &&
      authManager.authenticated &&
      !authManager.isSharedLink,
  );
  $effect(() => {
    if (readsVideo) {
      void videoUnderstanding.load(asset.id);
    }
  });
  const understood = $derived(readsVideo ? videoUnderstanding.entry(asset.id)?.data : undefined);

  let alive = true;
  let generation = 0;
  onDestroy(() => {
    alive = false;
  });

  $effect.pre(() => {
    if (!previousId) {
      previousId = asset.id;
      return;
    }

    if (asset.id === previousId) {
      return;
    }

    generation++;
    descriptionReview = null;
    previousId = asset.id;
  });

  const handleRefreshPeople = async () => {
    const id = asset.id;
    const owner = generation;
    const isCurrentSession = authManager.captureSession();
    const updatedAsset = await getAssetInfo({ id });
    if (!alive || owner !== generation || !isCurrentSession()) {
      return;
    }
    onAssetUpdate?.(updatedAsset);
    faceManager.clear();
    await faceManager.getAssetFaces(id);
  };
</script>

<OnEvents onAlbumAddAssets={() => (albums = refreshAlbums())} />

<!--
  VIEWER-P7 (.mv-info-scroll, .mv-info section, .mv-info h3; media-viewer.css:967-990): every part of
  the card is a band with a divider under it and a small uppercase label (`fl-info-heading`) on top.

  FL-1811 (prototype PR 102): when, where, the rating, who, albums, tags and words stay open; the file
  and camera facts, credits, the sensitive-content check, the scan and the text fold away
  (`DetailPanelFold`), each remembering whether it was left open.
-->
<div class="fl-info">
  <!-- V-6: a missing original is explained by the viewer's offline banner (ViewerOfflineBanner), not again here. -->

  <!-- FL-36: the design's Captured section carries the date, the timezone and the place. -->
  <section>
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('frameleaf_info_captured')}</h3>
    </div>

    {#if !asset.exifInfo}
      <Text size="small" color="muted">{$t('no_exif_info_available')}</Text>
    {/if}

    <DetailPanelDate {asset} onAssetRefresh={onDetailsChanged} />

    <DetailPanelLocation {isOwner} canEdit={canEditDetails} {asset} onAssetRefresh={onDetailsChanged} />

    {#if latlng && featureFlagsManager.value.map}
      <div class="fl-info-map h-90">
        {#await import('$lib/components/shared-components/map/Map.svelte')}
          {#await delay(timeToLoadTheMap) then}
            <!-- show the loading spinner only if loading the map takes too much time -->
            <div class="flex size-full items-center justify-center">
              <LoadingSpinner />
            </div>
          {/await}
        {:then { default: Map }}
          <Map
            mapMarkers={[
              {
                lat: latlng.lat,
                lon: latlng.lng,
                id: asset.id,
                ...placeNames(asset.exifInfo),
              },
            ]}
            center={latlng}
            zoom={12.5}
            simplified
            useLocationPin
            showSimpleControls
            onOpenInMapView={() => goto(Route.map({ ...latlng, zoom: 12.5 }))}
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

  {#if spaceDetails.spaceId}
    {#await import('$lib/components/frameleaf/SharedSpaceChanges.svelte') then { default: SharedSpaceChanges }}
      <SharedSpaceChanges
        spaceId={spaceDetails.spaceId}
        assetId={asset.id}
        title={$t('frameleaf_space_changes_item')}
        version={changesVersion}
        onUndone={async () => onAssetUpdate?.(await getAssetInfo({ id: asset.id }))}
      />
    {/await}
  {/if}

  <!-- FL-1811: the rating sits directly under Captured (owner, 2026-11-26). -->
  <DetailPanelRating {asset} {isOwner} onAssetRefresh={(updatedAsset) => onAssetUpdate?.(updatedAsset)} />

  <!-- A Boards item's Source (Saved with, Page, the saved note, Added), as the Boards inspector shows it. -->
  {#if asset.libraryScope === LibraryScope.Design || asset.libraryScope === LibraryScope.Both}
    <AssetSources assetId={asset.id} canRead={isOwner} added={asset.createdAt} headingClass="fl-info-heading" />
  {/if}

  {#if understood && isRead(understood)}
    <!-- FL-1054: for a video Frameleaf has read, its people (with times) and chapters take the People section's place. -->
    <!-- Adding someone by hand stays as it is today, with anyone tagged that reading didn't find. -->
    <DetailPanelPeople
      {asset}
      {isOwner}
      {previousRoute}
      onFacesChanged={handleRefreshPeople}
      foundPersonIds={understood.people.flatMap((person) => (person.personId ? [person.personId] : []))}
    />
    <VideoUnderstandingInfo assetId={asset.id} data={understood} canEdit={isOwner} />
  {:else}
    <DetailPanelPeople {asset} {isOwner} {previousRoute} onFacesChanged={handleRefreshPeople} />
    {#if understood}
      <VideoUnderstandingInfo assetId={asset.id} data={understood} canEdit={isOwner} />
    {/if}
  {/if}
  <!-- FL-58: the owner's pets in this photo, with add, draw and undo. -->
  <DetailPanelPets {asset} {isOwner} />

  {#await albums then albums}
    {#if albums.length > 0}
      <section>
        <div class="fl-info-heading-row">
          <h3 class="fl-info-heading">{$t('appears_in')}</h3>
        </div>
        <!-- MediaViewer.jsx `.mv-albums`: a 40px cover, the name over its count, and a chevron. -->
        <div class="fl-info-albums">
          {#each albums as album (album.id)}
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

  <!-- Smart albums: the rules that put this item in an album. -->
  {#if authManager.authenticated}
    <DetailPanelClassification {asset} {isOwner} />
  {/if}

  {#if authManager.authenticated && authManager.preferences.tags.enabled}
    <DetailPanelTags {asset} {isOwner} onAssetRefresh={(updatedAsset) => onAssetUpdate?.(updatedAsset)} />
  {/if}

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

  <!-- The description, once, with its AI evidence; the card also places everything down to its own fold. -->
  <DetailPanelImageEnrichment
    {asset}
    {isOwner}
    onAssetRefresh={(updatedAsset) => onAssetUpdate?.(updatedAsset)}
    {onAssetSuppressed}
    onDescriptionReview={(review) => (descriptionReview = review)}
  >
    {#snippet descriptionEditor(evidence)}
      <DetailPanelDescription
        {asset}
        isOwner={canEditDetails}
        review={descriptionReview}
        {evidence}
        onAssetRefresh={onDetailsChanged}
      />
    {/snippet}
    {#snippet beforeSensitivity()}
      <!-- FL-59: a video's reusable frames, cover and timestamped moments. -->
      <VideoMomentsPanel {asset} {isOwner} />

      <!--
        FL-36: the file, path, image, camera, lens, exposure, video and checksum rows the design
        puts under Details. `infoDetailRows` decides which of them this asset can fill and keeps
        the path and the checksum owner-only.
      -->
      <DetailPanelFold id="details" label={$t('frameleaf_info_fold_file_camera')}>
        <ViewerDetailRows {asset} {isOwner} />
        <DetailPanelCameraIdentification {asset} {isOwner} />
        {#if isOwner && !authManager.isSharedLink && asset.type === AssetTypeEnum.Image && !asset.isOffline && asset.visibility !== AssetVisibility.Locked}
          {#key asset.id}<DetailPanelReplaceSidecar {asset} />{/key}
        {/if}
        {#if !asset.isOffline && (!authManager.isSharedLink || asset.hasMetadata)}
          {#key asset.id}<DetailPanelAllMetadata {asset} />{/key}
        {/if}
      </DetailPanelFold>

      <!-- FL-804 (FL-791): Content credentials sit after Details so when/where/file stay first in Information. -->
      <DetailPanelContentCredentials {asset} />

      <!-- A shared link never shows the artist, so an artist alone leaves nothing to fold there. -->
      {#if asset.hasMetadata && (isOwner || (!authManager.isSharedLink && asset.exifInfo?.artist) || asset.exifInfo?.copyright)}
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
  </DetailPanelImageEnrichment>

  <DetailPanelFold id="scan" label={$t('frameleaf_info_fold_scan')} headings>
    {#if isOwner && !authManager.isSharedLink && asset.type === AssetTypeEnum.Image}
      <DetailPanelScanSplit {asset} />
    {/if}
    {#if !authManager.isSharedLink && asset.type === AssetTypeEnum.Image}
      <DetailPanelPrintBack {asset} {isOwner} />
    {/if}
  </DetailPanelFold>

  <!-- FL-63: "Text in this photo". -->
  <DetailPanelFold id="text" label={$t('frameleaf_documents_text_in_photo')}>
    <DocumentTextSection {asset} />
  </DetailPanelFold>

  <!-- V-27: who owns or shared someone else's item, under the albums (MediaViewer.jsx:2514-2519). -->
  {#if owner}
    <p class="fl-owner" data-testid="detail-panel-owner">
      <Icon icon={mdiAccountOutline} size="16" aria-hidden />
      {owner.kind === 'shared'
        ? $t('frameleaf_info_shared_by', { values: { name: owner.name } })
        : $t('frameleaf_info_owned_by', { values: { name: owner.name } })}
    </p>
  {/if}

  {#if originName}
    <p class="fl-owner" data-testid="detail-panel-origin">
      <Icon icon={mdiAccountArrowLeftOutline} size="16" aria-hidden />
      {$t('frameleaf_partner_origin', { values: { name: originName } })}
    </p>
  {/if}
</div>

<style>
  /* .mv-info-scroll (media-viewer.css:967-972): the details sit 24px in from the card's edges. */
  .fl-info {
    padding: var(--fl-space-1) var(--fl-space-6) var(--fl-space-12);
  }

  /* .mv-info section (media-viewer.css:973-978): one band per part, a divider under each. */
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

  /* .mv-section-heading (media-viewer.css:991-1001): the label, and any action, on one line. */
  .fl-info :global(.fl-info-heading-row) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    min-height: 24px;
    margin-bottom: var(--fl-space-2);
  }

  /* .mv-info h3 (media-viewer.css:979-990): a small uppercase muted label. */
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

  /* .mv-albums (media-viewer.css:1723-1769): one row per album, the hover fill reaching past the text. */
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

  /* .mv-owner (media-viewer.css:1690-1699). */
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
</style>
