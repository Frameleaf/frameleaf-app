<script lang="ts">
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import RecipientGroupsDialog from '$lib/components/frameleaf/RecipientGroupsDialog.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import SupporterTag from '$lib/components/frameleaf/SupporterTag.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import {
    alreadyInvolvedIds,
    canManageMembers,
    canRemoveMember,
    sortMembers,
    SPACE_ROLE_OPTIONS,
  } from '$lib/frameleaf/shared-space';
  import { withPinIfAsked } from '$lib/frameleaf/locked-access';
  import { goto } from '$app/navigation';
  import { Route } from '$lib/route';
  import { handleLeaveAlbum } from '$lib/services/album.service';
  import { handleError } from '$lib/utils/handle-error';
  import {
    addUsersToAlbum,
    getRecipientGroups,
    getSharedSpaceSync,
    removeSharedSpaceInvitation,
    removeSharedSpaceSyncedCopies,
    removeUserFromAlbum,
    searchUsers,
    updateAlbumUser,
    updateSharedSpaceSync,
    AlbumUserRole,
    type AlbumResponseDto,
    type RecipientGroupResponseDto,
    type SharedSpaceMemberResponseDto,
    type SharedSpaceSyncResponseDto,
    type UserResponseDto,
    updateSharedSpaceSettings,
  } from '@frameleaf/sdk';
  import { backfillProgress } from '$lib/frameleaf/partner-sharing';
  import { findUserByAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountGroupOutline, mdiAccountPlusOutline, mdiClockOutline, mdiClose } from '@mdi/js';
  import { untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';
  import HouseholdMemberRows from '$lib/components/frameleaf/households/HouseholdMemberRows.svelte';
  import HouseholdSharePicker from '$lib/components/frameleaf/households/HouseholdSharePicker.svelte';
  import { HouseholdShareState } from '$lib/components/frameleaf/households/household-share.svelte';
  import UserGroupAccessRows from '$lib/components/frameleaf/user-groups/UserGroupAccessRows.svelte';
  import UserGroupSharePicker from '$lib/components/frameleaf/user-groups/UserGroupSharePicker.svelte';
  import UserGroupViaTag from '$lib/components/frameleaf/user-groups/UserGroupViaTag.svelte';

  /**
   * Who is in a shared space, and who has been invited (FL-55).
   *
   * Membership of a space belongs to its owner, so only the owner sees the
   * invite control, the role menus and the remove actions; everybody else sees
   * the roster and their own Leave. That is a convenience, not the rule: the
   * server refuses the same things again, and `PUT /albums/{id}/users`,
   * `PUT /albums/{id}/user/{userId}` and `DELETE /albums/{id}/user/{userId}`
   * are the existing album endpoints doing the enforcing.
   *
   * A row is either a member or an unanswered invitation. Withdrawing an
   * invitation removes an offer, never a membership, so it uses its own
   * endpoint; the two are not the same act and are not shown as the same act.
   *
   * Inviting follows the prototype's share dialog (`ShareDialog`, CollectionHeader.jsx:556-700):
   * "Invite someone", a searchable "People to invite" list, a role and one primary Invite. Above it
   * sit the owner's named recipient shortcuts (FL-55): applying one opens a review sheet listing
   * the people it would invite — anyone already in the space or invited is shown and left out — and
   * nothing is sent until the owner confirms ("Review recipients when using a group",
   * settings-catalog.mjs:873-878). A shortcut never grants anything by itself, and its name stays
   * with its owner: invitations carry no group name.
   *
   * FL-805: household groups are something else: real access. The owner can invite a group they are in
   * ("Your groups" in the invite panel); the group is listed with its role, and everyone who came
   * through it is tagged "via Family" in the roster, changed only through the group.
   */
  interface Props {
    space: AlbumResponseDto;
    members: SharedSpaceMemberResponseDto[];
    /** FL-794: the owner's switch that lets editors change details. */
    editorsCanEditDetails?: boolean;
    /** FL-829: the signed-in member's own switch: whether this space's items appear in their memories. */
    includeInMemories?: boolean;
    /** Per-member library sync state for this shared space. */
    sync?: SharedSpaceSyncResponseDto | null;
    /** Re-fetch after a change; the route owns the loader. */
    onChanged: () => Promise<void> | void;
  }

  let {
    space,
    members,
    editorsCanEditDetails = true,
    includeInMemories = true,
    sync = null,
    onChanged,
  }: Props = $props();

  const currentUserId = $derived(authManager.user.id);
  const owner = $derived(canManageMembers(space, currentUserId));
  const contributor = $derived(
    owner ||
      members.some(
        (member) =>
          member.user.id === currentUserId &&
          !member.pending &&
          (member.role === AlbumUserRole.Owner || member.role === AlbumUserRole.Editor),
      ),
  );
  const roster = $derived(sortMembers(members));
  // FL-805: household groups the space is shared with, and who came through which.
  const sharedGroups = $derived(space.groups ?? []);
  const viaGroup = $derived.by(() => {
    const result = new Map<string, (typeof sharedGroups)[number]>();
    for (const group of sharedGroups) {
      for (const userId of group.userIds) {
        if (!result.has(userId)) {
          result.set(userId, group);
        }
      }
    }
    return result;
  });
  const peopleVia = (groupId: string) =>
    members
      .filter(({ user, role }) => role !== AlbumUserRole.Owner && viaGroup.get(user.id)?.id === groupId)
      .map(({ user, role, pending }) => ({ user, role, pending }));

  /** FL-2315: everyone in the group in the space or invited, those who were before the group was given it too. */
  const everyoneIn = (group: (typeof sharedGroups)[number]) => {
    const ids = new Set(group.memberUserIds);
    return members
      .filter(({ user, role }) => role !== AlbumUserRole.Owner && ids.has(user.id))
      .map(({ user, role, pending }) => ({ user, role, pending }));
  };

  // FL-998: people from linked households. Only the owner can read them.
  let household = $state<HouseholdShareState>();
  $effect(() => {
    const id = space.id;
    if (!owner) {
      household = undefined;
      return;
    }
    const next = new HouseholdShareState(id, () => onChanged());
    household = next;
    void untrack(() => next.load());
  });

  let busy = $state(false);

  const setEditorsCanEditDetails = async (value: boolean) => {
    busy = true;
    try {
      await updateSharedSpaceSettings({ id: space.id, sharedSpaceSettingsDto: { editorsCanEditDetails: value } });
      await onChanged();
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_editors_details_error'));
    } finally {
      busy = false;
    }
  };
  /** FL-829: only the signed-in member's memories change; any member may turn it off or on. */
  const setIncludeInMemories = async (value: boolean) => {
    busy = true;
    try {
      await updateSharedSpaceSettings({ id: space.id, sharedSpaceSettingsDto: { includeInMemories: value } });
      await onChanged();
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_memories_error'));
    } finally {
      busy = false;
    }
  };

  let localSync = $state<SharedSpaceSyncResponseDto | null>(null);
  let lastSpaceId = '';
  $effect(() => {
    if (space.id !== lastSpaceId) {
      lastSpaceId = space.id;
      localSync = sync;
    } else if (sync && !localSync) {
      localSync = sync;
    }
  });
  const effectiveSync = $derived<SharedSpaceSyncResponseDto>(
    localSync ??
      sync ?? {
        enabled: false,
        syncAlbums: true,
        shareLockedItems: false,
        backfill: null,
        copies: { assetCount: 0, albumCount: 0, lockedCount: 0, editedCount: 0, cleanup: null },
      },
  );
  const syncProgress = $derived(effectiveSync.enabled ? backfillProgress(effectiveSync.backfill) : undefined);
  const cleanupActive = $derived(
    effectiveSync.copies.cleanup?.state === 'pending' || effectiveSync.copies.cleanup?.state === 'running',
  );
  const syncPolling = $derived(syncProgress?.state === 'queued' || syncProgress?.state === 'running' || cleanupActive);
  let removeCopiesOpen = $state(false);

  $effect(() => {
    if (!syncPolling) {
      return;
    }
    const spaceId = space.id;
    const timer = setInterval(() => {
      void getSharedSpaceSync({ id: spaceId })
        .then((next) => {
          if (space.id === spaceId) {
            localSync = next;
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  });

  const formatNum = (value: number) => value.toLocaleString($locale ?? 'en-US');

  const setLibrarySync = async (enabled: boolean, syncAlbums?: boolean) => {
    busy = true;
    try {
      localSync = await updateSharedSpaceSync({
        id: space.id,
        sharedSpaceSyncUpdateDto: { enabled, ...(syncAlbums !== undefined && { syncAlbums }) },
      });
      status = $t(enabled ? 'frameleaf_spaces_sync_enabled_status' : 'frameleaf_spaces_sync_disabled_status', {
        values: { name: space.albumName },
      });
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_sync_error'));
    } finally {
      busy = false;
    }
  };

  const setShareLockedItems = async (shareLockedItems: boolean) => {
    busy = true;
    try {
      const shared = await withPinIfAsked(async () => {
        localSync = await updateSharedSpaceSync({
          id: space.id,
          sharedSpaceSyncUpdateDto: { shareLockedItems },
        });
      });
      if (!shared) {
        return;
      }
      status = $t(
        shareLockedItems
          ? 'frameleaf_spaces_sync_share_locked_enabled_status'
          : 'frameleaf_spaces_sync_share_locked_disabled_status',
        { values: { name: space.albumName } },
      );
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_sync_error'));
    } finally {
      busy = false;
    }
  };

  const confirmRemoveSyncedCopies = async () => {
    busy = true;
    try {
      const removed = await withPinIfAsked(async () => {
        localSync = await removeSharedSpaceSyncedCopies({ id: space.id });
      });
      if (!removed) {
        return;
      }
      status = $t('frameleaf_spaces_sync_remove_started', { values: { name: space.albumName } });
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_sync_error'));
    } finally {
      busy = false;
    }
  };
  let status = $state('');
  let inviting = $state(false);
  let candidates: UserResponseDto[] = $state([]);
  let query = $state('');
  let inviteRole: AlbumUserRole = $state(AlbumUserRole.Editor);
  let picked = $state<string | undefined>();
  let groups: RecipientGroupResponseDto[] = $state([]);
  let groupsOpen = $state(false);
  let review = $state<{ open: boolean; group?: RecipientGroupResponseDto; userIds: string[] }>({
    open: false,
    userIds: [],
  });

  const involved = $derived(alreadyInvolvedIds(members));
  const needle = $derived(query.trim().toLowerCase());
  const matches = $derived(
    candidates
      .filter((user) => user.id !== currentUserId && !involved.has(user.id))
      .filter((user) => !needle || user.name.toLowerCase().includes(needle) || user.email.toLowerCase() === needle),
  );

  // FL-1871: an address typed in full is looked up on the server; the list itself has no addresses.
  $effect(() => {
    const typed = needle;
    void findUserByAddress(typed).then((found) => {
      if (found && typed === needle) {
        candidates = withAddressMatch(candidates, found);
      }
    });
  });

  const roleLabel = (role: AlbumUserRole) => {
    switch (role) {
      case AlbumUserRole.Owner: {
        return $t('frameleaf_album_role_owner');
      }
      case AlbumUserRole.Viewer: {
        return $t('frameleaf_album_role_viewer');
      }
      default: {
        return $t('frameleaf_album_role_editor');
      }
    }
  };

  const others = $derived(candidates.filter((user) => user.id !== currentUserId));

  const loadGroups = async () => {
    try {
      groups = await getRecipientGroups();
    } catch (error) {
      handleError(error, $t('frameleaf_recipient_groups_error'));
    }
  };

  const openInvite = async () => {
    inviting = true;
    try {
      [candidates] = await Promise.all([searchUsers({}), loadGroups()]);
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_error_members'));
    }
  };

  /** Applying a shortcut proposes its people for review; everyone already involved is left out. */
  const applyGroup = (group: RecipientGroupResponseDto) => {
    review = {
      open: true,
      group,
      userIds: group.users.filter((user) => !involved.has(user.id) && user.id !== currentUserId).map(({ id }) => id),
    };
  };
  const toggleReviewed = (userId: string) => {
    review.userIds = review.userIds.includes(userId)
      ? review.userIds.filter((id) => id !== userId)
      : [...review.userIds, userId];
  };
  const sendReviewed = async () => {
    const userIds = review.userIds;
    if (userIds.length === 0) {
      return;
    }
    const sent = await run(
      () =>
        addUsersToAlbum({
          id: space.id,
          addUsersDto: { albumUsers: userIds.map((userId) => ({ userId, role: inviteRole })) },
        }).then(() => {}),
      $t('frameleaf_recipient_groups_invites_sent', { values: { count: userIds.length } }),
    );
    // A failed send keeps the sheet open with the same people picked, so it can be retried.
    if (sent) {
      review = { open: false, userIds: [] };
    }
  };

  const run = async (work: () => Promise<void>, message: string) => {
    busy = true;
    try {
      await work();
      status = message;
      await onChanged();
      return true;
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_error_members'));
      return false;
    } finally {
      busy = false;
    }
  };

  const invite = async () => {
    const user = candidates.find(({ id }) => id === picked);
    if (!user) {
      return;
    }
    await run(
      () =>
        addUsersToAlbum({
          id: space.id,
          addUsersDto: { albumUsers: [{ userId: user.id, role: inviteRole }] },
        }).then(() => {}),
      $t('frameleaf_spaces_invite_sent', { values: { name: user.name } }),
    );
    picked = undefined;
    query = '';
  };

  const changeRole = async (member: SharedSpaceMemberResponseDto, select: HTMLSelectElement) => {
    const role = select.value as AlbumUserRole;
    const changed = await run(
      () => updateAlbumUser({ id: space.id, userId: member.user.id, updateAlbumUserDto: { role } }).then(() => {}),
      $t('frameleaf_spaces_role_changed', { values: { name: member.user.name, role: roleLabel(role) } }),
    );
    // A refused change leaves the member's role as it was, so the menu must not show the new one.
    if (!changed) {
      select.value = member.role;
    }
  };

  /**
   * Removing a member or leaving asks first in the Frameleaf dialog (AL-43); withdrawing an
   * unanswered invitation removes only an offer, so it happens at once.
   */
  let confirming = $state<{ open: boolean; member?: SharedSpaceMemberResponseDto }>({ open: false });
  const requestRemove = (member: SharedSpaceMemberResponseDto) => {
    if (member.pending) {
      return remove(member);
    }
    confirming = { open: true, member };
  };

  const remove = async (member: SharedSpaceMemberResponseDto) => {
    const leaving = member.user.id === currentUserId;
    if (leaving && !member.pending) {
      // Leaving is the shared leave action (FL-53): it alone navigates, and the page's
      // "you were removed" handling ignores the removal this tab made.
      busy = true;
      try {
        if (await handleLeaveAlbum(space)) {
          await goto(Route.sharing());
        }
      } finally {
        busy = false;
      }
      return;
    }
    return run(
      () =>
        member.pending
          ? removeSharedSpaceInvitation({ id: space.id, userId: member.user.id }).then(() => {})
          : removeUserFromAlbum({ id: space.id, userId: member.user.id }).then(() => {}),
      leaving
        ? $t('frameleaf_spaces_left', { values: { name: space.albumName } })
        : $t('frameleaf_spaces_member_removed', { values: { name: member.user.name } }),
    );
  };
</script>

<section class="members" aria-labelledby="frameleaf-space-members">
  <header>
    <h2 id="frameleaf-space-members">{$t('frameleaf_spaces_members')}</h2>
    <p>{$t('frameleaf_spaces_members_hint')}</p>
    {#if owner}
      <button type="button" class="primary" onclick={openInvite}>
        <Icon icon={mdiAccountPlusOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_spaces_invite')}
      </button>
    {/if}
  </header>

  <Status message={status} {busy} />

  <ul class="roster">
    {#each roster as member (member.user.id)}
      {@const via = member.role === AlbumUserRole.Owner ? undefined : viaGroup.get(member.user.id)}
      <li class:pending={member.pending}>
        <PersonPhoto user={member.user} />
        <span class="name">
          <span class="name-row">
            <strong>{member.user.name}</strong>
            {#if member.supporter}<SupporterTag />{/if}
          </span>
          {#if via}<UserGroupViaTag name={via.name} color={via.color} />{/if}
        </span>

        {#if member.pending}
          <span class="tag">
            <Icon icon={mdiClockOutline} size="14" aria-hidden={true} />
            {$t('frameleaf_spaces_member_pending')}
          </span>
        {/if}

        {#if owner && member.role !== AlbumUserRole.Owner && !via}
          <label class="role-select">
            <span class="visually-hidden">
              {$t('frameleaf_spaces_role_for', { values: { name: member.user.name } })}
            </span>
            <select
              value={member.role}
              disabled={busy}
              onchange={(event) => void changeRole(member, event.currentTarget)}
            >
              {#each SPACE_ROLE_OPTIONS as role (role)}
                <option value={role}>{roleLabel(role)}</option>
              {/each}
            </select>
          </label>
        {:else}
          <span class="role">{roleLabel(member.role)}</span>
        {/if}

        {#if canRemoveMember(space, currentUserId, member) && (!via || member.user.id === currentUserId)}
          <button
            type="button"
            class="remove"
            disabled={busy}
            onclick={() => requestRemove(member)}
            aria-label={member.pending
              ? $t('frameleaf_spaces_withdraw_for', { values: { name: member.user.name } })
              : member.user.id === currentUserId
                ? $t('frameleaf_spaces_leave')
                : $t('frameleaf_spaces_remove_for', { values: { name: member.user.name } })}
          >
            <Icon icon={mdiClose} size="16" aria-hidden={true} />
          </button>
        {/if}
      </li>
    {/each}
    {#each sharedGroups as group (group.id)}
      <UserGroupAccessRows
        {group}
        people={peopleVia(group.id)}
        everyone={everyoneIn(group)}
        albumId={space.id}
        isSpace
        canManage={owner}
        nested={false}
        onSaid={(message) => (status = message)}
        onChanged={() => onChanged()}
      />
    {/each}
    {#if household?.loaded}
      <HouseholdMemberRows share={household} />
    {/if}
  </ul>

  <dl class="role-guide" aria-label={$t('frameleaf_spaces_roles_heading')}>
    <div>
      <dt>{$t('frameleaf_album_role_owner')}</dt>
      <dd>{$t('frameleaf_spaces_role_owner_desc')}</dd>
    </div>
    <div>
      <dt>{$t('frameleaf_album_role_editor')}</dt>
      <dd>{$t('frameleaf_spaces_role_editor_desc')}</dd>
    </div>
    <div>
      <dt>{$t('frameleaf_album_role_viewer')}</dt>
      <dd>{$t('frameleaf_spaces_role_viewer_desc')}</dd>
    </div>
  </dl>

  {#if owner}
    <div class="editor-rights">
      <span class="editor-rights-text">
        <strong>{$t('frameleaf_spaces_editors_details')}</strong>
        <span id="frameleaf-space-editor-rights">
          {editorsCanEditDetails
            ? $t('frameleaf_spaces_editors_details_on')
            : $t('frameleaf_spaces_editors_details_off')}
        </span>
      </span>
      <Toggle
        label={$t('frameleaf_spaces_editors_details')}
        checked={editorsCanEditDetails}
        onLabel={$t('frameleaf_boards_on')}
        offLabel={$t('frameleaf_boards_off')}
        disabled={busy}
        describedBy="frameleaf-space-editor-rights"
        onChange={(value) => void setEditorsCanEditDetails(value)}
      />
    </div>
  {/if}

  <!-- FL-829: each member's own choice, so it is shown to everyone in the space, the owner included. -->
  <h3 class="settings-heading">{$headingName($t('frameleaf_spaces_just_for_you'))}</h3>
  <div class="editor-rights">
    <span class="editor-rights-text">
      <strong>{$t('frameleaf_spaces_show_in_memories')}</strong>
      <span id="frameleaf-space-memories">
        {includeInMemories
          ? $t('frameleaf_spaces_show_in_memories_on', { values: { name: space.albumName } })
          : $t('frameleaf_spaces_show_in_memories_off', { values: { name: space.albumName } })}
      </span>
    </span>
    <Toggle
      label={$t('frameleaf_spaces_show_in_memories')}
      checked={includeInMemories}
      onLabel={$t('frameleaf_boards_on')}
      offLabel={$t('frameleaf_boards_off')}
      disabled={busy}
      describedBy="frameleaf-space-memories"
      onChange={(value) => void setIncludeInMemories(value)}
    />
  </div>

  <div class="editor-rights">
    <span class="editor-rights-text">
      <strong>{$t('frameleaf_spaces_sync_to_library')}</strong>
      <span id="frameleaf-space-library-sync">
        {effectiveSync.enabled
          ? $t('frameleaf_spaces_sync_to_library_on', { values: { name: space.albumName } })
          : $t('frameleaf_spaces_sync_to_library_off', { values: { name: space.albumName } })}
      </span>
      {#if syncProgress}
        <small class="sync-progress">
          {syncProgress.state === 'running'
            ? $t('frameleaf_partner_sharing.progress_running', {
                values: {
                  done: formatNum(Math.min(syncProgress.done, syncProgress.total)),
                  total: formatNum(syncProgress.total),
                },
              })
            : syncProgress.state === 'done'
              ? $t('frameleaf_partner_sharing.progress_done', { values: { total: formatNum(syncProgress.total) } })
              : $t('frameleaf_partner_sharing.progress_queued')}
        </small>
      {/if}
      {#if cleanupActive && effectiveSync.copies.cleanup}
        <small class="sync-progress">
          {effectiveSync.copies.cleanup.state === 'running'
            ? $t('frameleaf_sharing_cleanup_running', {
                values: {
                  done: formatNum(Math.min(effectiveSync.copies.cleanup.done, effectiveSync.copies.cleanup.total)),
                  total: formatNum(effectiveSync.copies.cleanup.total),
                },
              })
            : $t('frameleaf_sharing_cleanup_queued')}
        </small>
      {:else if effectiveSync.copies.assetCount > 0 || effectiveSync.copies.albumCount > 0}
        <small class="sync-progress">
          {$t('frameleaf_spaces_sync_counts', {
            values: {
              assets: formatNum(effectiveSync.copies.assetCount),
              albums: formatNum(effectiveSync.copies.albumCount),
            },
          })}
        </small>
      {/if}
    </span>
    <Toggle
      label={$t('frameleaf_spaces_sync_to_library')}
      checked={effectiveSync.enabled}
      onLabel={$t('frameleaf_boards_on')}
      offLabel={$t('frameleaf_boards_off')}
      disabled={busy || cleanupActive}
      describedBy="frameleaf-space-library-sync"
      onChange={(value) => void setLibrarySync(value)}
    />
  </div>

  {#if effectiveSync.enabled}
    <div class="editor-rights">
      <span class="editor-rights-text">
        <strong>{$t('frameleaf_spaces_sync_albums')}</strong>
        <span id="frameleaf-space-album-sync">
          {effectiveSync.syncAlbums
            ? $t('frameleaf_spaces_sync_albums_on', { values: { name: space.albumName } })
            : $t('frameleaf_spaces_sync_albums_off', { values: { name: space.albumName } })}
        </span>
      </span>
      <Toggle
        label={$t('frameleaf_spaces_sync_albums')}
        checked={effectiveSync.syncAlbums}
        onLabel={$t('frameleaf_boards_on')}
        offLabel={$t('frameleaf_boards_off')}
        disabled={busy || cleanupActive}
        describedBy="frameleaf-space-album-sync"
        onChange={(value) => void setLibrarySync(true, value)}
      />
    </div>
  {/if}

  {#if contributor}
    <div class="editor-rights">
      <span class="editor-rights-text">
        <strong>{$t('frameleaf_spaces_sync_share_locked')}</strong>
        <span id="frameleaf-space-share-locked-sync">
          {effectiveSync.shareLockedItems
            ? $t('frameleaf_spaces_sync_share_locked_on', { values: { name: space.albumName } })
            : $t('frameleaf_spaces_sync_share_locked_off', { values: { name: space.albumName } })}
        </span>
      </span>
      <Toggle
        label={$t('frameleaf_spaces_sync_share_locked')}
        bind:checked={() => effectiveSync.shareLockedItems, () => {}}
        onLabel={$t('frameleaf_boards_on')}
        offLabel={$t('frameleaf_boards_off')}
        disabled={busy}
        describedBy="frameleaf-space-share-locked-sync"
        onChange={(value) => void setShareLockedItems(value)}
      />
    </div>
  {/if}

  {#if !cleanupActive && (effectiveSync.copies.assetCount > 0 || effectiveSync.copies.albumCount > 0)}
    <div class="sync-cleanup-row">
      <Button variant="danger" disabled={busy} onclick={() => (removeCopiesOpen = true)}>
        {$t('frameleaf_spaces_sync_remove_copies')}
      </Button>
    </div>
  {/if}

  <ConfirmDialog
    title={$t('frameleaf_spaces_sync_remove_title', { values: { name: space.albumName } })}
    prompt={$t('frameleaf_spaces_sync_remove_body', {
      values: {
        name: space.albumName,
        assets: formatNum(effectiveSync.copies.assetCount),
        albums: formatNum(effectiveSync.copies.albumCount),
      },
    })}
    confirmText={$t('frameleaf_spaces_sync_remove_copies')}
    danger
    bind:open={removeCopiesOpen}
    onConfirm={confirmRemoveSyncedCopies}
  />

  {#if owner && inviting}
    <div class="cl-invite" role="group" aria-label={$t('frameleaf_spaces_invite')}>
      <div class="shortcuts">
        <span class="field-label">{$t('frameleaf_recipient_groups_title')}</span>
        {#if groups.length > 0}
          <div class="shortcut-list">
            {#each groups as group (group.id)}
              <Button
                label={$t('frameleaf_recipient_groups_apply', {
                  values: { name: group.name, count: group.users.length },
                })}
                onclick={() => applyGroup(group)}
              >
                <Icon icon={mdiAccountGroupOutline} size="16" aria-hidden={true} />
                {group.name}
                <small>{group.users.length}</small>
              </Button>
            {/each}
          </div>
        {/if}
        <button type="button" class="link" onclick={() => (groupsOpen = true)}>
          {groups.length > 0 ? $t('frameleaf_recipient_groups_manage') : $t('frameleaf_recipient_groups_new')}
        </button>
      </div>

      <!-- FL-805: "Your groups", only the groups the owner is in. -->
      <UserGroupSharePicker
        albumId={space.id}
        isSpace
        sharedGroupIds={sharedGroups.map(({ id }) => id)}
        accessUserIds={members.map(({ user }) => user.id)}
        {query}
        onChanged={() => onChanged()}
      />

      <label class="cl-field">
        <span>{$t('frameleaf_spaces_invite_someone')}</span>
        <input data-initial-focus type="search" bind:value={query} placeholder={$t('frameleaf_spaces_invite_search')} />
      </label>
      <ul class="cl-people" role="listbox" use:rovingFocus aria-label={$t('frameleaf_spaces_people_to_invite')}>
        {#each matches as user (user.id)}
          <li>
            <button
              type="button"
              role="option"
              aria-selected={picked === user.id}
              onclick={() => (picked = picked === user.id ? undefined : user.id)}
            >
              <PersonPhoto {user} />
              <!-- The name only: people who share a space never see each other's address (FL-1743). -->
              <span>{user.name}</span>
            </button>
          </li>
        {:else}
          <li class="cl-empty-row">
            {needle ? $t('frameleaf_spaces_invite_no_match') : $t('frameleaf_spaces_invite_none')}
          </li>
        {/each}
      </ul>
      <div class="cl-invite-row">
        <label>
          {$t('role')}
          <select bind:value={inviteRole}>
            {#each SPACE_ROLE_OPTIONS as role (role)}
              <option value={role}>{roleLabel(role)}</option>
            {/each}
          </select>
        </label>
        <Button variant="primary" disabled={busy || !picked} onclick={() => void invite()}>
          <Icon icon={mdiAccountPlusOutline} size="16" aria-hidden={true} />
          {$t('frameleaf_spaces_invite_send')}
        </Button>
      </div>
      {#if household?.loaded}
        <HouseholdSharePicker share={household} />
      {/if}
    </div>
  {/if}
</section>

{#if owner}
  <RecipientGroupsDialog bind:open={groupsOpen} {groups} people={others} onChanged={loadGroups} />
{/if}

{#if review.group}
  {@const group = review.group}
  <!-- The review sheet a shortcut opens: the people it would invite, before anything is sent. -->
  <Dialog
    title={$t('frameleaf_recipient_groups_review_title', { values: { name: group.name } })}
    closeLabel={$t('close')}
    bind:open={review.open}
  >
    <div class="review">
      <p class="note">{$t('frameleaf_recipient_groups_review_note')}</p>
      <ul class="cl-people" role="group" aria-label={$t('frameleaf_spaces_people_to_invite')}>
        {#each group.users as user (user.id)}
          {@const already = involved.has(user.id)}
          <li>
            <label class="review-row" class:already>
              <input
                type="checkbox"
                checked={review.userIds.includes(user.id)}
                disabled={already}
                onchange={() => toggleReviewed(user.id)}
              />
              <PersonPhoto {user} />
              <span>
                {user.name}
                {#if already}<small>{$t('frameleaf_recipient_groups_already_in')}</small>{/if}
              </span>
            </label>
          </li>
        {/each}
      </ul>
      <div class="cl-invite-row">
        <label>
          {$t('role')}
          <select bind:value={inviteRole}>
            {#each SPACE_ROLE_OPTIONS as role (role)}
              <option value={role}>{roleLabel(role)}</option>
            {/each}
          </select>
        </label>
      </div>
    </div>
    {#snippet actions()}
      <Button onclick={() => (review.open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={busy || review.userIds.length === 0} onclick={() => void sendReviewed()}>
        {$t('frameleaf_recipient_groups_send', { values: { count: review.userIds.length } })}
      </Button>
    {/snippet}
  </Dialog>
{/if}

{#if confirming.member}
  {@const member = confirming.member}
  {@const self = member.user.id === currentUserId}
  <ConfirmDialog
    title={self
      ? $t('frameleaf_album_leave_title', { values: { name: space.albumName } })
      : $t('frameleaf_album_remove_member_title', { values: { name: member.user.name } })}
    prompt={self
      ? $t('frameleaf_album_leave_body')
      : $t('frameleaf_album_remove_member_body', { values: { name: space.albumName } })}
    confirmText={self
      ? $t('frameleaf_album_leave', { values: { kind: $t('frameleaf_album_kind_space') } })
      : $t('frameleaf_album_remove_member_confirm')}
    danger
    bind:open={confirming.open}
    onConfirm={async () => {
      await remove(member);
    }}
  />
{/if}

<style>
  .editor-rights {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1.5rem;
    padding: 1.25rem 0;
    border-top: 1px solid var(--fl-border);
  }
  .editor-rights-text {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    font-size: 0.875rem;
  }
  .editor-rights-text span {
    color: var(--fl-muted);
    font-size: 0.8125rem;
  }
  .sync-progress {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .sync-cleanup-row {
    display: flex;
    justify-content: flex-start;
    padding: 0.25rem 0 0.75rem;
  }
  /* SharingPhase2.jsx .sp2-settings-heading: "Just for you" */
  .settings-heading {
    margin: 1.5rem 0 0.25rem;
    color: var(--fl-muted);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .members {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.5rem;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
  }
  header p {
    flex: 1;
    margin: 0;
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.375rem 0.5rem;
    border: 1px solid transparent;
    border-radius: var(--fl-radius);
  }
  li.pending {
    border-color: var(--fl-border);
    border-style: dashed;
  }
  .roster :global(.remote) {
    padding: 0.375rem 0.5rem;
  }
  .name {
    display: flex;
    flex-direction: column;
    flex: 1;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .name strong {
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .name-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--fl-space-1) var(--fl-space-2);
    min-width: 0;
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    color: var(--fl-muted);
    font-size: 0.6875rem;
  }
  .role {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  select,
  input {
    min-height: 32px;
    padding: 0 0.5rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-panel);
    color: var(--fl-text);
    font-size: 0.8125rem;
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0 0.75rem;
    min-height: 32px;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: 0.8125rem;
    font-weight: 600;
  }
  button.primary {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  button.remove {
    padding: 0 0.375rem;
    background: transparent;
    border-color: transparent;
    color: var(--fl-muted);
  }
  button:disabled {
    opacity: 0.6;
  }
  /* The prototype share dialog's invite controls (collections.css:127-160, 387-445). */
  .cl-invite {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    padding: 0.75rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .cl-field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .cl-field > span,
  .field-label {
    font-size: var(--fl-font-small);
    font-weight: 600;
    color: var(--fl-muted);
    letter-spacing: 0.01em;
  }
  .cl-field input,
  .cl-invite-row select {
    width: 100%;
    box-sizing: border-box;
  }
  .cl-people {
    max-height: 14rem;
    overflow-y: auto;
  }
  .cl-people li {
    padding: 0;
  }
  .cl-people button,
  .review-row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    min-height: 40px;
    padding: var(--fl-space-2);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-weight: 400;
    text-align: start;
    cursor: pointer;
  }
  .cl-people button:hover {
    background: var(--fl-raised);
  }
  .cl-people button[aria-selected='true'] {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
  }
  .cl-people small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  .cl-empty-row {
    padding: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .cl-invite-row {
    display: flex;
    align-items: end;
    gap: var(--fl-space-3);
  }
  .cl-invite-row label {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  /* Named recipient shortcuts: the prototype's compact buttons in a wrapping row, like its chips. */
  .shortcuts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .shortcut-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }
  .shortcut-list small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-variant-numeric: var(--fl-numeric);
  }
  button.link {
    min-height: 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
  }
  .review {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: min(24rem, 100%);
  }
  .review .note {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .review-row.already {
    color: var(--fl-muted);
    cursor: default;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px; /* fl-tokens-allow: hairline under the 2px step */
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  .role-guide {
    display: grid;
    gap: var(--fl-space-2);
    margin: var(--fl-space-3) 0 0;
    padding: var(--fl-space-3) 0 0;
    border-top: 1px solid var(--fl-border);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
  .role-guide > div {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--fl-space-2);
  }
  .role-guide dt {
    font-weight: 600;
    color: var(--fl-text);
  }
  .role-guide dd {
    margin: 0;
    color: var(--fl-muted);
  }
</style>
