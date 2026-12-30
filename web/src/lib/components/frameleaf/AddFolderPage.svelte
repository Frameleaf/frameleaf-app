<script lang="ts">
  /**
   * Libraries › Add a folder of photos as a page (FL-539, after the prototype's `FolderForm` in
   * `settings-v2/library/folders.jsx`), in place of the dialog: four numbered steps.
   *
   * 1. Choose the folder: browse what this server can see (`browseLibraryFolders`, names only), and
   *    once one is chosen, "About N photos and videos, X GB" (`estimateLibraryFolder`, with the
   *    folder's skips). Typing a path is under Advanced.
   * 2. Whose library, and the name.
   * 3. What to skip: the two recommended choices (the server's own defaults), patterns under Advanced.
   * 4. Albums (FL-838): "Make an album for each folder", off by default, with the albums it would make.
   * 5. The first check: starts by itself when the folder is added (`scanLibrary`), unless switched off;
   *    after that the folder is checked in the overnight schedule. Under "Advanced: previews" (FL-980),
   *    "Make previews when first viewed".
   *
   * Create checks every folder again on the server, so the page's checks are a convenience.
   */
  import '$lib/frameleaf/libraries.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import { settingsPageOf } from '$lib/frameleaf/settings-areas';
  import FolderChooser from '$lib/components/frameleaf/FolderChooser.svelte';
  import FolderAlbumsSection from '$lib/components/frameleaf/FolderAlbumsSection.svelte';
  import LibraryPreviewsAdvanced from '$lib/components/frameleaf/LibraryPreviewsAdvanced.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextArea from '$lib/components/frameleaf/settings/kit/TextArea.svelte';
  import { formatBytes } from '$lib/frameleaf/format-bytes';
  import {
    DEFAULT_EXCLUSION_PATTERNS,
    LIBRARY_NAME_MAX_LENGTH,
    isImportPathFormatValid,
  } from '$lib/frameleaf/libraries';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { libraryFolderReader, pathTrail } from '$lib/frameleaf/folder-readers';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    createLibrary,
    getManagerAccess,
    estimateLibraryFolder,
    LibraryThumbnailMode,
    scanLibrary,
    type FolderAlbumOptionsDto,
    type LibraryFolderEstimateResponseDto,
    type LibraryResponseDto,
    type UserAdminResponseDto,
  } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  type Props = {
    owners: UserAdminResponseDto[];
    onAdded: (library: LibraryResponseDto, scanning: boolean) => void;
    onCancel: () => void;
    onOpenChecks: () => void;
  };
  let { owners, onAdded, onCancel, onOpenChecks }: Props = $props();

  /** Hidden and system files: macOS's own files (as on the edit form). */
  const HIDDEN_PATTERNS = ['**/.DS_Store', '**/._*'];

  let folder = $state('');
  let typed = $state('');
  // FL-2122: your own library first, not whoever heads the list.
  const me = authManager.authenticated ? authManager.user.id : undefined;
  const initialOwner = (owners.find(({ id }) => id === me) ?? owners[0])?.id ?? '';
  let owner = $state(initialOwner);
  let name = $state('');
  let nasPatterns = $state<string[]>(
    DEFAULT_EXCLUSION_PATTERNS.filter((pattern) => !HIDDEN_PATTERNS.includes(pattern)),
  );
  let skipHidden = $state(true);
  let skipNas = $state(true);
  let extra = $state('');
  let first = $state(true);
  let folderAlbums = $state(false);
  let folderAlbumOptions = $state<FolderAlbumOptionsDto | undefined>();
  let readOnly = $state(true);
  /** FL-980: previews made when someone first scrolls to a photo, for a very large folder. */
  let onDemand = $state(false);
  /** FL-2034: remove unviewed previews after 90 days when on-demand previews are enabled. */
  let evictUnusedPreviews = $state(false);
  let saving = $state(false);
  let error = $state('');

  const unsaved = $derived(
    folder !== '' ||
      typed.trim() !== '' ||
      owner !== initialOwner ||
      name.trim() !== '' ||
      !skipHidden ||
      !skipNas ||
      extra.trim() !== '' ||
      !first ||
      folderAlbums ||
      !readOnly ||
      onDemand,
  );
  guardUnsavedChanges(() => unsaved, {
    samePage: (from, to) =>
      settingsPageOf(from) === settingsPageOf(to) && from.searchParams.get('add') === to.searchParams.get('add'),
    onDiscard: () => {
      folder = '';
      typed = '';
      owner = initialOwner;
      name = '';
      skipHidden = true;
      skipNas = true;
      extra = '';
      first = true;
      folderAlbums = false;
      folderAlbumOptions = undefined;
      readOnly = true;
      onDemand = false;
    },
  });

  const patterns = $derived([
    ...(skipHidden ? HIDDEN_PATTERNS : []),
    ...(skipNas ? nasPatterns : []),
    ...extra
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  ]);
  const ownerName = $derived(owners.find((user) => user.id === owner)?.name ?? '');

  // ---- 1. Choose the folder ----
  let browseOpen = $state(false);
  /** Bumped when the window comes back, so a folder connected in Manager meanwhile shows (FL-1495). */
  let browseRefresh = $state(0);
  const choose = (path: string, defaultExclusionPatterns?: string[]) => {
    if (defaultExclusionPatterns) {
      nasPatterns = defaultExclusionPatterns.filter((pattern) => !HIDDEN_PATTERNS.includes(pattern));
    }
    folder = path;
    if (!name.trim()) {
      name = path.split('/').findLast(Boolean) ?? '';
    }
    browseOpen = false;
  };

  /** "About N photos and videos, X GB", read again when the folder or what it skips changes. */
  let estimate = $state<LibraryFolderEstimateResponseDto | null>(null);
  let estimating = $state(false);
  // Connecting a folder happens in Manager, in another tab; coming back looks again.
  let looks = $state(0);
  // Outlives a failed look: Frameleaf restarts while Manager connects a folder, so a look can fail meanwhile.
  let unconnected = $state<string | null>(null);
  $effect(() => {
    const path = folder;
    const skips = patterns;
    void looks;
    estimate = null;
    if (!path) {
      return;
    }
    let active = true;
    estimating = true;
    void estimateLibraryFolder({ path, exclusionPatterns: skips })
      .then((answer) => {
        if (active) {
          estimate = answer;
          unconnected = answer.found ? null : path;
        }
      })
      .catch(() => {
        if (active) {
          estimate = null;
        }
      })
      .finally(() => {
        if (active) {
          estimating = false;
        }
      });
    return () => {
      active = false;
    };
  });
  let managerUrl = $state<string | null>(null);
  void getManagerAccess()
    ?.then((value) => (managerUrl = value.url))
    .catch(() => {});
  const count = (value: number) => formatCount(value, $locale);
  const folderHelp = $derived.by(() => {
    if (!folder) {
      return $t('frameleaf_addfolder_choose_help');
    }
    if (estimating || !estimate) {
      return $t('frameleaf_addfolder_counting');
    }
    if (!estimate.found) {
      return $t('frameleaf_addfolder_not_connected');
    }
    if (!estimate.readable) {
      return $t('frameleaf_addfolder_unreadable');
    }
    return $t(estimate.complete ? 'frameleaf_addfolder_found' : 'frameleaf_addfolder_found_more', {
      values: { count: count(estimate.count), size: formatBytes(estimate.bytes) },
    });
  });
  const ready = $derived(
    !!folder &&
      isImportPathFormatValid(folder) &&
      !!owner &&
      name.trim().length > 0 &&
      unconnected !== folder &&
      !(estimate && (!estimate.readable || estimate.count === 0)),
  );

  const add = async () => {
    error = '';
    saving = true;
    try {
      const library = await createLibrary({
        createLibraryDto: {
          ownerId: owner,
          readOnly,
          name: name.trim(),
          importPaths: [folder],
          exclusionPatterns: patterns,
          folderAlbums,
          folderAlbumOptions: folderAlbums ? folderAlbumOptions : undefined,
          thumbnailMode: onDemand ? LibraryThumbnailMode.OnDemand : undefined,
          evictUnusedPreviews: onDemand && evictUnusedPreviews ? true : undefined,
        },
      });
      let scanning = false;
      if (first) {
        try {
          await scanLibrary({ id: library.id });
          scanning = true;
        } catch {
          // the folder is added; its first check waits for the next night or Check now
        }
      }
      onAdded(library, scanning);
    } catch (error_) {
      error = getServerErrorMessage(error_) ?? $t('frameleaf_libraries_error_save');
    } finally {
      saving = false;
    }
  };
