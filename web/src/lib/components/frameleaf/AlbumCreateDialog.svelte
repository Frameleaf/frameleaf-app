<script lang="ts">
  import AlbumColorChoice from '$lib/components/frameleaf/AlbumColorChoice.svelte';
  import AlbumDestinationPicker from '$lib/components/frameleaf/AlbumDestinationPicker.svelte';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import IconChooser from '$lib/components/frameleaf/IconChooser.svelte';
  import RuleBuilder from '$lib/components/frameleaf/RuleBuilder.svelte';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import { defaultIconFor, type AlbumDetailsDraft } from '$lib/frameleaf/album-directory';
  import { albumColor, type AlbumColor, type AnyAlbum } from '$lib/frameleaf/album-tree';
  import { emptyRule, ruleProblem, toCreate, type RuleDraft } from '$lib/frameleaf/classification-rules';
  import { loadRuleSources, type RuleSources } from '$lib/frameleaf/classification-sources';
  import {
    AlbumKind,
    type AlbumResponseDto,
    type ClassificationRuleCreateDto,
    type CreateAlbumDto,
  } from '@frameleaf/sdk';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Create or edit an album, a collection or a shared space: the design's `CollectionFormDialog`
   * (`CollectionHeader.jsx:330-455`), which serves both "New …" and "Edit …". The icon chooser
   * over the whole Material catalogue is embedded instead of a small fixed grid; an album may be
   * placed inside a collection the user can edit.
   *
   * Editing (`album` + `onSave`) prefills the saved details and saves them through the caller;
   * a smart album's rule is edited in `SmartAlbumRuleDialog`, so the switch is not offered here.
   *
   * An album can be a smart album (FL-60): the Smart album switch and rule builder from the
   * design's `CollectionFormDialog`. A smart album is created with its rule in one request and
   * fills itself only when the rule is applied; the live count above the Create button is a
   * read-only preview.
   */
  interface Props {
    kind: AlbumKind;
    /** Collections the user can add to, offered as the album's home. */
    collections: AnyAlbum[];
    defaultParentId?: string | null;
    open?: boolean;
    onCreate: (dto: CreateAlbumDto) => Promise<boolean>;
    /** Open with the Smart album switch on (the New menu's "Smart album"). */
    smart?: boolean;
    /** Create a smart album with its rule. Without it the switch is not offered. */
    onCreateSmart?: (dto: ClassificationRuleCreateDto) => Promise<boolean>;
    /** The album, collection or space being edited. With it the dialog is "Edit …" and calls `onSave`. */
    album?: AlbumResponseDto;
    /**
     * Save the edited details. `parentId` is sent only when the collection field was offered
     * (`canMove`), so a member who may not move the album never changes where it lives.
     */
    onSave?: (dto: AlbumDetailsDraft) => Promise<boolean>;
    /** Offer the collection field while editing; moving an album is the owner's (server rule). */
    canMove?: boolean;
    /**
     * Boards' "New collection" (prototype `NewCollectionDialog`, ProWorkspace.jsx): name, colour,
     * icon and "Inside" over every collection, with the note that collections are albums nested up
     * to 32 levels. No description and no smart album switch.
     */
    boards?: boolean;
  }

  let {
    kind,
    collections,
    defaultParentId = null,
    open = $bindable(false),
    onCreate,
    smart: smartDefault = false,
    onCreateSmart,
    album,
    onSave,
    canMove = false,
    boards = false,
  }: Props = $props();

  const editing = $derived(!!album && !!onSave);
  const formKind = $derived(album?.kind ?? kind);

  let smart = $state(false);
  let rule = $state<RuleDraft>(emptyRule());
  let sources = $state<RuleSources>({ people: [], tags: [] });
  let sourcesLoaded = false;
  const canBeSmart = $derived(!editing && !boards && kind === AlbumKind.Album && !!onCreateSmart);
  const smartOn = $derived(canBeSmart && smart);

  $effect(() => {
    if (!open || !smartOn || sourcesLoaded) {
      return;
    }
    sourcesLoaded = true;
    void loadRuleSources().then((loaded) => {
      sources = loaded;
      if (loaded.settings && rule.personIds.length + rule.tagIds.length === 0) {
        rule = { ...rule, action: loaded.settings.defaultAction };
      }
    });
  });

  const formId = $props.id();
  let albumName = $state('');
  let description = $state('');
  /**
   * FL-1297: this dialog is always on the Albums page, and the place list can hold thousands of albums,
   * so the list is only built while the dialog is up. It goes when the dialog has finished closing.
   */
  let pickerMounted = $state(false);
  $effect.pre(() => {
    if (open) {
      pickerMounted = true;
    }
  });

  /** Null keeps the default look for the kind; an icon is optional (prototype `NewCollectionDialog`). */
  let icon = $state<string | null>(null);
  let color = $state<AlbumColor | null>(null);
  let iconsOpen = $state(false);
  let parentId = $state<string | null>(defaultParentId);
  let busy = $state(false);
  let error = $state('');

  $effect(() => {
    if (!open) {
      return;
    }

    const current = untrack(() => (editing ? album : undefined));
    albumName = current?.albumName ?? '';
    description = current?.description ?? '';
    icon = current?.icon ?? null;
    color = albumColor(current?.color);
    iconsOpen = false;
    parentId = current ? (current.parentId ?? null) : kind !== AlbumKind.Space ? defaultParentId : null;
    error = '';
    smart = smartDefault;
    rule = emptyRule(untrack(() => sources.settings?.defaultAction));
  });

  const title = $derived(
    boards && !editing
      ? $t('frameleaf_boards_new_collection')
      : editing
        ? formKind === AlbumKind.Collection
          ? $t('frameleaf_albums_edit_collection')
          : formKind === AlbumKind.Space
            ? $t('frameleaf_albums_edit_space')
            : $t('frameleaf_albums_edit_album')
        : kind === AlbumKind.Collection
          ? $t('frameleaf_albums_create_collection')
          : kind === AlbumKind.Space
            ? $t('frameleaf_albums_create_space')
            : $t('frameleaf_albums_create_album_title'),
  );
  /** Collections the album may live in; never itself (CollectionHeader.jsx `parentOptions`). */
  const parents = $derived(collections.filter((collection) => collection.id !== album?.id));
  const showParent = $derived(formKind !== AlbumKind.Space && (boards || parents.length > 0) && (!editing || canMove));
  /** The server nests albums up to 32 levels (prototype `NewCollectionDialog`: Create stops there). */
  const MAX_DEPTH = 32;
  const collectionById = $derived(new Map(collections.map((candidate) => [candidate.id, candidate])));
  const depthOf = (id: string | null) => {
    let depth = 0;
    const seen = new Set<string>();
    for (let current = id; current && !seen.has(current); depth++) {
      seen.add(current);
      current = collectionById.get(current)?.parentId ?? null;
    }
    return depth;
  };
  const tooDeep = $derived(boards && !editing && depthOf(parentId) >= MAX_DEPTH);

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const name = albumName.trim();
    if (!name) {
      error = $t('frameleaf_albums_name_required');
      return;
    }
    if (smartOn) {
      const problem = ruleProblem(rule);
      if (problem) {
        error = $t(problem);
        return;
      }
    }
    busy = true;
    error = '';
    try {
      if (editing) {
        const saved = await onSave!({
          albumName: name,
          description: description.trim() || null,
          icon,
          ...(formKind !== AlbumKind.Space && { color }),
          ...(showParent && { parentId: parentId ?? null }),
        });
        if (saved) {
          open = false;
        }
        return;
      }
      const ok = smartOn
        ? await onCreateSmart!(
            toCreate(rule, {
              albumName: name,
              description: description.trim() || null,
              icon: icon ?? defaultIconFor(kind),
              parentId: parentId ?? null,
            }),
          )
        : await onCreate({
            albumName: name,
            description: description.trim() || null,
            ...(icon && { icon }),
            ...(color && { color }),
            kind,
            parentId: kind !== AlbumKind.Space && parentId ? parentId : undefined,
          });
      if (ok) {
        open = false;
      }
    } finally {
      busy = false;
    }
  };
