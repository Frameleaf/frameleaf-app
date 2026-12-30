<script lang="ts">
  /**
   * Choose the folders a connection reads (FL-1016; the approved prototype's `Folders`, states 05a
   * and 05b). The drive is asked for one folder's contents at a time, when it is opened
   * (`GET /import-connections/{id}/folders`), so a large drive never loads whole. Ticking a folder
   * brings everything inside it, so the folders inside show as ticked and cannot be unticked on
   * their own. A drive with no folders at all is checked whole. A folder chosen before that the drive has
   * not shown yet (renamed, removed, or deeper down) is listed first by its path, so it can be unticked.
   * The whole drive is the first row and the photos outside any folder the last (owner, 2026-12-13), shown
   * only when the drive has some.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import DriveLeftOut from '$lib/components/frameleaf/settings/imports/drives/DriveLeftOut.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { driveIdentity, driveName, LOOSE_ROOT, WHOLE_ROOT, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    getImportConnectionFolders,
    type ImportConnectionFolderDto,
    type ImportConnectionResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronDown,
    mdiChevronRight,
    mdiFolderMultipleOutline,
    mdiFolderOutline,
    mdiImageMultipleOutline,
  } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  let {
    source,
    connection,
    albums = $bindable(true),
    busy = false,
    onBack,
    onNext,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    /** Make an album from each folder. */
    albums?: boolean;
    /** The choice is being saved and the check started. */
    busy?: boolean;
    onBack: () => void;
    onNext: (roots: string[]) => void;
  } = $props();

  const TOP = '';
  type Listing = 'loading' | { folders: ImportConnectionFolderDto[]; loose: number } | { error: string };

  const listings = new SvelteMap<string, Listing>();
  const open = new SvelteSet<string>();
  const chosen = untrack(() => connection.roots);
  const saved = chosen.filter((root) => root !== WHOLE_ROOT && root !== LOOSE_ROOT);
  const initialAll = chosen.includes(WHOLE_ROOT) || (chosen.length === 0 && untrack(() => !!connection.lastScanAt));
  const initialLoose = chosen.includes(LOOSE_ROOT);
  const initialAlbums = untrack(() => albums);
  const picked = new SvelteSet<string>(saved);
  /** The whole drive. The ticks below are kept meanwhile, so turning it off brings them back. */
  let all = $state(
    // No roots is the whole drive once it was checked that way; before that, nothing has been chosen yet.
    initialAll,
  );
  let loose = $state(initialLoose);
  const sameRoots = $derived(
    all === initialAll &&
      loose === initialLoose &&
      picked.size === saved.length &&
      saved.every((path) => picked.has(path)),
  );
  const unsaved = $derived(!sameRoots || albums !== initialAlbums);
  guardUnsavedChanges(() => unsaved, {
    onDiscard: () => {
      all = initialAll;
      loose = initialLoose;
      albums = initialAlbums;
      picked.clear();
      for (const path of saved) {
        picked.add(path);
      }
    },
  });
  let list = $state<HTMLUListElement>();
  const include = () => {
    loose = true;
    // The button goes away with the notice; its row, the last one, takes the focus.
    list?.querySelector<HTMLInputElement>(':scope > li:last-child input')?.focus();
  };

  const name = $derived(driveName(source, connection));
  const account = $derived(driveIdentity(connection).account);
  const top = $derived(listings.get(TOP));
  const topListing = $derived(top && top !== 'loading' && 'folders' in top ? top : undefined);
  const topFolders = $derived(topListing?.folders);
  const outside = $derived(topListing?.loose ?? 0);
  /** Chosen before, it stays listed when there are none now, so it can be unticked. */
  const offersLoose = $derived(outside > 0 || (!!topListing && chosen.includes(LOOSE_ROOT)));
  /**
   * Nothing to tick: the address is itself the folder of photos, so all of it is checked. Folders chosen
   * before stay the choice until they are unticked, even when the drive lists none of them now.
   */
  const whole = $derived(topFolders?.length === 0 && picked.size === 0 && !chosen.includes(LOOSE_ROOT));
  const ready = $derived(whole || all || loose || picked.size > 0);
  const roots = $derived.by(() => {
    if (whole) {
      return [];
    }
    return all ? [WHOLE_ROOT] : [...picked, ...(loose ? [LOOSE_ROOT] : [])];
  });
  const note = $derived.by(() => {
    if (whole || all) {
      return $t('frameleaf_drive_folders_whole_note');
    }
    if (picked.size > 0) {
      const values = { count: picked.size };
      return loose
        ? $t('frameleaf_drive_folders_count_loose', { values })
        : $t('frameleaf_drive_folders_count', { values });
    }
    if (loose) {
      return $t('frameleaf_drive_loose_name');
    }
    return offersLoose ? $t('frameleaf_drive_folders_none_any') : $t('frameleaf_drive_folders_none');
  });

  /** Chosen before, and in no listing so far. */
  const unseen = $derived.by(() => {
    const shown = new Set(
      [...listings.values()].flatMap((listing) =>
        listing !== 'loading' && 'folders' in listing ? listing.folders.map(({ path }) => path) : [],
      ),
    );
    return topFolders ? saved.filter((path) => !shown.has(path)) : [];
  });

  const load = async (path: string) => {
    listings.set(path, 'loading');
    try {
      const answer = await getImportConnectionFolders({ id: connection.id, path });
      listings.set(path, { folders: answer?.folders ?? [], loose: answer?.loose ?? 0 });
    } catch (error) {
      listings.set(path, { error: getServerErrorMessage(error) ?? '' });
    }
  };
  onMount(() => void load(TOP));

  const toggleOpen = (path: string) => {
    if (open.has(path)) {
      open.delete(path);
      return;
    }
    open.add(path);
    if (!listings.has(path)) {
      void load(path);
    }
  };

  const inside = (path: string, parent: string) => path.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
  const toggle = (path: string) => {
    if (picked.has(path)) {
      picked.delete(path);
      return;
    }
    // Everything inside comes with it, so a separate tick further down says nothing more.
    for (const other of picked) {
      if (inside(other, path)) {
        picked.delete(other);
      }
    }
    picked.add(path);
  };

  const albumHelp = $derived(
    albums
      ? source.timeline
        ? $t('frameleaf_drive_albums_help_timeline', { values: { folder: source.timeline } })
        : $t('frameleaf_drive_albums_help')
      : $t('frameleaf_drive_albums_help_off'),
  );
