<script lang="ts">
  import { goto } from '$app/navigation';
  import { discoveryUrl } from '$lib/components/discovery/query';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { openedSmart } from '$lib/components/frameleaf/look2/BoardsRail.svelte';
  import { menuPoint } from '$lib/frameleaf/boards2-menu';
  import { fromSavedSearch } from '$lib/frameleaf/search-palette';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiDeleteOutline, mdiFolderOpenOutline, mdiRenameOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The menu of a smart collection (`data-smart-menu="<name>"`): open, rename and delete, with Undo. */
  let name = $state('');
  let at = $state<{ x: number; y: number } | null>(null);
  let renaming = $state(false);
  let typed = $state('');
  let saving = $state(false);
  const id = $props.id();
  const query = $derived.by(() => {
    const saved = savedSearchesStore.list.find((item) => item.name === name);
    return saved && fromSavedSearch(saved);
  });
  const next = $derived(typed.trim());
  const taken = $derived(
    savedSearchesStore.list.some(
      (item) => item.name !== name && item.name.toLocaleLowerCase() === next.toLocaleLowerCase(),
    ),
  );

  const open = (event: MouseEvent | KeyboardEvent) => {
    const holder = event.target instanceof Element && event.target.closest<HTMLElement>('[data-smart-menu]');
    const point = holder && menuPoint(event, holder);
    if (!point) {
      return;
    }
    event.preventDefault();
    name = holder.dataset.smartMenu ?? '';
    at = point;
  };
  const rename = async () => {
    if (!next || taken || saving) {
      return;
    }
    saving = true;
    const saved = next === name || (await savedSearchesStore.rename(name, next));
    saving = false;
    if (saved) {
      renaming = false;
    } else {
      toastManager.warning($t('frameleaf_boards2_smart_rename_failed'));
    }
  };
  const remove = async () => {
    const index = savedSearchesStore.list.findIndex((item) => item.name === name);
    const entry = savedSearchesStore.list[index];
    if (!entry) {
      return;
    }
    if (!(await savedSearchesStore.remove(entry.name))) {
      toastManager.warning($t('frameleaf_search_saved_delete_failed'));
      return;
    }
    toastUndo(
      $t('frameleaf_search_saved_deleted', { values: { name: entry.name } }),
      () =>
        void savedSearchesStore.restore(entry, index).then((back) => {
          if (!back) {
            toastManager.warning($t('frameleaf_boards2_library_failed'));
          }
        }),
    );
  };
</script>

<svelte:document oncontextmenu={open} onkeydown={open} />

<Menu label={$t('frameleaf_albums_actions_for', { values: { name } })} hideTrigger bind:at>
  <MenuItem
    onSelect={() => {
      if (query) {
        openedSmart.name = name;
        void goto(discoveryUrl(query));
      }
    }}
  >
    <Icon icon={mdiFolderOpenOutline} size="18" aria-hidden />{$t('open')}
  </MenuItem>
  <MenuItem
    onSelect={() => {
      typed = name;
      renaming = true;
    }}
  >
    <Icon icon={mdiRenameOutline} size="18" aria-hidden />{$t('rename')}
  </MenuItem>
  <MenuItem onSelect={() => void remove()}>
    <Icon icon={mdiDeleteOutline} size="18" aria-hidden />{$t('delete')}
  </MenuItem>
</Menu>

{#if renaming}
  <Dialog title={$t('rename')} closeLabel={$t('close')} bind:open={renaming}>
    <form
      id="{id}-form"
      class="fl2-bd-rename"
      onsubmit={(event) => {
        event.preventDefault();
        void rename();
      }}
    >
      <label for="{id}-name">{$t('name')}</label>
      <input
        id="{id}-name"
        type="text"
        data-initial-focus
        maxlength="100"
        autocomplete="off"
        bind:value={typed}
        aria-invalid={taken}
        aria-describedby={taken ? `${id}-taken` : undefined}
      />
      {#if taken}<p id="{id}-taken" role="alert">{$t('frameleaf_boards2_smart_name_taken')}</p>{/if}
    </form>
    {#snippet actions()}
      <Button onclick={() => (renaming = false)}>{$t('cancel')}</Button>
      <Button type="submit" form="{id}-form" variant="primary" disabled={!next || taken || saving}
        >{$t('rename')}</Button
      >
    {/snippet}
  </Dialog>
{/if}
