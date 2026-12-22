<script lang="ts">
  /**
   * A group under "Who has access" (FL-805, prototype `ShareSheet` in Household.jsx): the group with its
   * people and role, and, when `nested`, each person who came through it with "via Family". Whoever may
   * share the album changes the group's role or removes the group here; the people who came through it
   * are changed only through the group (Settings › Users), so they have no controls of their own.
   * Renders `<li>` rows for the caller's list.
   */
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import UserGroupMark from '$lib/components/frameleaf/user-groups/UserGroupMark.svelte';
  import UserGroupViaTag from '$lib/components/frameleaf/user-groups/UserGroupViaTag.svelte';
  import {
    GROUP_ROLES,
    groupNames,
    groupRoleLabel,
    type GroupPerson,
  } from '$lib/components/frameleaf/user-groups/user-groups';
  import { handleError } from '$lib/utils/handle-error';
  import {
    shareAlbumWithUserGroup,
    unshareAlbumWithUserGroup,
    type AlbumGroupResponseDto,
    type UserGroupRole,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClockOutline, mdiClose } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  let {
    group,
    people,
    everyone,
    albumId,
    isSpace = false,
    canManage = false,
    nested = true,
    onChanged,
    onSaid,
  }: {
    group: AlbumGroupResponseDto;
    /** The members and invited people who came through this group. */
    people: GroupPerson[];
    /**
     * FL-2315: everyone in the group who has the album or an invitation, however they got it, for the group's own
     * line. People who had it before the group was given it keep their own rows and controls. Defaults to `people`.
     */
    everyone?: GroupPerson[];
    albumId: string;
    isSpace?: boolean;
    canManage?: boolean;
    /** Lists the people under the group (the share sheet); the space's own roster tags them instead. */
    nested?: boolean;
    onChanged: () => Promise<void> | void;
    onSaid?: (message: string) => void;
  } = $props();

  let busy = $state(false);

  const run = async (work: () => Promise<unknown>, said: string) => {
    busy = true;
    try {
      await work();
      onSaid?.(said);
      await onChanged();
    } catch (error) {
      handleError(error, $t('user_group_save_error'));
    } finally {
      busy = false;
    }
  };

  const changeRole = (select: HTMLSelectElement) => {
    const role = select.value as UserGroupRole;
    void run(
      () => shareAlbumWithUserGroup({ id: group.id, albumId, userGroupAlbumDto: { role } }),
      $t('user_group_share_role_changed', { values: { group: group.name, role: groupRoleLabel($t, role) } }),
    ).then(() => {
      // a refused change leaves the menu on the role the group still has
      select.value = group.role;
    });
  };

  const remove = () =>
    void run(
      () => unshareAlbumWithUserGroup({ id: group.id, albumId }),
      isSpace
        ? $t('user_group_share_removed_space', { values: { group: group.name } })
        : $t('user_group_share_removed_album', { values: { group: group.name } }),
    );

  const names = $derived((everyone ?? people).map(({ user }) => user.name));
</script>

<li class="group-row">
  <UserGroupMark name={group.name} color={group.color} size={36} />
  <span class="who">
    <strong>{group.name}</strong>
    <small>
      {names.length > 0
        ? $t('user_group_share_members', {
            values: { count: names.length, names: groupNames($t, names, $locale) },
          })
        : $t('user_group_people_count', { values: { count: 0 } })}
    </small>
  </span>
  {#if canManage}
    <label class="role">
      <span class="sr-only">{$t('user_group_share_role_for', { values: { name: group.name } })}</span>
      <select value={group.role} disabled={busy} onchange={(event) => changeRole(event.currentTarget)}>
        {#each GROUP_ROLES as role (role)}
          <option value={role}>{groupRoleLabel($t, role)}</option>
        {/each}
      </select>
    </label>
    <button
      type="button"
      class="remove"
      disabled={busy}
      aria-label={$t('user_group_share_remove', { values: { group: group.name } })}
      title={$t('user_group_share_remove', { values: { group: group.name } })}
      onclick={remove}
    >
      <Icon icon={mdiClose} size="18" aria-hidden />
    </button>
  {:else}
    <span class="role-static">{groupRoleLabel($t, group.role)}</span>
  {/if}
</li>
{#if nested}
  {#each people as person (person.user.id)}
    <li class="via-row" class:pending={person.pending}>
      <PersonPhoto user={person.user} size="sm" />
      <span class="who">
        <strong>{person.user.name}</strong>
        <UserGroupViaTag name={group.name} color={group.color} />
      </span>
      {#if person.pending}
        <span class="role-static pending-tag">
          <Icon icon={mdiClockOutline} size="14" aria-hidden />
          {$t('frameleaf_spaces_member_pending')}
        </span>
      {:else}
        <span class="role-static">{groupRoleLabel($t, person.role)}</span>
      {/if}
    </li>
  {/each}
{/if}

<style>
  li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
  }
  .via-row {
    padding-inline-start: var(--fl-space-6);
  }
  .via-row :global(.person-photo) {
    width: 30px;
    height: 30px;
  }
  .pending :global(.person-photo) {
    opacity: 0.7;
  }
  .who {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .who strong {
    color: var(--fl-text);
    font-size: 0.875rem;
    font-weight: 500;
  }
  .who small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.4;
  }
  .role-static {
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .pending-tag {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    white-space: nowrap;
  }
  select {
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  .remove {
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: var(--fl-control-height);
    height: var(--fl-control-height);
    padding: 0;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    cursor: pointer;
  }
  .remove:disabled,
  select:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