</script>

<Dialog {title} closeLabel={$t('close')} wide={smartOn} bind:open onClosed={() => (pickerMounted = false)}>
  <form id={formId} class="create" class:smart={smartOn} onsubmit={submit}>
    {#if kind === AlbumKind.Space && !editing}
      <p class="hint">{$t('frameleaf_albums_space_description')}</p>
    {/if}
    <label class="field">
      <span>{$t('name')}</span>
      <!-- The prototype's dialog opens on the name, not on Close. -->
      <input
        type="text"
        data-initial-focus
        bind:value={albumName}
        required
        maxlength="120"
        autocomplete="off"
        placeholder={boards ? $t('frameleaf_boards_new_collection_placeholder') : undefined}
      />
    </label>
    {#if !boards}
      <label class="field">
        <span>{$t('description')}</span>
        <textarea bind:value={description} rows="2" maxlength="2000"></textarea>
      </label>
    {/if}
    {#if formKind !== AlbumKind.Space}
      <AlbumColorChoice value={color} onChange={(next) => (color = next)} name="album-create-color" compact={boards} />
    {/if}
    <div class="field">
      <!-- FL-1870 (EXP-24, SHR-08): an "Icon" row; what it will look like is plain text, not a second button. -->
      <span class="field-label" aria-hidden="true">{$t('icon')}</span>
      <div class="icon-row">
        <span class="preview" data-testid="album-create-preview">
          <AlbumMark {icon} color={formKind === AlbumKind.Space ? null : color} kind={formKind} size="18" />
          <span>{albumName.trim() || title}</span>
        </span>
        <button
          type="button"
          class="icons-toggle"
          aria-expanded={iconsOpen}
          aria-controls="album-create-icons"
          onclick={() => (iconsOpen = !iconsOpen)}
        >
          {iconsOpen ? $t('frameleaf_boards_hide_icons') : $t('frameleaf_boards_choose_icon')}
        </button>
      </div>
      {#if iconsOpen}
        <div id="album-create-icons">
          <IconChooser
            value={icon ?? defaultIconFor(formKind)}
            onChange={(name) => (icon = name)}
            inline
            label={$t('frameleaf_icons_choose')}
          />
        </div>
      {/if}
    </div>
    {#if showParent && pickerMounted}
      <div class="field">
        <span class="field-label" aria-hidden="true"
          >{boards ? $t('frameleaf_boards_inside') : $t('frameleaf_albums_in_collection')}</span
        >
        <AlbumDestinationPicker
          albums={parents}
          value={parentId}
          onChange={(id) => (parentId = id)}
          allowTop
          topLabel={$t('frameleaf_albums_no_collection')}
          boards={boards || undefined}
          name="album-create-parent"
          label={boards ? $t('frameleaf_boards_inside') : $t('frameleaf_albums_in_collection')}
        />
      </div>
    {/if}
    {#if boards && !editing}
      <p class="hint">{$t('frameleaf_boards_new_collection_note')}</p>
    {/if}
    {#if canBeSmart}
      <label class="switch">
        <input type="checkbox" role="switch" bind:checked={smart} aria-describedby="album-create-smart-help" />
        <span>{$t('frameleaf_albums_smart_mark')}</span>
        <small id="album-create-smart-help">{$t('frameleaf_rules_smart_help')}</small>
      </label>
      {#if smartOn}
        <RuleBuilder
          {rule}
          people={sources.people}
          tags={sources.tags}
          settings={sources.settings}
          onChange={(next) => (rule = next)}
        />
      {/if}
    {/if}
    {#if error}
      <Status message={error} />
    {/if}
  </form>
  <!-- FL-1870: pinned under the scrolling form, so Create stays in view above a long place list. -->
  {#snippet actions()}
    <button type="button" class="action" onclick={() => (open = false)} disabled={busy}>{$t('cancel')}</button>
    <button type="submit" form={formId} class="action primary" disabled={busy || tooDeep}
      >{editing ? $t('save') : $t('create')}</button
    >
  {/snippet}
</Dialog>

<style>
  .create {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    margin-block-start: 1rem;
    width: min(32rem, 100%);
  }
  .create.smart {
    width: min(44rem, 100%);
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
  }
  .field > span,
  .field-label {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--fl-muted);
  }
  .field input,
  .field textarea {
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  .switch {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--fl-space-1) var(--fl-space-3);
    align-items: center;
    cursor: pointer;
  }
  .switch small {
    grid-column: 2;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .switch input {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .icon-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
  }
  .preview {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    color: var(--fl-text);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }
  .icons-toggle {
    min-height: 36px;
    padding: 0 0.875rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  .icons-toggle:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .action {
    padding: 0 1rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .action.primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .action:disabled {
    opacity: 0.6;
  }
</style>
