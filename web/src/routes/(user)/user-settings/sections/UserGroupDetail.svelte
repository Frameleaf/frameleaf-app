<script lang="ts">
  /**
   * One household group (FL-805, prototype `GroupPage` in settings-v2/cloud/Groups.jsx; API FL-777),
   * opened from Settings › Users in place of the list with "‹ Users". The group's mark, how many people
   * and how much is shared, Rename… and Delete…; then Members (Add people, remove with a confirmation)
   * and Shared with this group (each album and space, the role the group has, Open ›).
   *
   * Adding someone gives them everything already shared with the group; removing them takes away only
   * what they had through it. Deleting the group keeps every album and photo and anyone shared with
   * directly. Members are shown by name, never by email address.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import PageHeading from '$lib/components/frameleaf/settings/kit/PageHeading.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import UserGroupForm from '$lib/components/frameleaf/user-groups/UserGroupForm.svelte';
  import UserGroupMark from '$lib/components/frameleaf/user-groups/UserGroupMark.svelte';
  import UserGroupMemberPicker from '$lib/components/frameleaf/user-groups/UserGroupMemberPicker.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { describeAccountRole } from '$lib/frameleaf/account-role';
  import { groupNames, groupRoleLabel } from '$lib/components/frameleaf/user-groups/user-groups';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    addUserGroupMembers,
    deleteUserGroup,
    getAllUserGroupsAdmin,
    getUserGroup,
    getUserGroupAdmin,
    removeUserGroupMembers,
    updateUserGroup,
    type UserAdminResponseDto,
    type UserGroupMemberResponseDto,
    type UserGroupResponseDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountPlusOutline,
    mdiChevronRight,
    mdiClose,
    mdiDeleteOutline,
    mdiImageMultipleOutline,
    mdiPencilOutline,
  } from '@mdi/js';
  import { untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let {
    id,
    users = [],
    readOnly = false,
    backHref,
    backLabel,
    overline,
  }: {
    id: string;
    users?: (UserAdminResponseDto | UserResponseDto)[];
    readOnly?: boolean;
    backHref?: string;
    backLabel?: string;
    overline?: string;
  } = $props();

  const canEdit = $derived(!readOnly && authManager.authenticated && authManager.user.isAdmin);

  let group = $state<UserGroupResponseDto | null>();
  /** Every other group's name, so Rename can refuse one that is taken. */
  let otherNames = $state<string[]>([]);
  let failed = $state(false);
  let brokenCovers = $state<Record<string, boolean>>({});
  let loadGeneration = 0;

  const markCoverBroken = (albumId: string) => {
    brokenCovers = { ...brokenCovers, [albumId]: true };
  };

  const load = async (wanted = id, editable = canEdit) => {
    const generation = ++loadGeneration;
    failed = false;
    if (group?.id !== wanted) {
      group = undefined;
      brokenCovers = {};
    }
    try {
      const result = await (editable ? getUserGroupAdmin({ id: wanted }) : getUserGroup({ id: wanted }));
      if (generation === loadGeneration && wanted === id) {
        group = result;
      }
    } catch {
      if (generation === loadGeneration && wanted === id) {
        failed = true;
      }
    }
    if (!editable) {
      return;
    }
    try {
      const all = await getAllUserGroupsAdmin();
      if (generation === loadGeneration && wanted === id) {
        otherNames = all.filter((other) => other.id !== wanted).map(({ name }) => name);
      }
    } catch {
      // Rename still works; the server refuses nothing about names, so a clash is only a hint.
    }
  };
  $effect(() => {
    const wanted = id;
    const editable = canEdit;
    // Untrack `load()` so reading `group?.id` before the first await does not subscribe this effect to `group`.
    untrack(() => void load(wanted, editable));
    return () => {
      loadGeneration++;
    };
  });

  const adminUsers = $derived(canEdit ? (users as UserAdminResponseDto[]) : []);
  const byId = $derived(new Map(users.map((user) => [user.id, user])));
  const selfId = $derived(authManager.authenticated ? authManager.user.id : undefined);
  const outside = $derived.by(() => {
    if (!group || !canEdit) {
      return [];
    }
    const inGroup = new Set(group.members.map(({ id }) => id));
    return adminUsers.filter((user) => !user.deletedAt && !inGroup.has(user.id));
  });
  const shared = $derived(group?.albums ?? []);

  let picking = $state(false);
  let renaming = $state(false);
  let deleting = $state(false);
  let removing = $state<{ open: boolean; member?: UserGroupMemberResponseDto }>({ open: false });

  const add = async (userIds: string[]) => {
    if (!group) {
      return;
    }
    const names = userIds.map((userId) => byId.get(userId)?.name ?? '').filter(Boolean);
    group = await addUserGroupMembers({ id: group.id, userGroupMembersDto: { userIds } });
    toastManager.primary(
      $t('user_group_members_added', {
        values: { names: groupNames($t, names, $locale), count: names.length, group: group.name },
      }),
    );
  };

  const rename = async ({ name, color }: { name: string; color: string }) => {
    if (!group) {
      return;
    }
    group = await updateUserGroup({ id: group.id, userGroupUpdateDto: { name, color } });
    toastManager.primary($t('user_group_renamed', { values: { name } }));
  };

  const remove = async (member: UserGroupMemberResponseDto) => {
    if (!group) {
      return;
    }
    try {
      group = await removeUserGroupMembers({ id: group.id, userGroupMembersDto: { userIds: [member.id] } });
      toastManager.primary($t('user_group_member_removed', { values: { person: member.name, group: group.name } }));
    } catch (error) {
      handleError(error, $t('user_group_save_error'));
      throw error;
    }
  };

  const destroy = async () => {
    if (!group) {
      return;
    }
    const { name } = group;
    try {
      await deleteUserGroup({ id: group.id });
    } catch (error) {
      handleError(error, $t('user_group_save_error'));
      throw error;
    }
    toastManager.primary($t('user_group_deleted', { values: { group: name } }));
    await goto(Route.users(), { replaceState: true });
  };

  /** The same account type the Users list shows: Child, Guest, Administrator or Member. */
  const memberDetail = (member: UserGroupMemberResponseDto) => {
    if (!canEdit) {
      return $t('frameleaf_userpage_role_member');
    }
    const user = adminUsers.find(({ id }) => id === member.id);
    return user
      ? describeAccountRole($t, user, adminUsers, $locale ?? undefined)
      : $t('frameleaf_userpage_role_member');
  };
