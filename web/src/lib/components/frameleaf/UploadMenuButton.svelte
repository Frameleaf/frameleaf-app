<script lang="ts">
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { buildAlbumTargets, flattenAlbumTargets } from '$lib/frameleaf/album-targets';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { uploadManager } from '$lib/managers/upload-manager.svelte';
  import { fileUploadHandler, openFilePicker } from '$lib/utils/file-uploader';
  import { handleError } from '$lib/utils/handle-error';
  import { Icon } from '@frameleaf/ui';
  import { mdiFolderOutline, mdiImageMultipleOutline, mdiTrayArrowUp } from '@mdi/js';
  import { LibraryScope, LibraryViewScope } from '@frameleaf/sdk';
  import { onDestroy, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Top bar upload control (FL-45), ported from the prototype's `UploadButton` in
   * `UploadPanel.jsx`. Offers file and whole-folder selection plus an explicit album
   * target, all handed to the real upload manager (`fileUploadHandler`) — nothing here
   * simulates a transfer. `defaultAlbumId` seeds the target with the album the caller is
   * already viewing, matching the drag-and-drop overlay's existing route-based default;
   * the person can still pick a different album or none from the menu.
   */
  let {
    defaultAlbumId,
    isLockedAssets = false,
    libraryScope,
    note,
  }: {
    defaultAlbumId?: string;
    isLockedAssets?: boolean;
    libraryScope?: LibraryScope;
    /** Where the files go, when that is not the page's own album. */
    note?: string;
  } = $props();

  // Follows the page's album; a pick in the menu overrides it until the page's album changes.
  let target = $derived(defaultAlbumId ?? '');
  let open = $state(false);

  let generation = 0;
  let accessRevision = $state(0);
  onDestroy(
    onLibraryAccessChange(() => {
      generation++;
      target = '';
      if (authManager.authenticated) {
        accessRevision++;
      }
    }, authManager.user.id),
  );
  onDestroy(() => generation++);
  const albumScope = $derived(libraryScope === LibraryScope.Design ? LibraryViewScope.Design : undefined);
  // Built when the menu opens, not with every page: most pages never open it. The list the sidebar
  // keeps shows at once and is read again on each open; a lock or another account empties it.
  const targets = $derived(
    open
      ? flattenAlbumTargets(
          buildAlbumTargets(
            railSession.albums[albumScope ?? '']?.records ?? [],
            authManager.user.id,
            $t('unnamed_album'),
          ),
        ).sort((a, b) => a.name.localeCompare(b.name))
      : [],
  );
  $effect(() => {
    const scope = albumScope;
    void accessRevision;
    if (!open) {
      return;
    }
    untrack(() => {
      const version = ++generation;
      const current = authManager.captureSession();
      railSession.refreshAlbums(scope).catch((error) => {
        if (current() && generation === version) {
          handleError(error, $t('errors.frameleaf_unable_to_load_albums'));
        }
      });
    });
  });

  const targetLabel = $derived(targets.find((entry) => entry.id === target)?.name);

  const pick = async (directory: boolean) => {
    const current = authManager.captureSession();
    const destination = { albumId: target || undefined, isLockedAssets, libraryScope };
    const extensions = uploadManager.getExtensions();
    const files = await openFilePicker({
      multiple: true,
      extensions: directory ? undefined : extensions,
      directory,
    });
    if (!current() || files.length === 0) {
      return;
    }
    await fileUploadHandler({ files, ...destination });
  };
</script>

<div class="upload-menu">
  <Menu label={$t('upload')} bind:open>
    {#snippet trigger()}
      <Icon icon={mdiTrayArrowUp} size="20" aria-hidden="true" />
      <!-- The prototype labels the button on wide screens; the trigger's name is `label` either way. -->
      <span class="upload-label" aria-hidden="true">{$t('upload')}</span>
    {/snippet}

    {#if note && !target}<p class="note">{note}</p>{/if}
    <MenuItem onSelect={() => pick(false)}>
      <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden="true" />
      <span class="item-text">
        <strong>{$t('frameleaf_transfer_upload_files')}</strong>
        <small>{$t('frameleaf_transfer_upload_files_hint')}</small>
      </span>
    </MenuItem>
    <MenuItem onSelect={() => pick(true)}>
      <Icon icon={mdiFolderOutline} size="18" aria-hidden="true" />
      <span class="item-text">
        <strong>{$t('frameleaf_transfer_upload_folder')}</strong>
        <small>{$t('frameleaf_transfer_upload_folder_hint')}</small>
      </span>
    </MenuItem>

    {#if targets.length > 0}
      <div class="target">
        <label for="upload-target-select">{$t('frameleaf_transfer_add_to')}</label>
        <select id="upload-target-select" bind:value={target}>
          <option value="">{$t('frameleaf_transfer_library_only')}</option>
          {#each targets as entry (entry.id)}
            <option value={entry.id}>{entry.name}</option>
          {/each}
        </select>
        {#if targetLabel}
          <span class="hint">{$t('frameleaf_transfer_new_target_hint', { values: { album: targetLabel } })}</span>
        {/if}
      </div>
    {/if}
  </Menu>
</div>

<style>
  .upload-menu :global(.menu-root > button) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    position: relative;
    isolation: isolate;
    min-width: var(--fl-control-target);
    min-height: var(--fl-control-target);
    padding: 0 var(--fl-space-2);
    color: var(--fl-text);
    background: transparent;
    border: 0;
  }
  /* The prototype's Upload is a bordered `.button` (UploadPanel.jsx, styles.css `.topbar > .button`):
     the drawn box is its 34px, the button is the 44px target (--fl-control-target). */
  .upload-menu :global(.menu-root > button)::before {
    content: '';
    position: absolute;
    z-index: -1;
    inset: calc(50% - 17px) 0;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    transition: background var(--fl-motion-fast) var(--fl-ease);
  }
  .upload-menu :global(.menu-root > button:hover)::before {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  /* FL-1391 S2: on the light theme the grey fill read as pressed beside the outlined buttons. In 2.0 it is filled. */
  :global(:root:not(.dark, [data-look])) .upload-menu :global(.menu-root > button:not(:hover))::before {
    background: transparent;
  }
  .upload-menu :global(.menu-root > button) {
    gap: 0.375rem;
  }
  /* As wide as its longest line (within the menu's own cap), so a hint is not broken in two. */
  .upload-menu :global([role='menu']) {
    width: max-content;
  }
  .upload-label {
    display: none;
    font-size: 0.875rem;
  }
  /* The prototype hides the label at 1000px and below. */
  @media (min-width: 62.5625rem) {
    .upload-label {
      display: inline;
    }
    /* With its label the button is a pill of text: the label keeps the room any button's does. */
    .upload-menu :global(.menu-root > button) {
      padding-inline: var(--fl-space-3);
    }
  }
  /* Phones: 44px like the rest of the top bar's row (TopBar.svelte), not the 48px touch floor. */
  @media (max-width: 47.99rem) {
    .upload-menu :global(.menu-root > button) {
      min-height: 44px;
    }
  }
  .item-text {
    display: flex;
    flex-direction: column;
    gap: 0.05rem;
    text-align: start;
  }
  .item-text small {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .target {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3) 0.625rem var(--fl-space-2);
    margin-top: var(--fl-space-2);
    border-top: 1px solid var(--fl-border);
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .note {
    max-width: 18rem;
    margin: 0;
    padding: var(--fl-space-2) 0.625rem;
    font-size: 0.75rem;
    color: var(--fl-muted);
  }
  .target select {
    padding: 0.35rem 0.5rem;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font-size: 0.8125rem;
  }
  .target .hint {
    font-size: 0.6875rem;
  }
</style>
