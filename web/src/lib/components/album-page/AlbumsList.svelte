<script lang="ts">
  import { AlbumUserRole, type AlbumResponseDto, type SharedLinkResponseDto } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import AlbumCardGroup from '$lib/components/album-page/AlbumCardGroup.svelte';
  import AlbumsTable from '$lib/components/album-page/AlbumsTable.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import {
    AlbumFilter,
    AlbumGroupBy,
    AlbumSortBy,
    AlbumViewMode,
    locale,
    SortOrder,
    type AlbumViewSettings,
  } from '$lib/stores/preferences.store';
  import {
    createAlbumSearchPredicate,
    getSelectedAlbumGroupOption,
    groupAlbumsByOwner,
    groupAlbumsByYear,
    sortAlbums,
    stringToSortOrder,
    type AlbumGroup,
  } from '$lib/utils/album-utils';

  type AlbumsListProps = {
    ownedAlbums?: AlbumResponseDto[];
    sharedAlbums?: AlbumResponseDto[];
    searchQuery?: string;
    userSettings: AlbumViewSettings;
    showOwner?: boolean;
    albumGroupIds?: string[];
    getAlbumHref?: (album: AlbumResponseDto) => string;
    onAlbumDrop?: (draggedId: string, targetAlbum: AlbumResponseDto) => void;
    canAcceptDrop?: (draggedId: string, targetAlbum: AlbumResponseDto) => boolean;
    draggedId?: string | null;
    empty?: Snippet;
  };

  let {
    ownedAlbums = $bindable([]),
    sharedAlbums = $bindable([]),
    searchQuery = '',
    userSettings,
    showOwner = false,
    // eslint-disable-next-line no-useless-assignment
    albumGroupIds = $bindable([]),
    getAlbumHref = Route.viewAlbum,
    onAlbumDrop = undefined,
    canAcceptDrop = undefined,
    draggedId = $bindable(null),
    empty,
  }: AlbumsListProps = $props();

  const visibleAlbums = $derived.by<AlbumResponseDto[]>(() => {
    if (userSettings.filter === AlbumFilter.Owned) {
      return ownedAlbums;
    }
    if (userSettings.filter === AlbumFilter.Shared) {
      return sharedAlbums;
    }

    const currentUserId = authManager.user.id;
    const externalShared = sharedAlbums.filter(
      (album) => album.albumUsers.find(({ user }) => user.id === currentUserId)?.role !== AlbumUserRole.Owner,
    );
    return externalShared.length > 0 ? [...ownedAlbums, ...externalShared] : ownedAlbums;
  });

  const matchingAlbums = $derived(
    searchQuery ? visibleAlbums.filter(createAlbumSearchPredicate(searchQuery)) : visibleAlbums,
  );

  const selectedGrouping = $derived(getSelectedAlbumGroupOption(userSettings));

  const buildGroups = (mode: string, order: SortOrder, items: AlbumResponseDto[]): AlbumGroup[] => {
    switch (mode) {
      case AlbumGroupBy.Year: {
        return groupAlbumsByYear(items, order, userSettings.sortBy === AlbumSortBy.OldestPhoto, $t('unknown_year'));
      }
      case AlbumGroupBy.Owner: {
        return groupAlbumsByOwner(items, order, authManager.user.id, $locale, $t('my_albums'));
      }
      default: {
        const label = $t('albums');
        return [{ id: label, name: label, albums: items }];
      }
    }
  };

  const albumGroups = $derived.by<AlbumGroup[]>(() => {
    const rawGroups = buildGroups(selectedGrouping, stringToSortOrder(userSettings.groupOrder), matchingAlbums);
    return rawGroups.map((group) => ({
      id: group.id,
      name: group.name,
      albums: sortAlbums(group.albums, { sortBy: userSettings.sortBy, orderBy: userSettings.sortOrder }),
    }));
  });

  $effect(() => {
    albumGroupIds = albumGroups.map((group) => group.id);
  });

  const patchAlbumInList = (list: AlbumResponseDto[], updated: AlbumResponseDto) => {
    const match = list.find((entry) => entry.id === updated.id);
    if (match) {
      Object.assign(match, updated);
    }
    return list;
  };

  const handleAlbumUpdate = (album: AlbumResponseDto) => {
    ownedAlbums = patchAlbumInList(ownedAlbums, album);
    sharedAlbums = patchAlbumInList(sharedAlbums, album);
  };

  const handleAlbumDelete = (album: AlbumResponseDto) => {
    ownedAlbums = ownedAlbums.filter((entry) => entry.id !== album.id);
    sharedAlbums = sharedAlbums.filter((entry) => entry.id !== album.id);
  };

  const handleSharedLinkCreate = (link: SharedLinkResponseDto) => {
    if (link.album) {
      handleAlbumUpdate(link.album);
    }
  };
</script>

<OnEvents
  onAlbumUpdate={handleAlbumUpdate}
  onAlbumDelete={handleAlbumDelete}
  onSharedLinkCreate={handleSharedLinkCreate}
/>

{#if visibleAlbums.length > 0}
  {#if userSettings.view === AlbumViewMode.Cover}
    {#if selectedGrouping === AlbumGroupBy.None}
      <AlbumCardGroup
        albums={albumGroups[0].albums}
        {showOwner}
        showDateRange
        showItemCount
        {getAlbumHref}
        {onAlbumDrop}
        {canAcceptDrop}
        bind:draggedId
      />
    {:else}
      {#each albumGroups as group (group.id)}
        <AlbumCardGroup
          albums={group.albums}
          {group}
          {showOwner}
          showDateRange
          showItemCount
          {getAlbumHref}
          {onAlbumDrop}
          {canAcceptDrop}
          bind:draggedId
        />
      {/each}
    {/if}
  {:else if userSettings.view === AlbumViewMode.List}
    <AlbumsTable groupedAlbums={albumGroups} albumGroupOption={selectedGrouping} />
  {/if}
{:else}
  {@render empty?.()}
{/if}
