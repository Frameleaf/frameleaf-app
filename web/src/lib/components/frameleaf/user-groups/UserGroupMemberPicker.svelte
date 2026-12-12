<script lang="ts">
  /**
   * "Add people to {group}" (FL-805, prototype `MemberPicker` in settings-v2/cloud/Groups.jsx): everyone
   * with an account who is not in the group yet, by name, ticked and added in one go. The search field
   * has the cursor as soon as it opens. People are shown by name and role, never by email address.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import { Icon } from '@frameleaf/ui';
  import type { UserAdminResponseDto } from '@frameleaf/sdk';
  import { mdiMagnify } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    open = $bindable(false),
    groupName,
    people,
    onAdd,
  }: {
    open?: boolean;
    groupName: string;
    /** Everyone who could join: accounts not in the group yet. */
    people: UserAdminResponseDto[];
    /** Resolves when added; a throw keeps the sheet open with the same people ticked. */
    onAdd: (userIds: string[]) => Promise<void>;
  } = $props();

  let query = $state('');
  let picked = $state<string[]>([]);
  let busy = $state(false);
  let failed = $state(false);

  const needle = $derived(query.trim().toLowerCase());
  const shown = $derived(people.filter((user) => !needle || user.name.toLowerCase().includes(needle)));

  const toggle = (id: string) => {
    picked = picked.includes(id) ? picked.filter((other) => other !== id) : [...picked, id];
  };

  const add = async () => {
    const userIds = picked.filter((id) => people.some((user) => user.id === id));
    if (userIds.length === 0) {
      return;
    }
    busy = true;
    failed = false;
    try {
      await onAdd(userIds);
      open = false;
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  };
</script>

<Dialog title={$t('user_group_picker_title', { values: { group: groupName } })} closeLabel={$t('close')} bind:open>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={busy || picked.length === 0} onclick={() => void add()}>
      {$t('user_group_picker_add', { values: { count: picked.length } })}
    </Button>
  {/snippet}
  <div class="picker">
    {#if failed}
      <p class="error" role="alert">{$t('user_group_save_error')}</p>
    {/if}
    <label class="search">
      <Icon icon={mdiMagnify} size="18" aria-hidden />
      <input
        type="search"
        data-initial-focus
        aria-label={$t('user_group_picker_search')}
        placeholder={$t('user_group_picker_search')}
        bind:value={query}
      />
    </label>
    {#if people.length === 0}
      <p class="empty">{$t('user_group_picker_empty')}</p>
    {:else if shown.length === 0}
      <p class="empty">{$t('user_group_picker_no_match')}</p>
    {:else}
      <ul aria-label={$t('user_group_picker_title', { values: { group: groupName } })}>
        {#each shown as user (user.id)}
          <li>
            <label>
              <input type="checkbox" checked={picked.includes(user.id)} onchange={() => toggle(user.id)} />
              <PersonPhoto {user} size="md" />
              <span class="who">
                <strong>{user.name}</strong>
                <small>{user.isAdmin ? $t('frameleaf_users_role_admin') : $t('frameleaf_userpage_role_member')}</small>
              </span>
            </label>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</Dialog>

<style>
  .picker {
    display: grid;
    gap: var(--fl-space-4);
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .search:focus-within {
    border-color: var(--fl-accent);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--fl-text);
    font: inherit;
  }
  ul {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 22rem;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  li label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  li label:hover {
    background: var(--fl-raised);
  }
  li input {
    width: 18px;
    height: 18px;
    accent-color: var(--fl-accent);
  }
  .who {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .who strong {
    font-weight: 600;
  }
  .who small,
  .empty {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .error {
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-danger) 14%, transparent);
    font-size: var(--fl-font-small);
  }
</style>
