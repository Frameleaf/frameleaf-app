<script lang="ts">
  import { placeNames } from '$lib/utils/place-names';
  /**
   * The information panel's inline location edit (FL-36).
   *
   * Ported from the location row and `LocationDialog` in
   * `design/frameleaf/template/src/MediaViewer.jsx`. The edit is the template's "Edit location"
   * dialog (`ViewerLocationDialog`, audit V-24: place names, coordinates and a pin map), and the
   * write is `updateAsset`. The row adds the design's second line (the coordinates) and
   * the OpenStreetMap deep link beneath it.
   *
   * A failed save reports in place: retry replays the same change, a stale asset is reloaded
   * instead of rewritten, and a rejected or forbidden point is stated without a retry.
   */
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import { coordinateLabel, coordinatesOf, locationLabel, osmLink } from '$lib/frameleaf/info-panel';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { landmarkHref, landmarkKind } from '$lib/frameleaf/landmarks';
  import { libraryReferenceUrl } from '$lib/frameleaf/library-reference';
  import NamedPlaceDialog from '$lib/components/frameleaf/NamedPlaceDialog.svelte';
  import ViewerLocationDialog from '$lib/components/frameleaf/ViewerLocationDialog.svelte';
  import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
  import { locationPatch } from '$lib/frameleaf/viewer-location';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { saveThroughSpace } from '$lib/frameleaf/space-details.svelte';
  import { handlePromiseError } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { dismissAssetLocationInsight, getAssetInfo, updateAsset, type AssetResponseDto } from '@frameleaf/sdk';
  import { Icon, modalManager } from '@frameleaf/ui';
  import { mdiMapMarkerOutline, mdiMapMarkerPlusOutline, mdiOpenInNew, mdiPencil } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  type LocationChange = Exclude<ReturnType<typeof locationPatch>, 'invalid' | null>;

  type Props = {
    isOwner: boolean;
    /** FL-794: may change the place (the owner, or someone changing details through a shared space). */
    canEdit?: boolean;
    asset: AssetResponseDto;
    /** Lets the viewer take the updated asset, so the change is not stranded in the panel. */
    onAssetRefresh?: (asset: AssetResponseDto) => void;
  };

  let { isOwner, canEdit = isOwner, asset = $bindable(), onAssetRefresh }: Props = $props();

  let failure = $state<InlineEditFailure | null>(null);
  let isSaving = $state(false);
  let isDismissing = $state(false);
  let dismissFailed = $state(false);
  /** The last change the person saved, so a retryable failure can replay exactly that change. */
  let pending = $state<LocationChange | null>(null);

  const point = $derived(coordinatesOf(asset.exifInfo));
  const place = $derived(locationLabel(asset.exifInfo));
  const coordinates = $derived(coordinateLabel(point));
  const mapLink = $derived(osmLink(point));
  // FL-354: the landmark the item was taken at; the server lists the best label first.
  const landmarks = $derived(
    (asset.landmarks ?? []).filter((item, index) => index === 0 || item.inference === 'visual').slice(0, 2),
  );
  // FL-1019: the place this person named, above the town. Never on a shared link.
  const namedPlace = $derived(authManager.isSharedLink ? null : (asset.namedPlace?.name ?? null));
  const canNamePlace = $derived(isOwner && !!point && !namedPlace && !authManager.isSharedLink);
  const insight = $derived(point ? asset.locationInsight : undefined);
  const insightMapLink = $derived(libraryReferenceUrl(insight?.mapsUrl));
  const insightHeadingId = $props.id();

  let alive = true;
  let generation = 0;
  let previousAssetId: string | undefined;
  onDestroy(() => {
    alive = false;
  });
  $effect.pre(() => {
    if (asset.id === previousAssetId) {
      return;
    }
    previousAssetId = asset.id;
    generation++;
    failure = null;
    isSaving = false;
    pending = null;
    isDismissing = false;
    dismissFailed = false;
  });
  const captureView = () => {
    const owner = generation;
    const isCurrentSession = authManager.captureSession();
    return () => alive && owner === generation && isCurrentSession();
  };

  const fail = (error: unknown, change: LocationChange | null) => {
    failure = classifyInlineEditError(error);
    pending = change;
  };

  /**
   * FL-1019: only the asset read carries the named place, so it is read again after a place or this
   * item's location changes. The rest of the panel is left as it is if that fails.
   */
  const refreshNamedPlace = async () => {
    if (authManager.isSharedLink) {
      return;
    }
    const isCurrent = captureView();
    try {
      const fresh = await getAssetInfo({ id: asset.id });
      if (
        fresh &&
        isCurrent() &&
        (fresh.namedPlace?.id !== asset.namedPlace?.id || fresh.namedPlace?.name !== asset.namedPlace?.name)
      ) {
        asset = fresh;
        onAssetRefresh?.(fresh);
      }
    } catch {
      // the name catches up the next time the item is opened
    }
  };
  let seenRevision = namedPlaces.revision;
  $effect(() => {
    const revision = namedPlaces.revision;
    if (revision !== seenRevision) {
      seenRevision = revision;
      untrack(() => void refreshNamedPlace());
    }
  });

  const namePlace = () => {
    if (!point) {
      return;
    }
    void namedPlaces.load();
    void modalManager.show(NamedPlaceDialog, {
      point: { latitude: point.lat, longitude: point.lng },
      where: placeNames(asset.exifInfo).city ?? undefined,
    });
  };

  const dismissInsight = async () => {
    if (!isOwner || !insight || isDismissing) {
      return;
    }
    const isCurrent = captureView();
    isDismissing = true;
    try {
      await dismissAssetLocationInsight({ id: asset.id });
      if (isCurrent()) {
        asset = { ...asset, locationInsight: undefined };
        dismissFailed = false;
        onAssetRefresh?.(asset);
      }
    } catch {
      if (isCurrent()) {
        dismissFailed = true;
      }
    } finally {
      if (isCurrent()) {
        isDismissing = false;
      }
    }
  };

  const save = async (change: LocationChange) => {
    const isCurrent = captureView();
    isSaving = true;
    try {
      const updated =
        (await saveThroughSpace(asset, change)) ?? (await updateAsset({ id: asset.id, updateAssetDto: change }));
      if (!isCurrent()) {
        return;
      }
      asset = updated;
      failure = null;
      pending = null;
      onAssetRefresh?.(asset);
      void refreshNamedPlace();
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      fail(error, change);
      handleError(error, $t('errors.unable_to_change_location'));
    } finally {
      if (isCurrent()) {
        isSaving = false;
      }
    }
  };

  // V-24: the template's "Edit location" dialog, which saves through `updateAsset` itself.
  const onAction = async () => {
    const isCurrent = captureView();
    const updated = await modalManager.show(ViewerLocationDialog, {
      asset,
      onError: (error: unknown, change: ReturnType<typeof locationPatch>) => {
        if (isCurrent()) {
          fail(error, change && change !== 'invalid' ? change : null);
        }
      },
    });
    if (!updated || !isCurrent()) {
      return;
    }
    asset = updated;
    failure = null;
    pending = null;
    onAssetRefresh?.(asset);
    void refreshNamedPlace();
  };

  const reload = async () => {
    const isCurrent = captureView();
    try {
      const updated = await getAssetInfo({ id: asset.id });
      if (!isCurrent()) {
        return;
      }
      asset = updated;
      failure = null;
      pending = null;
      onAssetRefresh?.(asset);
    } catch (error) {
      if (isCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  };
</script>

<div data-testid="frameleaf-info-location">
  {#if place || coordinates || landmarks.length > 0}
    <button
      type="button"
      class="flex w-full place-items-start justify-between gap-4 py-4 text-start"
      onclick={canEdit ? onAction : undefined}
      title={canEdit ? $t('edit_location') : ''}
      class:hover:text-primary={canEdit}
    >
      <div class="flex gap-4">
        <div><Icon icon={mdiMapMarkerOutline} size="24" /></div>

        <div class="min-w-0">
          {#if namedPlace}
            <p data-testid="frameleaf-info-named-place">{namedPlace}</p>
            {#if place}<p class="text-sm text-gray-500 dark:text-gray-400">{place}</p>{/if}
          {:else}
            <p>{place ?? $t('frameleaf_info_no_location')}</p>
          {/if}
          {#if coordinates}
            <p class="text-sm text-gray-500 dark:text-gray-400">{coordinates}</p>
          {:else if canEdit}
            <!-- No GPS, only an inferred landmark: keep the way to add one in view (prototype MediaViewer). -->
            <p class="text-sm text-gray-500 dark:text-gray-400">{$t('add_a_location')}</p>
          {/if}
        </div>
      </div>

      {#if canEdit}
        <div>
          <Icon icon={mdiPencil} size="20" />
        </div>
      {/if}
    </button>

    {#each landmarks as landmark (landmark.id)}
      <a
        href={landmarkHref(landmark.id)}
        class="flex items-center gap-4 pb-4 hover:text-primary"
        data-testid="frameleaf-info-landmark"
      >
        <LandmarkBadge {landmark} size={24} />
        <div class="min-w-0">
          <p>
            {$t(
              landmark.inference === 'visual'
                ? 'frameleaf_landmark_visual'
                : landmark.inference === 'temporal'
                  ? 'frameleaf_landmark_inferred_at'
                  : 'frameleaf_landmark_at',
              { values: { name: landmark.name } },
            )}
          </p>
          <p class="text-sm text-gray-500 dark:text-gray-400">
            {$t(
              landmark.inference === 'visual'
                ? 'frameleaf_landmark_inference_visual'
                : landmark.inference === 'temporal'
                  ? 'frameleaf_landmark_inference_temporal'
                  : landmarkKind(landmark.kind).labelKey,
            )}
          </p>
        </div>
      </a>
    {/each}

    {#if canNamePlace}
      <button type="button" class="ms-10 mb-3 flex items-center gap-1 text-sm hover:text-primary" onclick={namePlace}>
        <Icon icon={mdiMapMarkerPlusOutline} size="15" aria-hidden />
        {$t('frameleaf_named_places_name_this')}
      </button>
    {/if}

    {#if mapLink}
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
      <a
        href={mapLink}
        target="_blank"
        rel="noopener noreferrer"
        class="ms-10 inline-flex items-center gap-1 text-sm hover:text-primary"
      >
        <Icon icon={mdiOpenInNew} size="15" aria-hidden />
        {$t('open_in_openstreetmap')}
      </a>
    {/if}
  {:else if canEdit}
    <button
      type="button"
      class="flex w-full place-items-start justify-between gap-4 rounded-lg py-4 text-start hover:text-primary"
      onclick={onAction}
      title={$t('add_location')}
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

  {#if failure}
    <ViewerInlineEditError
      {failure}
      busy={isSaving}
      onRetry={inlineEditRecovery(failure) === 'retry' && pending
        ? () => handlePromiseError(save(pending!))
        : undefined}
      onReload={inlineEditRecovery(failure) === 'reload' ? () => handlePromiseError(reload()) : undefined}
    />
  {/if}

  {#if insight}
    <section class="suggestion" aria-labelledby={insightHeadingId}>
      <div class="heading">
        <h4 id={insightHeadingId}>{$t('frameleaf_location_insight_title')}</h4>
        <em class="inferred">{$t('frameleaf_location_insight_inferred')}</em>
      </div>
      <p>
        {$t(insight.relation === 'at' ? 'frameleaf_location_insight_at' : 'frameleaf_location_insight_near', {
          values: { name: insight.name },
        })}
      </p>
      {#if insight.address}<p class="muted">{insight.address}</p>{/if}
      <p class="muted">{$t('frameleaf_location_insight_inference')}</p>
      {#if insightMapLink}
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
        <a href={insightMapLink} target="_blank" rel="noopener noreferrer" class="hover:text-primary">
          {$t('frameleaf_location_insight_open_maps')}
        </a>
      {/if}
      <p class="muted source">
        <span>{$t('frameleaf_location_insight_source')}</span>
        {#each insight.attributions as attribution (attribution)}
          {@const href = libraryReferenceUrl(attribution.uri)}
          {#if href}
            <!-- eslint-disable-next-line svelte/no-navigation-without-resolve this is an external link -->
            <a {href} target="_blank" rel="noopener noreferrer" class="hover:text-primary">
              {attribution.displayName}
            </a>
          {:else}<span>{attribution.displayName}</span>{/if}
        {/each}
      </p>
      {#if isOwner}
        {#if !dismissFailed}
          <div>
            <Button disabled={isDismissing} onclick={dismissInsight}>
              {isDismissing ? $t('frameleaf_location_insight_dismissing') : $t('frameleaf_location_insight_dismiss')}
            </Button>
          </div>
        {:else}
          <InlineError
            message={$t('frameleaf_location_insight_dismiss_failed')}
            onRetry={dismissInsight}
            retrying={isDismissing}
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
  /* The prototype's blue "Inferred" pill beside the heading. */
  .inferred {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-accent), transparent 86%);
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-style: normal;
    font-weight: 500;
  }
  /* "From Google Maps · Parks Canada": one line, a dot between each source. */
  .source > :global(* + *)::before {
    content: ' · ';
    color: var(--fl-muted);
  }
</style>
