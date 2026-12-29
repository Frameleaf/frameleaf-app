<script lang="ts">
  /**
   * Information panel location section (FL-36, FL-354, FL-794, FL-1019, V-24).
   * Displays named place, reverse-geocoded place, coordinates, landmarks, OpenStreetMap link,
   * and optional inferred location insight, with inline edit dialog and error recovery.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import NamedPlaceDialog from '$lib/components/frameleaf/NamedPlaceDialog.svelte';
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import ViewerLocationDialog from '$lib/components/frameleaf/ViewerLocationDialog.svelte';
  import { compassKey, coordinateLabel, coordinatesOf, locationLabel, osmLink } from '$lib/frameleaf/info-panel';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { look } from '$lib/frameleaf/look.svelte';
  import { landmarkHref, landmarkKind } from '$lib/frameleaf/landmarks';
  import { libraryReferenceUrl } from '$lib/frameleaf/library-reference';
  import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
  import { saveThroughSpace } from '$lib/frameleaf/space-details.svelte';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { locationPatch } from '$lib/frameleaf/viewer-location';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { placeNames } from '$lib/utils/place-names';
  import { dismissAssetLocationInsight, getAssetInfo, updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, modalManager } from '@frameleaf/ui';
  import { mdiMapMarkerOutline, mdiMapMarkerPlusOutline, mdiOpenInNew, mdiPencil } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type LocationPatchValue = Exclude<ReturnType<typeof locationPatch>, 'invalid' | null>;

  type DetailPanelLocationProps = {
    isOwner: boolean;
    /** FL-794: allows editing for the owner or an authorized shared-space collaborator. */
    canEdit?: boolean;
    asset: AssetResponseDto;
    /** Propagates the updated asset back to the viewer. */
    onAssetRefresh?: (asset: AssetResponseDto) => void;
  };

  let { isOwner, canEdit, asset = $bindable(), onAssetRefresh }: DetailPanelLocationProps = $props();

  const editable = $derived(canEdit ?? isOwner);
  const insightHeadingId = $props.id();

  let editError = $state<InlineEditFailure | null>(null);
  let saving = $state(false);
  let dismissingInsight = $state(false);
  let dismissInsightFailed = $state(false);
  let retryChange = $state<LocationPatchValue | null>(null);

  const coordinatesPoint = $derived(coordinatesOf(asset.exifInfo));
  // 2.0 names the community too. The server sends it only to those it sends the city to.
  const community = $derived(look.isV2 ? asset.exifInfo?.community : undefined);
  const placeSummary = $derived([community, locationLabel(asset.exifInfo)].filter(Boolean).join(', ') || null);
  const formattedCoords = $derived(coordinateLabel(coordinatesPoint));
  // 2.0 also says how high the camera was and which way it pointed. The server sends both only with the coordinates.
  const altitude = $derived(look.isV2 ? asset.exifInfo?.altitude : null);
  const direction = $derived(look.isV2 ? asset.exifInfo?.imageDirection : null);
  const inUnit = (value: number, unit: 'meter' | 'degree') =>
    formatCount(value, $locale, {
      style: 'unit',
      unit,
      unitDisplay: unit === 'degree' ? 'narrow' : 'short',
      maximumFractionDigits: 0,
    });
  const openStreetMapUrl = $derived(osmLink(coordinatesPoint));

  // FL-354: keep the primary landmark and at most one visually inferred distant landmark.
  const displayedLandmarks = $derived(
    (asset.landmarks ?? []).filter((entry, index) => index === 0 || entry.inference === 'visual').slice(0, 2),
  );

  // FL-1019: user-defined named place, omitted on shared links.
  const userNamedPlace = $derived(authManager.isSharedLink ? null : (asset.namedPlace?.name ?? null));
  const canCreateNamedPlace = $derived(
    isOwner && Boolean(coordinatesPoint) && !userNamedPlace && !authManager.isSharedLink,
  );

  const locationInsight = $derived(coordinatesPoint ? asset.locationInsight : undefined);
  const insightMapsUrl = $derived(libraryReferenceUrl(locationInsight?.mapsUrl));
  const hasLocationContent = $derived(Boolean(placeSummary || formattedCoords || displayedLandmarks.length > 0));
  const recoveryAction = $derived(editError ? inlineEditRecovery(editError) : null);
  const retryHandler = $derived.by(() => {
    const change = retryChange;
    if (recoveryAction !== 'retry' || !change) {
      return undefined;
    }
    return () => handlePromiseError(applyLocationChange(change));
  });

  let mounted = true;
  let viewEpoch = 0;
  let trackedAssetId: string | undefined;

  $effect(() => () => {
    mounted = false;
  });

  $effect.pre(() => {
    const currentId = asset.id;
    if (currentId === trackedAssetId) {
      return;
    }
    trackedAssetId = currentId;
    viewEpoch += 1;
    editError = null;
    saving = false;
    retryChange = null;
    dismissingInsight = false;
    dismissInsightFailed = false;
  });

  function guardActiveView() {
    const epoch = viewEpoch;
    const isSameSession = authManager.captureSession();
    return () => mounted && epoch === viewEpoch && isSameSession();
  }

  function recordFailure(error: unknown, change: LocationPatchValue | null) {
    editError = classifyInlineEditError(error);
    retryChange = change;
  }

  async function syncNamedPlace() {
    if (authManager.isSharedLink) {
      return;
    }
    const isStillCurrent = guardActiveView();
    try {
      const latest = await getAssetInfo({ id: asset.id });
      if (!latest || !isStillCurrent()) {
        return;
      }
      const changed =
        latest.namedPlace?.id !== asset.namedPlace?.id || latest.namedPlace?.name !== asset.namedPlace?.name;
      if (changed) {
        asset = latest;
        onAssetRefresh?.(latest);
      }
    } catch {
      // Named place metadata catches up on the next asset open.
    }
  }

  let observedPlacesRevision = namedPlaces.revision;
  $effect(() => {
    const currentRevision = namedPlaces.revision;
    if (currentRevision !== observedPlacesRevision) {
      observedPlacesRevision = currentRevision;
      untrack(() => void syncNamedPlace());
    }
  });

  function openNamePlaceDialog() {
    if (!coordinatesPoint) {
      return;
    }
    void namedPlaces.load();
    void modalManager.show(NamedPlaceDialog, {
      point: { latitude: coordinatesPoint.lat, longitude: coordinatesPoint.lng },
      where: placeNames(asset.exifInfo).city ?? undefined,
    });
  }

  async function dismissLocationInsight() {
    if (!isOwner || !locationInsight || dismissingInsight) {
      return;
    }
    const isStillCurrent = guardActiveView();
    dismissingInsight = true;
    try {
      await dismissAssetLocationInsight({ id: asset.id });
      if (isStillCurrent()) {
        asset = { ...asset, locationInsight: undefined };
        dismissInsightFailed = false;
        onAssetRefresh?.(asset);
      }
    } catch {
      if (isStillCurrent()) {
        dismissInsightFailed = true;
      }
    } finally {
      if (isStillCurrent()) {
        dismissingInsight = false;
      }
    }
  }

  async function applyLocationChange(change: LocationPatchValue) {
    const isStillCurrent = guardActiveView();
    saving = true;
    try {
      const updated =
        (await saveThroughSpace(asset, change)) ?? (await updateAsset({ id: asset.id, updateAssetDto: change }));
      if (!isStillCurrent()) {
        return;
      }
      asset = updated;
      editError = null;
      retryChange = null;
      onAssetRefresh?.(asset);
      void syncNamedPlace();
    } catch (error) {
      if (!isStillCurrent()) {
        return;
      }
      recordFailure(error, change);
      handleError(error, $t('errors.unable_to_change_location'));
    } finally {
      if (isStillCurrent()) {
        saving = false;
      }
    }
  }

  async function openLocationEditor() {
    const isStillCurrent = guardActiveView();
    const updated = await modalManager.show(ViewerLocationDialog, {
      asset,
      onError: (error: unknown, change: ReturnType<typeof locationPatch>) => {
        if (isStillCurrent()) {
          recordFailure(error, change && change !== 'invalid' ? change : null);
        }
      },
    });

    if (!updated || !isStillCurrent()) {
      return;
    }
    asset = updated;
    editError = null;
    retryChange = null;
    onAssetRefresh?.(asset);
    void syncNamedPlace();
  }

  async function reloadAsset() {
    const isStillCurrent = guardActiveView();
    try {
      const refreshed = await getAssetInfo({ id: asset.id });
      if (!isStillCurrent()) {
        return;
      }
      asset = refreshed;
      editError = null;
      retryChange = null;
      onAssetRefresh?.(asset);
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  }
</script>

<div data-testid="frameleaf-info-location">
  {#if hasLocationContent}
    <button
      type="button"
      class="flex w-full place-items-start justify-between gap-4 py-4 text-start"
      class:hover:text-primary={editable}
      title={editable ? $t('edit_location') : ''}
      onclick={editable ? openLocationEditor : undefined}
    >
      <div class="flex gap-4">
        <div><Icon icon={mdiMapMarkerOutline} size="24" /></div>

        <div class="min-w-0">
          {#if userNamedPlace}
            <p data-testid="frameleaf-info-named-place">{userNamedPlace}</p>
            {#if placeSummary}<p class="text-sm text-gray-500 dark:text-gray-400">{placeSummary}</p>{/if}
          {:else}
            <p>{placeSummary ?? $t('frameleaf_info_no_location')}</p>
          {/if}

          {#if formattedCoords}
            <p class="text-sm text-gray-500 dark:text-gray-400">{formattedCoords}</p>
            {#if typeof altitude === 'number'}
              <p class="text-sm text-gray-500 dark:text-gray-400">
                {$t('frameleaf_info2_altitude', { values: { value: inUnit(altitude, 'meter') } })}
              </p>
            {/if}
            {#if typeof direction === 'number'}
              <p class="text-sm text-gray-500 dark:text-gray-400">
                {$t('frameleaf_info2_direction', {
                  values: { direction: $t(compassKey(direction)), degrees: inUnit(direction, 'degree') },
                })}
              </p>
            {/if}
          {:else if editable}
            <p class="text-sm text-gray-500 dark:text-gray-400">{$t('add_a_location')}</p>
          {/if}
        </div>
      </div>

      {#if editable}
        <div>
          <Icon icon={mdiPencil} size="20" />
        </div>
      {/if}
    </button>

    {#each displayedLandmarks as landmark (landmark.id)}
      {@const titleKey =
        landmark.inference === 'visual'
          ? 'frameleaf_landmark_visual'
          : landmark.inference === 'temporal'
            ? 'frameleaf_landmark_inferred_at'
            : 'frameleaf_landmark_at'}
      {@const subtitleKey =
        landmark.inference === 'visual'
          ? 'frameleaf_landmark_inference_visual'
          : landmark.inference === 'temporal'
            ? 'frameleaf_landmark_inference_temporal'
            : landmarkKind(landmark.kind).labelKey}
      <a
        href={landmarkHref(landmark.id)}
        class="flex items-center gap-4 pb-4 hover:text-primary"
        data-testid="frameleaf-info-landmark"
      >
        <LandmarkBadge {landmark} size={24} />
        <div class="min-w-0">
          <p>{$t(titleKey, { values: { name: landmark.name } })}</p>
          <p class="text-sm text-gray-500 dark:text-gray-400">{$t(subtitleKey)}</p>
        </div>
      </a>
    {/each}

    {#if canCreateNamedPlace}
      <button
        type="button"
        class="ms-10 mb-3 flex items-center gap-1 text-sm hover:text-primary"
        onclick={openNamePlaceDialog}
      >
        <Icon icon={mdiMapMarkerPlusOutline} size="15" aria-hidden />
        {$t('frameleaf_named_places_name_this')}
      </button>
    {/if}

    {#if openStreetMapUrl}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
      <a
        href={openStreetMapUrl}
        target="_blank"
        rel="noopener noreferrer"
        class="ms-10 inline-flex items-center gap-1 text-sm hover:text-primary"
      >
        <Icon icon={mdiOpenInNew} size="15" aria-hidden />
        {$t('open_in_openstreetmap')}
      </a>
    {/if}
  {:else if editable}
    <button
      type="button"
      class="flex w-full place-items-start justify-between gap-4 rounded-lg py-4 text-start hover:text-primary"
      title={$t('add_location')}
      onclick={openLocationEditor}
    >
      <div class="flex gap-4">
        <div><Icon icon={mdiMapMarkerOutline} size="24" /></div>
        <p>{$t('add_a_location')}</p>
      </div>
      <div class="p-1 focus:outline-none">
        <Icon icon={mdiPencil} size="20" />
      </div>
    </button>
  {/if}

  {#if editError}
    <ViewerInlineEditError
      failure={editError}
      busy={saving}
      onRetry={retryHandler}
      onReload={recoveryAction === 'reload' ? () => handlePromiseError(reloadAsset()) : undefined}
    />
  {/if}

  {#if locationInsight}
    <section class="suggestion" aria-labelledby={insightHeadingId}>
      <div class="heading">
        <h4 id={insightHeadingId}>{$t('frameleaf_location_insight_title')}</h4>
        <em class="inferred">{$t('frameleaf_location_insight_inferred')}</em>
      </div>

      <p>
        {$t(locationInsight.relation === 'at' ? 'frameleaf_location_insight_at' : 'frameleaf_location_insight_near', {
          values: { name: locationInsight.name },
        })}
      </p>

      {#if locationInsight.address}
        <p class="muted">{locationInsight.address}</p>
      {/if}

      <p class="muted">{$t('frameleaf_location_insight_inference')}</p>

      {#if insightMapsUrl}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
        <a href={insightMapsUrl} target="_blank" rel="noopener noreferrer" class="hover:text-primary">
          {$t('frameleaf_location_insight_open_maps')}
        </a>
      {/if}

      <p class="muted source">
        <span>{$t('frameleaf_location_insight_source')}</span>
        {#each locationInsight.attributions as attribution (attribution)}
          {@const href = libraryReferenceUrl(attribution.uri)}
          {#if href}
            <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
            <a {href} target="_blank" rel="noopener noreferrer" class="hover:text-primary">
              {attribution.displayName}
            </a>
          {:else}
            <span>{attribution.displayName}</span>
          {/if}
        {/each}
      </p>

      {#if isOwner}
        {#if !dismissInsightFailed}
          <div>
            <Button disabled={dismissingInsight} onclick={dismissLocationInsight}>
              {dismissingInsight
                ? $t('frameleaf_location_insight_dismissing')
                : $t('frameleaf_location_insight_dismiss')}
            </Button>
          </div>
        {:else}
          <InlineError
            message={$t('frameleaf_location_insight_dismiss_failed')}
            onRetry={dismissLocationInsight}
            retrying={dismissingInsight}
            compact
          />
        {/if}
      {/if}
    </section>
  {/if}
</div>

<style>
  .suggestion {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
    font-size: var(--fl-font-callout);
    overflow-wrap: anywhere;
  }

  .suggestion h4 {
    font-weight: 600;
  }

  .heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .muted {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .inferred {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-accent), transparent 86%);
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-style: normal;
    font-weight: 500;
  }

  .source > :global(* + *)::before {
    content: ' · ';
    color: var(--fl-muted);
  }
</style>