</script>

<PageHeading
  overline={overline ?? $t('frameleaf_settings_group_server')}
  title={group?.name ?? $t('user_group_section')}
  typed={!!group}
  description={$t('user_group_page_description')}
  back={{ href: backHref ?? Route.users(), label: backLabel ?? $t('frameleaf_settings_area_users') }}
/>

{#if group}
  {@const current = group}
  <KitPage>
    <section class="head" aria-label={current.name}>
      <UserGroupMark name={current.name} color={current.color} size={64} />
      <div class="head-text">
        <strong>{$t('user_group_people_count', { values: { count: current.members.length } })}</strong>
        <p>
          {shared.length > 0
            ? $t('user_group_head_shared', { values: { count: shared.length } })
            : $t('user_group_head_nothing')}
        </p>
      </div>
      {#if canEdit}
        <div class="head-actions">
          <Button onclick={() => (renaming = true)}>
            <Icon icon={mdiPencilOutline} size="1.125rem" aria-hidden />
            {$t('user_group_rename')}
          </Button>
          <Button variant="danger" onclick={() => (deleting = true)}>
            <Icon icon={mdiDeleteOutline} size="1.125rem" aria-hidden />
            {$t('user_group_delete')}
          </Button>
        </div>
      {/if}
    </section>

    {#if !canEdit}
      <Notice title={$t('user_group_admin_only')} />
    {/if}

    <Section
      title={$t('user_group_members')}
      description={$t('user_group_members_lead')}
      action={canEdit ? addPeople : undefined}
    >
      {#if current.members.length > 0}
        <ItemList noMeasure>
          {#each current.members as member (member.id)}
            {@const user = byId.get(member.id)}
            <Item
              name={member.id === selfId ? $t('frameleaf_users_you', { values: { name: member.name } }) : member.name}
              detail={memberDetail(member)}
            >
              {#snippet media()}
                {#if user}
                  <span class="avatar"><UserAvatar {user} noTitle /></span>
                {:else}
                  <UserGroupMark name={member.name} color="grey" />
                {/if}
              {/snippet}
              {#snippet action()}
                {#if canEdit}
                  <Button
                    label={$t('user_group_remove_label', { values: { person: member.name, group: current.name } })}
                    onclick={() => (removing = { open: true, member })}
                  >
                    <Icon icon={mdiClose} size="1.125rem" aria-hidden />
                  </Button>
                {/if}
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {:else}
        <p class="quiet">{canEdit ? $t('user_group_no_members') : $t('user_group_no_members_member')}</p>
      {/if}
    </Section>

    <Section title={$t('user_group_shared')} description={$t('user_group_shared_lead')}>
      {#if shared.length > 0}
        <ItemList noMeasure>
          {#each shared as album (album.albumId)}
            <Item
              name={album.albumName || $t('unnamed_album')}
              detail={$t('user_group_shared_detail', {
                values: {
                  kind: album.isSpace ? $t('user_group_kind_space') : $t('user_group_kind_album'),
                  count: album.assetCount,
                },
              })}
              tone="good"
              status={groupRoleLabel($t, album.role)}
              note={album.sharedByName
                ? $t('user_group_shared_by', { values: { name: album.sharedByName } })
                : undefined}
            >
              {#snippet media()}
                {#if album.albumThumbnailAssetId && !brokenCovers[album.albumId]}
                  <img
                    class="cover"
                    src={getAssetMediaUrl({ id: album.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })}
                    alt=""
                    loading="lazy"
                    onerror={() => markCoverBroken(album.albumId)}
                  />
                {:else}
                  <span class="cover-fallback" aria-hidden="true">
                    <Icon icon={mdiImageMultipleOutline} size="22" />
                  </span>
                {/if}
              {/snippet}
              {#snippet action()}
                <Button
                  label={$t('user_group_open', { values: { name: album.albumName || $t('unnamed_album') } })}
                  onclick={() =>
                    void goto(
                      album.isSpace
                        ? Route.viewSharedSpace({ id: album.albumId })
                        : Route.viewAlbum({ id: album.albumId }),
                    )}>{$t('frameleaf_security_who_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden /></Button
                >
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {:else}
        <div class="nothing">
          <Icon icon={mdiImageMultipleOutline} size="32" aria-hidden />
          <p>{canEdit ? $t('user_group_shared_empty') : $t('user_group_shared_empty_member')}</p>
        </div>
      {/if}
    </Section>
  </KitPage>

  {#if canEdit && picking}
    <UserGroupMemberPicker bind:open={picking} groupName={current.name} people={outside} onAdd={add} />
  {/if}
  {#if canEdit && renaming}
    <UserGroupForm
      bind:open={renaming}
      title={$t('user_group_rename_title')}
      action={$t('save')}
      start={current}
      taken={otherNames}
      onSave={rename}
    />
  {/if}
  {#if canEdit && deleting}
    <ConfirmDialog
      bind:open={deleting}
      title={$t('user_group_delete_title', { values: { group: current.name } })}
      prompt={deleteBody}
      confirmText={$t('user_group_delete_action')}
      cancelText={$t('user_group_delete_keep', { values: { group: current.name } })}
      danger
      onConfirm={destroy}
    />
  {/if}
  {#if canEdit && removing.member}
    {@const member = removing.member}
    <ConfirmDialog
      bind:open={removing.open}
      title={$t('user_group_remove_title', { values: { person: member.name, group: current.name } })}
      prompt={$t('user_group_remove_body', { values: { person: member.name, group: current.name } })}
      confirmText={$t('user_group_remove_action')}
      danger
      onConfirm={() => remove(member)}
    />
  {/if}
{:else if failed}
  <InlineError message={$t('user_group_error')} onRetry={() => void load()} />
{:else}
  <div class="loading" role="status" aria-busy="true">
    <span class="sr-only">{$t('loading')}</span>
    <Skeleton variant="block" height="6rem" />
    <Skeleton variant="block" height="12rem" />
  </div>
{/if}

{#snippet addPeople()}
  <Button onclick={() => (picking = true)}>
    <Icon icon={mdiAccountPlusOutline} size="1.125rem" aria-hidden />
    {$t('user_group_add_member')}
  </Button>
{/snippet}

{#snippet deleteBody()}
  <ul class="delete-body">
    <li>{$t('user_group_delete_body_1')}</li>
    <li>{$t('user_group_delete_body_2')}</li>
    <li>{$t('user_group_delete_body_3')}</li>
  </ul>
{/snippet}

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-5);
    padding: var(--fl-space-2) 0 var(--fl-space-4);
  }
  .head-text {
    flex: 1;
    min-width: 12rem;
  }
  .head-text strong {
    display: block;
    font-size: var(--fl-font-headline);
    font-weight: 600;
  }
  .head-text p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .head-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3);
  }
  /* The Users list's avatar: the shared round user avatar in the row's 44 px media slot. */
  .avatar {
    display: block;
    width: 44px;
    height: 44px;
    overflow: hidden;
    border-radius: 18%;
  }
  .cover {
    display: block;
    width: 44px;
    height: 44px;
    object-fit: cover;
    border-radius: var(--fl-radius-card);
  }
  .cover-fallback {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 13%, transparent);
    border-radius: var(--fl-radius-card);
  }
  .quiet {
    margin: 0;
    padding: var(--fl-space-4) 0 var(--fl-space-6);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .nothing {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-8) var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    text-align: center;
  }
  .nothing p {
    max-width: 52ch;
    margin: 0;
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .delete-body {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding-inline-start: var(--fl-space-5);
    line-height: 1.55;
  }
  .loading {
    display: grid;
    gap: var(--fl-space-3);
    max-width: 1120px;
  }
</style>
