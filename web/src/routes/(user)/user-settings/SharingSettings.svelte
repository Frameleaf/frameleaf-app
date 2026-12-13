<script lang="ts">
  /**
   * People & sharing in plain words (FL-368), after the approved prototype
   * (`settings-v2/server/sharing.jsx`): who you share with as one answer, partner libraries with a
   * sentence each way, sharing face recognition with family, the account's sharing groups, and, for
   * an administrator, whether people can find each other when sharing.
   *
   * Everything the page did before is kept: partners and how far the first copy has come (FL-326),
   * recognition group members, leaving, invitations sent and received (review with the group's
   * members, accept, decline, cancel) and starting face recognition again. That last action erases
   * every name, so it sits behind "Advanced", says so where it sits, and needs a tick before it runs.
   *
   * ACCOUNT-P2 added the prototype's "Suggest matching people in shared Spaces" (an account
   * preference, with the Save bar) and, once a partner shares with you, the line saying their photos
   * arrive as your own copies. The library's View menu shows or hides those copies on the timeline,
   * and "Show partner albums" here keeps the albums a partner shared in the album list or out of it.
   *
   * FL-784 (prototype notes/sharing-scope): each partner row says what that partner receives on a chip
   * that opens the scope sheet, adding a partner ends in the same sheet, and someone who shares with
   * you has a link to what they share, read only.
   *
   * Left out because the app cannot do it yet: removing someone else from a recognition group.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PartnerPersonPicker from '$lib/components/frameleaf/PartnerPersonPicker.svelte';
  import PartnerScopeChip from '$lib/components/frameleaf/PartnerScopeChip.svelte';
  import PartnerScopeReadOnly from '$lib/components/frameleaf/PartnerScopeReadOnly.svelte';
  import PartnerScopeSheet from '$lib/components/frameleaf/PartnerScopeSheet.svelte';
  import RecipientGroupsDialog from '$lib/components/frameleaf/RecipientGroupsDialog.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { summaryOfScope } from '$lib/frameleaf/partner-scope';
  import { backfillProgress } from '$lib/frameleaf/partner-sharing';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import {
    LINK_EXPIRY_NONE,
    linkExpiryChoices,
    linkExpiryFromValue,
    linkExpiryValue,
  } from '$lib/frameleaf/link-expiry';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { findUserByAddress, isFullAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import { handleError } from '$lib/utils/handle-error';
  import {
    acceptClusterGroupRequest,
    clusterGroupRegeneratePeople,
    createClusterGroupRequest,
    createPartner,
    deleteClusterGroupRequest,
    getClusterGroupRequests,
    getClusterGroupRequestsForGroup,
    getClusterGroupUsers,
    getMyUser,
    getPartners,
    getRecipientGroups,
    isHttpError,
    leaveClusterGroup,
    PartnerDirection,
    PartnerScopeMode,
    removePartner,
    searchUsers,
    updatePartnerScope,
    type ClusterGroupRequestResponseDto,
    type PartnerResponseDto,
    type PartnerScopeUpdateDto,
    type RecipientGroupResponseDto,
    type UserResponseDto,
    UserVisibility,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiAccountHeartOutline,
    mdiAccountMultipleOutline,
    mdiAccountPlusOutline,
    mdiHomeGroup,
    mdiImageFrame,
    mdiImageMultipleOutline,
    mdiLinkVariant,
  } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { locale, t, type Translations } from 'svelte-i18n';

  type PartnerSharing = {
    user: UserResponseDto;
    sharedByMe: boolean;
    sharedWithMe: boolean;
    /** The first copy of my library into theirs (FL-326). */
    backfill?: PartnerResponseDto['backfill'];
    /** FL-784: what my library sends them. */
    scope?: PartnerResponseDto['scope'];
    /** FL-784: what their library sends me. */
    theirScope?: PartnerResponseDto['scope'];
    /** How many items in your library are copies from them; left out by an older server. */
    received?: number;
  };

  let alive = true;
  const isCurrentSession = authManager.captureSession();
  const isCurrentView = () => alive && isCurrentSession();
  onDestroy(() => {
    alive = false;
    dialogGeneration++;
  });

  // FL-784: the scope sheet (what a partner receives) and the read-only view of what one shares with you.
  let scopeSheet = $state<{ partner: { id: string; name: string }; adding: boolean } | null>(null);
  let scopeSheetOpen = $state(false);
  let receiving = $state<PartnerSharing | null>(null);
  let receivingOpen = $state(false);
  const openScopeSheet = (partner: { id: string; name: string }, adding: boolean) => {
    if (!isCurrentView()) {
      return;
    }
    scopeSheet = { partner: { id: partner.id, name: partner.name }, adding };
    scopeSheetOpen = true;
  };
  let clusterGroupId: string = $state('');
  let members: UserResponseDto[] = $state([]);
  let sentRequests: ClusterGroupRequestResponseDto[] = $state([]);
  let receivedRequests: ClusterGroupRequestResponseDto[] = $state([]);
  let accounts: UserResponseDto[] = $state([]);
  // The accounts to add or invite load on their own, so a recognition group that fails to load
  // never blocks adding a partner.
  let accountsStatus = $state<'loading' | 'loaded' | 'error'>('loading');
  const byId = $derived(Object.fromEntries(accounts.map((user) => [user.id, user])));
  let partners: PartnerSharing[] = $state([]);
  let notice = $state('');

  const me = $derived(authManager.user.id);
  const canLeave = $derived(members.length > 1);

  // ACCOUNT-P2: the page's account switch, saved with the Save bar.
  const sharingPreferences = createOwnPreferencesDraft(['people.suggestInSpaces', 'albums.showPartnerAlbums']);

  const inviteChoices = $derived(
    accounts.filter(
      (user) =>
        user.id !== me &&
        members.every(({ id }) => id !== user.id) &&
        sentRequests.every(({ userId }) => userId !== user.id),
    ),
  );
  const partnerChoices = $derived(
    accounts.filter((user) => user.id !== me && partners.every((p) => !(p.user.id === user.id && p.sharedByMe))),
  );
  /**
   * FL-865: "Who people can see when sharing". A member on a server that lists nobody is told so; they
   * (and anyone with no one listed) still add a partner or invite someone by typing their exact email.
   */
  const visibility = $derived(serverConfigManager.value.userVisibility ?? UserVisibility.SharedWith);
  const nobodyListed = $derived(!authManager.user.isAdmin && visibility === UserVisibility.Nobody);
  /**
   * Why nobody is offered to add as a partner, said under the section's heading. Only where the list
   * holds everyone: otherwise an empty list says nothing about who else has an account.
   */
  const listsEveryone = $derived(authManager.user.isAdmin || visibility === UserVisibility.Everyone);
  const partnerAddReason = $derived(
    !listsEveryone || accountsStatus !== 'loaded' || partnerChoices.length > 0
      ? ''
      : accounts.some((user) => user.id !== me)
        ? $t('frameleaf_sharing_partner_add_none')
        : $t('frameleaf_sharing_partner_add_alone'),
  );

  type DialogState =
    | { kind: 'invite'; userId: string }
    | { kind: 'partner-add'; userId: string }
    | { kind: 'erase'; sure: boolean }
    | { kind: 'review'; request: ClusterGroupRequestResponseDto; members?: UserResponseDto[] };
  let dialog = $state<DialogState | null>(null);
  let dialogOpen = $state(false);
  let working = $state(false);
  let dialogGeneration = 0;
  $effect(() => {
    if (!dialogOpen) {
      dialog = null;
      dialogGeneration++;
    }
  });
  const openDialog = (next: DialogState) => {
    if (!isCurrentView()) {
      return;
    }
    dialogGeneration++;
    dialog = next;
    address = '';
    dialogOpen = true;
  };
  const name = (user?: UserResponseDto, fallback = '') => user?.name ?? fallback;

  /**
   * FL-784: who the add-partner chooser lists. "Share my library" on the row of a partner who shares with
   * you opens it with them picked, so they are listed even where the server lists nobody.
   */
  const partnerPickList = $derived.by(() => {
    const picked = dialog?.kind === 'partner-add' ? dialog.userId : '';
    const partner = partners.find((p) => p.user.id === picked && !p.sharedByMe)?.user;
    return partner && partnerChoices.every((user) => user.id !== partner.id)
      ? [...partnerChoices, partner]
      : partnerChoices;
  });

  /** Who the open invite or partner dialog can pick. */
  const dialogChoices = $derived(
    dialog?.kind === 'invite' ? inviteChoices : dialog?.kind === 'partner-add' ? partnerChoices : [],
  );
  // FL-865: the dialog's "exact email" field. While it holds text, nobody is chosen until a whole address
  // finds someone the dialog can pick (not you, a member or a partner), so Confirm never acts on whoever
  // the list had chosen before. The person found joins the list.
  let address = $state('');
  let addressNote = $state<'' | 'none' | 'taken'>('');
  const pickingDialog = () => (dialog?.kind === 'invite' || dialog?.kind === 'partner-add' ? dialog : undefined);
  $effect(() => {
    const typed = address.trim().toLowerCase();
    untrack(() => {
      addressNote = '';
      if (!typed) {
        return;
      }
      const picking = pickingDialog();
      if (picking) {
        picking.userId = '';
      }
      if (!isFullAddress(typed)) {
        return;
      }
      void findUserByAddress(typed).then((found) => {
        if (typed !== address.trim().toLowerCase()) {
          return;
        }
        if (!found) {
          addressNote = 'none';
          return;
        }
        if (found.id !== me) {
          accounts = withAddressMatch(accounts, found);
        }
        const open = pickingDialog();
        if (open && dialogChoices.some(({ id }) => id === found.id)) {
          open.userId = found.id;
        } else {
          addressNote = 'taken';
        }
      });
    });
  });

  onMount(async () => {
    await Promise.all([refresh(), refreshPartners(), loadAccounts(), loadGroups()]);
  });

  // The account's sharing groups: a shortcut for picking people, managed in their own dialog.
  let groups = $state<RecipientGroupResponseDto[] | null>(null);
  let groupsOpen = $state(false);
  let groupsFailed = $state(false);
  let groupsRetrying = $state(false);
  let groupsRequest = 0;
  /**
   * The page asks for four things at once on arrival. When the server is briefly busy (seen in the
   * audit as a burst of 500s across endpoints while its job queues could not be read), the one call
   * that lands in that moment failed and left "Manage groups" dead behind a toast for the rest of the
   * visit. A failure the server calls temporary (5xx, or no answer) is asked once more after a pause;
   * if that fails too, the section says so with Try again instead of a toast.
   */
  const transient = (error: unknown) => !isHttpError(error) || error.status >= 500;
  const loadGroups = async () => {
    if (!isCurrentView()) {
      return;
    }
    const request = ++groupsRequest;
    const current = () => isCurrentView() && request === groupsRequest;
    groupsRetrying = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await getRecipientGroups();
        if (current()) {
          groups = result;
          groupsFailed = false;
          groupsRetrying = false;
        }
        return;
      } catch (error) {
        if (!current()) {
          return;
        }
        if (attempt === 0 && transient(error)) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!current()) {
            return;
          }
          continue;
        }
        groupsFailed = true;
        groupsRetrying = false;
        return;
      }
    }
  };

  // Server-wide sharing settings an administrator changes here (saved with the settings bar). FL-865: who
  // people can see when sharing is chosen on Users; this page says what it is and links there.
  const settingsDraft = getSystemConfigDraft();
  const visibilityWords = $derived(
    {
      [UserVisibility.Everyone]: $t('frameleaf_user_visibility_everyone'),
      [UserVisibility.SharedWith]: $t('frameleaf_user_visibility_shared'),
      [UserVisibility.Nobody]: $t('frameleaf_user_visibility_nobody'),
    }[settingsDraft?.draft.server.userVisibility ?? visibility],
  );

  const listFormat = $derived(new Intl.ListFormat($locale ?? 'en', { style: 'long', type: 'conjunction' }));
  const list = (names: string[]) => listFormat.format(names);
  const mine = $derived(partners.filter((partner) => partner.sharedByMe).map((partner) => partner.user.name));
  const theirs = $derived(partners.filter((partner) => partner.sharedWithMe).map((partner) => partner.user.name));
  const family = $derived(members.filter((user) => user.id !== me));
  const invitation = $derived(receivedRequests[0]);

  const hero = $derived.by(() => {
    if (invitation) {
      return {
        tone: 'warn' as const,
        icon: mdiAccountHeartOutline,
        title: $t('frameleaf_sharing_hero_invited'),
        body: $t('frameleaf_sharing_hero_invited_body'),
      };
    }
    if (mine.length + theirs.length + family.length === 0) {
      return {
        tone: 'quiet' as const,
        icon: mdiAccountMultipleOutline,
        title: $t('frameleaf_sharing_hero_none'),
        body: $t('frameleaf_sharing_hero_none_body'),
      };
    }
    const parts = [
      mine.length > 0 && theirs.length > 0
        ? $t('frameleaf_sharing_hero_theirs_too', { values: { count: theirs.length, names: list(theirs) } })
        : '',
      mine.length === 0 && theirs.length > 0 ? $t('frameleaf_sharing_hero_not_mine') : '',
      // The other way round: the people you share with don't share theirs (the body is never empty).
      mine.length > 0 && theirs.length === 0
        ? $t('frameleaf_sharing_hero_not_theirs', { values: { count: mine.length, names: list(mine) } })
        : '',
      family.length > 0
        ? $t('frameleaf_sharing_hero_family', { values: { names: list(family.map((user) => user.name)) } })
        : '',
    ];
    return {
      tone: 'good' as const,
      icon: mdiAccountMultipleOutline,
      title:
        mine.length > 0
          ? $t('frameleaf_sharing_hero_mine', { values: { names: list(mine) } })
          : theirs.length > 0
            ? $t('frameleaf_sharing_hero_theirs', { values: { count: theirs.length, names: list(theirs) } })
            : $t('frameleaf_sharing_hero_family_only', { values: { names: list(family.map((user) => user.name)) } }),
      body: parts.filter(Boolean).join(' '),
    };
  });

  let accountsRequest = 0;
  const loadAccounts = async () => {
    if (!isCurrentView()) {
      return;
    }
    const request = ++accountsRequest;
    const current = () => isCurrentView() && request === accountsRequest;
    accountsStatus = 'loading';
    try {
      const result = await searchUsers({});
      if (current()) {
        accounts = result;
        accountsStatus = 'loaded';
      }
    } catch (error) {
      if (current()) {
        accountsStatus = 'error';
        handleError(error, $t('frameleaf_people_sharing.accounts_error'));
      }
    }
  };

  let groupRefreshRequest = 0;
  const refresh = async () => {
    if (!isCurrentView()) {
      return;
    }
    const request = ++groupRefreshRequest;
    const current = () => isCurrentView() && request === groupRefreshRequest;
    try {
      const { clusterGroupId: id } = await getMyUser();
      if (!current()) {
        return;
      }

      const [groupUsers, sent, received] = await Promise.all([
        getClusterGroupUsers({ id }),
        getClusterGroupRequestsForGroup({ id }),
        getClusterGroupRequests(),
      ]);

      if (current()) {
        clusterGroupId = id;
        members = groupUsers;
        sentRequests = sent;
        receivedRequests = received;
      }
    } catch (error) {
      if (current()) {
        handleError(error, $t('errors.unable_to_load_cluster_group'));
      }
    }
  };

  let partnerRefreshRequest = 0;
  const refreshPartners = async () => {
    if (!isCurrentView()) {
      return;
    }
    const request = ++partnerRefreshRequest;
    const current = () => isCurrentView() && request === partnerRefreshRequest;
    let sharedBy: PartnerResponseDto[];
    let sharedWith: PartnerResponseDto[];
    try {
      [sharedBy, sharedWith] = await Promise.all([
        getPartners({ direction: PartnerDirection.SharedBy }),
        // FL-784: with how many of their items are already in your library, which only this page shows
        getPartners({ direction: PartnerDirection.SharedWith, withReceivedCount: true }),
      ]);
    } catch (error) {
      if (current()) {
        handleError(error, $t('frameleaf_people_sharing.partners_error'));
      }
      return;
    }
    if (!current()) {
      return;
    }

    const next: PartnerSharing[] = sharedBy.map((candidate) => ({
      user: candidate,
      sharedByMe: true,
      sharedWithMe: false,
      backfill: candidate.backfill,
      scope: candidate.scope,
    }));
    for (const candidate of sharedWith) {
      const existing = next.find((p) => p.user.id === candidate.id);
      if (existing) {
        existing.sharedWithMe = true;
        existing.theirScope = candidate.scope;
        existing.received = candidate.receivedCount;
      } else {
        next.push({
          user: candidate,
          sharedByMe: false,
          sharedWithMe: true,
          theirScope: candidate.scope,
          received: candidate.receivedCount,
        });
      }
    }
    partners = next;
  };

  const run = async (action: () => Promise<unknown>, done: string, errorKey: Translations) => {
    if (!isCurrentView() || working) {
      return false;
    }
    working = true;
    try {
      await action();
      if (!isCurrentSession()) {
        return false;
      }
      if (alive) {
        notice = done;
      }
      return true;
    } catch (error) {
      if (isCurrentView()) {
        handleError(error, $t(errorKey));
      }
      return false;
    } finally {
      if (isCurrentView()) {
        working = false;
      }
    }
  };

  const confirmDialog = async () => {
    if (!dialog || !isCurrentView() || working) {
      return;
    }
    const current = dialog;
    const generation = dialogGeneration;
    const groupId = clusterGroupId;
    let ok: boolean;
    switch (current.kind) {
      case 'invite': {
        ok = await run(
          () =>
            createClusterGroupRequest({
              id: groupId,
              clusterGroupRequestCreateDto: { userId: current.userId },
            }),
          $t('frameleaf_people_sharing.invitation_sent'),
          'errors.something_went_wrong',
        );
        await refresh();
        break;
      }
      case 'partner-add': {
        // FL-784: nothing is shared yet; what they receive is chosen next, and that step shares.
        const chosen = byId[current.userId] ?? partners.find((partner) => partner.user.id === current.userId)?.user;
        if (!chosen) {
          return;
        }
        dialogOpen = false;
        openScopeSheet(chosen, true);
        return;
      }
      case 'erase': {
        ok = await run(
          () => clusterGroupRegeneratePeople({ id: groupId }),
          $t('frameleaf_sharing_erase_started'),
          'errors.something_went_wrong',
        );
        break;
      }
      default: {
        ok = await run(
          () => acceptClusterGroupRequest({ id: current.request.id }),
          $t('frameleaf_people_sharing.invitation_accepted'),
          'errors.something_went_wrong',
        );
        await refresh();
      }
    }
    if (ok && isCurrentView() && generation === dialogGeneration) {
      dialogOpen = false;
    }
  };

  /** FL-784: the scope sheet's Save. Adding a partner shares with the scope in one step. */
  const saveScope = async (scope: PartnerScopeUpdateDto) => {
    if (!scopeSheet) {
      return false;
    }
    const { partner, adding } = scopeSheet;
    const everything = scope.mode === PartnerScopeMode.Everything;
    const values = { name: partner.name };
    const ok = await run(
      () =>
        adding
          ? createPartner({ partnerCreateDto: { sharedWithId: partner.id, scope } })
          : updatePartnerScope({ id: partner.id, partnerScopeUpdateDto: scope }),
      adding
        ? $t(everything ? 'partner_scope_added_everything' : 'partner_scope_added_chosen', { values })
        : $t(everything ? 'partner_scope_saved_everything' : 'partner_scope_saved_chosen', { values }),
      adding ? 'errors.unable_to_add_partners' : 'partner_scope_save_failed',
    );
    await refreshPartners();
    return ok;
  };

  const reviewInvitation = async (request: ClusterGroupRequestResponseDto) => {
    openDialog({ kind: 'review', request });
    const generation = dialogGeneration;
    if (!isCurrentView()) {
      return;
    }
    try {
      const groupMembers = await getClusterGroupUsers({ id: request.clusterGroupId });
      if (
        isCurrentView() &&
        generation === dialogGeneration &&
        dialog?.kind === 'review' &&
        dialog.request.id === request.id
      ) {
        dialog = { ...dialog, members: groupMembers };
      }
    } catch (error) {
      if (isCurrentView() && generation === dialogGeneration) {
        handleError(error, $t('errors.unable_to_load_cluster_group'));
      }
    }
  };

  const deleteRequest = async (request: ClusterGroupRequestResponseDto, done: string) => {
    await run(() => deleteClusterGroupRequest({ id: request.id }), done, 'errors.something_went_wrong');
    await refresh();
  };

  const leave = async () => {
    const groupId = clusterGroupId;
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_sharing_leave_title'),
      prompt: $t('frameleaf_sharing_leave_prompt'),
      confirmText: $t('frameleaf_people_sharing.leave_action'),
      danger: true,
    });
    if (confirmed && isCurrentView() && groupId === clusterGroupId) {
      await run(
        () => leaveClusterGroup({ id: groupId }),
        $t('frameleaf_people_sharing.left'),
        'errors.unable_to_leave_cluster_group',
      );
      await refresh();
    }
  };

  const stopSharing = async (partner: PartnerSharing) => {
    const userId = me;
    const partnerId = partner.user.id;
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_sharing_stop_title', { values: { name: partner.user.name } }),
      prompt: $t('frameleaf_people_sharing.stop_prompt', { values: { name: partner.user.name } }),
      confirmText: $t('frameleaf_people_sharing.stop_action'),
      danger: true,
    });
    if (confirmed && isCurrentView()) {
      const stopped = await run(
        () => removePartner({ id: partnerId }),
        $t('frameleaf_people_sharing.stopped'),
        'errors.unable_to_remove_partner',
      );
      if (stopped) {
        // FL-54: this tab's open pages drop the partner at once, as the server tells other tabs.
        eventManager.emit('PartnerRevoke', { sharedById: userId, sharedWithId: partnerId });
      }
      await refreshPartners();
    }
  };

  const dialogTitle = $derived(
    dialog?.kind === 'invite'
      ? $t('frameleaf_sharing_invite_title')
      : dialog?.kind === 'partner-add'
        ? $t('frameleaf_sharing_partner_add_title')
        : dialog?.kind === 'erase'
          ? $t('frameleaf_sharing_erase_title')
          : $t('frameleaf_sharing_review_title'),
  );
  /** Whose named people starting again erases: everyone in the recognition group. */
  const eraseWho = $derived(
    family.length > 0
      ? $t('frameleaf_sharing_erase_who_group', {
          values: { names: list([$t('frameleaf_sharing_you'), ...family.map((user) => user.name)]) },
        })
      : $t('frameleaf_sharing_erase_who_alone'),
  );
  const selectId = $props.id();
  const serverExpiry = $derived(settingsDraft?.draft.sharedLinks?.defaultExpiryDays ?? null);
  const count = (value: number) => formatCount(value, $locale ?? 'en-US');
  const progressLabel = (progress: NonNullable<ReturnType<typeof backfillProgress>>) =>
    progress.state === 'running'
      ? $t('frameleaf_partner_sharing.progress_running', {
          values: { done: count(Math.min(progress.done, progress.total)), total: count(progress.total) },
        })
      : progress.state === 'done'
        ? $t('frameleaf_partner_sharing.progress_done', { values: { total: count(progress.total) } })
        : progress.state === 'stopped'
          ? $t('frameleaf_partner_sharing.progress_stopped', { values: { done: count(progress.done) } })
          : $t('frameleaf_partner_sharing.progress_queued');
