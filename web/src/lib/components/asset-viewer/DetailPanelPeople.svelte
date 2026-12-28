<script lang="ts">
  /**
   * Information panel People section (FL-37, FL-38, FL-1054, V-22).
   * Renders recognized person chips, unassigned face chips, and optional hidden faces/people,
   * each with hover/focus face-box highlighting and per-face action menus.
   */
  import OnEvents from '$lib/components/OnEvents.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import PersonFaceActions from '$lib/components/frameleaf/PersonFaceActions.svelte';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { faceManager } from '$lib/stores/face.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    type AssetFaceResponseDto,
    type AssetResponseDto,
    type PersonResponseDto,
  } from '@frameleaf/sdk';
  import { Button, Icon, Text } from '@frameleaf/ui';
  import { mdiEye, mdiEyeOff, mdiEyeOffOutline, mdiPlus } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { t } from 'svelte-i18n';

  type DetailPanelPeopleProps = {
    asset: AssetResponseDto;
    isOwner: boolean;
    previousRoute: string;
    /** FL-38: refreshes asset & faces after inline reassign, create, remove, or hide mutations. */
    onFacesChanged: () => void | Promise<void>;
    /** FL-1054: person IDs already listed by video understanding, omitted from this list. */
    foundPersonIds?: string[];
    /** Only the chips, for the 2.0 People and Pets section, which has the heading and the Add menu. */
    bare?: boolean;
    /** How many chips are shown, for that section's empty message. */
    count?: number;
  };

  type PersonChipEntry = PersonResponseDto & {
    formattedBirthDate: string | undefined;
    formattedAge: string | undefined;
  };

  let {
    asset,
    isOwner,
    previousRoute,
    onFacesChanged,
    foundPersonIds,
    bare = false,
    // read by the parent, which binds it
    // eslint-disable-next-line no-useless-assignment
    count = $bindable(0),
  }: DetailPanelPeopleProps = $props();

  let recognizedPeople = $derived.by(() => {
    const excluded = foundPersonIds ? new Set(foundPersonIds) : null;
    return Array.from(faceManager.people).filter((entry) => !excluded?.has(entry.id));
  });

  const unassignedFaces = $derived(isOwner ? faceManager.data.filter((face) => !face.person) : []);
  const hiddenFaces = $derived(isOwner ? faceManager.hiddenFaces : []);
  const revealedHiddenFaces = $derived(assetViewerManager.isShowingHiddenPeople ? hiddenFaces : []);

  $effect(() => {
    void faceManager.data;
    if (isOwner && !authManager.isSharedLink) {
      void faceManager.loadHiddenFaces(asset.id);
    }
  });

  const assetPreviewUrl = $derived(
    getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey: asset.thumbhash }),
  );

  function buildFaceCropStyle(face: AssetFaceResponseDto) {
    const boxWidth = Math.max(1, face.boundingBoxX2 - face.boundingBoxX1);
    const boxHeight = Math.max(1, face.boundingBoxY2 - face.boundingBoxY1);
    const axisPosition = (start: number, span: number, total: number) =>
      total > span ? `${(start / (total - span)) * 100}%` : '50%';

    return [
      `background-image: url("${assetPreviewUrl}")`,
      `background-size: ${(face.imageWidth / boxWidth) * 100}% ${(face.imageHeight / boxHeight) * 100}%`,
      `background-position: ${axisPosition(face.boundingBoxX1, boxWidth, face.imageWidth)} ${axisPosition(face.boundingBoxY1, boxHeight, face.imageHeight)}`,
    ].join('; ');
  }

  async function syncPeopleChips() {
    try {
      await onFacesChanged();
    } catch {
      // Retain existing chips when a background refresh fails.
    }
  }

  function handlePersonUpdate({ id }: { id: string }) {
    if (!authManager.isSharedLink && recognizedPeople.some((entry) => entry.id === id)) {
      void syncPeopleChips();
    }
  }

  function handlePersonThumbnailReady({ id }: { id: string }) {
    if (!authManager.isSharedLink && recognizedPeople.some((entry) => entry.id === id)) {
      const updatedAt = new Date().toISOString();
      recognizedPeople = recognizedPeople.map((entry) => (entry.id === id ? { ...entry, updatedAt } : entry));
    }
  }

  function handlePersonFacesChange() {
    if (!authManager.isSharedLink) {
      void syncPeopleChips();
    }
  }

  const hiddenEntriesCount = $derived(
    recognizedPeople.reduce((sum, entry) => sum + (entry.isHidden ? 1 : 0), hiddenFaces.length),
  );

  const visiblePersonChips = $derived.by<PersonChipEntry[]>(() => {
    const entries: PersonChipEntry[] = [];
    const includeHidden = assetViewerManager.isShowingHiddenPeople;
    let captureMoment: DateTime | undefined;

    for (const person of recognizedPeople) {
      if (!includeHidden && person.isHidden) {
        continue;
      }

      if (!person.birthDate) {
        entries.push({ ...person, formattedBirthDate: undefined, formattedAge: undefined });
        continue;
      }

      const birthMoment = DateTime.fromISO(person.birthDate);
      captureMoment ??= DateTime.fromISO(asset.localDateTime);
      const years = Math.floor(captureMoment.diff(birthMoment, 'years').years);
      const months = Math.floor(captureMoment.diff(birthMoment, 'months').months);

      if (years < 0) {
        entries.push({ ...person, formattedBirthDate: undefined, formattedAge: undefined });
        continue;
      }

      let formattedAge: string;
      if (months < 12) {
        formattedAge = $t('age_months', { values: { months } });
      } else if (months > 12 && months < 24) {
        formattedAge = $t('age_year_months', { values: { months: months - 12 } });
      } else {
        formattedAge = $t('age_years', { values: { years } });
      }

      const formattedBirthDate = formatLuxon(birthMoment, { month: 'long', day: 'numeric', year: 'numeric' }, $locale);

      entries.push({ ...person, formattedBirthDate, formattedAge });
    }

    return entries;
  });

  const highlightedFaceIds = $derived(new Set(assetViewerManager.highlightedFaces.map((face) => face.id)));

  const hasHeader = $derived(isOwner || visiblePersonChips.length > 0 || unassignedFaces.length > 0);
  $effect(() => {
    count = visiblePersonChips.length + unassignedFaces.length + revealedHiddenFaces.length;
  });

  const showEmptyNotice = $derived(
    !foundPersonIds &&
      visiblePersonChips.length === 0 &&
      unassignedFaces.length === 0 &&
      revealedHiddenFaces.length === 0,
  );
