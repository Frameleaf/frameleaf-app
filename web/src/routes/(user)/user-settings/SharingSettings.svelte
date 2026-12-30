<script lang="ts">
  import {
    acceptClusterGroupRequest,
    clusterGroupRegeneratePeople,
    createClusterGroupRequest,
    createPartner,
    deleteClusterGroupRequest,
    getClusterGroupRequests,
    getClusterGroupRequestsForGroup,
    getClusterGroupUsers,
    getFormerPartnersWithCopies,
    getMyUser,
    getPartnerCopySummary,
    getPartners,
    getRecipientGroups,
    isHttpError,
    leaveClusterGroup,
    PartnerDirection,
    PartnerScopeMode,
    removePartner,
    removePartnerCopies,
    searchUsers,
    stopReceivingPartner,
    updatePartnerScope,
    UserVisibility,
    type ClusterGroupRequestResponseDto,
    type FormerPartnerCopiesResponseDto,
    type PartnerCopySummaryResponseDto,
    type PartnerResponseDto,
    type PartnerScopeUpdateDto,
    type RecipientGroupResponseDto,
    type UserResponseDto,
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
  import { locale, type Translations } from 'svelte-i18n';
  import { page } from '$app/state';
  import { t } from '$lib/frameleaf/american';
  import { UUID_REGEX } from '$lib/constants';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PartnerPersonPicker from '$lib/components/frameleaf/PartnerPersonPicker.svelte';
  import PartnerScopeChip from '$lib/components/frameleaf/PartnerScopeChip.svelte';
  import PartnerScopeReadOnly from '$lib/components/frameleaf/PartnerScopeReadOnly.svelte';
  import PartnerScopeSheet from '$lib/components/frameleaf/PartnerScopeSheet.svelte';
  import RecipientGroupsDialog from '$lib/components/frameleaf/RecipientGroupsDialog.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import OwnPreferencesForm from '$lib/components/frameleaf/settings/OwnPreferencesForm.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import {
    LINK_EXPIRY_NONE,
    linkExpiryChoices,
    linkExpiryFromValue,
    linkExpiryValue,
  } from '$lib/frameleaf/link-expiry';
  import { isChildAccount, isMyGuardian } from '$lib/frameleaf/child-account';
  import { earlierLinks } from '$lib/frameleaf/earlier-links.svelte';
  import { withPinIfAsked } from '$lib/frameleaf/locked-access';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { createOwnPreferencesDraft } from '$lib/frameleaf/own-preferences-draft';
  import { summaryOfScope } from '$lib/frameleaf/partner-scope';
  import { backfillProgress } from '$lib/frameleaf/partner-sharing';
  import { commandCenterPath, commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import UserGroupDetail from './sections/UserGroupDetail.svelte';
  import UserGroupsSection from './sections/UserGroupsSection.svelte';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import { findUserByAddress, isFullAddress, withAddressMatch } from '$lib/utils/user-address-search';

  interface PartnerLink {
    user: UserResponseDto;
    sharedByMe: boolean;
    sharedWithMe: boolean;
    backfill?: PartnerResponseDto['backfill'];
    scope?: PartnerResponseDto['scope'];
    theirScope?: PartnerResponseDto['scope'];
    received?: number;
  }

  type ActiveDialog =
    | { kind: 'invite'; userId: string }
    | { kind: 'partner-add'; userId: string }
    | { kind: 'erase'; sure: boolean }
    | { kind: 'review'; request: ClusterGroupRequestResponseDto; members?: UserResponseDto[] }
    | {
        kind: 'stop-receiving';
        partnerId: string;
        partnerName: string;
        active: boolean;
        removeCopies: boolean;
        summary?: PartnerCopySummaryResponseDto;
      };

  let mounted = true;
  const sessionActive = authManager.captureSession();
  const isViewCurrent = () => mounted && sessionActive();

  let activeModal = $state<ActiveDialog | null>(null);
  let modalVisible = $state(false);
  let actionInFlight = $state(false);
  let modalEpoch = 0;

  onDestroy(() => {
    mounted = false;
    modalEpoch += 1;
  });

  $effect(() => {
    if (!modalVisible) {
      activeModal = null;
      modalEpoch += 1;
    }
  });

  let scopeEditor = $state<{ partner: { id: string; name: string }; adding: boolean } | null>(null);
  let scopeEditorOpen = $state(false);
  let incomingPartner = $state<PartnerLink | null>(null);
  let incomingScopeOpen = $state(false);

  let groupId = $state('');
  let groupMembers = $state<UserResponseDto[]>([]);
  let outgoingInvites = $state<ClusterGroupRequestResponseDto[]>([]);
  let incomingInvites = $state<ClusterGroupRequestResponseDto[]>([]);
  let directoryUsers = $state<UserResponseDto[]>([]);
  let directoryState = $state<'loading' | 'loaded' | 'error'>('loading');
  let partnerLinks = $state<PartnerLink[]>([]);
  let formerPartnerCopies = $state<FormerPartnerCopiesResponseDto[]>([]);
  let bannerNotice = $state('');

  let recipientGroups = $state<RecipientGroupResponseDto[] | null>(null);
  let groupsDialogOpen = $state(false);
  let groupsError = $state(false);
  let groupsLoading = $state(false);

  let exactEmailInput = $state('');
  let exactEmailFeedback = $state<'' | 'none' | 'taken'>('');

  let groupsReqId = 0;
  let accountsReqId = 0;
  let clusterReqId = 0;
  let partnersReqId = 0;

  const accountPrefs = createOwnPreferencesDraft(['people.suggestInSpaces', 'albums.showPartnerAlbums']);
  const serverDraft = getSystemConfigDraft();
  const fieldIdPrefix = $props.id();

  const currentUserId = $derived(authManager.user.id);
  const groupParam = $derived(page.url.searchParams.get('group'));
  const activeGroupId = $derived(groupParam && UUID_REGEX.test(groupParam) ? groupParam : undefined);
  const directoryById = $derived(Object.fromEntries(directoryUsers.map((u) => [u.id, u])));
  const canLeaveGroup = $derived(groupMembers.length > 1);

  const inviteCandidates = $derived(
    directoryUsers.filter(
      (user) =>
        user.id !== currentUserId &&
        groupMembers.every(({ id }) => id !== user.id) &&
        outgoingInvites.every(({ userId }) => userId !== user.id),
    ),
  );

  const partnerCandidates = $derived(
    directoryUsers.filter(
      (user) =>
        user.id !== currentUserId && partnerLinks.every((link) => !(link.user.id === user.id && link.sharedByMe)),
    ),
  );

  /** A child shares with its guardians, who already are partners, and with nobody else. */
  const child = $derived(isChildAccount());
  const serverVisibility = $derived(serverConfigManager.value.userVisibility ?? UserVisibility.SharedWith);
  const directoryHidden = $derived(!authManager.user.isAdmin && serverVisibility === UserVisibility.Nobody);
  const directoryShowsAll = $derived(authManager.user.isAdmin || serverVisibility === UserVisibility.Everyone);

  const emptyPartnerAddHint = $derived(
    !directoryShowsAll || directoryState !== 'loaded' || partnerCandidates.length > 0
      ? ''
      : directoryUsers.some((u) => u.id !== currentUserId)
        ? $t('frameleaf_sharing_partner_add_none')
        : $t('frameleaf_sharing_partner_add_alone'),
  );

  const partnerPickerUsers = $derived.by(() => {
    const selectedId = activeModal?.kind === 'partner-add' ? activeModal.userId : '';
    const existingReceiver = partnerLinks.find((link) => link.user.id === selectedId && !link.sharedByMe)?.user;
    if (existingReceiver && partnerCandidates.every((u) => u.id !== existingReceiver.id)) {
      return [...partnerCandidates, existingReceiver];
    }
    return partnerCandidates;
  });

  const modalPickChoices = $derived(
    activeModal?.kind === 'invite' ? inviteCandidates : activeModal?.kind === 'partner-add' ? partnerCandidates : [],
  );

  function openModal(next: ActiveDialog) {
    if (!isViewCurrent()) {
      return;
    }
    modalEpoch += 1;
    activeModal = next;
    exactEmailInput = '';
    modalVisible = true;
  }

  function launchScopeSheet(partner: { id: string; name: string }, adding: boolean) {
    if (!isViewCurrent()) {
      return;
    }
    scopeEditor = { partner: { id: partner.id, name: partner.name }, adding };
    scopeEditorOpen = true;
  }

  const getUserPickerModal = () =>
    activeModal?.kind === 'invite' || activeModal?.kind === 'partner-add' ? activeModal : undefined;

  $effect(() => {
    const email = exactEmailInput.trim().toLowerCase();
    untrack(() => {
      exactEmailFeedback = '';
      if (!email) {
        return;
      }
      const picker = getUserPickerModal();
      if (picker) {
        picker.userId = '';
      }
      if (!isFullAddress(email)) {
        return;
      }

      void findUserByAddress(email).then((matched) => {
        if (email !== exactEmailInput.trim().toLowerCase()) {
          return;
        }
        if (!matched) {
          exactEmailFeedback = 'none';
          return;
        }
        if (matched.id !== currentUserId) {
          directoryUsers = withAddressMatch(directoryUsers, matched);
        }
        const openPicker = getUserPickerModal();
        if (openPicker && modalPickChoices.some(({ id }) => id === matched.id)) {
          openPicker.userId = matched.id;
        } else {
          exactEmailFeedback = 'taken';
        }
      });
    });
  });

  const isTransientError = (error: unknown) => !isHttpError(error) || error.status >= 500;

  async function fetchRecipientGroups() {
    if (!isViewCurrent()) {
      return;
    }
    const reqId = ++groupsReqId;
    const stillCurrent = () => isViewCurrent() && reqId === groupsReqId;
    groupsLoading = true;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await getRecipientGroups();
        if (stillCurrent()) {
          recipientGroups = result;
          groupsError = false;
          groupsLoading = false;
        }
        return;
      } catch (error) {
        if (!stillCurrent()) {
          return;
        }
        if (attempt === 0 && isTransientError(error)) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          if (!stillCurrent()) {
            return;
          }
          continue;
        }
        groupsError = true;
        groupsLoading = false;
        return;
      }
    }
  }

  async function fetchDirectoryUsers() {
    if (!isViewCurrent()) {
      return;
    }
    const reqId = ++accountsReqId;
    const stillCurrent = () => isViewCurrent() && reqId === accountsReqId;
    directoryState = 'loading';
    try {
      const result = await searchUsers({});
      if (stillCurrent()) {
        directoryUsers = result;
        directoryState = 'loaded';
      }
    } catch (error) {
      if (stillCurrent()) {
        directoryState = 'error';
        handleError(error, $t('frameleaf_people_sharing.accounts_error'));
      }
    }
  }

  async function fetchClusterState() {
    if (!isViewCurrent()) {
      return;
    }
    const reqId = ++clusterReqId;
    const stillCurrent = () => isViewCurrent() && reqId === clusterReqId;
    try {
      const { clusterGroupId: myGroupId } = await getMyUser();
      if (!stillCurrent()) {
        return;
      }

      const [members, sent, received] = await Promise.all([
        getClusterGroupUsers({ id: myGroupId }),
        getClusterGroupRequestsForGroup({ id: myGroupId }),
        getClusterGroupRequests(),
      ]);

      if (stillCurrent()) {
        groupId = myGroupId;
        groupMembers = members;
        outgoingInvites = sent;
        incomingInvites = received;
      }
    } catch (error) {
      if (stillCurrent()) {
        handleError(error, $t('errors.unable_to_load_cluster_group'));
      }
    }
  }

  async function fetchPartnerLinks() {
    if (!isViewCurrent()) {
      return;
    }
    const reqId = ++partnersReqId;
    const stillCurrent = () => isViewCurrent() && reqId === partnersReqId;

    let outbound: PartnerResponseDto[];
    let inbound: PartnerResponseDto[];
    let former: FormerPartnerCopiesResponseDto[];
    try {
      [outbound, inbound, former] = await Promise.all([
        getPartners({ direction: PartnerDirection.SharedBy }),
        getPartners({ direction: PartnerDirection.SharedWith, withReceivedCount: true }),
        Promise.resolve(getFormerPartnersWithCopies())
          .then((list) => list ?? [])
          .catch(() => []),
      ]);
    } catch (error) {
      if (stillCurrent()) {
        handleError(error, $t('frameleaf_people_sharing.partners_error'));
      }
      return;
    }

    if (!stillCurrent()) {
      return;
    }
    formerPartnerCopies = former;

    const merged: PartnerLink[] = outbound.map((entry) => ({
      user: entry,
      sharedByMe: true,
      sharedWithMe: false,
      backfill: entry.backfill,
      scope: entry.scope,
    }));

    for (const entry of inbound) {
      const existing = merged.find((item) => item.user.id === entry.id);
      if (existing) {
        existing.sharedWithMe = true;
        existing.theirScope = entry.scope;
        existing.received = entry.receivedCount;
      } else {
        merged.push({
          user: entry,
          sharedByMe: false,
          sharedWithMe: true,
          theirScope: entry.scope,
          received: entry.receivedCount,
        });
      }
    }
    partnerLinks = merged;
  }

  onMount(async () => {
    void earlierLinks.load();
    await Promise.all([fetchClusterState(), fetchPartnerLinks(), fetchDirectoryUsers(), fetchRecipientGroups()]);
  });

  async function executeMutation(work: () => Promise<unknown>, successText: string, failureKey: Translations) {
    if (!isViewCurrent() || actionInFlight) {
      return false;
    }
    actionInFlight = true;
    try {
      if (!(await withPinIfAsked(work)) || !sessionActive()) {
        return false;
      }
      if (mounted) {
        bannerNotice = successText;
      }
      return true;
    } catch (error) {
      if (isViewCurrent()) {
        handleError(error, $t(failureKey));
      }
      return false;
    } finally {
      if (isViewCurrent()) {
        actionInFlight = false;
      }
    }
  }

  async function submitModalAction() {
    if (!activeModal || !isViewCurrent() || actionInFlight) {
      return;
    }
    const snapshot = activeModal;
    const epoch = modalEpoch;
    const targetGroupId = groupId;
    let succeeded: boolean;

    switch (snapshot.kind) {
      case 'invite': {
        succeeded = await executeMutation(
          () =>
            createClusterGroupRequest({
              id: targetGroupId,
              clusterGroupRequestCreateDto: { userId: snapshot.userId },
            }),
          $t('frameleaf_people_sharing.invitation_sent'),
          'errors.something_went_wrong',
        );
        await fetchClusterState();
        break;
      }
      case 'partner-add': {
        const chosenUser =
          directoryById[snapshot.userId] ?? partnerLinks.find((link) => link.user.id === snapshot.userId)?.user;
        if (!chosenUser) {
          return;
        }
        modalVisible = false;
        launchScopeSheet(chosenUser, true);
        return;
      }
      case 'erase': {
        succeeded = await executeMutation(
          () => clusterGroupRegeneratePeople({ id: targetGroupId }),
          $t('frameleaf_sharing_erase_started'),
          'errors.something_went_wrong',
        );
        break;
      }
      case 'stop-receiving': {
        if (snapshot.removeCopies || !snapshot.active) {
          succeeded = await executeMutation(
            () => removePartnerCopies({ id: snapshot.partnerId }),
            $t('frameleaf_sharing_remove_copies_started', { values: { name: snapshot.partnerName } }),
            'errors.unable_to_remove_partner',
          );
        } else {
          succeeded = await executeMutation(
            () => stopReceivingPartner({ id: snapshot.partnerId }),
            $t('frameleaf_sharing_stop_receiving_done', { values: { name: snapshot.partnerName } }),
            'errors.unable_to_remove_partner',
          );
        }
        if (succeeded && snapshot.active) {
          eventManager.emit('PartnerRevoke', { sharedById: snapshot.partnerId, sharedWithId: currentUserId });
        }
        await fetchPartnerLinks();
        break;
      }
      default: {
        succeeded = await executeMutation(
          () => acceptClusterGroupRequest({ id: snapshot.request.id }),
          $t('frameleaf_people_sharing.invitation_accepted'),
          'errors.something_went_wrong',
        );
        await fetchClusterState();
        break;
      }
    }

    if (succeeded && isViewCurrent() && epoch === modalEpoch) {
      modalVisible = false;
    }
  }

  async function persistPartnerScope(scope: PartnerScopeUpdateDto) {
    if (!scopeEditor) {
      return false;
    }
    const { partner, adding } = scopeEditor;
    const isAll = scope.mode === PartnerScopeMode.Everything;
    const params = { name: partner.name };

    const succeeded = await executeMutation(
      () =>
        adding
          ? createPartner({ partnerCreateDto: { sharedWithId: partner.id, scope } })
          : updatePartnerScope({ id: partner.id, partnerScopeUpdateDto: scope }),
      adding
        ? $t(isAll ? 'partner_scope_added_everything' : 'partner_scope_added_chosen', { values: params })
        : $t(isAll ? 'partner_scope_saved_everything' : 'partner_scope_saved_chosen', { values: params }),
      adding ? 'errors.unable_to_add_partners' : 'partner_scope_save_failed',
    );
    await fetchPartnerLinks();
    return succeeded;
  }

  async function openInvitationReview(request: ClusterGroupRequestResponseDto) {
    openModal({ kind: 'review', request });
    const epoch = modalEpoch;
    if (!isViewCurrent()) {
      return;
    }
    try {
      const members = await getClusterGroupUsers({ id: request.clusterGroupId });
      if (
        isViewCurrent() &&
        epoch === modalEpoch &&
        activeModal?.kind === 'review' &&
        activeModal.request.id === request.id
      ) {
        activeModal = { ...activeModal, members };
      }
    } catch (error) {
      if (isViewCurrent() && epoch === modalEpoch) {
        handleError(error, $t('errors.unable_to_load_cluster_group'));
      }
    }
  }

  async function cancelOrDeclineRequest(request: ClusterGroupRequestResponseDto, toastText: string) {
    await executeMutation(
      () => deleteClusterGroupRequest({ id: request.id }),
      toastText,
      'errors.something_went_wrong',
    );
    await fetchClusterState();
  }

  async function handleLeaveGroup() {
    const targetGroupId = groupId;
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_sharing_leave_title'),
      prompt: $t('frameleaf_sharing_leave_prompt'),
      confirmText: $t('frameleaf_people_sharing.leave_action'),
      danger: true,
    });
    if (confirmed && isViewCurrent() && targetGroupId === groupId) {
      await executeMutation(
        () => leaveClusterGroup({ id: targetGroupId }),
        $t('frameleaf_people_sharing.left'),
        'errors.unable_to_leave_cluster_group',
      );
      await fetchClusterState();
    }
  }

  async function openStopReceiving(partnerId: string, partnerName: string, active: boolean) {
    openModal({
      kind: 'stop-receiving',
      partnerId,
      partnerName,
      active,
      removeCopies: !active,
    });
    const epoch = modalEpoch;
    if (!isViewCurrent()) {
      return;
    }
    try {
      const summary = await getPartnerCopySummary({ id: partnerId });
      if (
        isViewCurrent() &&
        epoch === modalEpoch &&
        activeModal?.kind === 'stop-receiving' &&
        activeModal.partnerId === partnerId
      ) {
        activeModal = { ...activeModal, summary };
      }
    } catch (error) {
      if (isViewCurrent() && epoch === modalEpoch) {
        handleError(error, $t('frameleaf_people_sharing.partners_error'));
      }
    }
  }

  $effect(() => {
    const polling = formerPartnerCopies.some(
      (item) => item.cleanup?.state === 'pending' || item.cleanup?.state === 'running',
    );
    if (!polling) {
      return;
    }
    const timer = setInterval(() => {
      void getFormerPartnersWithCopies()
        .then((next) => {
          if (isViewCurrent()) {
            formerPartnerCopies = next;
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  });

  async function handleRevokePartner(link: PartnerLink) {
    const ownerId = currentUserId;
    const targetId = link.user.id;
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_sharing_stop_title', { values: { name: link.user.name } }),
      prompt: $t('frameleaf_people_sharing.stop_prompt', { values: { name: link.user.name } }),
      confirmText: $t('frameleaf_people_sharing.stop_action'),
      danger: true,
    });
    if (confirmed && isViewCurrent()) {
      const revoked = await executeMutation(
        () => removePartner({ id: targetId }),
        $t('frameleaf_people_sharing.stopped'),
        'errors.unable_to_remove_partner',
      );
      if (revoked) {
        eventManager.emit('PartnerRevoke', { sharedById: ownerId, sharedWithId: targetId });
      }
      await fetchPartnerLinks();
    }
  }

  const listFormatter = $derived(new Intl.ListFormat($locale ?? 'en', { style: 'long', type: 'conjunction' }));
  const joinNames = (names: string[]) => listFormatter.format(names);
  const formatNum = (val: number) => formatCount(val, $locale ?? 'en-US');

  const outboundNames = $derived(partnerLinks.filter((p) => p.sharedByMe).map((p) => p.user.name));
  const inboundNames = $derived(partnerLinks.filter((p) => p.sharedWithMe).map((p) => p.user.name));
  const otherFamilyMembers = $derived(groupMembers.filter((u) => u.id !== currentUserId));
  const topInvitation = $derived(incomingInvites[0]);

  const heroSummary = $derived.by(() => {
    if (topInvitation) {
      return {
        tone: 'warn' as const,
        icon: mdiAccountHeartOutline,
        title: $t('frameleaf_sharing_hero_invited'),
        body: $t('frameleaf_sharing_hero_invited_body'),
      };
    }
    if (outboundNames.length + inboundNames.length + otherFamilyMembers.length === 0) {
      return {
        tone: 'quiet' as const,
        icon: mdiAccountMultipleOutline,
        title: $t('frameleaf_sharing_hero_none'),
        body: $t('frameleaf_sharing_hero_none_body'),
      };
    }

    const sentences = [
      outboundNames.length > 0 && inboundNames.length > 0
        ? $t('frameleaf_sharing_hero_theirs_too', {
            values: { count: inboundNames.length, names: joinNames(inboundNames) },
          })
        : '',
      outboundNames.length === 0 && inboundNames.length > 0 ? $t('frameleaf_sharing_hero_not_mine') : '',
      outboundNames.length > 0 && inboundNames.length === 0
        ? $t('frameleaf_sharing_hero_not_theirs', {
            values: { count: outboundNames.length, names: joinNames(outboundNames) },
          })
        : '',
      otherFamilyMembers.length > 0
        ? $t('frameleaf_sharing_hero_family', { values: { names: joinNames(otherFamilyMembers.map((u) => u.name)) } })
        : '',
    ];

    const title =
      outboundNames.length > 0
        ? $t('frameleaf_sharing_hero_mine', { values: { names: joinNames(outboundNames) } })
        : inboundNames.length > 0
          ? $t('frameleaf_sharing_hero_theirs', {
              values: { count: inboundNames.length, names: joinNames(inboundNames) },
            })
          : $t('frameleaf_sharing_hero_family_only', {
              values: { names: joinNames(otherFamilyMembers.map((u) => u.name)) },
            });

    return {
      tone: 'good' as const,
      icon: mdiAccountMultipleOutline,
      title,
      body: sentences.filter(Boolean).join(' '),
    };
  });

  const visibilityLabel = $derived(
    {
      [UserVisibility.Everyone]: $t('frameleaf_user_visibility_everyone'),
      [UserVisibility.SharedWith]: $t('frameleaf_user_visibility_shared'),
      [UserVisibility.Nobody]: $t('frameleaf_user_visibility_nobody'),
    }[serverDraft?.draft.server.userVisibility ?? serverVisibility],
  );

  const modalHeading = $derived(
    activeModal?.kind === 'invite'
      ? $t('frameleaf_sharing_invite_title')
      : activeModal?.kind === 'partner-add'
        ? $t('frameleaf_sharing_partner_add_title')
        : activeModal?.kind === 'erase'
          ? $t('frameleaf_sharing_erase_title')
          : activeModal?.kind === 'stop-receiving'
            ? activeModal.active
              ? $t('frameleaf_sharing_stop_receiving_title', { values: { name: activeModal.partnerName } })
              : $t('frameleaf_sharing_remove_copies_title', { values: { name: activeModal.partnerName } })
            : $t('frameleaf_sharing_review_title'),
  );

  const affectedPeopleLabel = $derived(
    otherFamilyMembers.length > 0
      ? $t('frameleaf_sharing_erase_who_group', {
          values: { names: joinNames([$t('frameleaf_sharing_you'), ...otherFamilyMembers.map((u) => u.name)]) },
        })
      : $t('frameleaf_sharing_erase_who_alone'),
  );

  const defaultServerExpiry = $derived(serverDraft?.draft.sharedLinks?.defaultExpiryDays ?? null);

  function describeBackfillProgress(progress: NonNullable<ReturnType<typeof backfillProgress>>) {
    if (progress.state === 'running') {
      return $t('frameleaf_partner_sharing.progress_running', {
        values: { done: formatNum(Math.min(progress.done, progress.total)), total: formatNum(progress.total) },
      });
    }
    if (progress.state === 'done') {
      return $t('frameleaf_partner_sharing.progress_done', { values: { total: formatNum(progress.total) } });
    }
    if (progress.state === 'stopped') {
      return $t('frameleaf_partner_sharing.progress_stopped', { values: { done: formatNum(progress.done) } });
    }
    return $t('frameleaf_partner_sharing.progress_queued');
  }
</script>

{#if activeGroupId}
  {#key activeGroupId}
    <UserGroupDetail
      id={activeGroupId}
      readOnly
      users={directoryUsers}
      overline={$t('frameleaf_settings_group_library')}
      backHref={commandCenterPath('sharing', 'sharing')}
      backLabel={$t('frameleaf_cc_section_sharing')}
    />
  {/key}
{:else}
  <KitPage>
    <Said message={bannerNotice} onDismiss={() => (bannerNotice = '')} />

    <Hero
      tone={heroSummary.tone}
      icon={heroSummary.icon}
      title={heroSummary.title}
      body={heroSummary.body}
      label={$t('frameleaf_sharing_hero_label')}
    >
      {#snippet actions()}
        {#if topInvitation}
          <Button variant="primary" onclick={() => openInvitationReview(topInvitation)}>
            {$t('frameleaf_sharing_review_action')}
          </Button>
          <Button
            disabled={actionInFlight}
            onclick={() => cancelOrDeclineRequest(topInvitation, $t('frameleaf_people_sharing.invitation_declined'))}
          >
            {$t('frameleaf_people_sharing.decline')}
          </Button>
        {/if}
      {/snippet}
    </Hero>

    {#if directoryHidden}
      <Notice tone="info" title={$t('frameleaf_user_visibility_nobody_notice_title')}>
        {$t('frameleaf_user_visibility_nobody_notice_body')}
      </Notice>
    {/if}

    <Section
      title={$t('frameleaf_people_sharing.partners_title')}
      description="{$t('frameleaf_sharing_partners_description')} {$t('partner_scope_section_note')}"
    >
      {#snippet action()}
        {#if !child}
          <span class="held-action">
            <Button
              disabled={directoryState !== 'loaded'}
              onclick={() => openModal({ kind: 'partner-add', userId: '' })}
            >
              <Icon icon={mdiAccountPlusOutline} size="18" aria-hidden={true} />
              {$t('frameleaf_sharing_partner_add')}
            </Button>
          </span>
        {/if}
      {/snippet}

      {#if emptyPartnerAddHint && !child}
        <p class="hint">{emptyPartnerAddHint}</p>
      {/if}

      {#if directoryState === 'error'}
        <div class="pad">
          <InlineError compact message={$t('frameleaf_people_sharing.accounts_error')} onRetry={fetchDirectoryUsers} />
        </div>
      {/if}

      {#if partnerLinks.length > 0}
        <ItemList>
          {#each partnerLinks as link (link.user.id)}
            {@const partnerName = link.user.name}
            {@const copyProgress = link.sharedByMe ? backfillProgress(link.backfill) : undefined}
            {@const inboundSummary =
              link.theirScope?.mode === PartnerScopeMode.Chosen
                ? $t('partner_scope_theirs_part', { values: { name: partnerName } })
                : $t('frameleaf_sharing_partner_theirs', { values: { name: partnerName } })}

            {#snippet viewInboundScope()}
              <TextLink
                onclick={() => {
                  incomingPartner = link;
                  incomingScopeOpen = true;
                }}
              >
                {$t('partner_scope_see_theirs', { values: { name: partnerName } })}
              </TextLink>
            {/snippet}

            <Item
              name={partnerName}
              detail={link.user.email}
              tone={link.sharedByMe ? 'good' : 'off'}
              status={link.sharedByMe
                ? $t('frameleaf_sharing_partner_mine', { values: { name: partnerName } })
                : $t('frameleaf_sharing_partner_not_mine', { values: { name: partnerName } })}
              note={link.sharedWithMe
                ? link.received === undefined
                  ? inboundSummary
                  : `${inboundSummary} · ${$t('partner_scope_theirs_copied', { values: { count: link.received } })}`
                : $t('frameleaf_sharing_partner_not_theirs', { values: { name: partnerName } })}
              noteAction={link.sharedWithMe ? viewInboundScope : undefined}
            >
              {#snippet media()}
                <UserAvatar user={link.user} size="md" noTitle />
              {/snippet}

              {#snippet measure()}
                {#if link.sharedByMe}
                  {@const scopeText = summaryOfScope(link.scope, $t, $locale ?? undefined)}
                  <div class="receives">
                    <small>{$t('partner_scope_title', { values: { name: partnerName } })}</small>
                    <PartnerScopeChip
                      summary={scopeText}
                      everything={(link.scope?.mode ?? PartnerScopeMode.Everything) === PartnerScopeMode.Everything}
                      label={$t('partner_scope_row_change', { values: { name: partnerName, summary: scopeText } })}
                      onclick={isMyGuardian(link.user.id) ? undefined : () => launchScopeSheet(link.user, false)}
                    />
                  </div>
                {/if}

                {#if copyProgress}
                  <div class="progress" data-state={copyProgress.state}>
                    <div
                      role="progressbar"
                      aria-label={$t('frameleaf_partner_sharing.progress_label')}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={copyProgress.percent}
                    >
                      <span style:width="{copyProgress.percent}%"></span>
                    </div>
                    <small>{describeBackfillProgress(copyProgress)}</small>
                  </div>
                {/if}
              {/snippet}

              {#snippet action()}
                <div class="partner-actions">
                  {#if link.sharedByMe && isMyGuardian(link.user.id)}
                    <!-- A guardian always receives the child's photos: there is nothing to stop. -->
                  {:else if link.sharedByMe}
                    <Button
                      disabled={actionInFlight}
                      label={$t('frameleaf_sharing_partner_stop_label', { values: { name: partnerName } })}
                      onclick={() => handleRevokePartner(link)}
                    >
                      {$t('frameleaf_people_sharing.stop_action')}
                    </Button>
                  {:else if !child || isMyGuardian(link.user.id)}
                    <Button
                      variant="primary"
                      disabled={actionInFlight}
                      label={$t('frameleaf_sharing_partner_share_label', { values: { name: partnerName } })}
                      onclick={() => openModal({ kind: 'partner-add', userId: link.user.id })}
                    >
                      {$t('frameleaf_sharing_partner_share')}
                    </Button>
                  {/if}
                  {#if link.sharedWithMe}
                    <Button
                      disabled={actionInFlight}
                      label={$t('frameleaf_sharing_stop_receiving_label', { values: { name: partnerName } })}
                      onclick={() => openStopReceiving(link.user.id, partnerName, true)}
                    >
                      {$t('frameleaf_sharing_stop_receiving_action')}
                    </Button>
                  {/if}
                </div>
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {:else}
        <p class="hint">{$t('frameleaf_sharing_partners_empty')}</p>
      {/if}

      {#if inboundNames.length > 0}
        <p class="hint">{$t('frameleaf_sharing_partner_copies_note')}</p>
      {/if}

      {#if formerPartnerCopies.length > 0}
        <p class="former-heading">{$t('frameleaf_sharing_former_partners_title')}</p>
        <ItemList>
          {#each formerPartnerCopies as item (item.partnerId)}
            {@const displayName = item.name || item.email || item.partnerId}
            {@const cleaning = item.cleanup?.state === 'pending' || item.cleanup?.state === 'running'}
            <Item
              icon={mdiAccountMultipleOutline}
              quiet
              name={displayName}
              detail={item.email}
              status={cleaning && item.cleanup
                ? item.cleanup.state === 'running'
                  ? $t('frameleaf_sharing_cleanup_running', {
                      values: {
                        done: formatNum(Math.min(item.cleanup.done, item.cleanup.total)),
                        total: formatNum(item.cleanup.total),
                      },
                    })
                  : $t('frameleaf_sharing_cleanup_queued')
                : $t('frameleaf_sharing_former_partners_counts', {
                    values: { assets: formatNum(item.assetCount), albums: formatNum(item.albumCount) },
                  })}
            >
              {#snippet action()}
                <Button
                  variant="danger"
                  disabled={actionInFlight || cleaning}
                  onclick={() => openStopReceiving(item.partnerId, displayName, false)}
                >
                  {$t('frameleaf_sharing_remove_copies_action')}
                </Button>
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {/if}

      <Row label={$t('frameleaf_sharing_partner_albums')} help={$t('frameleaf_sharing_partner_albums_help')}>
        <Switch
          label={$t('frameleaf_sharing_partner_albums')}
          checked={accountPrefs.draft['albums.showPartnerAlbums']}
          onChange={(val) => accountPrefs.set('albums.showPartnerAlbums', val)}
        />
      </Row>
    </Section>

    <Section title={$t('frameleaf_sharing_family_title')} description={$t('frameleaf_sharing_family_description')}>
      {#snippet action()}
        <Button
          disabled={directoryState !== 'loaded'}
          onclick={() => openModal({ kind: 'invite', userId: inviteCandidates[0]?.id ?? '' })}
        >
          <Icon icon={mdiAccountPlusOutline} size="18" aria-hidden={true} />
          {$t('frameleaf_sharing_invite')}
        </Button>
      {/snippet}

      <ItemList>
        {#each groupMembers as member (member.id)}
          {#if member.id === currentUserId}
            <Item
              name={$t('frameleaf_sharing_member_you', { values: { name: member.name } })}
              detail={member.email}
              tone={otherFamilyMembers.length > 0 ? 'good' : 'off'}
              status={otherFamilyMembers.length > 0
                ? $t('frameleaf_sharing_member_sharing')
                : $t('frameleaf_sharing_member_alone')}
              note={otherFamilyMembers.length > 0
                ? $t('frameleaf_sharing_member_with', {
                    values: { names: joinNames(otherFamilyMembers.map((u) => u.name)) },
                  })
                : $t('frameleaf_sharing_member_alone_note')}
            >
              {#snippet media()}
                <UserAvatar user={member} size="md" noTitle />
              {/snippet}
              {#snippet action()}
                {#if canLeaveGroup}
                  <Button disabled={actionInFlight} onclick={handleLeaveGroup}>{$t('frameleaf_sharing_leave')}</Button>
                {/if}
              {/snippet}
            </Item>
          {:else}
            <Item
              name={member.name}
              detail={member.email}
              tone="good"
              status={$t('frameleaf_sharing_member_same')}
              note={$t('frameleaf_sharing_member_no_photos')}
            >
              {#snippet media()}
                <UserAvatar user={member} size="md" noTitle />
              {/snippet}
            </Item>
          {/if}
        {/each}

        {#each outgoingInvites as invite (invite.id)}
          {@const invitee = directoryById[invite.userId]}
          <Item
            icon={mdiAccountHeartOutline}
            quiet
            name={invitee?.name ?? $t('frameleaf_sharing_invited_someone')}
            detail={invitee?.email}
            status={$t('frameleaf_sharing_invited_waiting')}
            note={$t('frameleaf_sharing_invited_note')}
          >
            {#snippet action()}
              <Button
                disabled={actionInFlight}
                onclick={() => cancelOrDeclineRequest(invite, $t('frameleaf_people_sharing.invitation_cancelled'))}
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
          checked={accountPrefs.draft['people.suggestInSpaces']}
          onChange={(val) => accountPrefs.set('people.suggestInSpaces', val)}
        />
      </Row>

      <Advanced>
        <Row
          label={$t('frameleaf_sharing_erase_label')}
          help={$t('frameleaf_sharing_erase_help', { values: { who: affectedPeopleLabel } })}
        >
          <Button
            variant="danger"
            disabled={actionInFlight || !groupId}
            onclick={() => openModal({ kind: 'erase', sure: false })}
          >
            {$t('frameleaf_sharing_erase_open')}
          </Button>
        </Row>
      </Advanced>
    </Section>

    {#if !authManager.user.isAdmin}
      <UserGroupsSection readOnly users={directoryUsers} />
    {/if}

    <Section title={$t('frameleaf_sharing_groups_title')} description={$t('frameleaf_sharing_groups_description')}>
      {#snippet action()}
        <Button disabled={recipientGroups === null} onclick={() => (groupsDialogOpen = true)}>
          {$t('frameleaf_sharing_groups_manage')}
        </Button>
      {/snippet}

      {#if groupsError}
        <div class="pad">
          <InlineError
            compact
            message={$t('frameleaf_sharing_groups_error')}
            onRetry={fetchRecipientGroups}
            retrying={groupsLoading}
          />
        </div>
      {/if}

      {#if recipientGroups && recipientGroups.length > 0}
        <ItemList>
          {#each recipientGroups as group (group.id)}
            <Item
              icon={mdiAccountGroupOutline}
              quiet
              name={group.name}
              detail={joinNames(group.users.map((u) => u.name))}
              status={$t('frameleaf_sharing_groups_count', { values: { count: group.users.length } })}
            />
          {/each}
        </ItemList>
      {:else if recipientGroups}
        <p class="hint">{$t('frameleaf_sharing_groups_empty')}</p>
      {/if}
    </Section>

    <Section title={$t('frameleaf_sharing_also_title')}>
      <Links
        stacked
        rows={[
          {
            icon: mdiImageMultipleOutline,
            // FL-2246: the All shared page lists spaces, partners and what is shared with you; albums you share
            // are on the Albums page. The row says what the page holds, under the page's own name.
            title: $t('frameleaf_rail_all_shared'),
            body: $t('frameleaf_sharing_also_all_shared_body'),
            href: Route.sharing(),
          },
          ...(child && !earlierLinks.any
            ? []
            : [
                {
                  icon: mdiLinkVariant,
                  title: $t('frameleaf_sharing_also_links'),
                  body: $t('frameleaf_sharing_also_links_body'),
                  href: Route.sharedLinks(),
                },
              ]),
          {
            icon: mdiImageFrame,
            title: $t('frameleaf_frames_title'),
            body: $t('frameleaf_frames_row_body'),
            href: commandCenterUrl('sharing', 'frames'),
          },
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

    {#if serverDraft}
      <Section title={$t('frameleaf_sharing_server_title')} description={$t('frameleaf_sharing_server_description')}>
        <Row label={$t('frameleaf_user_visibility_title')} help={visibilityLabel}>
          <TextLink href={Route.users()}>{$t('frameleaf_user_visibility_change')}</TextLink>
        </Row>

        <Row
          label={$t('frameleaf_link_expiry_label')}
          help={$t('frameleaf_link_expiry_everyone_help')}
          helpId="{fieldIdPrefix}-expiry"
        >
          <Select
            label={$t('frameleaf_link_expiry_everyone_label')}
            value={linkExpiryValue(defaultServerExpiry)}
            options={[
              { value: LINK_EXPIRY_NONE, label: $t('frameleaf_link_expiry_never') },
              ...linkExpiryChoices(defaultServerExpiry).map((days) => ({
                value: String(days),
                label: $t('frameleaf_link_expiry_days', { values: { count: days } }),
              })),
            ]}
            disabled={featureFlagsManager.value.configFile}
            describedBy="{fieldIdPrefix}-expiry"
            onChange={(val) => (serverDraft.draft.sharedLinks = { defaultExpiryDays: linkExpiryFromValue(val) })}
          />
        </Row>
      </Section>
    {/if}
  </KitPage>

  <OwnPreferencesForm store={accountPrefs} />

  {#if recipientGroups}
    <RecipientGroupsDialog
      bind:open={groupsDialogOpen}
      groups={recipientGroups}
      people={directoryUsers.filter((u) => u.id !== currentUserId)}
      onChanged={fetchRecipientGroups}
    />
  {/if}

  {#if scopeEditor}
    {#key scopeEditor}
      <PartnerScopeSheet
        bind:open={scopeEditorOpen}
        partner={scopeEditor.partner}
        adding={scopeEditor.adding}
        onSave={persistPartnerScope}
        onClosed={() => (scopeEditor = null)}
      />
    {/key}
  {/if}

  {#if incomingPartner}
    <PartnerScopeReadOnly
      bind:open={incomingScopeOpen}
      owner={incomingPartner.user.name}
      scope={incomingPartner.theirScope}
      received={incomingPartner.received}
      onClosed={() => (incomingPartner = null)}
    />
  {/if}

  {#if activeModal}
    <Dialog title={modalHeading} closeLabel={$t('close')} bind:open={modalVisible}>
      {#if activeModal.kind === 'partner-add'}
        <PartnerPersonPicker
          people={partnerPickerUsers}
          bind:picked={activeModal.userId}
          listing={authManager.user.isAdmin
            ? 'admin'
            : serverVisibility === UserVisibility.Everyone
              ? 'everyone'
              : serverVisibility === UserVisibility.Nobody
                ? 'nobody'
                : 'shared'}
          status={directoryState}
          onFound={(matched) => {
            if (matched.id !== currentUserId) {
              directoryUsers = withAddressMatch(directoryUsers, matched);
            }
          }}
        />
        {@const chosenId = activeModal.userId}
        {@const chosenUser = partnerPickerUsers.find((u) => u.id === chosenId)}
        {#if chosenUser}
          <Notice tone="info" title={$t('partner_scope_add_notice_title', { values: { name: chosenUser.name } })}>
            {$t('partner_scope_add_notice_body')}
          </Notice>
        {/if}
      {:else if activeModal.kind === 'invite'}
        {@const availableChoices = modalPickChoices}
        {#if availableChoices.length > 0}
          <label class="field" for={fieldIdPrefix}>
            {$t('frameleaf_sharing_choose')}
            <select id={fieldIdPrefix} bind:value={activeModal.userId} data-initial-focus>
              {#each availableChoices as candidate (candidate.id)}
                <option value={candidate.id}>
                  {candidate.email ? `${candidate.name} · ${candidate.email}` : candidate.name}
                </option>
              {/each}
            </select>
          </label>
        {/if}

        <label class="field" for="{fieldIdPrefix}-address">
          {$t('frameleaf_sharing_exact_email')}
          <input
            id="{fieldIdPrefix}-address"
            type="email"
            autocomplete="off"
            bind:value={exactEmailInput}
            data-initial-focus={availableChoices.length === 0 ? true : undefined}
          />
        </label>

        {#if exactEmailFeedback}
          <p class="hint" role="status">
            {exactEmailFeedback === 'none'
              ? $t('frameleaf_sharing_exact_email_none')
              : $t('frameleaf_sharing_exact_email_taken')}
          </p>
        {/if}
        <p class="hint">{$t('frameleaf_sharing_invite_body')}</p>
      {:else if activeModal.kind === 'erase'}
        <Notice
          tone="warn"
          title={$t('frameleaf_sharing_erase_warning_title', { values: { who: affectedPeopleLabel } })}
        >
          {$t('frameleaf_sharing_erase_warning_body')}
        </Notice>
        <label class="pick">
          <input type="checkbox" bind:checked={activeModal.sure} />
          <span>
            <strong>{$t('frameleaf_sharing_erase_sure')}</strong>
            <small>{$t('frameleaf_sharing_erase_sure_note')}</small>
          </span>
        </label>
      {:else if activeModal.kind === 'stop-receiving'}
        {#if activeModal.active}
          <p class="hint">
            {$t('frameleaf_sharing_stop_receiving_body', { values: { name: activeModal.partnerName } })}
          </p>
        {/if}
        {#if activeModal.summary}
          {#if activeModal.active}
            <label class="pick">
              <input type="checkbox" bind:checked={activeModal.removeCopies} />
              <span>
                <strong>
                  {$t('frameleaf_sharing_stop_receiving_remove_option', { values: { name: activeModal.partnerName } })}
                </strong>
                <small>
                  {$t('frameleaf_sharing_stop_receiving_remove_note', {
                    values: {
                      name: activeModal.partnerName,
                      assets: formatNum(activeModal.summary.assetCount),
                      albums: formatNum(activeModal.summary.albumCount),
                    },
                  })}
                </small>
              </span>
            </label>
          {:else}
            <p class="hint">
              {$t('frameleaf_sharing_stop_receiving_remove_note', {
                values: {
                  name: activeModal.partnerName,
                  assets: formatNum(activeModal.summary.assetCount),
                  albums: formatNum(activeModal.summary.albumCount),
                },
              })}
            </p>
          {/if}
          {#if (activeModal.removeCopies || !activeModal.active) && activeModal.summary.editedCount > 0}
            <p class="hint">
              {$t('frameleaf_sharing_stop_receiving_edited_note', {
                values: { count: formatNum(activeModal.summary.editedCount) },
              })}
            </p>
          {/if}
          {#if (activeModal.removeCopies || !activeModal.active) && activeModal.summary.lockedCount > 0}
            <p class="hint">
              {$t('frameleaf_sharing_stop_receiving_locked_note', {
                values: { count: formatNum(activeModal.summary.lockedCount) },
              })}
            </p>
          {/if}
        {:else}
          <div role="status" aria-busy="true">
            <span class="sr-only">{$t('loading')}</span>
            <Skeleton lines={2} />
          </div>
        {/if}
      {:else if activeModal.kind === 'review'}
        {#if activeModal.members}
          <p class="hint">
            {$t('frameleaf_sharing_review_body', {
              values: { members: joinNames(activeModal.members.map((u) => u.name)) },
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
        {#if activeModal?.kind === 'erase'}
          <Button initialFocus onclick={() => (modalVisible = false)}>{$t('frameleaf_sharing_erase_keep')}</Button>
          <Button variant="danger" disabled={actionInFlight || !activeModal.sure} onclick={submitModalAction}>
            {$t('frameleaf_sharing_erase_confirm')}
          </Button>
        {:else if activeModal?.kind === 'stop-receiving'}
          <Button onclick={() => (modalVisible = false)}>{$t('cancel')}</Button>
          <Button
            variant={activeModal.removeCopies || !activeModal.active ? 'danger' : 'primary'}
            disabled={actionInFlight || !activeModal.summary}
            onclick={submitModalAction}
          >
            {activeModal.removeCopies || !activeModal.active
              ? $t('frameleaf_sharing_remove_copies_action')
              : $t('frameleaf_sharing_stop_receiving_action')}
          </Button>
        {:else}
          <Button onclick={() => (modalVisible = false)}>{$t('cancel')}</Button>
          <Button
            variant="primary"
            disabled={actionInFlight || (activeModal?.kind !== 'review' && !activeModal?.userId)}
            onclick={submitModalAction}
          >
            {activeModal?.kind === 'review'
              ? $t('frameleaf_people_sharing.accept')
              : activeModal?.kind === 'partner-add'
                ? $t('partner_scope_next')
                : $t('frameleaf_sharing_invite_confirm')}
          </Button>
        {/if}
      {/snippet}
    </Dialog>
  {/if}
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

  .partner-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    justify-content: flex-end;
  }

  .former-heading {
    margin: var(--fl-space-4) 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .held-action :global(button:disabled) {
    opacity: 1;
    color: var(--fl-muted);
    background: transparent;
    border-color: var(--fl-border-strong);
  }

  .progress {
    display: grid;
    gap: var(--fl-space-1);
    max-width: 360px;
  }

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
