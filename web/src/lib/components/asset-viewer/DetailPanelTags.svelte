<script lang="ts">
  /**
   * Information panel Tags section (FL-36, audit V-15, V-25).
   * Displays assigned tags as removable chips and provides an autocomplete combobox
   * that suggests existing account tags or creates a new tag on demand.
   */
  import OnEvents from '$lib/components/OnEvents.svelte';
  import ViewerInlineEditError from '$lib/components/frameleaf/ViewerInlineEditError.svelte';
  import { tagSuggestions, type TagSuggestion } from '$lib/frameleaf/info-panel';
  import { classifyInlineEditError, inlineEditRecovery, type InlineEditFailure } from '$lib/frameleaf/inline-edit';
  import { invalidateTags, loadAllTags } from '$lib/frameleaf/tag-store';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { handlePromiseError } from '$lib/utils';
  import { removeTag, tagAssets } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { getAssetInfo, upsertTags, type AssetResponseDto, type TagResponseDto } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiClose, mdiPlus, mdiTagOutline, mdiTagPlusOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type TagMutation = { kind: 'add'; option: TagSuggestion } | { kind: 'remove'; tagId: string };

  type DetailPanelTagsProps = {
    asset: AssetResponseDto;
    isOwner: boolean;
    /** Propagates the refreshed asset back to the viewer. */
    onAssetRefresh?: (asset: AssetResponseDto) => void;
  };

  let { asset = $bindable(), isOwner, onAssetRefresh }: DetailPanelTagsProps = $props();

  const listboxId = $props.id();

  const assignedTags = $derived(asset.tags ?? []);
  const editable = $derived(isOwner && !asset.isTrashed && !authManager.isSharedLink);

  let editError = $state<InlineEditFailure | null>(null);
  let saving = $state(false);
  let retryMutation = $state<TagMutation | null>(null);

  let catalogTags = $state<TagResponseDto[] | null>(null);
  let searchText = $state('');
  let menuOpen = $state(false);
  let activeOptionIndex = $state(0);
  let inputEl: HTMLInputElement | undefined = $state();

  let mounted = true;
  let viewEpoch = 0;
  let trackedAssetId: string | undefined;

  $effect(() => () => {
    mounted = false;
  });

  $effect.pre(() => {
    const currentId = asset.id;
    if (currentId === trackedAssetId) {
      return;
    }
    trackedAssetId = currentId;
    viewEpoch += 1;
    editError = null;
    retryMutation = null;
    saving = false;
    searchText = '';
    menuOpen = false;
    activeOptionIndex = 0;
  });

  function guardActiveView() {
    const epoch = viewEpoch;
    const isSameSession = authManager.captureSession();
    return () => mounted && epoch === viewEpoch && isSameSession();
  }

  const suggestionList = $derived(
    tagSuggestions(
      catalogTags ?? [],
      assignedTags.map((entry) => entry.id),
      searchText,
    ),
  );
  const recoveryAction = $derived(editError ? inlineEditRecovery(editError) : null);
  const retryHandler = $derived.by(() => {
    const mutation = retryMutation;
    if (recoveryAction !== 'retry' || !mutation) {
      return undefined;
    }
    return () => handlePromiseError(applyTagMutation(mutation));
  });

  async function ensureCatalogLoaded() {
    if (catalogTags) {
      return;
    }
    const isStillCurrent = guardActiveView();
    try {
      const loaded = await loadAllTags();
      if (isStillCurrent()) {
        catalogTags = loaded;
      }
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('errors.frameleaf_tags_unable_to_load'));
      }
    }
  }

  // V-15: focus the combobox when the viewer receives the T shortcut.
  $effect(() => {
    if (assetViewerManager.focusRequest !== 'tags' || !inputEl) {
      return;
    }
    assetViewerManager.focusRequest = null;
    inputEl.focus();
  });

  async function fetchFreshAsset(isStillCurrent = guardActiveView()) {
    const refreshed = await getAssetInfo({ id: asset.id });
    if (!isStillCurrent()) {
      return;
    }
    asset = refreshed;
    onAssetRefresh?.(refreshed);
  }

  async function applyTagMutation(mutation: TagMutation) {
    const assetId = asset.id;
    const isStillCurrent = guardActiveView();
    saving = true;
    retryMutation = mutation;

    try {
      if (mutation.kind === 'add') {
        let tagId = mutation.option.id;
        if (mutation.option.create) {
          const [created] = await upsertTags({ tagUpsertDto: { tags: [mutation.option.id] } });
          invalidateTags();
          if (!isStillCurrent()) {
            return;
          }
          catalogTags = catalogTags ? [...catalogTags, created] : [created];
          tagId = created.id;
        }

        await tagAssets({ tagIds: [tagId], assetIds: [assetId], showNotification: false });
        if (!isStillCurrent()) {
          return;
        }
        toastManager.primary(
          mutation.option.create ? $t('frameleaf_info_tag_created') : $t('frameleaf_info_tag_added'),
        );
      } else {
        await removeTag({ tagIds: [mutation.tagId], assetIds: [assetId], showNotification: false });
        if (!isStillCurrent()) {
          return;
        }
        toastManager.primary($t('frameleaf_info_tag_removed'));
      }

      editError = null;
      retryMutation = null;
      eventManager.emit('AssetsTag', [assetId]);
      await fetchFreshAsset(isStillCurrent);
    } catch (error) {
      if (!isStillCurrent()) {
        return;
      }
      editError = classifyInlineEditError(error);
      handleError(
        error,
        mutation.kind === 'add' ? $t('frameleaf_info_error_add_tag') : $t('frameleaf_info_error_remove_tag'),
      );
    } finally {
      if (isStillCurrent()) {
        saving = false;
      }
    }
  }

  function pickSuggestion(option: TagSuggestion) {
    searchText = '';
    menuOpen = false;
    activeOptionIndex = 0;
    handlePromiseError(applyTagMutation({ kind: 'add', option }));
  }

  async function reloadAsset() {
    const isStillCurrent = guardActiveView();
    try {
      await fetchFreshAsset(isStillCurrent);
      if (!isStillCurrent()) {
        return;
      }
      editError = null;
      retryMutation = null;
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  }

  function handleComboboxKeydown(event: KeyboardEvent) {
    event.stopPropagation();

    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        menuOpen = true;
        activeOptionIndex = Math.min(suggestionList.length - 1, activeOptionIndex + 1);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        activeOptionIndex = Math.max(0, activeOptionIndex - 1);
        break;
      }
      case 'Enter': {
        event.preventDefault();
        const chosen = suggestionList.at(activeOptionIndex);
        if (chosen) {
          pickSuggestion(chosen);
        }
        break;
      }
      case 'Escape': {
        event.preventDefault();
        if (menuOpen || searchText) {
          menuOpen = false;
          searchText = '';
        } else {
          inputEl?.blur();
        }
        break;
      }
    }
  }

  async function handleAssetsTagEvent(assetIds: string[]) {
    if (!assetIds.includes(asset.id) || saving) {
      return;
    }
    const isStillCurrent = guardActiveView();
    try {
      await fetchFreshAsset(isStillCurrent);
    } catch (error) {
      if (isStillCurrent()) {
        handleError(error, $t('frameleaf_info_error_reload_failed'));
      }
    }
  }
