<script lang="ts">
  /**
   * FL-869 custom photo order and FL-881 text cards (prototype `notes/album-actions`, "custom-order" and
   * "text-cards"): an album in Custom order is one grid with no date headings, in the order its owner and
   * editors gave it. Text cards span the full row and start a new run of photos.
   *
   * Owners and editors drag photos (a selected photo takes the whole selection) and cards to a new place, or use
   * Move earlier / Move later from a photo's handle, a card's menu or the bar above the grid when photos are
   * selected. Everyone else, a shared link included, sees the same order and the cards, without tools.
   *
   * FL-1936 (the same mock, "text-cards-viewer", "text-cards-insert" and "custom-order-selection"): a card is a
   * page of its own in the viewer and in a slideshow, for everyone who can see the album. Owners and editors
   * also get "Add text" on the seam between two photos, and Move earlier / Move later in the selection bar's
   * More menu ("Order") and in a photo's right-click menu.
   *
   * The order is read from `GET /timeline/ordered?sort=custom` and the cards from `GET /albums/{id}/text-cards`;
   * a move is shown at once and sent as one request (`PUT /albums/{id}/assets/order`), and the order is read
   * again if the server refuses it.
   */
  import AlbumTextCardEditor from '$lib/components/frameleaf/AlbumTextCardEditor.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import {
    applyPlacement,
    inOrder,
    mergeOrder,
    orderSections,
    photoSeams,
    placementAt,
    placementStep,
    type OrderedEntry,
    type Placement,
  } from '$lib/frameleaf/album-custom-order';
  import type { BulkActionContext } from '$lib/frameleaf/bulk-actions';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { draggedPhotos, endPhotoDrag, providePhotoSelection } from '$lib/frameleaf/photo-drag';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { bucketTimelineAssets } from '$lib/managers/timeline-manager/timeline-month.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { Route } from '$lib/route';
  import { handleUpdateAlbumInfo } from '$lib/services/album.service';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetOrder,
    createAlbumTextCard,
    deleteAlbumTextCard,
    getAlbumTextCards,
    getTimelineOrdered,
    setAlbumAssetOrder,
    TimelineOrderedSort,
    updateAlbumTextCard,
    type AlbumResponseDto,
    type AlbumTextCardResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiArrowDown,
    mdiArrowUp,
    mdiDotsHorizontal,
    mdiDragVertical,
    mdiPlus,
    mdiTextBoxPlusOutline,
  } from '@mdi/js';
  import { onDestroy, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    album: AlbumResponseDto;
    /** Owners and editors arrange the album; nobody else gets the tools. */
    editable: boolean;
    /** A public shared link: read-only, no selection bar, tiles picked with a plain click while selecting. */
    publicView?: boolean;
    selectionMode?: boolean;
    bulkContext?: Omit<BulkActionContext, 'assets' | 'count' | 'currentUserId' | 'snapshot'>;
    downloadFileName?: string;
    tagOptions?: { id: string; name: string }[];
    /** Read the order again when this changes (an album event, photos added or removed). */
    refreshKey?: unknown;
    /** Drawn above the grid, inside the same scroller (the album header). */
    header?: Snippet;
    onOpen?: (asset: TimelineAsset) => void;
    onRemoved?: (ids: string[]) => void;
  }

  let {
    album,
    editable,
    publicView = false,
    selectionMode = false,
    bulkContext,
    downloadFileName,
    tagOptions = [],
    refreshKey,
    header,
    onOpen,
    onRemoved,
  }: Props = $props();

  const PAGE = 1000;
  const HINT_KEY = 'frameleaf.albumCustomOrderHintSeen';
  const DRAFT_ID = 'draft';

  let entries = $state<OrderedEntry<TimelineAsset>[]>([]);
  let loaded = $state(false);
  let request = 0;
  let alive = true;
  onDestroy(() => {
    alive = false;
  });

  /** Reads the album's order and cards; an older read never replaces a newer one. */
  export const reload = async () => {
    const id = album.id;
    const current = ++request;
    const params = authManager.params;
    const isCurrent = () => alive && current === request && album.id === id;
    try {
      const photos: { asset: TimelineAsset; position: number | null }[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await getTimelineOrdered({
          ...params,
          albumId: id,
          sort: TimelineOrderedSort.Custom,
          take: PAGE,
          ...(after && { after }),
        });
        if (!isCurrent()) {
          return;
        }
        let index = 0;
        for (const asset of bucketTimelineAssets(page)) {
          photos.push({ asset, position: page.position?.[index] ?? null });
          index++;
        }
        if (page.id.length < PAGE || !page.endCursor) {
          break;
        }
        after = page.endCursor;
      }
      const cards = await getAlbumTextCards({ ...params, id });
      if (!isCurrent()) {
        return;
      }
      entries = mergeOrder(photos, cards);
      loaded = true;
    } catch (error) {
      if (isCurrent()) {
        loaded = true;
        handleError(error, $t('errors.failed_to_load_assets'));
      }
    }
  };

  $effect(() => {
    void album.id;
    void refreshKey;
    void reload();
  });

  /** Every photo, in order: Select all and the header's slideshow. */
  export const assetIds = () => entries.filter(({ kind }) => kind === 'asset').map(({ id }) => id);

  /* ------------------------------------------------------------------ */
  /* Drafts and card edits                                               */
  /* ------------------------------------------------------------------ */
  let draft = $state<Placement | null>(null);
  let editingId = $state<string | null>(null);
  let saving = $state(false);
  let deleting = $state<AlbumTextCardResponseDto | null>(null);

  /** A new card opens its editor in place; nothing is saved until it has a heading or some text. */
  export const addCard = (placement?: Placement) => {
    editingId = null;
    draft = placement ?? { afterAssetId: null };
  };

  const draftCard = (): AlbumTextCardResponseDto => ({
    id: DRAFT_ID,
    albumId: album.id,
    heading: '',
    body: '',
    position: 0,
    afterAssetId: null,
    createdById: null,
    createdAt: '',
    updatedAt: '',
  });

  const shown = $derived(
    draft
      ? applyPlacement(
          [...entries, { kind: 'card', id: DRAFT_ID, position: 0, card: draftCard() } as OrderedEntry<TimelineAsset>],
          [DRAFT_ID],
          draft,
        )
      : entries,
  );
  const sections = $derived(orderSections(shown));
  const assets = $derived(shown.filter((entry) => entry.kind === 'asset').map(({ asset }) => asset));

  const saveDraft = async (value: { heading: string; body: string }) => {
    if (!draft) {
      return;
    }
    saving = true;
    try {
      const card = await createAlbumTextCard({ id: album.id, albumTextCardCreateDto: { ...value, ...draft } });
      entries = applyPlacement(
        [...entries, { kind: 'card', id: card.id, position: card.position, card }],
        [card.id],
        draft,
      );
      draft = null;
    } catch (error) {
      handleError(error, $t('frameleaf_album_text_card_save_failed'));
    } finally {
      saving = false;
    }
  };

  const saveEdit = async (card: AlbumTextCardResponseDto, value: { heading: string; body: string }) => {
    saving = true;
    try {
      const updated = await updateAlbumTextCard({ id: album.id, cardId: card.id, albumTextCardUpdateDto: value });
      entries = entries.map((entry) =>
        entry.kind === 'card' && entry.id === card.id ? { ...entry, card: updated } : entry,
      );
      editingId = null;
    } catch (error) {
      handleError(error, $t('frameleaf_album_text_card_save_failed'));
    } finally {
      saving = false;
    }
  };

  const confirmDelete = async () => {
    const card = deleting;
    if (!card) {
      return;
    }
    deleting = null;
    try {
      await deleteAlbumTextCard({ id: album.id, cardId: card.id });
      entries = entries.filter(({ id }) => id !== card.id);
      toastManager.primary($t('frameleaf_album_text_card_deleted'));
    } catch (error) {
      handleError(error, $t('frameleaf_album_text_card_delete_failed'));
    }
  };

  /* ------------------------------------------------------------------ */
  /* Moving                                                              */
  /* ------------------------------------------------------------------ */
  let movedIds = $state<string[]>([]);
  let movedTimer: ReturnType<typeof setTimeout> | undefined;

  /** Shows the move at once, sends it, and reads the order again if the server says no. */
  const move = async (ids: string[], placement: Placement | null, announce = true) => {
    if (!placement || ids.length === 0) {
      return;
    }
    const moving = inOrder(entries, ids);
    const before = entries;
    entries = applyPlacement(entries, ids, placement);
    movedIds = moving.map(({ id }) => id);
    clearTimeout(movedTimer);
    movedTimer = setTimeout(() => (movedIds = []), 1600);
    try {
      const photos = moving.filter(({ kind }) => kind === 'asset').map(({ id }) => id);
      const cards = moving.filter(({ kind }) => kind === 'card');
      if (photos.length > 0) {
        await setAlbumAssetOrder({ id: album.id, albumAssetOrderDto: { assetIds: photos, ...placement } });
      }
      for (const card of cards) {
        await updateAlbumTextCard({ id: album.id, cardId: card.id, albumTextCardUpdateDto: placement });
      }
      // Undo puts back a block that was together; a scattered selection was gathered, so it has no one place.
      const contiguous = moving.every((entry, index) => before[before.indexOf(moving[0]) + index] === entry);
      if (announce && contiguous) {
        const restore = placementBack(before, ids);
        toastUndo(
          $t('frameleaf_album_order_moved', { values: { count: moving.length } }),
          () => restore && void move(ids, restore, false),
        );
      }
    } catch (error) {
      handleError(error, $t('frameleaf_album_order_move_failed'));
      await reload();
    }
  };

  /** Where the moved items were, so Undo can put them back. */
  const placementBack = (before: OrderedEntry<TimelineAsset>[], ids: string[]): Placement | null => {
    const moving = new Set(ids);
    const first = before.findIndex(({ id }) => moving.has(id));
    const previous = before.slice(0, first).findLast(({ id }) => !moving.has(id));
    if (!previous) {
      return { afterAssetId: null };
    }
    return previous.kind === 'card' ? { afterTextCardId: previous.id } : { afterAssetId: previous.id };
  };

  /** The photos a command on one photo acts on: the selection when that photo is in it. */
  const targetsOf = (id: string) => {
    const selected = librarySession.selection;
    return selected.includes(id) ? [...selected] : [id];
  };

  const step = (ids: string[], direction: 'earlier' | 'later') =>
    void move(ids, placementStep(entries, ids, direction));

  /** "Add text after": after the last of the photos the command acts on. */
  const addCardAfter = (ids: string[]) => {
    const last = inOrder(entries, ids).at(-1);
    if (last) {
      addCard(last.kind === 'card' ? { afterTextCardId: last.id } : { afterAssetId: last.id });
    }
  };

  // Dragging a selected photo takes the whole selection, as it does onto an album in the sidebar.
  $effect(() => (editable && !publicView ? providePhotoSelection(() => librarySession.selection) : undefined));

  /* Drag and drop: photos come through `photo-drag` (the tiles' own drag); cards are dragged here. */
  let draggedCard = $state<string | null>(null);
  let drop = $state<{ targetId: string; side: 'before' | 'after'; rect: DOMRect; vertical: boolean } | null>(null);

  const movingNow = () => {
    if (draggedCard) {
      return [draggedCard];
    }
    const photos = draggedPhotos();
    if (!photos) {
      return null;
    }
    const inAlbum = new Set(entries.map(({ id }) => id));
    const ids = photos.filter((id) => inAlbum.has(id));
    return ids.length > 0 ? ids : null;
  };

  const onDragOver = (event: DragEvent) => {
    if (!editable || publicView) {
      return;
    }
    const moving = movingNow();
    const element = (event.target as Element | null)?.closest<HTMLElement>('[data-asset-id], [data-card-id]');
    if (!moving || !element) {
      drop = null;
      return;
    }
    const targetId = element.dataset.cardId ?? element.dataset.assetId!;
    if (moving.includes(targetId) || !entryIds.has(targetId)) {
      drop = null;
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const rect = element.getBoundingClientRect();
    const vertical = !element.dataset.cardId;
    const side = vertical
      ? event.clientX < rect.left + rect.width / 2
        ? 'before'
        : 'after'
      : event.clientY < rect.top + rect.height / 2
        ? 'before'
        : 'after';
    drop = { targetId, side, rect, vertical };
  };

  const onDrop = (event: DragEvent) => {
    const moving = movingNow();
    // the dragged tile may leave the page with the move, before its own dragend could clear this
    endPhotoDrag();
    const target = drop;
    drop = null;
    draggedCard = null;
    if (!moving || !target) {
      return;
    }
    event.preventDefault();
    void move(moving, placementAt(entries, moving, target.targetId, target.side));
  };

  /* The photo handle's menu, opened at the handle. */
  let handleMenu = $state<{ x: number; y: number } | null>(null);
  let handleIds = $state<string[]>([]);
  const openHandle = (event: MouseEvent, id: string) => {
    event.preventDefault();
    event.stopPropagation();
    handleIds = targetsOf(id);
    handleMenu = { x: event.clientX, y: event.clientY };
  };

  /* ------------------------------------------------------------------ */
  /* Order choice and first-time hint                                    */
  /* ------------------------------------------------------------------ */
  let hintSeen = $state(true);
  $effect(() => {
    try {
      hintSeen = localStorage.getItem(HINT_KEY) === '1';
    } catch {
      hintSeen = true;
    }
  });
  const dismissHint = () => {
    hintSeen = true;
    try {
      localStorage.setItem(HINT_KEY, '1');
    } catch {
      // The hint shows again next time.
    }
  };

  const useDateOrder = async (order: AssetOrder) => {
    const updated = await handleUpdateAlbumInfo(album.id, { isCustomOrder: false, order });
    if (updated) {
      toastManager.primary($t('frameleaf_album_order_kept'));
    }
  };

  const entryIds = $derived(new Set(entries.map(({ id }) => id)));
  const selectedHere = $derived(librarySession.selection.filter((id) => entryIds.has(id)));
  /** Owners and editors, never a shared link: the only people given a tool that changes the album. */
  const canArrange = $derived(editable && !publicView);
  // FL-1936: "Add text" on the seam before each photo that follows a photo; not while a new card is being written.
  const seams = $derived(canArrange && !draft ? photoSeams(entries) : new Map<string, string>());
  // FL-1936: the selection bar's Order group and the right-click menu offer a move only where one is left.
  const orderContext = $derived(
    canArrange && selectedHere.length > 0
      ? {
          earlier: placementStep(entries, selectedHere, 'earlier') !== null,
          later: placementStep(entries, selectedHere, 'later') !== null,
        }
      : null,
  );
  const ordered = $derived(assets);
  const emptyAlbum = $derived(loaded && entries.length === 0 && !draft);
</script>

{#snippet tileOverlay(asset: TimelineAsset)}
  {#if editable && !publicView}
    <button
      type="button"
      class="fl-order-handle"
      class:is-moved={movedIds.includes(asset.id)}
      tabindex="-1"
      title={$t('frameleaf_album_order_handle_tooltip')}
      onclick={(event) => openHandle(event, asset.id)}
      onpointerdown={(event) => event.stopPropagation()}
    >
      <Icon icon={mdiDragVertical} size="18" />
    </button>
  {/if}
{/snippet}

{#snippet seam(asset: TimelineAsset, { rowStart }: { rowStart: boolean })}
  {@const before = seams.get(asset.id)}
  {#if before}
    <button
      type="button"
      class="fl-order-seam"
      class:is-row-start={rowStart}
      aria-label={$t('frameleaf_album_text_card_add_here')}
      data-testid="album-add-text-seam"
      onclick={() => addCard({ afterAssetId: before })}
      onpointerdown={(event) => event.stopPropagation()}
    >
      <Icon icon={mdiPlus} size="14" aria-hidden />
      {$t('frameleaf_album_text_card_add_text')}
    </button>
  {/if}
{/snippet}

{#snippet cardView(card: AlbumTextCardResponseDto)}
  {@const isDraft = card.id === DRAFT_ID}
  <div
    class="fl-text-card"
    class:is-moved={movedIds.includes(card.id)}
    class:is-editing={isDraft || editingId === card.id}
    data-card-id={isDraft ? undefined : card.id}
    draggable={editable && !publicView && !isDraft && editingId !== card.id ? true : undefined}
    ondragstart={(event) => {
      draggedCard = card.id;
      event.dataTransfer?.setData('application/x-frameleaf-text-card', card.id);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
      }
    }}
    ondragend={() => {
      draggedCard = null;
      drop = null;
    }}
    role="group"
    aria-label={card.heading || $t('frameleaf_album_text_card')}
  >
    {#if isDraft}
      <AlbumTextCardEditor busy={saving} onSave={(value) => void saveDraft(value)} onCancel={() => (draft = null)} />
    {:else if editingId === card.id}
      <AlbumTextCardEditor
        heading={card.heading}
        body={card.body}
        busy={saving}
        onSave={(value) => void saveEdit(card, value)}
        onCancel={() => (editingId = null)}
      />
    {:else}
      <!-- Plain text, never markup: Svelte escapes it, and new lines are kept by the style. -->
      <div
        class="fl-text-card-text"
        ondblclick={() => editable && !publicView && (editingId = card.id)}
        role="presentation"
      >
        {#if card.heading}<h3>{card.heading}</h3>{/if}
        {#if card.body}<p>{card.body}</p>{/if}
      </div>
      {#if editable && !publicView}
        <div class="fl-text-card-tools">
          <button type="button" class="fl-control" onclick={() => (editingId = card.id)}>{$t('edit')}</button>
          <Menu label={$t('frameleaf_album_text_card_more')} align="end">
            {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="18" />{/snippet}
            <MenuItem onSelect={() => (editingId = card.id)}>{$t('edit')}</MenuItem>
            <MenuItem onSelect={() => step([card.id], 'earlier')}>{$t('frameleaf_album_order_move_earlier')}</MenuItem>
            <MenuItem onSelect={() => step([card.id], 'later')}>{$t('frameleaf_album_order_move_later')}</MenuItem>
            <MenuItem onSelect={() => addCard({ afterTextCardId: card.id })}
              >{$t('frameleaf_album_text_card_add_after')}</MenuItem
            >
            <MenuItem onSelect={() => (deleting = card)}>
              <span class="danger">{$t('frameleaf_album_text_card_delete')}</span>
            </MenuItem>
          </Menu>
        </div>
      {/if}
    {/if}
  </div>
{/snippet}

{#snippet sectionHeader(index: number)}
  {#if index === 0}
    {@render header?.()}
    {@render toolbar()}
  {/if}
  {@const card = sections[index]?.card}
  {#if card}{@render cardView(card)}{/if}
{/snippet}

{#snippet toolbar()}
  <div class="fl-order-bar">
    {#if editable && !publicView}
      <Menu label={$t('frameleaf_album_order_label')} align="start">
        {#snippet trigger()}
          <span class="fl-order-trigger">{$t('frameleaf_album_order_label')}: {$t('frameleaf_album_order_custom')}</span
          >
        {/snippet}
        <MenuItem checked={false} onSelect={() => void useDateOrder(AssetOrder.Desc)}>{$t('newest_first')}</MenuItem>
        <MenuItem checked={false} onSelect={() => void useDateOrder(AssetOrder.Asc)}>{$t('oldest_first')}</MenuItem>
        <MenuItem checked>{$t('frameleaf_album_order_custom')}</MenuItem>
      </Menu>
      {#if selectedHere.length > 0}
        <div class="fl-order-actions" role="group" aria-label={$t('frameleaf_album_order_label')}>
          <button type="button" class="fl-control" onclick={() => step(selectedHere, 'earlier')}>
            <Icon icon={mdiArrowUp} size="16" />
            {$t('frameleaf_album_order_move_earlier')}
          </button>
          <button type="button" class="fl-control" onclick={() => step(selectedHere, 'later')}>
            <Icon icon={mdiArrowDown} size="16" />
            {$t('frameleaf_album_order_move_later')}
          </button>
          <button type="button" class="fl-control" onclick={() => addCardAfter(selectedHere)}>
            <Icon icon={mdiTextBoxPlusOutline} size="16" />
            {$t('frameleaf_album_text_card_add_after')}
          </button>
        </div>
      {/if}
    {:else if !publicView}
      <span class="fl-order-trigger is-static" title={$t('frameleaf_album_order_viewer_tooltip')}>
        {$t('frameleaf_album_order_label')}: {$t('frameleaf_album_order_custom')}
      </span>
    {/if}
  </div>
  {#if editable && !publicView && !hintSeen}
    <p class="fl-order-hint">
      <span>{$t('frameleaf_album_order_hint')}</span>
      <button type="button" class="fl-control" onclick={dismissHint}>{$t('frameleaf_album_order_hint_dismiss')}</button>
    </p>
  {/if}
  {#if emptyAlbum}
    <p class="fl-order-empty">{$t('frameleaf_album_empty_title')}</p>
  {/if}
{/snippet}

<div
  class="fl-custom-order"
  class:is-dragging={!!drop || !!draggedCard}
  role="presentation"
  ondragover={onDragOver}
  ondrop={onDrop}
  ondragleave={(event) => {
    if (!(event.currentTarget as Element).contains(event.relatedTarget as Node | null)) {
      drop = null;
    }
  }}
>
  <ResultsView
    assets={ordered}
    sections={sections.map(({ assets: sectionAssets }) => ({ assets: sectionAssets }))}
    {sectionHeader}
    bulkContext={{ ...bulkContext, customOrder: orderContext }}
    {downloadFileName}
    {tagOptions}
    {selectionMode}
    noSelectionBar={publicView}
    layout={publicView ? 'browse' : undefined}
    tileOverlay={canArrange ? tileOverlay : undefined}
    cellOverlay={canArrange ? seam : undefined}
    tileMenu={!publicView}
    onOrderStep={canArrange ? (direction, ids) => step(ids, direction) : undefined}
    onSelectAll={() => librarySession.selectAll(assetIds())}
    onRemoved={(ids) => {
      const removed = new Set(ids);
      entries = entries.filter(({ id }) => !removed.has(id));
      onRemoved?.(ids);
    }}
    {onOpen}
  />
  {#if drop}
    <div
      class="fl-order-drop"
      class:is-vertical={drop.vertical}
      aria-hidden="true"
      style:left="{drop.vertical ? (drop.side === 'before' ? drop.rect.left : drop.rect.right) - 2 : drop.rect.left}px"
      style:top="{drop.vertical ? drop.rect.top : (drop.side === 'before' ? drop.rect.top : drop.rect.bottom) - 2}px"
      style:width="{drop.vertical ? 4 : drop.rect.width}px"
      style:height="{drop.vertical ? drop.rect.height : 4}px"
    ></div>
  {/if}
</div>

{#if editable && !publicView}
  <Menu label={$t('frameleaf_album_order_handle_menu')} hideTrigger bind:at={handleMenu}>
    <MenuItem onSelect={() => step(handleIds, 'earlier')}>
      {handleIds.length > 1
        ? $t('frameleaf_album_order_move_earlier_count', { values: { count: handleIds.length } })
        : $t('frameleaf_album_order_move_earlier')}
    </MenuItem>
    <MenuItem onSelect={() => step(handleIds, 'later')}>
      {handleIds.length > 1
        ? $t('frameleaf_album_order_move_later_count', { values: { count: handleIds.length } })
        : $t('frameleaf_album_order_move_later')}
    </MenuItem>
    <MenuItem onSelect={() => addCardAfter(handleIds)}>{$t('frameleaf_album_text_card_add_after')}</MenuItem>
  </Menu>
{/if}

{#if deleting}
  <Dialog
    title={$t('frameleaf_album_text_card_delete_title')}
    closeLabel={$t('close')}
    open
    onRequestClose={() => (deleting = null)}
  >
    <div class="fl-text-card-delete">
      {#if deleting.heading}
        <p>{$t('frameleaf_album_text_card_delete_named', { values: { name: deleting.heading } })}</p>
      {/if}
      <p class="muted">{$t('frameleaf_album_text_card_delete_body')}</p>
      <div class="buttons">
        <button type="button" class="fl-control" onclick={() => (deleting = null)}>{$t('cancel')}</button>
        <button type="button" class="danger fl-control" onclick={() => void confirmDelete()}
          >{$t('frameleaf_album_text_card_delete_confirm')}</button
        >
      </div>
    </div>
  </Dialog>
{/if}

<ResultsAssetViewer
  ordered={assets}
  pages={entries}
  onEditCard={canArrange ? (id) => (editingId = id) : undefined}
  album={publicView ? undefined : album}
  emptyRoute={publicView ? undefined : Route.viewAlbum({ id: album.id })}
  onRemove={(id) => (entries = entries.filter((entry) => entry.id !== id))}
/>

<style>
  .fl-custom-order {
    position: relative;
  }
  .fl-order-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
    margin-block: 0.75rem 1rem;
  }
  .fl-order-trigger {
    font-size: 0.875rem;
    font-weight: 500;
  }
  .fl-order-trigger.is-static {
    color: var(--fl-muted);
  }
  .fl-order-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .fl-order-actions button,
  .fl-order-hint button,
  .fl-text-card-tools > button {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 32px;
    padding: 0 0.75rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: 0.8125rem;
  }
  .fl-order-hint {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin: 0 0 1rem;
    padding: 0.875rem 1rem;
    border-radius: var(--fl-radius-card);
    background: var(--fl-surface-2, var(--fl-raised));
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .fl-order-empty {
    margin: 2rem 0;
    color: var(--fl-muted);
    text-align: center;
  }
  .fl-text-card {
    position: relative;
    display: flex;
    gap: 1rem;
    align-items: flex-start;
    margin-block: 1.5rem 1rem;
    padding: 1.25rem 1.5rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }
  .fl-text-card.is-editing {
    display: block;
  }
  .fl-text-card[draggable='true'] {
    cursor: grab;
  }
  .fl-text-card.is-moved,
  :global(.fl-tile:has(.fl-order-handle.is-moved)) {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .fl-text-card-text {
    flex: 1;
    min-width: 0;
  }
  .fl-text-card h3 {
    margin: 0;
    font-size: 1.25rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .fl-text-card p {
    margin: 0.5rem 0 0;
    color: var(--fl-muted);
    line-height: 1.55;
    white-space: pre-line;
    overflow-wrap: anywhere;
  }
  .fl-text-card h3 + p {
    margin-top: 0.5rem;
  }
  .fl-text-card-text > :first-child {
    margin-top: 0;
  }
  .fl-text-card-tools {
    display: flex;
    gap: 0.25rem;
    opacity: 0;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-text-card:hover .fl-text-card-tools,
  .fl-text-card:focus-within .fl-text-card-tools {
    opacity: 1;
  }
  @media (hover: none) {
    .fl-text-card-tools {
      opacity: 1;
    }
  }
  .danger {
    color: var(--fl-danger);
  }
  .fl-order-handle {
    position: absolute;
    top: 0.375rem;
    inset-inline-start: 0.375rem;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: rgb(0 0 0 / 45%);
    color: rgb(255 255 255);
    cursor: grab;
    opacity: 0;
    pointer-events: auto;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  :global(.fl-tile:hover) .fl-order-handle {
    opacity: 1;
  }
  @media (hover: none) {
    .fl-order-handle {
      opacity: 1;
    }
  }
  /*
   * FL-1936: "Add text" on the seam before a photo (prototype `.aa-insert`): a pill centred on the seam, shown
   * while the pointer is over the photo or the pill has keyboard focus. A photo that starts a row keeps the pill
   * inside the grid. Phones have no hover: there Add text after is in each photo's handle menu.
   */
  .fl-order-seam {
    position: absolute;
    z-index: 5;
    top: 50%;
    inset-inline-start: 0;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 32px;
    padding: 0 0.75rem 0 0.625rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: 0.8125rem;
    font-weight: 600;
    white-space: nowrap;
    box-shadow: 0 6px 20px var(--fl-scrim);
    translate: -50% -50%;
    opacity: 0;
    pointer-events: none;
    cursor: pointer;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  :global([dir='rtl']) .fl-order-seam {
    translate: 50% -50%;
  }
  .fl-order-seam.is-row-start {
    inset-inline-start: 0.375rem;
    translate: 0 -50%;
  }
  :global(.fl-grid-cell:hover) .fl-order-seam,
  .fl-order-seam:focus-visible {
    opacity: 1;
    pointer-events: auto;
  }
  .fl-order-seam:hover {
    border-color: var(--fl-accent);
  }
  .fl-order-seam:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .fl-custom-order.is-dragging .fl-order-seam {
    display: none;
  }
  @media (hover: none) {
    .fl-order-seam:not(:focus-visible) {
      display: none;
    }
  }
  .fl-order-drop {
    position: fixed;
    z-index: 20;
    border-radius: 2px;
    background: var(--fl-accent);
    pointer-events: none;
  }
  .fl-text-card-delete {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin-block-start: 1rem;
    min-width: min(24rem, 100%);
  }
  .fl-text-card-delete p {
    margin: 0;
  }
  .muted {
    color: var(--fl-muted);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .buttons button {
    min-height: 36px;
    padding: 0 1rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .buttons .danger {
    border-color: var(--fl-danger);
    color: var(--fl-danger);
  }
</style>
