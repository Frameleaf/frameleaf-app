<script lang="ts">
  import { goto } from '$app/navigation';
  import { AlbumUserRole, type AlbumResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiShareVariantOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import { dateFormats } from '$lib/constants';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import type { ContextMenuPosition } from '$lib/utils/context-menu';

  type AlbumsTableRowProps = {
    album: AlbumResponseDto;
    onShowContextMenu?: ((position: ContextMenuPosition, album: AlbumResponseDto) => unknown) | undefined;
  };

  let { album, onShowContextMenu = undefined }: AlbumsTableRowProps = $props();

  const shareTitle = $derived.by(() => {
    const isOwner = album.albumUsers.find(({ user }) => user.id === authManager.user.id)?.role === AlbumUserRole.Owner;
    if (isOwner) {
      return $t('shared_by_you');
    }
    return $t('shared_by_user', {
      values: { user: album.albumUsers[0]?.user.name ?? '' },
    });
  });

  const formatAlbumDate = (isoDate: string) => formatDate(new Date(isoDate), dateFormats.album, $locale);

  const handleRowClick = () => {
    void goto(Route.viewAlbum(album));
  };

  const handleRowContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    onShowContextMenu?.({ x: event.x, y: event.y }, album);
  };
</script>

<tr
  class="flex w-full place-items-center border-3 border-transparent p-2 text-center odd:bg-subtle/80 even:bg-subtle/20 hover:cursor-pointer hover:border-primary/75 md:px-5 md:py-2 odd:dark:bg-gray-800/75 even:dark:bg-gray-800/50"
  onclick={handleRowClick}
  oncontextmenu={handleRowContextMenu}
>
  <td class="text-md w-8/12 items-center text-start text-ellipsis sm:w-4/12 md:w-4/12 xl:w-[30%] 2xl:w-[40%]">
    {album.albumName}
    {#if album.shared}
      <Icon icon={mdiShareVariantOutline} size="16" class="ms-1 inline opacity-70" title={shareTitle} />
    {/if}
  </td>
  <td class="text-md text-center text-ellipsis sm:w-2/12 md:w-2/12 xl:w-[15%] 2xl:w-[12%]">
    {$t('items_count', { values: { count: album.assetCount } })}
  </td>
  <td class="text-md hidden w-3/12 text-center text-ellipsis sm:block xl:w-[15%] 2xl:w-[12%]">
    {formatAlbumDate(album.updatedAt)}
  </td>
  <td class="text-md hidden w-3/12 text-center text-ellipsis sm:block xl:w-[15%] 2xl:w-[12%]">
    {formatAlbumDate(album.createdAt)}
  </td>
  <td class="text-md hidden text-center text-ellipsis xl:block xl:w-[15%] 2xl:w-[12%]">
    {album.endDate ? formatAlbumDate(album.endDate) : '-'}
  </td>
  <td class="text-md hidden text-center text-ellipsis xl:block xl:w-[15%] 2xl:w-[12%]">
    {album.startDate ? formatAlbumDate(album.startDate) : '-'}
  </td>
</tr>
