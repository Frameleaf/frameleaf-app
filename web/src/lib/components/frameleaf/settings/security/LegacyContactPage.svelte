<script lang="ts">
  /**
   * Personal › Your sign-in & privacy › Legacy contact (FL-833).
   * Lets a person name one trusted account on this server who can request access to their library
   * after a waiting period (7, 14 or 30 days), refuse waiting claims, and manage any libraries
   * where someone else named them as legacy contact.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import { findUserByAddress, isFullAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import {
    acceptLegacyContact,
    createLegacyClaim,
    getLegacyContact,
    getLegacyContactsForMe,
    isHttpError,
    refuseLegacyClaim,
    removeLegacyContact,
    searchUsers,
    setLegacyContact,
    UserVisibility,
    type LegacyContactForMeResponseDto,
    type LegacyContactResponseDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import {
    mdiAccountCheckOutline,
    mdiAlertCircleOutline,
    mdiShieldAccountOutline,
    mdiShieldCheckOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  type WaitDays = 7 | 14 | 30;
  const WAIT_OPTIONS: readonly WaitDays[] = [7, 14, 30];

  let mine = $state<LegacyContactResponseDto | null>(null);
  let forMe = $state<LegacyContactForMeResponseDto[]>([]);
  let accounts = $state<UserResponseDto[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);
  let said = $state('');

  // Form state for naming / updating your legacy contact
  let selectedContactId = $state('');
  let waitDays = $state<WaitDays>(14);
  let addressInput = $state('');
  let addressError = $state('');
  let lookingUp = $state(false);
  let saving = $state(false);
  let removing = $state(false);
  let refusing = $state(false);
  let busyOwnerId = $state<string | null>(null);

  // Locked session unlock modal (403 on PUT /legacy-contact or sealing Locked key)
  let unlockOpen = $state(false);
  let retryAfterUnlock = $state<'save' | 'refresh' | null>(null);

  const meId = $derived(authManager.authenticated ? authManager.user.id : '');
  const visibility = $derived(serverConfigManager.value.userVisibility ?? UserVisibility.Everyone);
  const nobodyListed = $derived(!authManager.user?.isAdmin && visibility === UserVisibility.Nobody);

  const choices = $derived.by(() => {
    const list = accounts.filter((user) => user.id !== meId);
    if (mine?.contact && list.every((user) => user.id !== mine?.contact?.id)) {
      return [
        {
          id: mine.contact.id,
          name: mine.contact.name,
          email: '',
          avatarColor: 'primary',
          profileImagePath: '',
          profileChangedAt: '',
        } as UserResponseDto,
        ...list,
      ];
    }
    return list;
  });

  const dateText = (iso: string) =>
    formatDate(new Date(iso), { day: 'numeric', month: 'short', year: 'numeric' }, $locale);

  const syncForm = (data: LegacyContactResponseDto) => {
    selectedContactId = data.contact?.id ?? '';
    waitDays = (WAIT_OPTIONS.includes(data.waitDays as WaitDays) ? data.waitDays : 14) as WaitDays;
  };

  const load = async () => {
    loading = true;
    loadFailed = false;
    try {
      const [contact, incoming, users] = await Promise.all([
        getLegacyContact(),
        getLegacyContactsForMe(),
        searchUsers({}).catch(() => [] as UserResponseDto[]),
      ]);
      mine = contact;
      forMe = incoming ?? [];
      accounts = users ?? [];
      syncForm(contact);
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  };

  onMount(() => {
    void load();
  });

  const waitingClaim = $derived(mine?.claim?.outcome === 'waiting' ? mine.claim : null);
  const pendingInvites = $derived(forMe.filter((entry) => !entry.acceptedAt));
  const changed = $derived(
    selectedContactId !== (mine?.contact?.id ?? '') || (!!selectedContactId && waitDays !== (mine?.waitDays ?? 14)),
  );

  const hero = $derived.by(() => {
    if (waitingClaim && mine?.contact) {
      return {
        tone: 'warn' as const,
        icon: mdiAlertCircleOutline,
        title: $t('frameleaf_legacy_hero_claim_title', { values: { name: mine.contact.name } }),
        body: $t('frameleaf_legacy_hero_claim_body', {
          values: { date: dateText(waitingClaim.releaseAt) },
        }),
      };
    }
    if (pendingInvites.length > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiAccountCheckOutline,
        title: $t('frameleaf_legacy_hero_invite_title', { values: { count: pendingInvites.length } }),
        body: $t('frameleaf_legacy_hero_invite_body'),
      };
    }
    if (mine?.contact) {
      return {
        tone: mine.acceptedAt ? ('good' as const) : ('warn' as const),
        icon: mine.acceptedAt ? mdiShieldCheckOutline : mdiShieldAccountOutline,
        title: $t('frameleaf_legacy_hero_set_title', { values: { name: mine.contact.name } }),
        body: mine.acceptedAt
          ? $t('frameleaf_legacy_hero_accepted_body', { values: { days: mine.waitDays ?? 14 } })
          : $t('frameleaf_legacy_hero_waiting_accept_body', { values: { name: mine.contact.name } }),
      };
    }
    return {
      tone: 'quiet' as const,
      icon: mdiShieldAccountOutline,
      title: $t('frameleaf_legacy_hero_none_title'),
      body: $t('frameleaf_legacy_hero_none_body'),
    };
  });

  const lookupByEmail = async () => {
    const trimmed = addressInput.trim();
    if (!isFullAddress(trimmed) || lookingUp) {
      return;
    }
    lookingUp = true;
    addressError = '';
    try {
      const match = await findUserByAddress(trimmed);
      if (!match || match.id === meId) {
        addressError = $t('frameleaf_legacy_lookup_not_found');
        return;
      }
      accounts = withAddressMatch(accounts, match);
      selectedContactId = match.id;
      addressInput = '';
    } catch {
      addressError = $t('frameleaf_legacy_lookup_not_found');
    } finally {
      lookingUp = false;
    }
  };

  const saveContact = async () => {
    if (!selectedContactId || saving) {
      return;
    }
    saving = true;
    said = '';
    try {
      const updated = await setLegacyContact({
        legacyContactUpdateDto: { contactId: selectedContactId, waitDays },
      });
      mine = updated;
      syncForm(updated);
      said = $t('frameleaf_legacy_saved', { values: { name: updated.contact?.name ?? '' } });
    } catch (error) {
      if (isHttpError(error) && error.status === 403) {
        retryAfterUnlock = 'save';
        unlockOpen = true;
        return;
      }
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_save_failed'));
    } finally {
      saving = false;
    }
  };

  const onUnlocked = () => {
    const next = retryAfterUnlock;
    retryAfterUnlock = null;
    unlockOpen = false;
    if (next === 'save') {
      void saveContact();
    } else if (next === 'refresh') {
      void load();
    }
  };

  const removeContact = async () => {
    if (!mine?.contact || removing) {
      return;
    }
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_legacy_remove_confirm_title'),
      prompt: $t('frameleaf_legacy_remove_confirm_body', { values: { name: mine.contact.name } }),
      confirmText: $t('frameleaf_legacy_remove_action'),
      cancelText: $t('cancel'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    removing = true;
    said = '';
    try {
      await removeLegacyContact();
      mine = { contact: null, waitDays: null, invitedAt: null, acceptedAt: null, claim: null, lockedReady: false };
      syncForm(mine);
      said = $t('frameleaf_legacy_removed');
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_remove_failed'));
    } finally {
      removing = false;
    }
  };

  const refuseClaim = async () => {
    if (!waitingClaim || refusing) {
      return;
    }
    refusing = true;
    said = '';
    try {
      const updatedClaim = await refuseLegacyClaim({ id: waitingClaim.id });
      if (mine) {
        mine = { ...mine, claim: updatedClaim };
      }
      said = $t('frameleaf_legacy_claim_refused');
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_refuse_failed'));
    } finally {
      refusing = false;
    }
  };

  const acceptInvite = async (entry: LegacyContactForMeResponseDto) => {
    busyOwnerId = entry.owner.id;
    said = '';
    try {
      const updated = await acceptLegacyContact({ ownerId: entry.owner.id });
      forMe = forMe.map((item) => (item.owner.id === entry.owner.id ? updated : item));
      said = $t('frameleaf_legacy_accepted_toast', { values: { name: entry.owner.name } });
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_accept_failed'));
    } finally {
      busyOwnerId = null;
    }
  };

  const requestAccess = async (entry: LegacyContactForMeResponseDto) => {
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_legacy_claim_confirm_title', { values: { name: entry.owner.name } }),
      prompt: $t('frameleaf_legacy_claim_confirm_body', {
        values: { name: entry.owner.name, days: entry.waitDays },
      }),
      confirmText: $t('frameleaf_legacy_claim_action'),
      cancelText: $t('cancel'),
    });
    if (!confirmed) {
      return;
    }
    busyOwnerId = entry.owner.id;
    said = '';
    try {
      const claim = await createLegacyClaim({ ownerId: entry.owner.id });
      forMe = forMe.map((item) => (item.owner.id === entry.owner.id ? { ...item, claim } : item));
      said = $t('frameleaf_legacy_claim_started', {
        values: { name: entry.owner.name, date: dateText(claim.releaseAt) },
      });
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_claim_failed'));
    } finally {
      busyOwnerId = null;
    }
  };
</script>

<KitPage>
  {#if loading}
    <Skeleton variant="text" lines={4} width="24rem" />
  {:else if loadFailed}
    <InlineError message={$t('frameleaf_cc_section_load_failed')} onRetry={() => void load()} />
  {:else}
    {#if said}
      <Said message={said} onDismiss={() => (said = '')} />
    {/if}

    <Hero tone={hero.tone} icon={hero.icon} title={hero.title} body={hero.body} label={$t('frameleaf_legacy_title')}>
      {#snippet actions()}
        {#if waitingClaim}
          <Button variant="primary" disabled={refusing} onclick={() => void refuseClaim()}>
            {$t('frameleaf_legacy_refuse_action')}
          </Button>
        {/if}
      {/snippet}
    </Hero>

    <Section title={$t('frameleaf_legacy_your_section')} description={$t('frameleaf_legacy_your_description')}>
      {#if waitingClaim && mine?.contact}
        <Notice tone="warn" title={$t('frameleaf_legacy_claim_banner_title', { values: { name: mine.contact.name } })}>
          {$t('frameleaf_legacy_claim_banner_body', {
            values: {
              requested: dateText(waitingClaim.requestedAt),
              release: dateText(waitingClaim.releaseAt),
            },
          })}
          {#snippet action()}
            <Button variant="primary" disabled={refusing} onclick={() => void refuseClaim()}>
              {$t('frameleaf_legacy_refuse_action')}
            </Button>
          {/snippet}
        </Notice>
      {/if}

      {#if mine?.contact && mine.acceptedAt && !mine.lockedReady}
        <Notice tone="info" title={$t('frameleaf_legacy_locked_not_ready_title')}>
          {$t('frameleaf_legacy_locked_not_ready_body')}
          {#snippet action()}
            <Button
              onclick={() => {
                retryAfterUnlock = 'refresh';
                unlockOpen = true;
              }}
            >
              {$t('frameleaf_legacy_unlock_now')}
            </Button>
          {/snippet}
        </Notice>
      {/if}

      <Row label={$t('frameleaf_legacy_person_label')} help={$t('frameleaf_legacy_person_help')}>
        <div class="picker-col">
          {#if choices.length > 0}
            <select class="select" aria-label={$t('frameleaf_legacy_person_label')} bind:value={selectedContactId}>
              <option value="">{$t('frameleaf_legacy_person_none')}</option>
              {#each choices as person (person.id)}
                <option value={person.id}>
                  {person.email ? `${person.name} · ${person.email}` : person.name}
                </option>
              {/each}
            </select>
          {/if}
          {#if nobodyListed || choices.length === 0 || visibility !== UserVisibility.Everyone}
            <div class="lookup">
              <input
                type="email"
                class="input"
                aria-label={$t('frameleaf_legacy_lookup_label')}
                placeholder={$t('frameleaf_legacy_lookup_placeholder')}
                bind:value={addressInput}
              />
              <Button disabled={!isFullAddress(addressInput) || lookingUp} onclick={() => void lookupByEmail()}>
                {$t('frameleaf_legacy_lookup_button')}
              </Button>
            </div>
            {#if addressError}
              <p class="error" role="alert">{addressError}</p>
            {/if}
          {/if}
        </div>
      </Row>

      <Row label={$t('frameleaf_legacy_wait_label')} help={$t('frameleaf_legacy_wait_help')}>
        <SegmentedControl
          label={$t('frameleaf_legacy_wait_label')}
          value={String(waitDays)}
          options={WAIT_OPTIONS.map((days) => ({
            value: String(days),
            label: $t('frameleaf_legacy_wait_days', { values: { days } }),
          }))}
          onChange={(value) => (waitDays = Number(value) as WaitDays)}
        />
      </Row>

      <div class="actions">
        <Button
          variant="primary"
          disabled={!selectedContactId || !changed || saving}
          onclick={() => void saveContact()}
        >
          {$t('frameleaf_legacy_save_action')}
        </Button>
        {#if mine?.contact}
          <Button variant="danger" disabled={removing} onclick={() => void removeContact()}>
            {$t('frameleaf_legacy_remove_action')}
          </Button>
        {/if}
      </div>
    </Section>

    <Section title={$t('frameleaf_legacy_for_me_section')} description={$t('frameleaf_legacy_for_me_description')}>
      {#if forMe.length === 0}
        <p class="empty">{$t('frameleaf_legacy_for_me_empty')}</p>
      {:else}
        <ItemList>
          {#each forMe as entry (entry.owner.id)}
            {@const claim = entry.claim}
            {@const busy = busyOwnerId === entry.owner.id}
            {@const status = !entry.acceptedAt
              ? $t('frameleaf_legacy_for_me_pending')
              : claim?.outcome === 'waiting'
                ? $t('frameleaf_legacy_for_me_waiting', { values: { date: dateText(claim.releaseAt) } })
                : claim?.outcome === 'released'
                  ? $t('frameleaf_legacy_for_me_released')
                  : claim?.outcome === 'refused'
                    ? $t('frameleaf_legacy_for_me_refused')
                    : $t('frameleaf_legacy_for_me_accepted')}
            {@const tone = !entry.acceptedAt || claim?.outcome === 'waiting' ? 'warn' : 'good'}
            <Item
              icon={mdiShieldAccountOutline}
              name={entry.owner.name}
              detail={$t('frameleaf_legacy_for_me_detail', { values: { days: entry.waitDays } })}
              {tone}
              {status}
              note={entry.acceptedAt && !entry.lockedReady ? $t('frameleaf_legacy_for_me_locked_note') : undefined}
            >
              {#snippet action()}
                {#if !entry.acceptedAt}
                  <Button variant="primary" disabled={busy} onclick={() => void acceptInvite(entry)}>
                    {$t('frameleaf_legacy_accept_action')}
                  </Button>
                {:else if claim?.outcome !== 'waiting' && claim?.outcome !== 'released'}
                  <Button disabled={busy} onclick={() => void requestAccess(entry)}>
                    {$t('frameleaf_legacy_claim_action')}
                  </Button>
                {/if}
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {/if}
    </Section>
  {/if}
</KitPage>

<LockedUnlockDialog bind:open={unlockOpen} {onUnlocked} />

<style>
  .picker-col {
    display: grid;
    justify-items: end;
    gap: var(--fl-space-2);
  }
  .select,
  .input {
    min-width: 15rem;
    height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  .select:focus-visible,
  .input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .lookup,
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .actions {
    padding: var(--fl-space-3) 0 var(--fl-space-4);
  }
  .error {
    margin: 0;
    color: var(--fl-danger);
    font-size: var(--fl-font-callout);
  }
  .empty {
    margin: 0;
    padding: var(--fl-space-2) 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
</style>
