<script lang="ts">
  /**
   * Choose the folders a connection reads (FL-1016; the approved prototype's `Folders`, states 05a
   * and 05b). The drive is asked for one folder's contents at a time, when it is opened
   * (`GET /import-connections/{id}/folders`), so a large drive never loads whole. Ticking a folder
   * brings everything inside it, so the folders inside show as ticked and cannot be unticked on
   * their own. A drive with no folders at all is checked whole. A folder chosen before that the drive has
   * not shown yet (renamed, removed, or deeper down) is listed first by its path, so it can be unticked.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { driveIdentity, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    getImportConnectionFolders,
    type ImportConnectionFolderDto,
    type ImportConnectionResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronDown, mdiChevronRight, mdiFolderOutline } from '@mdi/js';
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
  type Listing = 'loading' | { folders: ImportConnectionFolderDto[] } | { error: string };

  const listings = new SvelteMap<string, Listing>();
  const open = new SvelteSet<string>();
  const saved = untrack(() => connection.roots);
  const picked = new SvelteSet<string>(saved);

  const name = $derived(source.name);
  const account = $derived(driveIdentity(connection).account);
  const top = $derived(listings.get(TOP));
  const topFolders = $derived(top && top !== 'loading' && 'folders' in top ? top.folders : undefined);
  /**
   * Nothing to tick: the address is itself the folder of photos, so all of it is checked. Folders chosen
   * before stay the choice until they are unticked, even when the drive lists none of them now.
   */
  const whole = $derived(topFolders?.length === 0 && picked.size === 0);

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
      listings.set(path, { folders: answer?.folders ?? [] });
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
  description={$t('frameleaf_drive_folders_description', { values: { account } })}
>
  {#if whole}
    <p class="whole">{$t('frameleaf_drive_folders_whole')}</p>
  {/if}
  {#if !whole || unseen.length > 0}
    <ul class="folders" aria-label={$t('frameleaf_drive_folders_label', { values: { name } })}>
      {#each unseen as path (path)}
        {@const covered = [...picked].some((other) => inside(path, other))}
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
      {@render branch(TOP, 0, false)}
    </ul>
  {/if}

  <Row label={$t('frameleaf_drive_albums_label')} help={albumHelp}>
    <Switch label={$t('frameleaf_drive_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
  </Row>

  <DriveFoot>
    {#snippet back()}
      <Button onclick={onBack}>{$t('back')}</Button>
    {/snippet}
    <span class="note" role="status">
      {#if whole}
        {$t('frameleaf_drive_folders_whole_note')}
      {:else if picked.size > 0}
        {$t('frameleaf_drive_folders_count', { values: { count: picked.size } })}
      {:else}
        {$t('frameleaf_drive_folders_none')}
      {/if}
    </span>
    <Button
      variant="primary"
      disabled={busy || !topFolders || (!whole && picked.size === 0)}
      onclick={() => onNext(whole ? [] : [...picked])}>{$t('frameleaf_drive_folders_check')}</Button
    >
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
  }
</style>