</script>

<OnEvents onAssetsTag={handleAssetsTagEvent} />

{#if assignedTags.length > 0 || editable}
  <section class="fl-info-tags" data-testid="detail-panel-tags">
    <div class="fl-info-heading-row">
      <h3 class="fl-info-heading">{$t('tags')}</h3>
    </div>

    <div class="fl-chips">
      {#each assignedTags as entry (entry.id)}
        <span class="fl-tag">
          <Icon icon={mdiTagOutline} size="13" aria-hidden />
          <a href={Route.tags({ path: entry.value })}>{entry.value}</a>
          {#if editable}
            <button
              type="button"
              aria-label={$t('frameleaf_info_remove_tag', { values: { name: entry.value } })}
              disabled={saving}
              onclick={() => handlePromiseError(applyTagMutation({ kind: 'remove', tagId: entry.id }))}
            >
              <Icon icon={mdiClose} size="13" aria-hidden />
            </button>
          {/if}
        </span>
      {/each}

      {#if assignedTags.length === 0}
        <span class="fl-no-tags">{$t('frameleaf_info_no_tags')}</span>
      {/if}
    </div>

    {#if editable}
      <div class="fl-combobox fl-continuous-corners">
        <Icon icon={mdiTagPlusOutline} size="16" aria-hidden />
        <input
          bind:this={inputEl}
          bind:value={searchText}
          data-mv-focus="tags"
          role="combobox"
          aria-label={$t('frameleaf_info_add_tag')}
          aria-expanded={menuOpen && suggestionList.length > 0}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={menuOpen && suggestionList.at(activeOptionIndex)
            ? `${listboxId}-${activeOptionIndex}`
            : undefined}
          placeholder={$t('frameleaf_info_add_tag')}
          disabled={saving}
          onfocus={() => {
            menuOpen = true;
            handlePromiseError(ensureCatalogLoaded());
          }}
          onblur={() => setTimeout(() => (menuOpen = false), 120)}
          oninput={() => {
            menuOpen = true;
            activeOptionIndex = 0;
          }}
          onkeydown={handleComboboxKeydown}
        />

        {#if menuOpen && suggestionList.length > 0}
          <ul
            class="fl-listbox fl-continuous-corners"
            role="listbox"
            id={listboxId}
            aria-label={$t('frameleaf_info_tag_suggestions')}
          >
            {#each suggestionList as option, index (`${option.create ? 'new' : 'tag'}:${option.id}`)}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <li
                id="{listboxId}-{index}"
                role="option"
                aria-selected={index === activeOptionIndex}
                class:active={index === activeOptionIndex}
                onmousedown={(event) => event.preventDefault()}
                onclick={() => pickSuggestion(option)}
              >
                <Icon icon={option.create ? mdiPlus : mdiTagOutline} size="14" aria-hidden />
                {option.create ? $t('frameleaf_info_create_tag', { values: { name: option.label } }) : option.label}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    {#if editError}
      <ViewerInlineEditError
        failure={editError}
        busy={saving}
        onRetry={retryHandler}
        onReload={recoveryAction === 'reload' ? () => handlePromiseError(reloadAsset()) : undefined}
      />
    {/if}
  </section>
{/if}

<style>
  .fl-chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-3);
  }

  .fl-tag {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 30px;
    padding: var(--fl-space-1) var(--fl-space-1) var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border, rgb(255 255 255 / 8%));
    border-radius: var(--fl-radius-pill);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
  }

  .fl-tag > :global(svg) {
    color: var(--fl-viewer-muted);
  }

  .fl-tag a {
    color: inherit;
    text-decoration: none;
  }

  .fl-tag a:hover {
    text-decoration: underline;
  }

  .fl-tag button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--fl-viewer-muted);
    cursor: pointer;
  }

  .fl-tag button:hover:not(:disabled) {
    background: var(--fl-viewer-border);
    color: var(--fl-viewer-text);
  }

  .fl-no-tags {
    margin: 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-size);
  }

  .fl-combobox {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border, rgb(255 255 255 / 8%));
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-viewer-text) 2.5%, transparent);
    color: var(--fl-viewer-muted);
  }

  .fl-combobox:focus-within {
    border-color: var(--fl-accent);
  }

  .fl-combobox input {
    flex: 1;
    min-width: 0;
    min-height: 34px;
    border: 0;
    background: transparent;
    color: var(--fl-viewer-text);
    font: inherit;
    font-size: var(--fl-font-small);
    outline: none;
  }

  .fl-combobox input::placeholder {
    color: var(--fl-viewer-muted);
  }

  .fl-listbox {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 5;
    margin: 0;
    padding: var(--fl-space-2);
    list-style: none;
    background: var(--fl-viewer-raised);
    border: 1px solid var(--fl-viewer-border, rgb(255 255 255 / 8%));
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
    max-height: 220px;
    overflow-y: auto;
  }

  .fl-listbox li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-control);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    cursor: pointer;
  }

  .fl-listbox li :global(svg) {
    color: var(--fl-viewer-muted);
  }

  .fl-listbox li.active,
  .fl-listbox li:hover {
    background: color-mix(in srgb, var(--fl-viewer-text) 6%, transparent);
  }

  @supports (corner-shape: squircle) {
    .fl-combobox {
      border-radius: calc(var(--fl-radius-control) * 1.8);
    }

    .fl-listbox {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }
</style>
