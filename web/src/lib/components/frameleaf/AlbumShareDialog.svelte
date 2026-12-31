<script lang="ts">
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import SharedLinkCopyButton from '$lib/components/frameleaf/SharedLinkCopyButton.svelte';
  import SharedLinkForm from '$lib/components/frameleaf/SharedLinkForm.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import SupporterTag from '$lib/components/frameleaf/SupporterTag.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { withPinIfAsked } from '$lib/frameleaf/locked-access';
  import { isLinkExpired, relativeTime } from '$lib/frameleaf/shared-link-badges';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { Route } from '$lib/route';
  import { asUrl } from '$lib/services/shared-link.service';
  import { handleError } from '$lib/utils/handle-error';
  import {
    handleInviteAlbumUsers,
    handleRemoveUserFromAlbum,
    handleUpdateUserAlbumRole,
  } from '$lib/services/album.service';
  import {
    AlbumKind,
    AlbumUserRole,
    getAlbumDescendantCount,
    getAllSharedLinks,
    getSharedSpaceMembers,
    getSharedSpaceSync,
    removeSharedLink,
    removeSharedSpaceInvitation,
    searchUsers,
    SharedLinkType,
    updateSharedSpaceSync,
    type AlbumGroupResponseDto,
    type AlbumResponseDto,
    type SharedLinkResponseDto,
    type SharedSpaceMemberResponseDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { findUserByAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import { Icon, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountPlusOutline,
    mdiCheck,
    mdiClockOutline,
    mdiClose,
    mdiDeleteOutline,
    mdiLinkVariant,
    mdiPencilOutline,
  } from '@mdi/js';
  import { tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';
  import { locale } from 'svelte-i18n';
  import HouseholdMemberRows from '$lib/components/frameleaf/households/HouseholdMemberRows.svelte';
  import HouseholdSharePicker from '$lib/components/frameleaf/households/HouseholdSharePicker.svelte';
  import { HouseholdShareState } from '$lib/components/frameleaf/households/household-share.svelte';
  import UserGroupAccessRows from '$lib/components/frameleaf/user-groups/UserGroupAccessRows.svelte';
  import UserGroupSharePicker from '$lib/components/frameleaf/user-groups/UserGroupSharePicker.svelte';
  import type { GroupPerson } from '$lib/components/frameleaf/user-groups/user-groups';

  /**
   * Members, roles and public links for an album, a collection or a shared space (FL-53),
   * ported from `ShareDialog` in `design/frameleaf/template/src/CollectionHeader.jsx`.
   *
   * Every control here calls an existing album or shared-link endpoint. Membership is the
   * real access grant: invitations go through `PUT /albums/{id}/users`, a role change
   * through `PUT /albums/{id}/user/{userId}` and a removal through
   * `DELETE /albums/{id}/user/{userId}`. No local recipient list is ever treated as access.
   * Only the owner may invite, change a role or remove someone; everyone else sees who the
   * members are and can leave.
   *
   * Several people can be invited in one go: tick them in the list, choose the role they all get
   * and press Invite. The owner sees two tabs (FL-1812, prototype `ShareDialog` `cl-tabs`): People,
   * and Link with the number of this album's public links, each with copy, edit and delete, next to
   * Create link. Anyone else sees the members only.
   *
   * FL-805: the owner can also share with a household group they are in ("Your groups", between the
   * search and the people). Under "Who has access" each group sits after the owner with its role, and
   * the people who came through it are listed under it with "via Family"; they are changed only through
   * the group. People shared with directly keep their own rows.
   */
  interface Props {
    album: AlbumResponseDto;
    open?: boolean;
    /** Re-reads the album so roles and `hasSharedLink` reflect what the server now holds. */
    onChanged: () => Promise<void> | void;
    onLeave: () => void;
    /** The tab the dialog opens on. */
    section?: 'people' | 'links';
  }

  let { album, open = $bindable(false), onChanged, onLeave, section = 'people' }: Props = $props();

  let candidates = $state<UserResponseDto[]>([]);
  let loading = $state(false);
  let inviteInput = $state<HTMLInputElement>();
  let busy = $state(false);
  let invitees = $state<string[]>([]);
  let query = $state('');
  let inviteRole = $state<AlbumUserRole>(AlbumUserRole.Editor);
  let includeSubAlbums = $state(false);
  let descendantCount = $state(0);
  let descendantRequest = 0;
  let linkFormOpen = $state(false);
  const dialogIds = $props.id();
  let tab = $state<'people' | 'links'>('people');
  let tabButtons = $state<Record<string, HTMLButtonElement>>({});
  /** Two tabs: either arrow goes to the other one, and it is selected as it takes focus (APG tabs). */
  const onTabKeydown = (event: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const toPeople = event.key === 'Home' || (event.key !== 'End' && tab === 'links');
    tab = toPeople ? 'people' : 'links';
    tabButtons[tab]?.focus();
  };
  let household = $state<HouseholdShareState>();

  const currentUserId = $derived(authManager.user.id);
  const isOwner = $derived(
    album.albumUsers.some(({ user, role }) => user.id === currentUserId && role === AlbumUserRole.Owner),
  );
  const isSpaceContributor = $derived(
    album.kind === AlbumKind.Space &&
      album.albumUsers.some(
        ({ user, role }) =>
          user.id === currentUserId && (role === AlbumUserRole.Owner || role === AlbumUserRole.Editor),
      ),
  );
  let spaceShareLocked = $state(false);
  let spaceShareLockedLoaded = $state(false);
  const loadSpaceSync = async () => {
    if (!isSpaceContributor) {
      spaceShareLocked = false;
      spaceShareLockedLoaded = false;
      return;
    }
    const id = album.id;
    try {
      const response = await getSharedSpaceSync({ id });
      if (id === album.id) {
        spaceShareLocked = response.shareLockedItems;
        spaceShareLockedLoaded = true;
      }
    } catch {
      if (id === album.id) {
        spaceShareLockedLoaded = false;
      }
    }
  };
  const setSpaceShareLocked = async (shareLockedItems: boolean) => {
    busy = true;
    try {
      const updated = await withPinIfAsked(async () => {
        const response = await updateSharedSpaceSync({
          id: album.id,
          sharedSpaceSyncUpdateDto: { shareLockedItems },
        });
        spaceShareLocked = response.shareLockedItems;
      });
      if (!updated) {
        return;
      }
      toastManager.primary(
        $t(
          shareLockedItems
            ? 'frameleaf_spaces_sync_share_locked_enabled_status'
            : 'frameleaf_spaces_sync_share_locked_disabled_status',
          { values: { name: album.albumName || $t('unnamed_album') } },
        ),
      );
      await reread();
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_sync_error'));
    } finally {
      busy = false;
    }
  };
  const members = $derived(album.albumUsers);
  /**
   * A shared space's unanswered invitations are not album users, so they come from the space's own
   * members endpoint, as on its Members panel (`/sharing/{id}`): listed under the members, never
   * offered again, and withdrawn at once (an offer, not a membership).
   */
  let invited = $state<SharedSpaceMemberResponseDto[]>([]);
  /** The space `invited` was read for. */
  let invitedFor: string | undefined;
  const loadInvited = async () => {
    if (album.kind !== AlbumKind.Space) {
      invited = [];
      invitedFor = undefined;
      return;
    }
    const id = album.id;
    try {
      const { members } = await getSharedSpaceMembers({ id });
      if (id === album.id) {
        invited = members.filter(({ pending }) => pending);
        invitedFor = id;
      }
    } catch {
      // FL-1771: a failed re-read keeps the invitations already shown for this space, so the people
      // waiting on them are not offered for a second invitation
      if (id === album.id && invitedFor !== id) {
        invited = [];
      }
    }
  };
  /** The change is already saved: a failed re-read must not be reported as the change failing. */
  const reread = async () => {
    try {
      await onChanged();
    } catch {
      // the next read of the album shows it
    }
  };
  const withdraw = async (member: SharedSpaceMemberResponseDto) => {
    busy = true;
    try {
      await removeSharedSpaceInvitation({ id: album.id, userId: member.user.id });
      invited = invited.filter(({ user }) => user.id !== member.user.id);
      await reread();
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    } finally {
      busy = false;
    }
  };
  /* ---- FL-805: household groups the album is shared with ---- */
  const sharedGroups = $derived(album.groups ?? []);
  /** Who came through which group: the first group that lists them. */
  const viaGroup = $derived.by(() => {
    const result = new Map<string, string>();
    for (const group of sharedGroups) {
      for (const userId of group.userIds) {
        if (!result.has(userId)) {
          result.set(userId, group.id);
        }
      }
    }
    return result;
  });
  const owners = $derived(members.filter(({ role }) => role === AlbumUserRole.Owner));
  const directMembers = $derived(
    members.filter(({ role, user }) => role !== AlbumUserRole.Owner && !viaGroup.has(user.id)),
  );
  const directInvited = $derived(invited.filter(({ user }) => !viaGroup.has(user.id)));
  const peopleVia = (groupId: string): GroupPerson[] => [
    ...members
      .filter(({ user, role }) => role !== AlbumUserRole.Owner && viaGroup.get(user.id) === groupId)
      .map(({ user, role }) => ({ user, role })),
    ...invited
      .filter(({ user }) => viaGroup.get(user.id) === groupId)
      .map(({ user, role }) => ({ user, role, pending: true })),
  ];

  const memberIds = $derived(
    new Set([...album.albumUsers.map(({ user }) => user.id), ...invited.map(({ user }) => user.id)]),
  );
  /** FL-2315: everyone in the group with access, those who had it before the group was given it too. */
  const everyoneIn = (group: AlbumGroupResponseDto): GroupPerson[] => {
    const ids = new Set(group.memberUserIds);
    return [
      ...members
        .filter(({ user, role }) => role !== AlbumUserRole.Owner && ids.has(user.id))
        .map(({ user, role }) => ({ user, role })),
      ...invited.filter(({ user }) => ids.has(user.id)).map(({ user, role }) => ({ user, role, pending: true })),
    ];
  };
  const available = $derived(candidates.filter((user) => !memberIds.has(user.id)));
  const needle = $derived(query.trim().toLowerCase());
  /**
   * The design's invite search (`ShareDialog`): by name or email, never offering a member. FL-1870: an
   * address only matches when it is typed in full, so the list can't be used to find one out piece by piece.
   */
  const matches = $derived(
    available.filter(
      (user) => !needle || user.name.toLowerCase().includes(needle) || user.email.toLowerCase() === needle,
    ),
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

  const kindLabel = $derived(
    album.kind === AlbumKind.Collection
      ? $t('frameleaf_album_kind_collection')
      : album.kind === AlbumKind.Space
        ? $t('frameleaf_album_kind_space')
        : $t('frameleaf_album_kind_album'),
  );

  const roleLabel = (role: AlbumUserRole) =>
    role === AlbumUserRole.Owner
      ? $t('frameleaf_album_role_owner')
      : role === AlbumUserRole.Editor
        ? $t('frameleaf_album_role_editor')
        : $t('frameleaf_album_role_viewer');

  const loadCandidates = async () => {
    if (!isOwner) {
      return;
    }
    loading = true;
    try {
      candidates = (await searchUsers({})).filter((user) => user.id !== currentUserId);
    } catch {
      candidates = [];
    } finally {
      loading = false;
    }
    // The field arrives with the people list: it takes the focus the dialog gave its first control,
    // as the prototype's dialog opens on "Invite someone".
    await tick();
    const active = document.activeElement;
    const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    if (open && inviteInput && !inviteInput.disabled && !typing) {
      inviteInput.focus();
    }
  };

  const loadDescendantCount = async () => {
    const request = ++descendantRequest;
    descendantCount = 0;
    if (!isOwner || album.kind === AlbumKind.Space) {
      return;
    }
    const id = album.id;
    try {
      const response = await getAlbumDescendantCount({ id });
      if (request === descendantRequest && id === album.id) {
        descendantCount = response?.count ?? 0;
      }
    } catch {
      if (request === descendantRequest && id === album.id) {
        descendantCount = 0;
      }
    }
  };

  // Values, not the album object: every re-read gives a new object, and restarting on it would wipe the
  // people ticked, the search and the role, and reload everything after each change made here.
  const albumId = $derived(album.id);
  const albumKind = $derived(album.kind);
  // Also a value: a prop left at its default signals on every change to the props object.
  const openingSection = $derived(section);
  $effect(() => {
    if (!open) {
      return;
    }
    void albumId;
    void albumKind;
    void isOwner;
    const opening = openingSection;

    untrack(() => {
      invitees = [];
      query = '';
      inviteRole = AlbumUserRole.Editor;
      includeSubAlbums = false;
      tab = opening;
      void loadCandidates();
      void loadLinks();
      void loadInvited();
      void loadSpaceSync();
      void loadDescendantCount();
      // FL-998: a space's owner can also add people from linked households.
      const nextHousehold =
        album.kind === AlbumKind.Space && isOwner ? new HouseholdShareState(album.id, onChanged) : undefined;
      household = nextHousehold;
      void nextHousehold?.load();
    });
  });

  /** Only people who can still be invited count; a member added elsewhere drops out of the choice. */
  const chosen = $derived(available.filter(({ id }) => invitees.includes(id)));
  const toggleInvitee = (id: string) => {
    invitees = invitees.includes(id) ? invitees.filter((other) => other !== id) : [...invitees, id];
  };

  const invite = async () => {
    if (chosen.length === 0) {
      return;
    }
    busy = true;
    try {
      const added = await handleInviteAlbumUsers(
        album,
        chosen.map(({ id }) => ({ userId: id, role: inviteRole })),
        { includeSubAlbums: descendantCount > 0 && includeSubAlbums },
      );
      if (added) {
        invitees = [];
        query = '';
        await loadInvited();
        await reread();
      }
    } finally {
      busy = false;
    }
  };

  /* ---- this album's public links ---- */
  let links = $state<SharedLinkResponseDto[]>([]);
  let linksState = $state<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  let editing = $state<{ open: boolean; link?: SharedLinkResponseDto }>({ open: false });

  const loadLinks = async () => {
    if (!isOwner) {
      return;
    }
    linksState = 'loading';
    const id = album.id;
    try {
      const answer = (await getAllSharedLinks({ albumId: id })) ?? [];
      // Another album's links must never be listed here, with their delete buttons.
      if (id === album.id) {
        links = answer;
        linksState = 'ready';
      }
    } catch {
      if (id === album.id) {
        linksState = 'failed';
      }
    }
  };

  /** A child account can't make public links: no Links tab, unless the album has links from before. */
  const hasLinksTab = $derived(isOwner && (!isChildAccount() || links.length > 0));

  const ofThisAlbum = (link: SharedLinkResponseDto) => link.album?.id === album.id;
  const onSharedLinkCreate = (link: SharedLinkResponseDto) => {
    if (!ofThisAlbum(link) || links.some(({ id }) => id === link.id)) {
      return;
    }
    links = [link, ...links];
    void reread();
  };
  const onSharedLinkUpdate = (link: SharedLinkResponseDto) => {
    links = links.map((entry) => (entry.id === link.id ? link : entry));
  };
  const onSharedLinkDelete = (link: SharedLinkResponseDto) => {
    links = links.filter(({ id }) => id !== link.id);
  };

  const addressOf = (link: SharedLinkResponseDto) => (link.slug ? `/s/${link.slug}` : asUrl(link));
  const detailOf = (link: SharedLinkResponseDto) =>
    isLinkExpired(link)
      ? $t('expired')
      : link.expiresAt
        ? $t('frameleaf_sharing.badge_expires', {
            values: { when: relativeTime(link.expiresAt, Date.now(), $locale ?? undefined) },
          })
        : $t('frameleaf_sharing.created_when', {
            values: { when: relativeTime(link.createdAt, Date.now(), $locale ?? undefined) },
          });

  const deleteLink = async (link: SharedLinkResponseDto) => {
    const confirmed = await confirmFrameleaf({
      title: $t('delete_shared_link'),
      prompt: $t('frameleaf_sharing.delete_link_body', { values: { name: linkTarget.name } }),
      confirmText: $t('delete_link'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    try {
      await removeSharedLink({ id: link.id });
      eventManager.emit('SharedLinkDelete', link);
      toastManager.primary($t('deleted_shared_link'));
      await reread();
    } catch (error) {
      handleError(error, $t('errors.unable_to_delete_shared_link'));
    }
  };

  const changeRole = async (userId: string, role: AlbumUserRole) => {
    busy = true;
    try {
      await handleUpdateUserAlbumRole({ albumId: album.id, userId, role });
      await reread();
    } finally {
      busy = false;
    }
  };

  /** FL-2068: whether this member's share also covers the sub-albums, now and later. Their role stays. */
  const changeSubAlbums = async (userId: string, role: AlbumUserRole, includeSubAlbums: boolean) => {
    busy = true;
    try {
      await handleUpdateUserAlbumRole({ albumId: album.id, userId, role, includeSubAlbums });
      await reread();
    } finally {
      busy = false;
    }
  };

  /**
   * Removing a member asks first, as the space's Members panel does. The design removes at once,
   * but re-adding cannot undo it: a shared space member comes back only by accepting a new
   * invitation, so an Undo would not restore what was there.
   */
  let removing = $state<{ open: boolean; user?: UserResponseDto }>({ open: false });

  const remove = async (user: UserResponseDto) => {
    busy = true;
    try {
      await handleRemoveUserFromAlbum(album, user);
      await reread();
    } finally {
      busy = false;
    }
  };

  const linkTarget = $derived({
    type: SharedLinkType.Album,
    albumId: album.id,
    name: album.albumName || $t('unnamed_album'),
    previewAssetIds: album.albumThumbnailAssetId ? [album.albumThumbnailAssetId] : [],
    count: album.assetCount,
    isSpace: album.kind === AlbumKind.Space,
  });
</script>

<OnEvents {onSharedLinkCreate} {onSharedLinkUpdate} {onSharedLinkDelete} />

<Dialog
  title={isOwner ? $t('frameleaf_album_share_title', { values: { kind: kindLabel } }) : $t('frameleaf_albums_members')}
  closeLabel={$t('close')}
  bind:open
>
  {#snippet actions()}
    <!-- Prototype `CollectionShareDialog`: Done closes; every change above is already saved. -->
    <Button variant="primary" onclick={() => (open = false)}>{$t('done')}</Button>
  {/snippet}
  <div class="share">
    {#if hasLinksTab}
      <div
        class="tabs"
        role="tablist"
        tabindex="-1"
        aria-label={$t('frameleaf_album_share_tabs')}
        onkeydown={onTabKeydown}
      >
        {#each ['people', 'links'] as const as id (id)}
          <button
            bind:this={tabButtons[id]}
            type="button"
            role="tab"
            class="tab fl-control"
            id={`album-share-tab-${id}`}
            aria-selected={tab === id}
            aria-controls="album-share-panel"
            tabindex={tab === id ? 0 : -1}
            onclick={() => (tab = id)}
          >
            {id === 'people'
              ? $t('people')
              : links.length > 0
                ? $t('frameleaf_album_share_tab_link_count', { values: { count: links.length } })
                : $t('link')}
          </button>
        {/each}
      </div>
    {/if}
    <div
      class="panel"
      id="album-share-panel"
      role={hasLinksTab ? 'tabpanel' : undefined}
      aria-labelledby={hasLinksTab ? `album-share-tab-${tab}` : undefined}
    >
      {#if isOwner && (tab === 'people' || !hasLinksTab)}
        <section aria-label={$t('invite_people')}>
          {#if loading}
            <!-- The people list at its final size, so the dialog does not jump when it arrives. -->
            <div class="people-loading" aria-busy="true" aria-label={$t('loading')}>
              {#each [0, 1, 2] as row (row)}
                <span class="person-loading">
                  <Skeleton variant="circle" width="1.75rem" height="1.75rem" />
                  <Skeleton variant="text" width="60%" />
                </span>
              {/each}
            </div>
          {:else}
            <div class="invite fl-reveal">
              <label class="field">
                <span>{$t('frameleaf_album_share_invite_label')}</span>
                <input
                  type="search"
                  bind:this={inviteInput}
                  bind:value={query}
                  data-initial-focus
                  placeholder={$t('user_group_share_search')}
                  disabled={busy}
                />
              </label>
              <!-- FL-805: "Your groups", only the groups the owner is in (every group for an administrator, FL-2253). -->
              <UserGroupSharePicker
                albumId={album.id}
                isSpace={album.kind === AlbumKind.Space}
                sharedGroupIds={sharedGroups.map(({ id }) => id)}
                accessUserIds={[...memberIds]}
                {query}
                onChanged={async () => {
                  await loadInvited();
                  await reread();
                }}
              />
              <h3 class="people-heading">{$t('user_group_share_people')}</h3>
              <ul
                class="people"
                role="listbox"
                aria-multiselectable="true"
                use:rovingFocus
                aria-label={$t('frameleaf_album_share_people')}
              >
                {#each matches as user (user.id)}
                  {@const picked = invitees.includes(user.id)}
                  <li>
                    <button type="button" role="option" aria-selected={picked} onclick={() => toggleInvitee(user.id)}>
                      <span class="avatar" aria-hidden="true"><UserAvatar {user} size="sm" /></span>
                      <span class="who">
                        <!-- The name only: nobody's address is shown to someone sharing an album (FL-1743). -->
                        <strong>{user.name}</strong>
                      </span>
                      <!-- An empty ring until ticked, so the row reads as something to choose (FL-1870). -->
                      <span class="pick" class:is-picked={picked} aria-hidden="true">
                        {#if picked}<Icon icon={mdiCheck} size="14" />{/if}
                      </span>
                    </button>
                  </li>
                {:else}
                  <li class="empty-row">
                    {needle ? $t('frameleaf_album_share_no_match') : $t('frameleaf_album_share_everyone')}
                  </li>
                {/each}
              </ul>
              <!-- Nobody left to invite: the switch, role and button would act on no one. -->
              {#if available.length > 0}
                {#if descendantCount > 0}
                  <div class="sub-albums-toggle">
                    <span>
                      <strong>{$t('frameleaf_album_share_include_sub_albums')}</strong>
                      <small id="{dialogIds}-sub-albums-hint">
                        {$t('frameleaf_album_share_include_sub_albums_description')}
                      </small>
                    </span>
                    <Toggle
                      label={$t('frameleaf_album_share_include_sub_albums')}
                      bind:checked={includeSubAlbums}
                      disabled={busy}
                      onLabel={$t('enabled')}
                      offLabel={$t('disabled')}
                      describedBy="{dialogIds}-sub-albums-hint"
                    />
                  </div>
                {/if}
                <div class="invite-row">
                  <label>
                    {$t('role')}
                    <select bind:value={inviteRole} disabled={busy}>
                      <option value={AlbumUserRole.Editor}>{$t('frameleaf_album_role_editor')}</option>
                      <option value={AlbumUserRole.Viewer}>{$t('frameleaf_album_role_viewer')}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    class="primary fl-control"
                    disabled={busy || chosen.length === 0}
                    onclick={() => void invite()}
                  >
                    <span aria-hidden="true"><Icon icon={mdiAccountPlusOutline} size={ICON_SIZE.lg} /></span>
                    {chosen.length > 1
                      ? $t('frameleaf_album_share_invite_count', { values: { count: chosen.length } })
                      : $t('frameleaf_album_share_invite')}
                  </button>
                </div>
              {/if}
            </div>
          {/if}
        </section>
      {/if}

      {#if !hasLinksTab || tab === 'people'}
        {#if household?.loaded}
          <HouseholdSharePicker share={household} />
        {/if}

        <section aria-label={$t('frameleaf_album_share_access')}>
          <h3>{$t('frameleaf_album_share_access')}</h3>
          <ul class="members">
            {#each [...owners, ...directMembers] as member, index (member.user.id)}
              {#if index === owners.length}
                {@render groupRows()}
              {/if}
              {@const self = member.user.id === currentUserId}
              <li>
                <span class="avatar" aria-hidden="true"><UserAvatar user={member.user} size="md" /></span>
                <span class="who">
                  <span class="who-name">
                    <strong>{self ? $t('frameleaf_album_you') : member.user.name}</strong>
                    {#if member.supporter}<SupporterTag />{/if}
                  </span>
                  {#if isOwner && member.role !== AlbumUserRole.Owner && (descendantCount > 0 || member.includeSubAlbums)}
                    <label class="member-sub-albums">
                      <input
                        type="checkbox"
                        checked={!!member.includeSubAlbums}
                        disabled={busy}
                        onchange={(event) =>
                          void changeSubAlbums(member.user.id, member.role, event.currentTarget.checked)}
                      />
                      {$t('frameleaf_album_share_include_sub_albums')}
                    </label>
                  {/if}
                </span>
                {#if member.role === AlbumUserRole.Owner || !isOwner}
                  <span class="role-static">{roleLabel(member.role)}</span>
                {:else}
                  <label class="role">
                    <span class="sr-only">{$t('role')}</span>
                    <select
                      value={member.role}
                      disabled={busy}
                      onchange={(event) => void changeRole(member.user.id, event.currentTarget.value as AlbumUserRole)}
                    >
                      <option value={AlbumUserRole.Editor}>{$t('frameleaf_album_role_editor')}</option>
                      <option value={AlbumUserRole.Viewer}>{$t('frameleaf_album_role_viewer')}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    class="remove icon fl-control"
                    disabled={busy}
                    aria-label={$t('frameleaf_album_share_remove', { values: { name: member.user.name } })}
                    title={$t('frameleaf_album_share_remove', { values: { name: member.user.name } })}
                    onclick={() => (removing = { open: true, user: member.user })}
                  >
                    <Icon icon={mdiClose} size={ICON_SIZE.lg} />
                  </button>
                {/if}
                {#if self && member.role !== AlbumUserRole.Owner}
                  <button
                    type="button"
                    class="remove fl-control"
                    onclick={() => {
                      open = false;
                      onLeave();
                    }}
                  >
                    {$t('leave')}
                  </button>
                {/if}
              </li>
            {/each}
            {#if directMembers.length === 0}
              {@render groupRows()}
            {/if}
            {#each directInvited as member (member.user.id)}
              <li class="invited">
                <span class="avatar" aria-hidden="true"><UserAvatar user={member.user} size="md" /></span>
                <span class="who">
                  <strong>{member.user.name}</strong>
                </span>
                <span class="role-static pending-tag">
                  <Icon icon={mdiClockOutline} size="14" aria-hidden />
                  {$t('frameleaf_spaces_member_pending')}
                </span>
                {#if isOwner}
                  <button
                    type="button"
                    class="remove icon fl-control"
                    disabled={busy}
                    aria-label={$t('frameleaf_spaces_withdraw_for', { values: { name: member.user.name } })}
                    title={$t('frameleaf_spaces_withdraw_for', { values: { name: member.user.name } })}
                    onclick={() => void withdraw(member)}
                  >
                    <Icon icon={mdiClose} size={ICON_SIZE.lg} />
                  </button>
                {/if}
              </li>
            {/each}
            {#if household?.loaded}
              <HouseholdMemberRows share={household} />
            {/if}
          </ul>
          {#if isSpaceContributor && spaceShareLockedLoaded}
            <div class="sub-albums-toggle">
              <span>
                <strong>{$t('frameleaf_spaces_sync_share_locked')}</strong>
                <small id="{dialogIds}-space-share-locked-hint">
                  {spaceShareLocked
                    ? $t('frameleaf_spaces_sync_share_locked_on', {
                        values: { name: album.albumName || $t('unnamed_album') },
                      })
                    : $t('frameleaf_spaces_sync_share_locked_off', {
                        values: { name: album.albumName || $t('unnamed_album') },
                      })}
                </small>
              </span>
              <Toggle
                label={$t('frameleaf_spaces_sync_share_locked')}
                bind:checked={() => spaceShareLocked, () => {}}
                disabled={busy}
                onLabel={$t('enabled')}
                offLabel={$t('disabled')}
                describedBy="{dialogIds}-space-share-locked-hint"
                onChange={(value) => void setSpaceShareLocked(value)}
              />
            </div>
          {/if}
        </section>
      {/if}

      {#if hasLinksTab && tab === 'links'}
        <section aria-label={$t('shared_links')}>
          <h3>{$t('shared_links')}</h3>
          <p class="hint">{$t('frameleaf_album_links_description')}</p>
          {#if linksState === 'loading'}
            <div class="link-loading" aria-busy="true" aria-label={$t('loading')}>
              <Skeleton variant="block" height="var(--fl-control-height)" />
            </div>
          {:else if linksState === 'failed'}
            <InlineError message={$t('frameleaf_sharing.links_load_failed')} onRetry={() => void loadLinks()} compact />
          {:else if links.length > 0}
            <ul class="link-list fl-reveal" aria-label={$t('frameleaf_album_links_list')}>
              {#each links as link (link.id)}
                {@const address = addressOf(link)}
                <li class:expired={isLinkExpired(link)}>
                  <span class="link-text">
                    <strong>{address}</strong>
                    <small>{link.description ? `${link.description} · ${detailOf(link)}` : detailOf(link)}</small>
                  </span>
                  <SharedLinkCopyButton
                    value={asUrl(link)}
                    label={$t('frameleaf_album_links_copy', { values: { address } })}
                  />
                  <button
                    type="button"
                    class="remove icon fl-control"
                    aria-label={$t('frameleaf_album_links_edit', { values: { address } })}
                    title={$t('edit')}
                    onclick={() => (editing = { open: true, link })}
                  >
                    <Icon icon={mdiPencilOutline} size={ICON_SIZE.lg} />
                  </button>
                  <button
                    type="button"
                    class="remove icon fl-control"
                    aria-label={$t('frameleaf_album_links_delete', { values: { address } })}
                    title={$t('delete')}
                    onclick={() => void deleteLink(link)}
                  >
                    <Icon icon={mdiDeleteOutline} size={ICON_SIZE.lg} />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
          <div class="links">
            {#if !isChildAccount()}
              <button type="button" class="fl-control" onclick={() => (linkFormOpen = true)}>
                <span aria-hidden="true"><Icon icon={mdiLinkVariant} size={ICON_SIZE.lg} /></span>
                {links.length > 0 ? $t('frameleaf_album_links_create_another') : $t('create_link')}
              </button>
            {/if}
            {#if links.length > 0}
              <a class="manage fl-control" href={Route.sharedLinks()}>{$t('frameleaf_album_links_all')}</a>
            {/if}
          </div>
        </section>
      {/if}
    </div>
  </div>
</Dialog>

{#snippet groupRows()}
  {#each sharedGroups as group (group.id)}
    <UserGroupAccessRows
      {group}
      people={peopleVia(group.id)}
      everyone={everyoneIn(group)}
      albumId={album.id}
      isSpace={album.kind === AlbumKind.Space}
      canManage={isOwner}
      onSaid={(message) => toastManager.primary(message)}
      onChanged={async () => {
        await loadInvited();
        await reread();
      }}
    />
  {/each}
{/snippet}

<SharedLinkForm bind:open={linkFormOpen} target={linkTarget} />
{#if editing.link}
  <SharedLinkForm bind:open={editing.open} link={editing.link} />
{/if}

{#if removing.user}
  {@const user = removing.user}
  <ConfirmDialog
    title={$t('frameleaf_album_remove_member_title', { values: { name: user.name } })}
    prompt={$t('frameleaf_album_remove_member_body', { values: { name: album.albumName || $t('unnamed_album') } })}
    confirmText={$t('frameleaf_album_remove_member_confirm')}
    danger
    bind:open={removing.open}
    onConfirm={() => remove(user)}
  />
{/if}

<style>
  .share {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    width: min(32rem, 100%);
  }
  .panel {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
  }
  /* collections.css .cl-tabs: two pills over a hairline. */
  .tabs {
    display: flex;
    gap: var(--fl-space-3);
    padding-bottom: var(--fl-space-3);
    border-bottom: 1px solid var(--fl-border);
  }
  .tab {
    padding: 0 var(--fl-space-4);
    border-color: transparent;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .tab[aria-selected='true'] {
    border-color: var(--fl-border);
    background: var(--fl-raised);
    color: var(--fl-text);
    font-weight: 600;
  }
  /* collections.css .cl-subhead: a small sentence-case label, not a shouted eyebrow. */
  h3 {
    margin: 0 0 var(--fl-space-2);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: var(--fl-muted);
  }
  .members {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    max-height: 16rem;
    overflow-y: auto;
  }
  .people-heading {
    margin: var(--fl-space-2) 0 0;
  }
  .members li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .avatar {
    display: inline-flex;
    flex-shrink: 0;
  }
  .who {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .who strong {
    font-size: 0.875rem;
    color: var(--fl-text);
  }
  .who-name {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--fl-space-1) var(--fl-space-2);
    min-width: 0;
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
  .invited .avatar {
    opacity: 0.7;
  }
  .invite {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--fl-muted);
  }
  .people {
    list-style: none;
    margin: 0;
    padding: var(--fl-space-1);
    max-height: 12rem;
    overflow-y: auto;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .people button {
    width: 100%;
    min-height: 44px;
    border: 0;
    background: transparent;
    text-align: start;
    gap: var(--fl-space-3);
  }
  .people button[aria-selected='true'] {
    background: var(--fl-accent-soft);
  }
  .pick {
    display: grid;
    place-items: center;
    flex: none;
    width: 22px;
    height: 22px;
    margin-inline-start: auto;
    border: 1.5px solid var(--fl-muted);
    border-radius: 50%;
    color: var(--fl-accent-text);
  }
  .pick.is-picked {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
  }
  .people-loading {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .person-loading {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .link-loading {
    margin-block-end: var(--fl-space-2);
  }
  .link-list {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
    padding: 0;
    list-style: none;
  }
  .link-list li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding-inline-start: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
  }
  .link-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    padding-block: var(--fl-space-2);
  }
  .link-text strong {
    overflow: hidden;
    color: var(--fl-text);
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    font-size: var(--fl-font-callout);
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link-text small {
    overflow: hidden;
    color: var(--fl-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link-list li.expired .link-text strong {
    color: var(--fl-muted);
    text-decoration: line-through;
  }
  .link-list .remove {
    border-color: transparent;
    background: transparent;
  }
  .empty-row {
    padding: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  /* collections.css .cl-invite-row: Role labelled above a full-width select, Invite at its foot. */
  .invite-row {
    display: flex;
    align-items: flex-end;
    gap: var(--fl-space-3);
  }
  .invite-row label {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--fl-space-2);
    min-width: 0;
    color: var(--fl-muted);
    font-size: 0.75rem;
    font-weight: 600;
  }
  input,
  select {
    width: 100%;
    padding: var(--fl-space-2) var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: inherit;
  }
  .hint {
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: 0.875rem;
  }
  .links {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  button,
  .manage {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: 0 var(--fl-space-3);
    min-height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: inherit;
  }
  .primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .remove {
    color: var(--fl-muted);
  }
  .remove.icon {
    justify-content: center;
    min-width: var(--fl-control-height);
    padding: 0;
  }
  button:disabled {
    opacity: 0.6;
  }
  .member-sub-albums {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: var(--fl-space-2);
    min-height: 1.5rem;
    color: var(--fl-muted);
    font-size: 0.8125rem;
    cursor: pointer;
  }
  .member-sub-albums input {
    flex: none;
    width: 1rem;
    height: 1rem;
    min-height: 0;
    padding: 0;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .sub-albums-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
  }
  .sub-albums-toggle > span {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .sub-albums-toggle strong {
    font-size: var(--fl-font-small);
    font-weight: 600;
    color: var(--fl-text);
  }
  .sub-albums-toggle small {
    font-size: 0.75rem;
    color: var(--fl-muted);
    line-height: 1.4;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
