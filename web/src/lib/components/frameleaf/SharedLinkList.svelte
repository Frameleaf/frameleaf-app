<script lang="ts">
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { look } from '$lib/frameleaf/look.svelte';
  import AssetCollage from './AssetCollage.svelte';
  import Button from './Button.svelte';
  import Dialog from './Dialog.svelte';
  import EmptyState from './EmptyState.svelte';
  import IconButton from './IconButton.svelte';
  import InlineError from './InlineError.svelte';
  import SharedLinkCopyButton from './SharedLinkCopyButton.svelte';
  import SharedLinkForm from './SharedLinkForm.svelte';
  import SharedLinkStats from './SharedLinkStats.svelte';
  import UploadLinkActivity from './UploadLinkActivity.svelte';
  import Skeleton from './Skeleton.svelte';
  import { listEnter, listFlip, listLeave } from '$lib/components/frameleaf/people/list-motion';
  import QrCode from './QrCode.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import '$lib/frameleaf/tokens.css';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import {
    isLinkExpired,
    relativeTime,
    sharedLinkBadges,
    type SharedLinkBadgeId,
  } from '$lib/frameleaf/shared-link-badges';
  import { sharedLinkCover } from '$lib/frameleaf/shared-link-cover';
  import { Route } from '$lib/route';
  import { asDirectImageUrl, asUrl } from '$lib/services/shared-link.service';
  import { copyToClipboard } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import {
    AlbumKind,
    AlbumUserRole,
    getSharedLinkById,
    getSharedLinkPage,
    removeSharedLink,
    SharedLinkType,
    type SharedLinkResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, Theme as AppTheme, themeManager, toastManager } from '@frameleaf/ui';
  import {
    mdiClockOutline,
    mdiDeleteOutline,
    mdiDownloadOutline,
    mdiImageOutline,
    mdiInformationOutline,
    mdiLinkVariant,
    mdiLockOutline,
    mdiMagnify,
    mdiOpenInNew,
    mdiPencilOutline,
    mdiPlus,
    mdiQrcode,
    mdiUpload,
  } from '@mdi/js';
  import { replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { onMount, untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  // Mounted directly as route content (no Frameleaf ancestor supplies the token scope), so
  // the class and theme attribute are applied on this component's own root, matching the
  // pattern LibraryRail.svelte and TopBar.svelte use for their own root elements.
  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');

  const TABS: { id: 'all' | 'album' | 'individual'; label: () => string }[] = [
    { id: 'all', label: () => $t('all') },
    { id: 'album', label: () => $t('albums') },
    { id: 'individual', label: () => $t('individual_shares') },
  ];

  // FL-1795: the links read so far. Only ever replaced whole, so the cards need no deep tracking.
  let links = $state.raw<SharedLinkResponseDto[]>([]);
  /** Where the next page starts; null once every link is here. */
  let nextCursor = $state<string | null>(null);
  /** How many links there are of each type on every page, from the server: the tabs count links not read yet. */
  let totals = $state({ album: 0, individual: 0 });
  let loading = $state(true);
  /** The links could not be read: said in place of the list, never as "No shared links yet" (FL-1870). */
  let loadFailed = $state(false);
  let tab: 'all' | 'album' | 'individual' = $state('all');
  let query = $state('');

  let dialog:
    | { kind: 'pick' }
    | {
        kind: 'create';
        target: {
          type: SharedLinkType;
          albumId?: string;
          assetIds?: string[];
          name: string;
          isSpace?: boolean;
          previewAssetIds?: string[];
          count?: number;
        };
      }
    | { kind: 'edit'; link: SharedLinkResponseDto }
    | { kind: 'qr'; link: SharedLinkResponseDto }
    | { kind: 'delete'; link: SharedLinkResponseDto }
    | { kind: 'activity'; link: SharedLinkResponseDto }
    | undefined = $state();
  let activityOpen = $state(false);
  let formOpen = $state(false);
  let qrOpen = $state(false);
  let deleteOpen = $state(false);
  let pickOpen = $state(false);

  const albums = $derived(railSession.listed().filter(({ role }) => role === AlbumUserRole.Owner));
  let pickAlbumId = $state('');

  const PAGE_SIZE = 60;
  // AL-21: every link read says what its card's cover shows and how many items it shares.
  const refresh = async () => {
    loading = true;
    try {
      const page = await getSharedLinkPage({ take: PAGE_SIZE });
      links = page.links;
      nextCursor = page.nextCursor;
      totals = { album: page.albumCount, individual: page.individualCount };
      loadFailed = false;
    } catch (error) {
      // With no links on screen the page itself also says so and offers Try again.
      loadFailed = true;
      handleError(error, $t('frameleaf_sharing.links_load_failed'));
    } finally {
      loading = false;
    }
  };

  /**
   * FL-1795: the next page, asked for when the end of the list scrolls into view. A tab or a search
   * that shows too few of the links read keeps the end in view, so pages keep coming until the
   * screen is full or there are no more: the filters stay exact without the server knowing them.
   */
  let loadingMore = false;
  const loadMore = async () => {
    const cursor = nextCursor;
    if (!cursor || loadingMore) {
      return;
    }
    loadingMore = true;
    try {
      const page = await getSharedLinkPage({ take: PAGE_SIZE, cursor });
      const have = new Set(links.map(({ id }) => id));
      links = [...links, ...page.links.filter(({ id }) => !have.has(id))];
      nextCursor = page.nextCursor;
      totals = { album: page.albumCount, individual: page.individualCount };
    } catch (error) {
      // stop asking: the links already here stay, and a reload starts again
      nextCursor = null;
      handleError(error, $t('frameleaf_sharing.links_load_failed'));
    } finally {
      loadingMore = false;
    }
  };
  let listEnd = $state<HTMLElement>();
  $effect(() => {
    const element = listEnd;
    if (!element || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void loadMore();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  });

  let loaded = $state(false);

  /**
   * `?edit={id}` (the old `/shared-links/{id}/edit` address) opens that link's form. It follows
   * the address, so a later navigation to `?edit=` opens the form too. A link not in the loaded
   * list is asked for by id; one that cannot be found says so.
   */
  const openRequestedEdit = async (id: string) => {
    const url = new URL(page.url.href);
    url.searchParams.delete('edit');
    try {
      await replaceState(url, page.state);
    } catch (error) {
      handleError(error, $t('frameleaf_sharing.links_load_failed'));
      return;
    }

    let link = links.find((entry) => entry.id === id);
    if (!link) {
      try {
        link = await getSharedLinkById({ id });
      } catch {
        link = undefined;
      }
    }
    if (link) {
      openEdit(link);
    } else {
      toastManager.warning($t('frameleaf_sharing.link_not_found'));
    }
  };

  const requestedEdit = $derived(page.url.searchParams.get('edit'));
  $effect(() => {
    const id = requestedEdit;
    if (id && loaded) {
      untrack(() => void openRequestedEdit(id));
    }
  });

  onMount(() => {
    void refresh().finally(() => (loaded = true));
  });

  const onSharedLinkCreate = (link: SharedLinkResponseDto) => {
    if (links.every((entry) => entry.id !== link.id)) {
      links = [link, ...links];
      totals = countedWith(link, 1);
    }
  };
  const onSharedLinkUpdate = (link: SharedLinkResponseDto) => {
    links = links.map((entry) => (entry.id === link.id ? link : entry));
  };
  // A deleted link leaves the counts even when it was not read yet (opened by `?edit=`).
  const onSharedLinkDelete = (link: SharedLinkResponseDto) => {
    links = links.filter((entry) => entry.id !== link.id);
    totals = countedWith(link, -1);
  };
  const countedWith = (link: SharedLinkResponseDto, change: number) =>
    link.type === SharedLinkType.Album
      ? { ...totals, album: Math.max(0, totals.album + change) }
      : { ...totals, individual: Math.max(0, totals.individual + change) };

  const titleOf = (link: SharedLinkResponseDto) => {
    if (link.album) {
      return link.album.albumName;
    }
    // A share of one photo is named after it; the list carries only a selection's first items, so the
    // link's own count says how many there are.
    const only = link.assetCount === 1 ? link.assets.find(({ id }) => id === link.coverAssetIds[0]) : undefined;
    return only
      ? only.originalFileName
      : $t('frameleaf_sharing.individual_items', { values: { count: link.assetCount } });
  };

  const needle = $derived(query.trim().toLowerCase());
  const visible = $derived(
    links.filter((link) => {
      if (tab !== 'all' && link.type !== (tab === 'album' ? SharedLinkType.Album : SharedLinkType.Individual)) {
        return false;
      }
      if (!needle) {
        return true;
      }
      // Only what a card shows is searched: a link's own id is never on screen, so it must not match either.
      return [titleOf(link), link.description ?? '', link.slug ?? ''].join(' ').toLowerCase().includes(needle);
    }),
  );
  const counts = $derived<Record<string, number>>({
    all: totals.album + totals.individual,
    album: totals.album,
    individual: totals.individual,
  });

  const isExpired = (link: SharedLinkResponseDto) => isLinkExpired(link);

  /* ---- AL-20: the tabs are a real tablist — arrows, Home and End move and select, one tab stop ---- */
  let tabButtons: HTMLButtonElement[] = $state([]);
  const onTabKeydown = (event: KeyboardEvent) => {
    const index = TABS.findIndex(({ id }) => id === tab);
    const delta = { ArrowRight: 1, ArrowLeft: -1, Home: -index, End: TABS.length - 1 - index }[event.key];
    if (delta === undefined) {
      return;
    }
    event.preventDefault();
    const next = (index + delta + TABS.length) % TABS.length;
    tab = TABS[next].id;
    tabButtons[next]?.focus();
  };

  /* ---- AL-21: what each card says about its link (SharedLinks.jsx `Badges`, `sl-meta`) ---- */
  const badgeIcons: Record<SharedLinkBadgeId, string> = {
    expired: mdiClockOutline,
    password: mdiLockOutline,
    download: mdiDownloadOutline,
    upload: mdiUpload,
    metadata: mdiInformationOutline,
    expiry: mdiClockOutline,
  };
  const badgeLabel = (id: SharedLinkBadgeId, at?: string) => {
    switch (id) {
      case 'expired': {
        return $t('expired');
      }
      case 'password': {
        return $t('password');
      }
      case 'download': {
        return $t('frameleaf_sharing.badge_downloads');
      }
      case 'upload': {
        return $t('frameleaf_sharing.badge_uploads');
      }
      case 'metadata': {
        return $t('frameleaf_sharing.badge_metadata');
      }
      case 'expiry': {
        return $t('frameleaf_sharing.badge_expires', {
          values: { when: relativeTime(at ?? Date.now(), Date.now(), $locale ?? undefined) },
        });
      }
    }
  };
  const createdLabel = (link: SharedLinkResponseDto) =>
    $t('frameleaf_sharing.created_when', {
      values: { when: relativeTime(link.createdAt, Date.now(), $locale ?? undefined) },
    });
  /** When the link was made, and its custom address if it has one. A link's own id means nothing to a person. */
  const metaOf = (link: SharedLinkResponseDto) =>
    link.slug ? `${createdLabel(link)} · /s/${link.slug}` : createdLabel(link);

  /** An album link opens the album here; a selection opens the public page, as a visitor sees it. */
  /** FL-788: copies a single-photo link's image address and says so where a screen reader hears it. */
  const copyImageLink = async (link: SharedLinkResponseDto, title: string) => {
    if (await copyToClipboard(asDirectImageUrl(link))) {
      status = $t('frameleaf_sharing.image_link_copied_for', { values: { name: title } });
    }
  };

  const openPublic = (link: SharedLinkResponseDto) => window.open(asUrl(link), '_blank', 'noopener,noreferrer');

  /** For screen readers: which link was copied or deleted (the toast says only that it happened). */
  let status = $state('');

  const openPicker = async () => {
    dialog = { kind: 'pick' };
    pickOpen = true;
    try {
      await railSession.loadListed();
      pickAlbumId = albums[0]?.id ?? '';
    } catch (error) {
      pickOpen = false;
      handleError(error, $t('frameleaf_sharing.albums_load_failed'));
    }
  };

  const startCreateFromAlbum = async () => {
    const album = albums.find((entry) => entry.id === pickAlbumId);
    if (!album) {
      return;
    }
    await railSession.loadCovers([album.id]);
    const cover = railSession.covers.get(album.id);
    pickOpen = false;
    dialog = {
      kind: 'create',
      target: {
        type: SharedLinkType.Album,
        albumId: album.id,
        name: album.albumName,
        previewAssetIds: cover ? [cover] : [],
        count: album.assetCount,
        isSpace: album.kind === AlbumKind.Space,
      },
    };
    formOpen = true;
  };

  const openEdit = (link: SharedLinkResponseDto) => {
    dialog = { kind: 'edit', link };
    formOpen = true;
  };

  const openQr = (link: SharedLinkResponseDto) => {
    dialog = { kind: 'qr', link };
    qrOpen = true;
  };

  /** FL-887: an upload-only link's status and who added what. */
  const openActivity = (link: SharedLinkResponseDto) => {
    dialog = { kind: 'activity', link };
    activityOpen = true;
  };

  const openDelete = (link: SharedLinkResponseDto) => {
    dialog = { kind: 'delete', link };
    deleteOpen = true;
  };

  // A second press while the first is out would be refused and report a deleted link as a failure.
  let deleting = false;
  const confirmDelete = async () => {
    if (dialog?.kind !== 'delete' || deleting) {
      return;
    }
    const { link } = dialog;
    deleting = true;
    try {
      await removeSharedLink({ id: link.id });
      eventManager.emit('SharedLinkDelete', link);
      status = $t('frameleaf_sharing.link_deleted_for', { values: { name: titleOf(link) } });
      toastManager.primary($t('deleted_shared_link'));
    } catch (error) {
      handleError(error, $t('errors.unable_to_delete_shared_link'));
    } finally {
      deleting = false;
      deleteOpen = false;
    }
  };
</script>

<OnEvents {onSharedLinkCreate} {onSharedLinkUpdate} {onSharedLinkDelete} />

<!-- The shared links screen, ported from the design's SharedLinks.jsx (AL-19..AL-22). -->
<section class="frameleaf sl-screen" data-theme={appTheme} aria-labelledby="sl-heading">
  <header class="sl-head">
    <div>
      <h1 id="sl-heading">{$t(look.isV2 ? 'frameleaf_look_name_shared_links' : 'shared_links')}</h1>
      <p>{$t('frameleaf_sharing.links_intro')}</p>
    </div>
    {#if !isChildAccount()}
      <Button variant="primary" disabled={loading} onclick={openPicker}>
        <Icon icon={mdiPlus} size="18" aria-hidden={true} />
        {$t('frameleaf_sharing.new_link')}
      </Button>
    {/if}
  </header>

  <div class="sl-toolbar">
    <div
      class="sl-tabs"
      role="tablist"
      aria-label={$t('frameleaf_sharing.link_types')}
      tabindex="-1"
      onkeydown={onTabKeydown}
    >
      {#each TABS as entry, index (entry.id)}
        <button
          bind:this={tabButtons[index]}
          type="button"
          role="tab"
          id={`sl-tab-${entry.id}`}
          aria-selected={tab === entry.id}
          aria-controls="sl-panel"
          tabindex={tab === entry.id ? 0 : -1}
          class="sl-tab"
          onclick={() => (tab = entry.id)}
        >
          {entry.label()}
          <span class="sl-count">{counts[entry.id] ?? 0}</span>
        </button>
      {/each}
    </div>
    <label class="sl-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
      <input
        type="search"
        bind:value={query}
        placeholder={$t('frameleaf_sharing.search_links')}
        aria-label={$t('frameleaf_sharing.search_shared_links')}
      />
    </label>
  </div>

  <p class="sr-only" role="status" aria-live="polite">{status}</p>

  <div id="sl-panel" role="tabpanel" aria-labelledby={`sl-tab-${tab}`}>
    {#if loading || (visible.length === 0 && nextCursor)}
      <!-- Cards at their final size while the links load, so the page does not jump. -->
      <ul class="sl-grid" aria-busy="true" aria-label={$t('loading')}>
        {#each [0, 1, 2] as placeholder (placeholder)}
          <li class="sl-card sl-card-loading">
            <Skeleton variant="block" aspect="16 / 9" />
            <div class="sl-body"><Skeleton variant="text" lines={3} /></div>
          </li>
        {/each}
      </ul>
    {:else if visible.length}
      <ul class="sl-grid">
        {#each visible as link, index (link.id)}
          {@const title = titleOf(link)}
          {@const expired = isExpired(link)}
          {@const isAlbum = link.type === SharedLinkType.Album}
          {@const cover = sharedLinkCover(link)}
          {@const badges = sharedLinkBadges(link).filter(({ id }) => id !== 'expired')}
          <li
            class="sl-card fl-reveal"
            style:--i={index}
            data-expired={expired || undefined}
            animate:listFlip={{ count: visible.length }}
            in:listEnter={{ count: visible.length }}
            out:listLeave={{ count: visible.length }}
          >
            {#if isAlbum && link.album}
              <a
                class="sl-cover"
                href={Route.viewAlbum({ id: link.album.id })}
                aria-label={$t('frameleaf_sharing.open_album_named', { values: { name: title } })}
              >
                <AssetCollage ids={cover.ids} count={cover.count} large />
                {#if expired}<span class="sl-cover-flag">{$t('expired')}</span>{/if}
              </a>
            {:else}
              <a
                class="sl-cover"
                href={asUrl(link)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={$t('frameleaf_sharing.open_shared_page_for', { values: { name: title } })}
              >
                <AssetCollage ids={cover.ids} count={cover.count} large />
                {#if expired}<span class="sl-cover-flag">{$t('expired')}</span>{/if}
              </a>
            {/if}
            <div class="sl-body">
              <div class="sl-heading">
                <h2>{title}</h2>
                <span class="sl-type"
                  >{link.uploadOnly
                    ? $t('frameleaf_upload_link.badge')
                    : isAlbum
                      ? $t('album')
                      : $t('frameleaf_sharing.type_individual')}</span
                >
              </div>
              <!-- A description only when there is one: "No description" on every card was filler (FL-1870). -->
              {#if link.description}<p class="sl-desc">{link.description}</p>{/if}
              <!-- "Expired" is said once, on the cover, so it is left out of the details here. -->
              {#if badges.length > 0}
                <ul class="sl-badges" aria-label={$t('frameleaf_sharing.link_details')}>
                  {#each badges as badge (badge.id)}
                    <li class="sl-badge" data-tone={badge.tone}>
                      <Icon icon={badgeIcons[badge.id]} size="14" aria-hidden={true} />
                      {badgeLabel(badge.id, badge.at)}
                    </li>
                  {/each}
                </ul>
              {/if}
              <!-- FL-915: views, downloads and the last visit, not counting the owner's own. -->
              <SharedLinkStats {link} compact />
              <p class="sl-meta">{metaOf(link)}</p>
            </div>
            <div class="sl-actions">
              <!-- sharing.css .sl-actions: every action an outlined button, Delete named like Edit. -->
              <SharedLinkCopyButton
                variant="default"
                value={asUrl(link)}
                label={$t('frameleaf_sharing.copy_link_for', { values: { name: title } })}
                onCopied={() => (status = $t('frameleaf_sharing.link_copied_for', { values: { name: title } }))}
              />
              {#if link.directUrl}
                <Button
                  label={$t('frameleaf_sharing.copy_image_link_for', { values: { name: title } })}
                  onclick={() => void copyImageLink(link, title)}
                >
                  <Icon icon={mdiImageOutline} size="18" aria-hidden={true} />
                  {$t('frameleaf_sharing.copy_image_link')}
                </Button>
              {/if}
              <IconButton
                variant="default"
                label={$t('frameleaf_sharing.qr_code_for', { values: { name: title } })}
                onclick={() => openQr(link)}
              >
                <Icon icon={mdiQrcode} size="18" />
              </IconButton>
              <IconButton
                variant="default"
                label={$t('frameleaf_sharing.open_public_page_for', { values: { name: title } })}
                onclick={() => openPublic(link)}
              >
                <Icon icon={mdiOpenInNew} size="18" />
              </IconButton>
              <!-- One group, so on a narrow card Edit and Delete move to the next row together and
                   Delete is never left alone on a row of its own (FL-1870). -->
              <span class="sl-manage">
                {#if link.uploadOnly}
                  <Button label={$t('frameleaf_upload_link.log_title')} onclick={() => openActivity(link)}>
                    <Icon icon={mdiUpload} size="18" aria-hidden={true} />
                    {$t('frameleaf_upload_link.activity')}
                  </Button>
                {/if}
                <Button onclick={() => openEdit(link)}>
                  <Icon icon={mdiPencilOutline} size="18" aria-hidden={true} />
                  {$t('edit')}
                </Button>
                <span class="sl-danger">
                  <Button onclick={() => openDelete(link)}>
                    <Icon icon={mdiDeleteOutline} size="18" aria-hidden={true} />
                    {$t('delete')}
                  </Button>
                </span>
              </span>
            </div>
          </li>
        {/each}
      </ul>
    {:else if loadFailed && links.length === 0}
      <InlineError message={$t('frameleaf_sharing.links_load_failed')} onRetry={() => void refresh()} />
    {:else}
      <EmptyState
        icon={mdiLinkVariant}
        title={links.length > 0
          ? $t('frameleaf_sharing.empty_matches_title')
          : $t('frameleaf_sharing.empty_links_title')}
        message={links.length > 0
          ? $t('frameleaf_sharing.empty_matches_body')
          : isChildAccount()
            ? $t('frameleaf_account_child_note')
            : $t('frameleaf_sharing.empty_links_body')}
      />
    {/if}
    {#if !loading && visible.some(({ stats }) => stats)}
      <p class="muted sl-note">{$t('frameleaf_sharing.stats_note')}</p>
    {/if}
    {#if !loading && nextCursor}
      <!-- FL-1795: made again for each page, so an end still in view asks for the page after. -->
      {#key nextCursor}
        <div bind:this={listEnd} class="sl-end" aria-hidden="true"></div>
      {/key}
    {/if}
  </div>
</section>

<!-- Named after the button that opens it, with the footer every Frameleaf dialog has (FL-1870). -->
<Dialog title={$t('frameleaf_sharing.new_link')} closeLabel={$t('close')} bind:open={pickOpen}>
  {#if albums.length}
    <label>
      <span>{$t('album')}</span>
      <select bind:value={pickAlbumId}>
        {#each albums as album (album.id)}
          <option value={album.id}>{album.albumName}</option>
        {/each}
      </select>
    </label>
  {/if}
  <p class="muted">{$t('frameleaf_sharing.pick_album_hint')}</p>
  {#snippet actions()}
    <Button onclick={() => (pickOpen = false)}>{$t('cancel')}</Button>
    {#if albums.length}
      <Button variant="primary" disabled={!pickAlbumId} onclick={() => void startCreateFromAlbum()}
        >{$t('continue')}</Button
      >
    {/if}
  {/snippet}
</Dialog>

{#if dialog?.kind === 'create'}
  <SharedLinkForm bind:open={formOpen} target={dialog.target} />
{:else if dialog?.kind === 'edit'}
  <SharedLinkForm bind:open={formOpen} link={dialog.link} />
{/if}

{#if dialog?.kind === 'activity'}
  <UploadLinkActivity bind:open={activityOpen} link={dialog.link} />
{/if}

{#if dialog?.kind === 'qr'}
  <Dialog
    title={$t('frameleaf_sharing.qr_title', { values: { name: titleOf(dialog.link) } })}
    closeLabel={$t('close')}
    bind:open={qrOpen}
  >
    <p class="muted">{$t('frameleaf_sharing.qr_hint')}</p>
    <QrCode
      value={asUrl(dialog.link)}
      label={$t('frameleaf_sharing.qr_code_for', { values: { name: titleOf(dialog.link) } })}
      copyLabel={$t('copy_link')}
      downloadLabel={$t('download')}
      errorLabel={$t('frameleaf_sharing.qr_error')}
      fileName={dialog.link.slug || undefined}
    />
  </Dialog>
{/if}

{#if dialog?.kind === 'delete'}
  {@const link = dialog.link}
  <!-- AL-22: the prototype's delete dialog says who loses what, and what is kept. -->
  <!--
    The footer every Frameleaf confirmation has (ConfirmDialog): Cancel takes the first focus, so
    Enter on open never deletes, and the destructive action is the filled danger button.
  -->
  <Dialog title={$t('delete_shared_link')} closeLabel={$t('close')} bind:open={deleteOpen}>
    <p>{$t('frameleaf_sharing.delete_link_body', { values: { name: titleOf(link) } })}</p>
    {#snippet actions()}
      <button type="button" class="button" data-initial-focus onclick={() => (deleteOpen = false)}
        >{$t('cancel')}</button
      >
      <button type="button" class="button fl-danger" onclick={confirmDelete}>{$t('delete_link')}</button>
    {/snippet}
  </Dialog>
{/if}

<style>
  /* Takes no room: the page is exactly as tall as without it. */
  .sl-end {
    height: 1px;
    margin-top: -1px; /* fl-tokens-allow: hairline under the 2px step */
  }

  /* Ported from the design's sharing.css (Shared links screen, lines 4-300 and 1297-1330). */
  .sl-screen {
    color: var(--fl-text);
    /* The page area adds 8px: the 24px desktop gutter and the one heading top of library pages. */
    padding: calc(var(--fl-page-top) - var(--fl-space-2)) var(--fl-space-4) 2.25rem;
    max-width: 1400px;
    width: 100%;
    box-sizing: border-box;
    min-width: 0;
    margin: 0 auto;
  }
  .sl-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1.25rem;
    margin-bottom: 1.375rem;
  }
  /* One page-title size on every page (tokens.css --fl-type-display: 28px / 600; 22px on phones). */
  h1 {
    margin: 0;
    font-size: var(--fl-font-display);
    letter-spacing: -0.02em;
    font-weight: 600;
  }
  @media (max-width: 767px) {
    h1 {
      font-size: var(--fl-font-title);
    }
  }
  .sl-head p {
    color: var(--fl-muted);
    font-size: 0.8125rem;
    margin: 0.5rem 0 0;
    line-height: 1.6;
    max-width: 62ch;
  }
  .sl-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.875rem;
    flex-wrap: wrap;
    margin-bottom: 1.125rem;
  }
  .sl-tabs {
    display: inline-flex;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1);
    border-radius: var(--fl-radius-control);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
  }
  .sl-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    border: 0;
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    font-size: 0.8125rem;
    min-height: 32px;
    padding: var(--fl-space-1) var(--fl-space-4);
    border-radius: var(--fl-radius-xs);
    cursor: pointer;
    transition:
      background var(--fl-motion) var(--fl-ease),
      color var(--fl-motion) var(--fl-ease);
  }
  .sl-tab:hover {
    color: var(--fl-text);
  }
  .sl-tab[aria-selected='true'] {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .sl-count {
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
    background: color-mix(in srgb, var(--fl-text), transparent 90%);
    border-radius: var(--fl-radius-pill);
    padding: 1px var(--fl-space-2); /* fl-tokens-allow: hairline under the 2px step */
    min-width: 18px;
    text-align: center;
  }
  .sl-search {
    position: relative;
    display: flex;
    align-items: center;
    color: var(--fl-muted);
    min-width: 240px;
    flex: 0 1 300px;
  }
  .sl-search :global(svg) {
    position: absolute;
    left: 10px;
    pointer-events: none;
  }
  .sl-search input {
    width: 100%;
    padding-inline-start: var(--fl-space-10);
    min-height: 34px;
    background: var(--fl-raised);
    color: var(--fl-text);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .sl-grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: 1rem;
  }
  .sl-card {
    display: flex;
    flex-direction: column;
    background: var(--fl-panel);
    border-radius: var(--fl-radius-card);
    overflow: hidden;
    min-width: 0;
    transition:
      transform var(--fl-motion) var(--fl-ease),
      box-shadow var(--fl-motion) var(--fl-ease);
  }
  .sl-screen[data-theme='light'] .sl-card {
    border: 1px solid var(--fl-border);
  }
  .sl-card:hover {
    box-shadow: var(--fl-shadow-1);
  }
  /* The pictures fade, not the "Expired" flag over them (sharing.css:128-131). */
  .sl-card[data-expired] .sl-cover :global(.fl-collage) {
    filter: saturate(0.4);
    opacity: 0.75;
  }
  .sl-cover {
    position: relative;
    display: block;
    width: 100%;
    background: var(--fl-raised);
    /* The cover band is the collage itself (.sl-collage, sharing.css:154-164). */
    --fl-collage-aspect: 16 / 9;
    --fl-collage-gap: var(--fl-raised);
  }
  .sl-cover-flag {
    position: absolute;
    left: 10px;
    top: 10px;
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--fl-danger-text);
    background: var(--fl-danger);
    border-radius: var(--fl-radius-pill);
    padding: var(--fl-space-1) var(--fl-space-3);
  }
  .sl-body {
    padding: var(--fl-space-4) var(--fl-space-4) var(--fl-space-3);
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    flex: 1;
  }
  .sl-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
  }
  h2 {
    margin: 0;
    font-size: 0.9375rem;
    font-weight: 580;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .sl-type {
    flex-shrink: 0;
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .sl-desc {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--fl-muted);
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .sl-meta {
    margin: auto 0 0;
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sl-badges {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .sl-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    line-height: 1;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .sl-badge[data-tone='danger'] {
    color: var(--fl-danger);
    background: color-mix(in srgb, var(--fl-danger), transparent 86%);
  }
  .sl-badge[data-tone='info'] {
    color: var(--fl-teal);
    background: color-mix(in srgb, var(--fl-teal), transparent 86%);
  }
  .sl-actions {
    display: flex;
    /* Fits one row on the narrowest card (300px); a longer translation of "Edit" wraps instead of clipping. */
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .sl-manage {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--fl-space-2);
    /* At the trailing edge, on the first row or on a row of its own. */
    margin-inline-start: auto;
  }
  .sl-danger {
    display: inline-flex;
  }
  .sl-danger :global(button) {
    color: var(--fl-danger);
  }
  .sl-card-loading:hover {
    box-shadow: none;
  }
  .muted {
    color: var(--fl-muted);
  }
  /* FL-915: under the cards, what the figures on them leave out. */
  .sl-note {
    margin: var(--fl-space-5) 0 0;
    font-size: var(--fl-font-small);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px; /* fl-tokens-allow: hairline under the 2px step */
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  @media (max-width: 700px) {
    /* With the page's own 8px, the 16px phone gutter. */
    .sl-screen {
      padding: var(--fl-space-5) var(--fl-space-2) var(--fl-space-8);
    }
    .sl-head {
      flex-direction: column;
    }
    .sl-grid {
      grid-template-columns: 1fr;
    }
    .sl-search {
      flex: 1 1 100%;
      min-width: 0;
    }
    .sl-tabs {
      width: 100%;
      overflow-x: auto;
    }
    /*
     * Each tab keeps its label on one line and shares the spare width, so all three fit from 360px
     * up; narrower than that the row scrolls.
     */
    .sl-tab {
      flex: 1 0 auto;
      justify-content: center;
      min-height: 40px;
      padding-inline: var(--fl-space-2);
      white-space: nowrap;
    }
  }
</style>