</script>

<OnEvents
  onPersonUpdate={handlePersonUpdate}
  onPersonFacesChange={handlePersonFacesChange}
  onPersonThumbnailReady={handlePersonThumbnailReady}
/>

{#snippet hiddenToggle()}
  {#if isOwner && hiddenEntriesCount > 0}
    <Button
      size="small"
      color="secondary"
      variant="ghost"
      leadingIcon={assetViewerManager.isShowingHiddenPeople ? mdiEyeOff : mdiEye}
      aria-pressed={assetViewerManager.isShowingHiddenPeople}
      onclick={() => assetViewerManager.toggleHiddenPeople()}
    >
      {assetViewerManager.isShowingHiddenPeople
        ? $t('frameleaf_viewer_hide_hidden_people')
        : $t('frameleaf_viewer_show_hidden_people', { values: { count: hiddenEntriesCount } })}
    </Button>
  {/if}
{/snippet}

{#if !authManager.isSharedLink}
  <svelte:element this={bare ? 'div' : 'section'} class="text-sm">
    {#if bare}
      {@render hiddenToggle()}
    {:else if hasHeader}
      <div class="fl-info-heading-row">
        {#if foundPersonIds}
          <span></span>
        {:else}
          <h3 class="fl-info-heading">{$t('people')}</h3>
        {/if}

        <div class="flex items-center gap-2">
          {#if isOwner}
            {@render hiddenToggle()}
            <Button
              size="small"
              color="secondary"
              variant="ghost"
              leadingIcon={mdiPlus}
              aria-label={$t('frameleaf_viewer_add_person_label')}
              onclick={() => assetViewerManager.toggleFaceEditMode()}
            >
              {$t('frameleaf_viewer_add_person')}
            </Button>
          {/if}
        </div>
      </div>

      {#if showEmptyNotice}
        <Text size="small" color="muted">{$t('frameleaf_viewer_no_people')}</Text>
      {/if}
    {/if}

    <div class="fl-people-list">
      {#each visiblePersonChips as person (person.id)}
        {@const facesForPerson = faceManager.facesByPersonId.get(person.id) ?? []}
        {@const primaryFace = facesForPerson[0]}
        {@const highlighted = facesForPerson.some((face) => highlightedFaceIds.has(face.id))}
        <div class="fl-person-chip" class:is-hidden={person.isHidden} data-highlighted={highlighted || undefined}>
          <a
            class="fl-person-link"
            href={Route.viewPerson(person, { previousRoute })}
            title={person.formattedBirthDate ? `${person.name} · ${person.formattedBirthDate}` : person.name}
            onfocus={() => assetViewerManager.setHighlightedFaces(facesForPerson)}
            onblur={() => assetViewerManager.clearHighlightedFaces()}
            onpointerenter={() => assetViewerManager.setHighlightedFaces(facesForPerson)}
            onpointerleave={() => assetViewerManager.clearHighlightedFaces()}
          >
            <span class="fl-squircle fl-person-face" data-highlighted={highlighted || undefined}>
              <PersonAvatar {person} size={32} />
            </span>
            <p class="fl-person-name">{person.name}</p>
            {#if person.birthDate && person.formattedAge}
              <p class="fl-person-age">{person.formattedAge}</p>
            {/if}
            {#if person.isHidden}
              <Icon icon={mdiEyeOffOutline} size="13" aria-label={$t('frameleaf_faces_hidden_label')} />
            {/if}
          </a>
          {#if isOwner && primaryFace}
            <PersonFaceActions {person} face={primaryFace} {previousRoute} {onFacesChanged} />
          {/if}
        </div>
      {/each}

      {#each unassignedFaces as face (face.id)}
        {@const highlighted = highlightedFaceIds.has(face.id)}
        <div
          class="fl-person-chip"
          data-testid="unassigned-face"
          data-highlighted={highlighted || undefined}
          role="presentation"
          onpointerenter={() => assetViewerManager.setHighlightedFaces([face])}
          onpointerleave={() => assetViewerManager.clearHighlightedFaces()}
          onfocusin={() => assetViewerManager.setHighlightedFaces([face])}
          onfocusout={() => assetViewerManager.clearHighlightedFaces()}
        >
          <span class="fl-person-link">
            <span class="fl-squircle fl-person-face fl-person-crop" style={buildFaceCropStyle(face)} aria-hidden="true"
            ></span>
            <p class="fl-person-name">{$t('unnamed_person')}</p>
          </span>
          <PersonFaceActions person={null} {face} {previousRoute} {onFacesChanged} />
        </div>
      {/each}

      {#each revealedHiddenFaces as face (face.id)}
        {@const highlighted = highlightedFaceIds.has(face.id)}
        {@const displayName = face.person?.name || $t('unnamed_person')}
        <div
          class="fl-person-chip is-hidden"
          data-testid="hidden-face"
          data-highlighted={highlighted || undefined}
          role="presentation"
          onpointerenter={() => assetViewerManager.setHighlightedFaces([face])}
          onpointerleave={() => assetViewerManager.clearHighlightedFaces()}
          onfocusin={() => assetViewerManager.setHighlightedFaces([face])}
          onfocusout={() => assetViewerManager.clearHighlightedFaces()}
        >
          <span class="fl-person-link" title={displayName}>
            <span class="fl-squircle fl-person-face fl-person-crop" style={buildFaceCropStyle(face)} aria-hidden="true"
            ></span>
            <p class="fl-person-name">{displayName}</p>
            <Icon icon={mdiEyeOffOutline} size="13" aria-label={$t('frameleaf_faces_hidden_label')} />
          </span>
          <PersonFaceActions person={face.person} {face} {previousRoute} {onFacesChanged} />
        </div>
      {/each}
    </div>
  </svelte:element>
{/if}

<style>
  .fl-people-list {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
  }

  .fl-person-chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-width: 0;
    max-width: 100%;
    padding-inline-end: var(--fl-space-1);
    border: 1px solid var(--fl-viewer-border);
    border-radius: 999px;
    background: color-mix(in srgb, var(--fl-viewer-text) 3%, transparent);
    transition:
      border-color var(--fl-motion-fast) var(--fl-ease),
      background-color var(--fl-motion-fast) var(--fl-ease);
  }

  .fl-person-chip:hover,
  .fl-person-chip:focus-within,
  .fl-person-chip[data-highlighted] {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
  }

  .fl-person-chip :global(.fl-face-trigger .menu-root > button:not(:hover)) {
    background: transparent;
  }

  .fl-person-chip.is-hidden .fl-person-link {
    opacity: 0.6;
  }

  .fl-person-link {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
    min-height: 42px;
    padding: var(--fl-space-1) var(--fl-space-2) var(--fl-space-1) var(--fl-space-1);
    border-radius: 999px;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    text-decoration: none;
  }

  .fl-person-link:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }

  .fl-person-face {
    display: block;
    flex-shrink: 0;
    width: 32px;
    height: 32px;
  }

  .fl-person-crop {
    background-color: var(--fl-viewer-raised);
    background-repeat: no-repeat;
  }

  .fl-person-name {
    min-width: 0;
    margin: 0;
    overflow: hidden;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .fl-person-age::before {
    content: '· ';
  }

  .fl-person-age {
    flex-shrink: 0;
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }
</style>