</script>

{#snippet choice(
  icon: string,
  label: string,
  detail: string | undefined,
  tag: string | undefined,
  checked: boolean,
  disabled: boolean,
  onchange: () => void,
)}
  <li class="folder choice" style:--drive-depth={0}>
    <label>
      <input type="checkbox" {checked} {disabled} {onchange} />
      <span class="folder-icon" aria-hidden="true"><Icon {icon} size="20" /></span>
      <span>
        <strong>{label}</strong>
        {#if detail}<small>{detail}</small>{/if}
      </span>
    </label>
    {#if tag}<span class="tag">{tag}</span>{/if}
  </li>
{/snippet}

{#snippet branch(path: string, depth: number, covered: boolean)}
  {@const listing = listings.get(path)}
  {#if listing === 'loading'}
    <li class="state" style:--drive-depth={depth} role="status">
      <Spinner size="md" decorative />{$t('frameleaf_drive_folders_loading')}
    </li>
  {:else if listing && 'error' in listing}
    <li class="state" style:--drive-depth={depth}>
      <Notice tone="warn" title={$t('frameleaf_drive_folders_failed')}>
        {#snippet action()}
          <Button onclick={() => load(path)}>{$t('frameleaf_drive_try_again')}</Button>
        {/snippet}
        {listing.error}
      </Notice>
    </li>
  {:else if listing}
    {#each listing.folders as folder (folder.path)}
      {@const isOpen = open.has(folder.path)}
      {@const inner = listings.get(folder.path)}
      {@const leaf = !!inner && inner !== 'loading' && 'folders' in inner && inner.folders.length === 0}
      <li class="folder" style:--drive-depth={depth}>
        <label>
          <input
            type="checkbox"
            checked={covered || picked.has(folder.path)}
            disabled={covered || busy}
            onchange={() => toggle(folder.path)}
          />
          <span class="folder-icon" aria-hidden="true"><Icon icon={mdiFolderOutline} size="20" /></span>
          <strong>{folder.name}</strong>
        </label>
        {#if leaf}
          <span></span>
        {:else}
          <button
            type="button"
            class="opener"
            aria-expanded={isOpen}
            aria-label={$t(isOpen ? 'frameleaf_drive_folder_close' : 'frameleaf_drive_folder_open', {
              values: { name: folder.name },
            })}
            onclick={() => toggleOpen(folder.path)}
          >
            <Icon icon={isOpen ? mdiChevronDown : mdiChevronRight} size="24" aria-hidden />
          </button>
        {/if}
      </li>
      {#if isOpen}
        {@render branch(folder.path, depth + 1, covered || picked.has(folder.path))}
      {/if}
    {/each}
  {/if}
{/snippet}

<Section
  title={$t('frameleaf_drive_folders_title', { values: { name } })}
  typed={source.id === 'webdav'}
  description={$t('frameleaf_drive_folders_description', { values: { account } })}
>
  {#if whole}
    <p class="whole">{$t('frameleaf_drive_folders_whole')}</p>
  {/if}
  {#if !whole || unseen.length > 0}
    <ul bind:this={list} class="folders" aria-label={$t('frameleaf_drive_folders_label', { values: { name } })}>
      {#if topListing && !whole}
        {@render choice(
          mdiFolderMultipleOutline,
          $t('frameleaf_drive_everything', { values: { name } }),
          $t('frameleaf_drive_everything_detail'),
          undefined,
          all,
          busy,
          () => (all = !all),
        )}
      {/if}
      {#each unseen as path (path)}
        {@const covered = all || [...picked].some((other) => inside(path, other))}
        <li class="folder" style:--drive-depth={0}>
          <label>
            <input
              type="checkbox"
              checked={covered || picked.has(path)}
              disabled={covered || busy}
              onchange={() => toggle(path)}
            />
            <span class="folder-icon" aria-hidden="true"><Icon icon={mdiFolderOutline} size="20" /></span>
            <strong>{path}</strong>
          </label>
        </li>
      {/each}
      {@render branch(TOP, 0, all)}
      {#if offersLoose && !whole}
        {@render choice(
          mdiImageMultipleOutline,
          $t('frameleaf_drive_loose_name'),
          outside > 0 ? $t('frameleaf_drive_folder_items', { values: { count: outside } }) : undefined,
          $t('frameleaf_drive_loose_tag'),
          all || loose,
          all || busy,
          () => (loose = !loose),
        )}
      {/if}
    </ul>
    {#if outside > 0 && !whole && !all && !loose}
      <div class="left-out">
        <DriveLeftOut count={outside} label={$t('frameleaf_drive_loose_include')} disabled={busy} onAdd={include} />
      </div>
    {/if}
  {/if}

  <Row label={$t('frameleaf_drive_albums_label')} help={albumHelp}>
    <Switch label={$t('frameleaf_drive_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
  </Row>

  <DriveFoot>
    {#snippet back()}
      <Button onclick={onBack}>{$t('back')}</Button>
    {/snippet}
    <span class="note" role="status">{note}</span>
    <Button variant="primary" disabled={busy || !topFolders || !ready} onclick={() => onNext(roots)}>
      {#if whole || all}
        {$t('frameleaf_drive_check_everything')}
      {:else if loose && picked.size === 0}
        {$t('frameleaf_drive_check_photos')}
      {:else}
        {$t('frameleaf_drive_folders_check')}
      {/if}
    </Button>
  </DriveFoot>
</Section>

<style>
  .folders {
    display: grid;
    gap: var(--fl-space-1);
    margin: 0;
    padding: 0 0 var(--fl-space-4);
    list-style: none;
  }
  .folder {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 44px;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 60px;
    padding: var(--fl-space-1);
    padding-inline-start: calc(var(--fl-space-3) + var(--drive-depth, 0) * var(--fl-space-8));
    border-radius: var(--fl-radius-card);
  }
  .choice {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .tag {
    padding: var(--fl-space-1) var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    white-space: nowrap;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  .left-out {
    padding-bottom: var(--fl-space-6);
  }
  .folder:hover {
    background: var(--fl-raised);
  }
  label {
    display: grid;
    grid-template-columns: 20px auto minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 52px;
    cursor: pointer;
  }
  input {
    width: 20px;
    height: 20px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .folder-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 13%, transparent);
    border-radius: var(--fl-radius-card);
  }
  strong {
    font-size: var(--fl-font-size);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .opener {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-muted);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .opener:hover {
    color: var(--fl-text);
    background: var(--fl-panel);
  }
  .opener:focus-visible,
  input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .state {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 52px;
    padding-inline-start: calc(var(--fl-space-3) + var(--drive-depth, 0) * var(--fl-space-8));
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .state > :global(.kit-notice) {
    flex: 1;
  }
  .whole {
    margin: 0;
    padding: 0 0 var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  @container kit (max-width: 620px) {
    .folder,
    .state {
      padding-inline-start: calc(var(--fl-space-1) + var(--drive-depth, 0) * var(--fl-space-5));
    }
    .folder-icon {
      display: none;
    }
    label {
      grid-template-columns: 20px minmax(0, 1fr);
    }
    /* Under the name, level with it. */
    .choice {
      grid-template-columns: minmax(0, 1fr);
    }
    .tag {
      justify-self: start;
      margin-inline-start: calc(var(--fl-space-5) + var(--fl-space-3));
      margin-bottom: var(--fl-space-2);
    }
  }
</style>
