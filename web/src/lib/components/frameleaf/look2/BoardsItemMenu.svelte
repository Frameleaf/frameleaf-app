<script lang="ts">
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { t } from '$lib/frameleaf/boards-words';
  import { libraryItemName } from '$lib/frameleaf/library-item-organization';
  import { libraryReferenceUrl } from '$lib/frameleaf/library-reference';
  import { COLOR_DEFAULT_MIN_WEIGHT } from '$lib/frameleaf/library-filters';
  import {
    AssetTypeEnum,
    ColorTolerance,
    getAssetPalette,
    LibraryAssetItemKind,
    LibraryScope,
    PaletteStatus,
    type AssetPaletteDto,
    type ColorFilter,
    type LibraryItemDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiCheckboxMarkedCircleOutline,
    mdiDeleteOutline,
    mdiDownloadOutline,
    mdiDraw,
    mdiFolderPlusOutline,
    mdiFolderRemoveOutline,
    mdiImageMultipleOutline,
    mdiInformationOutline,
    mdiOpenInNew,
    mdiPaletteOutline,
    mdiViewCarouselOutline,
  } from '@mdi/js';
  import { onDestroy } from 'svelte';

  /**
   * The menu of an item in Boards (prototype `ItemMenu`). On an item that is part of a selection it acts on all of
   * it, and leaves out what is only about one.
   */
  let {
    at = $bindable(null),
    items,
    selected,
    collection,
    mayOrganize,
    owns,
    onDetails,
    onOpen,
    onAnnotate,
    onSelect,
    onAdd,
    onRemove,
    onSimilar,
    onScope,
    onDownload,
    onTrash,
  }: {
    at?: { x: number; y: number } | null;
    /** What it is about: the pressed item, or the whole selection. */
    items: LibraryItemDto[];
    selected: boolean;
    /** The open collection's name, where items can be taken out of it. */
    collection?: string;
    mayOrganize: boolean;
    owns: boolean;
    onDetails: () => void;
    onOpen: () => void;
    onAnnotate: () => void;
    onSelect: () => void;
    onAdd: () => void;
    onRemove: () => void;
    /** Finds items with this color, the strongest one in the picture. */
    onSimilar: (color: ColorFilter) => void;
    onScope: (scope: LibraryScope) => void;
    onDownload: () => void;
    onTrash: () => void;
  } = $props();

  const only = $derived(items.length === 1 ? items[0] : undefined);
  const asset = $derived(only?.kind === LibraryAssetItemKind.Asset ? only.asset : undefined);
  const link = $derived(only && only.kind !== LibraryAssetItemKind.Asset ? only.bookmark : undefined);
  const url = $derived(link && libraryReferenceUrl(link.url));
  const site = $derived(url ? new URL(url).hostname.replace(/^www\./, '') : '');
  const picture = $derived(asset?.type === AssetTypeEnum.Image);
  const media = $derived(picture || asset?.type === AssetTypeEnum.Video);
  const colorsOf = $derived(media ? asset?.id : link?.previewAssetId);
  const files = $derived(items.flatMap((item) => (item.kind === LibraryAssetItemKind.Asset ? [item.asset] : [])));
  const inLibrary = $derived(
    files.length > 0 &&
      files.every((file) => 'libraryScope' in file && file.libraryScope && file.libraryScope !== LibraryScope.Design),
  );
  /** Only the latest picture asked about may filter the page, and only while the page is there. */
  let asked = 0;
  onDestroy(() => asked++);
  const findSimilar = async (id: string) => {
    const request = ++asked;
    let palette: AssetPaletteDto;
    try {
      palette = await getAssetPalette({ id });
    } catch {
      if (request === asked) {
        toastManager.warning($t('frameleaf_palette_unavailable'));
      }
      return;
    }
    if (request !== asked) {
      return;
    }
    const strongest = palette.swatches[0];
    if (strongest) {
      onSimilar({ hex: strongest.hex, tolerance: ColorTolerance.Normal, minWeight: COLOR_DEFAULT_MIN_WEIGHT });
    } else {
      toastManager.warning(
        $t(palette.status === PaletteStatus.Pending ? 'frameleaf_palette_pending' : 'frameleaf_palette_empty'),
      );
    }
  };
  const label = $derived(
    only
      ? $t('frameleaf_albums_actions_for', { values: { name: libraryItemName(only) } })
      : $t('frameleaf_pro_selection', { values: { count: items.length } }),
  );
</script>

<Menu {label} hideTrigger bind:at>
  {#if only}
    <MenuItem onSelect={onDetails}>
      <Icon icon={mdiInformationOutline} size="18" aria-hidden />{$t('frameleaf_boards_details')}
    </MenuItem>
    {#if media}
      <MenuItem onSelect={onOpen}>
        <Icon icon={mdiViewCarouselOutline} size="18" aria-hidden />{$t('frameleaf_work_inspector_open')}
      </MenuItem>
    {/if}
    {#if picture && owns}
      <MenuItem onSelect={onAnnotate}>
        <Icon icon={mdiDraw} size="18" aria-hidden />{$t('frameleaf_boards_annotate')}
      </MenuItem>
    {/if}
    {#if url}
      <MenuItem onSelect={() => window.open(url, '_blank', 'noopener,noreferrer')}>
        <Icon icon={mdiOpenInNew} size="18" aria-hidden />{$t('frameleaf_boards_open_site', { values: { site } })}
      </MenuItem>
    {/if}
    <MenuItem {onSelect}>
      <Icon icon={mdiCheckboxMarkedCircleOutline} size="18" aria-hidden />{$t(
        selected ? 'frameleaf_selection_deselect' : 'select',
      )}
    </MenuItem>
    <div class="menu-separator" role="separator"></div>
  {/if}
  <MenuItem disabled={!mayOrganize} onSelect={onAdd}>
    <Icon icon={mdiFolderPlusOutline} size="18" aria-hidden />{$t('frameleaf_boards_add_to_collection')}
  </MenuItem>
  {#if collection}
    <MenuItem onSelect={onRemove}>
      <Icon icon={mdiFolderRemoveOutline} size="18" aria-hidden />{$t('frameleaf_boards_remove_from', {
        values: { name: collection },
      })}
    </MenuItem>
  {/if}
  {#if colorsOf}
    <MenuItem onSelect={() => void findSimilar(colorsOf)}>
      <Icon icon={mdiPaletteOutline} size="18" aria-hidden />{$t('frameleaf_boards2_similar_colors')}
    </MenuItem>
  {/if}
  {#if files.length > 0 && owns}
    <MenuItem checked={inLibrary} onSelect={() => onScope(inLibrary ? LibraryScope.Design : LibraryScope.Both)}>
      <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />{$t('frameleaf_boards2_show_in_library')}
    </MenuItem>
  {/if}
  <div class="menu-separator" role="separator"></div>
  {#if files.length > 0}
    <MenuItem onSelect={onDownload}>
      <Icon icon={mdiDownloadOutline} size="18" aria-hidden />{$t('frameleaf_boards_download_menu')}
    </MenuItem>
  {/if}
  {#if owns}
    <MenuItem onSelect={onTrash}>
      <Icon icon={mdiDeleteOutline} size="18" aria-hidden />{$t('frameleaf_boards_move_to_trash')}
    </MenuItem>
  {/if}
</Menu>
