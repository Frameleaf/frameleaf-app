<script lang="ts">
  /**
   * FL-809: the named people in an album, as chips under its header (prototype `App.jsx`
   * `.album-people`, approved in frameleaf-prototype PR 32). Choosing chips narrows the album to the
   * items that show everyone chosen: the library session's `personIds.all`, the condition the Filters
   * panel writes, so the time buckets, the count and Slideshow all follow it. "Clear people" puts the
   * whole album back. An album where nobody is named shows no row at all, unless people are still
   * chosen, when the row stays for Clear people.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import { librarySession, type LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
  import { updateSetGroup } from '$lib/frameleaf/search-filters';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { albumDetailsHidden, albumDetailsInAdvanced } from '$lib/stores/preferences.store';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { getAlbumPeople, type AlbumPersonResponseDto, type PersonResponseDto } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    albumId: string;
    /** Changes when the album's items change, so the people and their counts are read again. */
    refreshKey?: unknown;
    session?: LibrarySessionStore;
  }

  let { albumId, refreshKey, session = librarySession }: Props = $props();

  let people = $state<AlbumPersonResponseDto[]>([]);
  /** Faces moved, named or hidden somewhere: the people and their counts are read again. */
  let facesRevision = $state(0);
  onMount(() =>
    eventManager.on({
      PersonFacesChange: () => facesRevision++,
      PersonUpdate: () => facesRevision++,
    }),
  );

  /** The album the list belongs to: a refresh keeps it on screen until the new one arrives. */
  let peopleFor: string | undefined;

  $effect(() => {
    const id = albumId;
    void refreshKey;
    void facesRevision;
    const current = authManager.captureSession();
    // A superseded read is aborted, so only the latest answer for this album lands.
    const controller = new AbortController();
    if (peopleFor !== id) {
      peopleFor = id;
      people = [];
    }
    getAlbumPeople({ id }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted && current() && albumId === id) {
          people = result;
        }
      })
      // The chips are a shortcut: without them the album still shows everything, so a failed read draws no row.
      .catch(() => {});
    return () => controller.abort();
  });

  /** As the header above it: Advanced keeps its own choice (FL-2499). */
  const detailsHidden = $derived(look.shell && look.isAdvanced ? !$albumDetailsInAdvanced : $albumDetailsHidden);

  const selected = $derived(session.query.filter.personIds?.all ?? []);

  /** Only the "all of" group is the chips'; "any of" and "none of" from the Filters panel stay. */
  const setSelected = (ids: string[]) => {
    const query = session.query;
    const condition = updateSetGroup(query.filter.personIds ?? null, 'all', ids);
    if (!condition) {
      session.removeFilter('personIds');
      return;
    }
    session.setQuery({ ...query, filter: { ...query.filter, personIds: condition } });
  };

  const toggle = (id: string) =>
    setSelected(selected.includes(id) ? selected.filter((each) => each !== id) : [...selected, id]);

  /** What the avatar needs of a person: their id for the face photo, the name for its fallback initial. */
  const asPerson = ({ id, name, updatedAt }: AlbumPersonResponseDto): PersonResponseDto => ({
    id,
    name,
    updatedAt,
    birthDate: null,
    thumbnailPath: '',
    isHidden: false,
  });
</script>

<!-- A choice still narrowing the album keeps the row, so it can always be cleared, even once the
     people it names are gone from the album or the list could not be read. -->
<!-- "Hide details" folds the row, unless people are chosen: Clear people stays reachable. -->
{#if (people.length > 0 && !detailsHidden) || selected.length > 0}
  <section class="fl-album-people" aria-label={$t('frameleaf_album_people_title')}>
    <h2>{$t('frameleaf_album_people_title')}</h2>
    <div class="fl-album-people-chips">
      {#each people as person (person.id)}
        <Button pressed={selected.includes(person.id)} onclick={() => toggle(person.id)}>
          <PersonAvatar person={asPerson(person)} size={22} />
          {$t('frameleaf_album_people_chip', { values: { name: person.name, count: person.count } })}
        </Button>
      {/each}
      {#if selected.length > 0}
        <Button variant="quiet" onclick={() => setSelected([])}>{$t('frameleaf_album_people_clear')}</Button>
      {/if}
    </div>
  </section>
{/if}

<style>
  /* library-enhancements.css `.album-people`, with the app's minimum gaps between rows and controls. */
  .fl-album-people {
    padding: var(--fl-space-2) 0 var(--fl-space-3);
  }

  h2 {
    margin: 0 0 var(--fl-space-2);
    font-size: var(--fl-font-small);
    font-weight: 600;
    color: var(--fl-text);
  }

  .fl-album-people-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
</style>
