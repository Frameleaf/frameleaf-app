<script lang="ts">
  /**
   * Groups on Settings › Users (FL-805, prototype `GroupsSection` in settings-v2/cloud/Groups.jsx; API
   * FL-777). Each household group with its colour mark, its people by name, how much is shared with it
   * and Open › (its own page, `?group=<id>`). "New group" asks for a name and a colour, then opens the
   * group so people can be added. Only administrators reach this page, and only they make groups.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import UserGroupForm from '$lib/components/frameleaf/user-groups/UserGroupForm.svelte';
  import UserGroupMark from '$lib/components/frameleaf/user-groups/UserGroupMark.svelte';
  import { groupNames } from '$lib/components/frameleaf/user-groups/user-groups';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import { Route } from '$lib/route';
  import {
    createUserGroup,
    getAllUserGroupsAdmin,
    getMyUserGroups,
    type UserAdminResponseDto,
    type UserGroupResponseDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountGroupOutline, mdiAccountMultiplePlusOutline, mdiChevronRight } from '@mdi/js';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let { users = [], readOnly = false }: { users?: (UserAdminResponseDto | UserResponseDto)[]; readOnly?: boolean } =
    $props();

  let groups = $state<UserGroupResponseDto[]>([]);
  let phase = $state<'loading' | 'ready' | 'error'>('loading');
  let creating = $state(false);

  let load = 0;
  const loadGroups = async () => {
    const current = ++load;
    phase = 'loading';
    try {
      const result = await (readOnly ? getMyUserGroups() : getAllUserGroupsAdmin());
      if (current === load) {
        groups = [...result].sort((a, b) => a.name.localeCompare(b.name, $locale ?? undefined));
        phase = 'ready';
      }
    } catch {
      if (current === load) {
        phase = 'error';
      }
    }
  };
  onMount(() => void loadGroups());

  const byId = $derived(new Map(users.map((user) => [user.id, user])));

  const create = async ({ name, color }: { name: string; color: string }) => {
    const group = await createUserGroup({ userGroupCreateDto: { name, color } });
    groups = [...groups, group];
    await goto(Route.viewUserGroup(group));
  };
</script>

{#snippet newGroup(primary: boolean)}
  <Button variant={primary ? 'primary' : 'default'} onclick={() => (creating = true)}>
    <Icon icon={mdiAccountMultiplePlusOutline} size="1.125rem" aria-hidden />
    {$t('user_group_create')}
  </Button>
{/snippet}

{#snippet headingAction()}
  {@render newGroup(false)}
{/snippet}

<Section
  title={$t('user_group_section')}
  description={$t('user_group_section_lead')}
  action={!readOnly && phase === 'ready' && groups.length > 0 ? headingAction : undefined}
>
  {#if phase === 'loading'}
    <p class="loading" role="status" aria-busy="true">
      <span class="spinner" aria-hidden="true"></span>
      {$t('user_group_loading')}
    </p>
  {:else if phase === 'error'}
    <div class="notice">
      <Notice tone="warn" title={$t('user_group_error')}>
        {#snippet action()}
          <Button onclick={() => void loadGroups()}>{$t('user_group_retry')}</Button>
        {/snippet}
      </Notice>
    </div>
  {:else if groups.length === 0}
    {#if readOnly}
      <p class="quiet">{$t('user_group_empty_member')}</p>
    {:else}
      <div class="empty">
        <Icon icon={mdiAccountGroupOutline} size="36" aria-hidden />
        <strong>{$t('user_group_empty')}</strong>
        <p>{$t('user_group_empty_body')}</p>
        {@render newGroup(true)}
      </div>
    {/if}
  {:else}
    <ItemList>
      {#each groups as group (group.id)}
        {@const shared = group.albums?.length ?? 0}
        <Item
          name={group.name}
          detail={group.members.length > 0
            ? $t('user_group_row_detail', {
                values: {
                  count: group.members.length,
                  names: groupNames(
                    $t,
                    group.members.map(({ name }) => name),
                    $locale,
                  ),
                },
              })
            : $t('user_group_people_count', { values: { count: 0 } })}
          tone={shared > 0 ? 'good' : 'off'}
          status={shared > 0
            ? $t('user_group_shared_count', { values: { count: shared } })
            : $t('user_group_nothing_shared')}
        >
          {#snippet media()}
            <UserGroupMark name={group.name} color={group.color} />
          {/snippet}
          {#snippet measure()}
            <span class="faces" aria-hidden="true">
              {#each group.members.slice(0, 4) as member (member.id)}
                {@const user = byId.get(member.id)}
                {#if user}
                  <PersonPhoto {user} size="sm" />
                {:else}
                  <UserGroupMark name={member.name} color="grey" size={28} />
                {/if}
              {/each}
            </span>
          {/snippet}
          {#snippet action()}
            <Button
              label={$t('user_group_open', { values: { name: group.name } })}
              onclick={() => void goto(readOnly ? Route.viewMyUserGroup(group) : Route.viewUserGroup(group))}
              >{$t('frameleaf_security_who_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden /></Button
            >
          {/snippet}
        </Item>
      {/each}
    </ItemList>
  {/if}
</Section>

{#if !readOnly && creating}
  <UserGroupForm
    bind:open={creating}
    title={$t('user_group_create')}
    action={$t('user_group_make')}
    taken={groups.map(({ name }) => name)}
    onSave={create}
  />
{/if}

<style>
  .loading {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-5) 0 var(--fl-space-6);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--fl-border);
    border-top-color: var(--fl-accent);
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .notice {
    padding-bottom: var(--fl-space-5);
  }
  .quiet {
    margin: 0;
    padding: var(--fl-space-4) 0 var(--fl-space-6);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-8) var(--fl-space-4) var(--fl-space-8);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    text-align: center;
  }
  .empty strong {
    color: var(--fl-text);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .empty p {
    max-width: 52ch;
    margin: 0 0 var(--fl-space-2);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .faces {
    display: flex;
    gap: var(--fl-space-1);
  }
  .faces :global(.person-photo) {
    width: 28px;
    height: 28px;
  }
</style>