</script>

<KitPage>
  <Said message={notice} onDismiss={() => (notice = '')} />

  <Hero
    tone={hero.tone}
    icon={hero.icon}
    title={hero.title}
    body={hero.body}
    label={$t('frameleaf_sharing_hero_label')}
  >
    {#snippet actions()}
      {#if invitation}
        <Button variant="primary" onclick={() => reviewInvitation(invitation)}>
          {$t('frameleaf_sharing_review_action')}
        </Button>
        <Button
          disabled={working}
          onclick={() => deleteRequest(invitation, $t('frameleaf_people_sharing.invitation_declined'))}
        >
          {$t('frameleaf_people_sharing.decline')}
        </Button>
      {/if}
    {/snippet}
  </Hero>

  {#if nobodyListed}
    <Notice tone="info" title={$t('frameleaf_user_visibility_nobody_notice_title')}>
      {$t('frameleaf_user_visibility_nobody_notice_body')}
    </Notice>
  {/if}

  <Section
    title={$t('frameleaf_people_sharing.partners_title')}
    description="{$t('frameleaf_sharing_partners_description')} {$t('partner_scope_section_note')}"
  >
    {#snippet action()}
      <span class="held-action">
        <Button disabled={accountsStatus !== 'loaded'} onclick={() => openDialog({ kind: 'partner-add', userId: '' })}>
          <Icon icon={mdiAccountPlusOutline} size="18" aria-hidden={true} />
          {$t('frameleaf_sharing_partner_add')}
        </Button>
      </span>
    {/snippet}
    {#if partnerAddReason}
      <p class="hint">{partnerAddReason}</p>
    {/if}
    {#if accountsStatus === 'error'}
      <div class="pad">
        <InlineError compact message={$t('frameleaf_people_sharing.accounts_error')} onRetry={loadAccounts} />
      </div>
    {/if}
    {#if partners.length > 0}
      <ItemList>
        {#each partners as partner (partner.user.id)}
          {@const name = partner.user.name}
          {@const progress = partner.sharedByMe ? backfillProgress(partner.backfill) : undefined}
          {@const theirsNote =
            partner.theirScope?.mode === PartnerScopeMode.Chosen
              ? $t('partner_scope_theirs_part', { values: { name } })
              : $t('frameleaf_sharing_partner_theirs', { values: { name } })}
          {#snippet seeTheirs()}
            <TextLink
              onclick={() => {
                receiving = partner;
                receivingOpen = true;
              }}
            >
              {$t('partner_scope_see_theirs', { values: { name } })}
            </TextLink>
          {/snippet}
          <Item
            {name}
            detail={partner.user.email}
            tone={partner.sharedByMe ? 'good' : 'off'}
            status={partner.sharedByMe
              ? $t('frameleaf_sharing_partner_mine', { values: { name } })
              : $t('frameleaf_sharing_partner_not_mine', { values: { name } })}
            note={partner.sharedWithMe
              ? partner.received === undefined
                ? theirsNote
                : `${theirsNote} · ${$t('partner_scope_theirs_copied', { values: { count: partner.received } })}`
              : $t('frameleaf_sharing_partner_not_theirs', { values: { name } })}
            noteAction={partner.sharedWithMe ? seeTheirs : undefined}
          >
            {#snippet media()}<UserAvatar user={partner.user} size="md" noTitle />{/snippet}
            {#snippet measure()}
              {#if partner.sharedByMe}
                {@const summary = summaryOfScope(partner.scope, $t, $locale ?? undefined)}
                <div class="receives">
                  <small>{$t('partner_scope_title', { values: { name } })}</small>
                  <PartnerScopeChip
                    {summary}
                    everything={(partner.scope?.mode ?? PartnerScopeMode.Everything) === PartnerScopeMode.Everything}
                    label={$t('partner_scope_row_change', { values: { name, summary } })}
                    onclick={() => openScopeSheet(partner.user, false)}
                  />
                </div>
              {/if}
              {#if progress}
                <div class="progress" data-state={progress.state}>
                  <div
                    role="progressbar"
                    aria-label={$t('frameleaf_partner_sharing.progress_label')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress.percent}
                  >
                    <span style:width="{progress.percent}%"></span>
                  </div>
                  <small>{progressLabel(progress)}</small>
                </div>
              {/if}
            {/snippet}
            {#snippet action()}
              {#if partner.sharedByMe}
                <Button
                  disabled={working}
                  label={$t('frameleaf_sharing_partner_stop_label', { values: { name } })}
                  onclick={() => stopSharing(partner)}
                >
                  {$t('frameleaf_people_sharing.stop_action')}
                </Button>
              {:else}
                <Button
                  variant="primary"
                  disabled={working}
                  label={$t('frameleaf_sharing_partner_share_label', { values: { name } })}
                  onclick={() => openDialog({ kind: 'partner-add', userId: partner.user.id })}
                >
                  {$t('frameleaf_sharing_partner_share')}
                </Button>
              {/if}
            {/snippet}
          </Item>
        {/each}
      </ItemList>
    {:else}
      <p class="hint">{$t('frameleaf_sharing_partners_empty')}</p>
    {/if}
    <!-- ACCOUNT-P2: once someone shares with you, where their photos go (partner sharing v2, FL-326:
         your own copies). As the prototype's partner card. -->
    {#if theirs.length > 0}
      <p class="hint">{$t('frameleaf_sharing_partner_copies_note')}</p>
    {/if}
    <Row label={$t('frameleaf_sharing_partner_albums')} help={$t('frameleaf_sharing_partner_albums_help')}>
      <Switch
        label={$t('frameleaf_sharing_partner_albums')}
        checked={sharingPreferences.draft['albums.showPartnerAlbums']}
        onChange={(value) => sharingPreferences.set('albums.showPartnerAlbums', value)}
      />
    </Row>
  </Section>

  <Section title={$t('frameleaf_sharing_family_title')} description={$t('frameleaf_sharing_family_description')}>
    {#snippet action()}
      <Button
        disabled={accountsStatus !== 'loaded'}
        onclick={() => openDialog({ kind: 'invite', userId: inviteChoices[0]?.id ?? '' })}
      >
        <Icon icon={mdiAccountPlusOutline} size="18" aria-hidden={true} />
        {$t('frameleaf_sharing_invite')}
      </Button>
    {/snippet}
    <ItemList>
      {#each members as user (user.id)}
        {#if user.id === me}
          <Item
            name={$t('frameleaf_sharing_member_you', { values: { name: user.name } })}
            detail={user.email}
            tone={family.length > 0 ? 'good' : 'off'}
            status={family.length > 0 ? $t('frameleaf_sharing_member_sharing') : $t('frameleaf_sharing_member_alone')}
            note={family.length > 0
              ? $t('frameleaf_sharing_member_with', { values: { names: list(family.map((item) => item.name)) } })
              : $t('frameleaf_sharing_member_alone_note')}
          >
            {#snippet media()}<UserAvatar {user} size="md" noTitle />{/snippet}
            {#snippet action()}
              {#if canLeave}
                <Button disabled={working} onclick={leave}>{$t('frameleaf_sharing_leave')}</Button>
              {/if}
            {/snippet}
          </Item>
        {:else}
          <Item
            name={user.name}
            detail={user.email}
            tone="good"
            status={$t('frameleaf_sharing_member_same')}
            note={$t('frameleaf_sharing_member_no_photos')}
          >
            {#snippet media()}<UserAvatar {user} size="md" noTitle />{/snippet}
          </Item>
        {/if}
      {/each}
      {#each sentRequests as request (request.id)}
        {@const invited = byId[request.userId]}
        <Item
          icon={mdiAccountHeartOutline}
          quiet
          name={name(invited, $t('frameleaf_sharing_invited_someone'))}
          detail={invited?.email}
          status={$t('frameleaf_sharing_invited_waiting')}
          note={$t('frameleaf_sharing_invited_note')}
        >
          {#snippet action()}
            <Button
              disabled={working}
              onclick={() => deleteRequest(request, $t('frameleaf_people_sharing.invitation_cancelled'))}
            >
              {$t('frameleaf_people_sharing.cancel_invitation')}
            </Button>
          {/snippet}
        </Item>
      {/each}
    </ItemList>
    <Row label={$t('frameleaf_sharing_suggest_spaces')} help={$t('frameleaf_sharing_suggest_spaces_help')}>
      <Switch
        label={$t('frameleaf_sharing_suggest_spaces')}
        checked={sharingPreferences.draft['people.suggestInSpaces']}
        onChange={(value) => sharingPreferences.set('people.suggestInSpaces', value)}
      />
    </Row>
    <Advanced>
      <Row
        label={$t('frameleaf_sharing_erase_label')}
        help={$t('frameleaf_sharing_erase_help', { values: { who: eraseWho } })}
      >
        <Button
          variant="danger"
          disabled={working || !clusterGroupId}
          onclick={() => openDialog({ kind: 'erase', sure: false })}
        >
          {$t('frameleaf_sharing_erase_open')}
        </Button>
      </Row>
    </Advanced>
  </Section>

  <Section title={$t('frameleaf_sharing_groups_title')} description={$t('frameleaf_sharing_groups_description')}>
    {#snippet action()}
      <Button disabled={groups === null} onclick={() => (groupsOpen = true)}>
        {$t('frameleaf_sharing_groups_manage')}
      </Button>
    {/snippet}
    {#if groupsFailed}
      <div class="pad">
        <InlineError
          compact
          message={$t('frameleaf_sharing_groups_error')}
          onRetry={loadGroups}
          retrying={groupsRetrying}
        />
      </div>
    {/if}
    {#if groups && groups.length > 0}
      <ItemList>
        {#each groups as group (group.id)}
          <Item
            icon={mdiAccountGroupOutline}
            quiet
            name={group.name}
            detail={list(group.users.map((user) => user.name))}
            status={$t('frameleaf_sharing_groups_count', { values: { count: group.users.length } })}
          />
        {/each}
      </ItemList>
    {:else if groups}
      <p class="hint">{$t('frameleaf_sharing_groups_empty')}</p>
    {/if}
  </Section>

  <Section title={$t('frameleaf_sharing_also_title')}>
    <Links
      stacked
      rows={[
        {
          icon: mdiImageMultipleOutline,
          title: $t('frameleaf_sharing_also_spaces'),
          body: $t('frameleaf_sharing_also_spaces_body'),
          href: Route.sharing(),
        },
        {
          icon: mdiLinkVariant,
          title: $t('frameleaf_sharing_also_links'),
          body: $t('frameleaf_sharing_also_links_body'),
          href: Route.sharedLinks(),
        },
        // FL-2021: the household's photo frames.
        {
          icon: mdiImageFrame,
          title: $t('frameleaf_frames_title'),
          body: $t('frameleaf_frames_row_body'),
          href: commandCenterUrl('sharing', 'frames'),
        },
        // FL-998: an administrator's way to Linked households.
        ...(authManager.user.isAdmin
          ? [
              {
                icon: mdiHomeGroup,
                title: $t('frameleaf_households_title'),
                body: $t('frameleaf_households_description'),
                href: commandCenterUrl('sharing', 'households'),
              },
            ]
          : []),
      ]}
    />
  </Section>

  {#if settingsDraft}
    <Section title={$t('frameleaf_sharing_server_title')} description={$t('frameleaf_sharing_server_description')}>
      <!-- FL-865: chosen on Users (prototype sharing.jsx "Who people can see when sharing"). -->
      <Row label={$t('frameleaf_user_visibility_title')} help={visibilityWords}>
        <TextLink href={Route.users()}>{$t('frameleaf_user_visibility_change')}</TextLink>
      </Row>
      <!-- FL-922: how long new shared links last for everyone, unless a person set their own. -->
      <Row
        label={$t('frameleaf_link_expiry_label')}
        help={$t('frameleaf_link_expiry_everyone_help')}
        helpId="{selectId}-expiry"
      >
        <Select
          label={$t('frameleaf_link_expiry_everyone_label')}
          value={linkExpiryValue(serverExpiry)}
          options={[
            { value: LINK_EXPIRY_NONE, label: $t('frameleaf_link_expiry_never') },
            ...linkExpiryChoices(serverExpiry).map((days) => ({
              value: String(days),
              label: $t('frameleaf_link_expiry_days', { values: { count: days } }),
            })),
          ]}
          disabled={featureFlagsManager.value.configFile}
          describedBy="{selectId}-expiry"
          onChange={(value) => (settingsDraft.draft.sharedLinks = { defaultExpiryDays: linkExpiryFromValue(value) })}
        />
      </Row>
    </Section>
  {/if}
</KitPage>

<!-- ACCOUNT-P2: the Save bar for the page's account switch; it sets the draft directly. -->
<OwnPreferencesForm store={sharingPreferences} />

{#if groups}
  <RecipientGroupsDialog
    bind:open={groupsOpen}
    {groups}
    people={accounts.filter((user) => user.id !== me)}
    onChanged={loadGroups}
  />
{/if}

{#if scopeSheet}
  <!-- Keyed: a sheet opened for someone else while the last one is still closing starts afresh. -->
  {#key scopeSheet}
    <PartnerScopeSheet
      bind:open={scopeSheetOpen}
      partner={scopeSheet.partner}
      adding={scopeSheet.adding}
      onSave={saveScope}
      onClosed={() => (scopeSheet = null)}
    />
  {/key}
{/if}

{#if receiving}
  <PartnerScopeReadOnly
    bind:open={receivingOpen}
    owner={receiving.user.name}
    scope={receiving.theirScope}
    received={receiving.received}
    onClosed={() => (receiving = null)}
  />
{/if}

{#if dialog}
  <Dialog title={dialogTitle} closeLabel={$t('close')} bind:open={dialogOpen}>
    {#if dialog.kind === 'partner-add'}
      <!-- FL-784: the approved chooser (screen 09). FL-865: anyone not listed is found by their exact email. -->
      <PartnerPersonPicker
        people={partnerPickList}
        bind:picked={dialog.userId}
        listing={authManager.user.isAdmin
          ? 'admin'
          : visibility === UserVisibility.Everyone
            ? 'everyone'
            : visibility === UserVisibility.Nobody
              ? 'nobody'
              : 'shared'}
        status={accountsStatus}
        onFound={(found) => {
          if (found.id !== me) {
            accounts = withAddressMatch(accounts, found);
          }
        }}
      />
      {@const pickedId = dialog.userId}
      {@const pickedUser = partnerPickList.find((user) => user.id === pickedId)}
      {#if pickedUser}
        <Notice tone="info" title={$t('partner_scope_add_notice_title', { values: { name: pickedUser.name } })}>
          {$t('partner_scope_add_notice_body')}
        </Notice>
      {/if}
    {:else if dialog.kind === 'invite'}
      {@const choices = dialogChoices}
      {#if choices.length > 0}
        <label class="field" for={selectId}>
          {$t('frameleaf_sharing_choose')}
          <select id={selectId} bind:value={dialog.userId} data-initial-focus>
            {#each choices as user (user.id)}
              <option value={user.id}>{user.email ? `${user.name} · ${user.email}` : user.name}</option>
            {/each}
          </select>
        </label>
      {/if}
      <!-- FL-865: anyone not listed is found by typing their exact email. -->
      <label class="field" for="{selectId}-address">
        {$t('frameleaf_sharing_exact_email')}
        <input
          id="{selectId}-address"
          type="email"
          autocomplete="off"
          bind:value={address}
          data-initial-focus={choices.length === 0 ? true : undefined}
        />
      </label>
      {#if addressNote}
        <p class="hint" role="status">
          {addressNote === 'none'
            ? $t('frameleaf_sharing_exact_email_none')
            : $t('frameleaf_sharing_exact_email_taken')}
        </p>
      {/if}
      <p class="hint">{$t('frameleaf_sharing_invite_body')}</p>
    {:else if dialog.kind === 'erase'}
      <Notice tone="warn" title={$t('frameleaf_sharing_erase_warning_title', { values: { who: eraseWho } })}>
        {$t('frameleaf_sharing_erase_warning_body')}
      </Notice>
      <label class="pick">
        <input type="checkbox" bind:checked={dialog.sure} />
        <span>
          <strong>{$t('frameleaf_sharing_erase_sure')}</strong>
          <small>{$t('frameleaf_sharing_erase_sure_note')}</small>
        </span>
      </label>
    {:else if dialog.kind === 'review'}
      {#if dialog.members}
        <p class="hint">
          {$t('frameleaf_sharing_review_body', {
            values: { members: list(dialog.members.map((user) => user.name)) },
          })}
        </p>
      {:else}
        <div role="status" aria-busy="true">
          <span class="sr-only">{$t('loading')}</span>
          <Skeleton lines={2} />
        </div>
      {/if}
    {/if}
    {#snippet actions()}
      {#if dialog?.kind === 'erase'}
        <Button initialFocus onclick={() => (dialogOpen = false)}>{$t('frameleaf_sharing_erase_keep')}</Button>
        <Button variant="danger" disabled={working || !dialog.sure} onclick={confirmDialog}>
          {$t('frameleaf_sharing_erase_confirm')}
        </Button>
      {:else}
        <Button onclick={() => (dialogOpen = false)}>{$t('cancel')}</Button>
        <Button
          variant="primary"
          disabled={working || (dialog?.kind !== 'review' && !dialog?.userId)}
          onclick={confirmDialog}
        >
          {dialog?.kind === 'review'
            ? $t('frameleaf_people_sharing.accept')
            : dialog?.kind === 'partner-add'
              ? $t('partner_scope_next')
              : $t('frameleaf_sharing_invite_confirm')}
        </Button>
      {/if}
    {/snippet}
  </Dialog>
{/if}

<style>
  .hint {
    max-width: 640px;
    margin: 0;
    padding-bottom: var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .pad {
    padding-bottom: var(--fl-space-4);
  }
  /* A section action that can't be used right now stays readable in both themes; the hint says why. */
  .held-action :global(button:disabled) {
    opacity: 1;
    color: var(--fl-muted);
    background: transparent;
    border-color: var(--fl-border-strong);
  }
  /* How far the first copy into a partner's library has come (FL-326). */
  .progress {
    display: grid;
    gap: var(--fl-space-1);
    max-width: 360px;
  }
  /* FL-784: "What Morgan receives" over its chip (prototype `.ssc-row-note`). */
  .receives {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-2);
  }
  .receives small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .receives + .progress {
    margin-top: var(--fl-space-3);
  }
  .progress [role='progressbar'] {
    height: 6px;
    overflow: hidden;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
  }
  .progress [role='progressbar'] span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
  }
  .progress[data-state='stopped'] [role='progressbar'] span {
    background: var(--fl-muted);
  }
  .progress small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .field {
    display: grid;
    gap: var(--fl-space-2);
    margin-bottom: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .field select {
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    font: inherit;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .pick {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-4);
    cursor: pointer;
  }
  .pick input {
    width: 18px;
    height: 18px;
    margin-top: var(--fl-space-half);
    accent-color: var(--fl-accent);
  }
  .pick strong {
    display: block;
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .pick small {
    display: block;
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }
</style>
