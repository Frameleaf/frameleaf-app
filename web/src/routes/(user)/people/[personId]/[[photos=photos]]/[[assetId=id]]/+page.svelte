<script lang="ts">
  import type { PersonResponseDto } from '@frameleaf/sdk';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { afterNavigate, goto, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { scrollMemoryClearer } from '$lib/actions/scroll-memory';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import FamilySection from '$lib/components/frameleaf/people/FamilySection.svelte';
  import PersonAbout from '$lib/components/frameleaf/people/PersonAbout.svelte';
  import PersonHero from '$lib/components/frameleaf/people/PersonHero.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import { OpenQueryParam, QueryParameter } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { personTimelineOptions } from '$lib/frameleaf/person-timeline';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import type { PageData } from './$types';

  interface PersonPageProps {
    data: PageData;
  }

  let { data }: PersonPageProps = $props();

  let person = $derived(data.person);
  let statistics = $derived(data.statistics);
  let timelineManager = $state<TimelineManager>() as TimelineManager;
  let viewerHidden = $state(false);
  let returnRoute = $state<string>(Route.people());
  let timelineEpoch = $state(0);

  let mounted = true;
  onDestroy(() => {
    mounted = false;
  });

  const activePersonId = $derived(person.id);
  const viewToken = $derived({
    id: activePersonId,
    sessionActive: authManager.captureSession(),
  });

  const timelineQueryOptions = $derived(
    personTimelineOptions(data.person.id, authManager.authenticated && authManager.preferences.people.includeArchived),
  );

  // Frameleaf 2.0 shows one part of the page at a time; the classic page shows them all above the photos.
  let tab = $state('photos');
  const relatives = $derived(
    person.relationships
      ? person.relationships.parents.length +
          person.relationships.children.length +
          person.relationships.partners.length +
          person.relationships.siblings.length
      : 0,
  );
  const tabs = $derived([
    { id: 'photos', label: $t('photos') },
    ...(featureFlagsManager.value.videoUnderstanding
      ? [{ id: 'videos', label: $t('frameleaf_people_tab_videos') }]
      : []),
    { id: 'family', label: $t('frameleaf_people_family'), count: relatives },
    { id: 'about', label: $t('about') },
  ]);
  // Another person starts at their photos, and a photo opens over the photos. The same person read again (a face
  // moved, a photo archived) stays on the tab, with what is being typed there.
  const place = $derived(`${data.person.id}:${page.params.assetId ?? ''}`);
  $effect(() => {
    void place;
    tab = 'photos';
  });

  const refreshStats = async () => {
    await invalidateAll();
  };

  const handleFacesChanged = async (token: typeof viewToken) => {
    const stillValid = () => mounted && token === viewToken && token.sessionActive();
    if (!stillValid()) {
      return;
    }

    try {
      await refreshStats();
      if (stillValid()) {
        timelineEpoch += 1;
      }
    } catch (error) {
      if (stillValid()) {
        handleError(error, $t('errors.something_went_wrong'));
      }
    }
  };

  onMount(() => {
    const defaultBack = page.params.assetId ? Route.viewPerson(data.person) : Route.people();
    returnRoute = Route.continue(page.url.searchParams.get(QueryParameter.PREVIOUS_ROUTE), defaultBack).toString();
  });

  afterNavigate(({ from }) => {
    if (from?.url && from.route.id !== page.route.id) {
      returnRoute = from.url.href;
    }
  });

  const handleCloseShortcut = async () => {
    if (librarySession.selection.length > 0) {
      librarySession.clearSelection();
      return;
    }
    await goto(returnRoute);
  };

  const handlePersonUpdate = (updated: PersonResponseDto) => {
    if (updated.id === person.id) {
      person = updated;
    }
  };

  const handleThumbnailReady = ({ id }: { id: string }) => {
    if (id === person.id) {
      person = { ...person, updatedAt: new Date().toISOString() };
    }
  };

  const handleFacesEvent = ({ personIds, removedPersonIds }: { personIds: string[]; removedPersonIds?: string[] }) => {
    if (personIds.includes(person.id) && !removedPersonIds?.includes(person.id)) {
      void refreshStats();
    }
  };

  const handlePersonAssetDelete = async ({ id, assetId }: { id: string; assetId: string }) => {
    if (id !== person.id) {
      return;
    }
    timelineManager.removeAssets([assetId]);
    await refreshStats();
  };
</script>

<OnEvents
  onPersonUpdate={handlePersonUpdate}
  onPersonThumbnailReady={handleThumbnailReady}
  onPersonFacesChange={handleFacesEvent}
  onPersonAssetDelete={handlePersonAssetDelete}
  onAssetsDelete={refreshStats}
  onAssetsArchive={refreshStats}
  onAssetsUnarchive={refreshStats}
/>

{#snippet hero(token: typeof viewToken)}
  <PersonHero
    {person}
    {statistics}
    onBack={() => goto(returnRoute)}
    onPersonChange={(updated) => (person = updated)}
    onMergedAway={(target) => goto(Route.viewPerson(target), { replaceState: true })}
    onFacesChanged={() => handleFacesChanged(token)}
    onOpenAsset={(assetId) => void navigate({ targetRoute: 'current', assetId })}
    onOpenRecognitionGroups={() => goto(Route.userSettings({ isOpen: OpenQueryParam.SHARING }))}
  />
{/snippet}

{#snippet about()}
  <PersonAbout {person} onPersonChange={(updated) => (person = updated)} />
{/snippet}

{#snippet videos()}
  {#if featureFlagsManager.value.videoUnderstanding}
    {#await import('$lib/components/frameleaf/video-understanding/PersonInVideos.svelte') then { default: PersonInVideos }}
      <PersonInVideos {person} />
    {/await}
  {/if}
{/snippet}

{#snippet tabRow()}
  {#await import('$lib/components/frameleaf/look2/PersonTabs.svelte') then { default: PersonTabs }}
    <PersonTabs {tabs} bind:tab panel={tab === 'photos' ? undefined : 'fl2-tabpanel'} />
  {/await}
{/snippet}

<UserPageLayout scrollbar={false} use={[[scrollMemoryClearer, { routeStartsWith: Route.people() }]]}>
  {#if look.isV2 && tab !== 'photos'}
    <div class="fl2-person">
      {#key person.id}
        {@const currentToken = viewToken}
        {@render hero(currentToken)}
      {/key}
      {@render tabRow()}
      <div class="fl2-pp-panel" id="fl2-tabpanel" role="tabpanel" aria-labelledby="fl2-tab-{tab}">
        {#if tab === 'videos'}
          {@render videos()}
        {:else if tab === 'family'}
          <FamilySection
            {person}
            onFamilyRead={(id, relationships) => {
              // the tabs draw this section anew, from the page's person
              if (id === person.id) {
                person = { ...person, relationships };
              }
            }}
          />
        {:else}
          {@render about()}
        {/if}
      </div>
    </div>
  {:else}
    {#key `${person.id}:${timelineEpoch}`}
      {@const currentToken = viewToken}
      <LibraryView
        enableRouting
        selectAll="loaded"
        bind:timelineManager
        options={timelineQueryOptions}
        destination={{ kind: 'person', id: person.id }}
        downloadFileName={namedArchiveName(person.name, $t('frameleaf_archive_name_person'))}
        onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
        onShortcut={(shortcut) => {
          if (shortcut.id === 'close') {
            void handleCloseShortcut();
          }
        }}
      >
        {@render hero(currentToken)}
        {#if look.isV2}
          {@render tabRow()}
        {:else}
          {@render about()}
          {@render videos()}
          <FamilySection {person} />
        {/if}

        {#snippet viewer()}
          <Portal target="body">
            {#if assetViewerManager.isViewing}
              <TimelineAssetViewer bind:invisible={viewerHidden} {timelineManager} {person} />
            {/if}
          </Portal>
        {/snippet}
      </LibraryView>
    {/key}
  {/if}
</UserPageLayout>