</script>

<svelte:window
  onfocus={() => {
    if (folder && unconnected === folder) {
      looks++;
    }
    // FL-1495: a folder connected in Manager shows on coming back; a look that failed while Frameleaf restarted is tried again.
    browseRefresh++;
  }}
/>

<KitPage>
  {#if error}
    <Notice tone="warn" title={$t('frameleaf_libraries_error_save')}>{error}</Notice>
  {/if}

  <Section title={$t('frameleaf_addfolder_step1')}>
    <Row label={$t('frameleaf_addfolder_folder')} help={folderHelp}>
      <span class="inline">
        {#if folder}<code class="path">{folder}</code>{/if}
        <Button variant={folder ? 'default' : 'primary'} onclick={() => (browseOpen = true)}>
          {folder ? $t('frameleaf_addfolder_change') : $t('frameleaf_libraries_choose_folder')}
        </Button>
      </span>
    </Row>
    {#if browseOpen}
      <!-- FL-1495: with Manager, Frameleaf sees a folder only once it is connected there, so /mnt holds nothing
           at all until then. A connected folder with no folders inside, empty or not, keeps the plain line. -->
      <FolderChooser
        rootName={$t('frameleaf_cc_group_this_server')}
        start={pathTrail(folder || undefined)}
        read={libraryFolderReader($t)}
        refresh={browseRefresh}
        note={managerUrl ? $t('frameleaf_libraries_browse_connected_only') : undefined}
        onClose={() => (browseOpen = false)}
        onChoose={(_, listing) => choose(listing.extra!.path, listing.extra!.defaultExclusionPatterns)}
      >
        {#snippet empty(listing)}
          {#if managerUrl && listing.extra?.nothingConnected}
            <Notice title={$t('frameleaf_libraries_browse_none_title')}
              >{$t('frameleaf_libraries_browse_none_body')}
              {#snippet action()}
                <a
                  class="fl-control button primary"
                  href={`${managerUrl}/#services`}
                  target="_blank"
                  rel="noopener noreferrer">{$t('frameleaf_move_open_manager')}</a
                >
              {/snippet}
            </Notice>
          {:else}
            <p class="chooser-none">{$t('frameleaf_takeout_folder_none')}</p>
          {/if}
        {/snippet}
      </FolderChooser>
    {/if}
    {#if folder && estimate && estimate.readable && estimate.count === 0}
      <Notice tone="warn" title={$t('frameleaf_addfolder_empty_title')}>{$t('frameleaf_addfolder_empty_body')}</Notice>
    {:else if folder && unconnected === folder}
      <Notice tone="warn" title={$t('frameleaf_addfolder_not_connected_title')}
        >{$t('frameleaf_addfolder_not_connected_body')}
        {#snippet action()}
          {#if managerUrl}
            <a
              class="fl-control button primary"
              href={`${managerUrl}/#services`}
              target="_blank"
              rel="noopener noreferrer">{$t('frameleaf_move_open_manager')}</a
            >
          {/if}
        {/snippet}
      </Notice>
    {:else if folder && estimate && !estimate.readable}
      <Notice tone="warn" title={$t('frameleaf_addfolder_blocked_title')}
        >{$t('frameleaf_addfolder_blocked_body')}</Notice
      >
    {/if}
    <Advanced summary={$t('frameleaf_addfolder_type_path')}>
      <Row label={$t('frameleaf_addfolder_path')} help={$t('frameleaf_addfolder_path_help')}>
        <Field
          wide
          label={$t('frameleaf_addfolder_path')}
          value={typed}
          placeholder="/mnt/photos/family"
          onChange={(value) => (typed = value)}
        />
        <Button disabled={!isImportPathFormatValid(typed.trim())} onclick={() => choose(typed.trim())}>
          {$t('frameleaf_addfolder_use_path')}
        </Button>
      </Row>
    </Advanced>
  </Section>

  <Section title={$t('frameleaf_addfolder_step2')}>
    <Row
      label={$t('frameleaf_addfolder_whose')}
      help={ownerName ? $t('frameleaf_addfolder_whose_help', { values: { name: ownerName } }) : undefined}
    >
      <select class="select" aria-label={$t('frameleaf_addfolder_whose')} bind:value={owner}>
        {#each owners as user (user.id)}
          <option value={user.id}>{$t('frameleaf_addfolder_library_of', { values: { name: user.name } })}</option>
        {/each}
      </select>
    </Row>
    <Row label={$t('frameleaf_libraries_field_name')} help={$t('frameleaf_addfolder_name_help')}>
      <Field
        label={$t('frameleaf_libraries_field_name')}
        value={name}
        placeholder={$t('frameleaf_addfolder_name_placeholder')}
        onChange={(value) => (name = value.slice(0, LIBRARY_NAME_MAX_LENGTH))}
      />
    </Row>
  </Section>

  <Section title={$t('frameleaf_addfolder_step3')} description={$t('frameleaf_addfolder_skip_description')}>
    <Row label={$t('frameleaf_libraries_skip_hidden')} help={$t('frameleaf_addfolder_skip_hidden_help')}>
      <Switch
        label={$t('frameleaf_libraries_skip_hidden')}
        checked={skipHidden}
        onChange={(value) => (skipHidden = value)}
      />
    </Row>
    <Row label={$t('frameleaf_libraries_skip_nas')} help={$t('frameleaf_addfolder_skip_nas_help')}>
      <Switch label={$t('frameleaf_libraries_skip_nas')} checked={skipNas} onChange={(value) => (skipNas = value)} />
    </Row>
    <Advanced summary={$t('frameleaf_libraries_skip_advanced')}>
      <p class="hint">{$t('frameleaf_addfolder_patterns_hint')}</p>
      <TextArea
        label={$t('frameleaf_addfolder_patterns')}
        value={extra}
        rows={2}
        placeholder="**/cache/**"
        onChange={(value) => (extra = value)}
      />
      <Row label={$t('frameleaf_libraries_readonly_label')} help={$t('frameleaf_libraries_readonly_hint')}>
        <Switch
          label={$t('frameleaf_libraries_readonly_label')}
          checked={readOnly}
          onChange={(value) => (readOnly = value)}
        />
      </Row>
    </Advanced>
  </Section>

  <FolderAlbumsSection
    title={$t('frameleaf_addfolder_step4')}
    roots={ready ? [folder] : []}
    exclusionPatterns={patterns}
    libraryName={name.trim()}
    {ownerName}
    checked={folderAlbums}
    estimate={estimate && estimate.readable ? estimate : null}
    options={folderAlbumOptions}
    onChange={(on) => (folderAlbums = on)}
    onOptions={(options) => {
      folderAlbumOptions = options;
    }}
  />

  <Section title={$t('frameleaf_addfolder_step5')}>
    <Row
      label={$t('frameleaf_addfolder_first')}
      help={first ? $t('frameleaf_addfolder_first_on') : $t('frameleaf_addfolder_first_off')}
    >
      <Switch label={$t('frameleaf_addfolder_first')} checked={first} onChange={(value) => (first = value)} />
    </Row>
    <Row label={$t('frameleaf_addfolder_nightly')} help={$t('frameleaf_addfolder_nightly_help')}>
      <Button onclick={onOpenChecks}>{$t('frameleaf_addfolder_checks')}</Button>
    </Row>
    <LibraryPreviewsAdvanced
      checked={onDemand}
      {evictUnusedPreviews}
      onChange={(value) => {
        onDemand = value;
        if (!value) {
          evictUnusedPreviews = false;
        }
      }}
      onEvictUnusedPreviews={(value) => (evictUnusedPreviews = value)}
    />
    {#if ready && estimate}
      <div class="example" role="status">
        <p>
          {$t('frameleaf_addfolder_summary', {
            values: { count: count(estimate.count), name: ownerName },
          })}
        </p>
        <code class="path">{folder}</code>
        <p>{$t('frameleaf_addfolder_summary_note')}</p>
      </div>
    {/if}
    <div class="actions">
      <Button variant="primary" disabled={!ready || saving} onclick={add}>{$t('frameleaf_addfolder_add')}</Button>
      <Button disabled={saving} onclick={onCancel}>{$t('cancel')}</Button>
    </div>
  </Section>
</KitPage>

<style>
  .chooser-none {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .inline {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .path {
    padding: var(--fl-space-half) var(--fl-space-2);
    font-size: var(--fl-font-small);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-control);
    word-break: break-all;
  }
  .select {
    min-height: 2.25rem;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .hint {
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .example {
    display: grid;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-3);
    padding: var(--fl-space-3);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
  }
  .example p {
    margin: 0;
    font-size: var(--fl-font-callout);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-4);
    /* FL-1870: the card has no bottom padding of its own, so the buttons bring the usual air. */
    padding-bottom: var(--fl-space-5);
  }
</style>
