<script lang="ts">
  /**
   * Personal › Your sign-in & privacy › Legacy contact (FL-833 server, FL-851; prototype `Household.jsx`
   * `LegacyContact`, copy in the prototype's `notes/household/README.md`).
   *
   * The owner's side: choose someone on this server and a waiting time of 7, 14 or 30 days, see whether they
   * accepted, change or remove them. A waiting request is cancelled from the banner drawn over every page.
   * The contact's side, one card for each person who named them: accept or decline, ask for access, see the
   * time left and withdraw, and open the library once it is given.
   *
   * Owner decision 2026-12-08: a release includes Locked photos, as Locked copies the contact opens with
   * their own PIN. The owner's Locked key is sealed for the contact at the owner's next unlock ("wrap at
   * naming"), which is what the "Unlock Locked now" notice is for.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Points from '$lib/components/frameleaf/settings/kit/Points.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { legacyContact, loadLegacyContact } from '$lib/frameleaf/legacy-contact.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import { findUserByAddress, isFullAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import {
    acceptLegacyContact,
    createLegacyClaim,
    declineLegacyContact,
    getLegacyContactsForMe,
    isHttpError,
    removeLegacyContact,
    searchUsers,
    setLegacyContact,
    UserAvatarColor,
    UserVisibility,
    withdrawLegacyClaim,
    type LegacyContactForMeResponseDto,
    type LegacyPersonDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountPlusOutline,
    mdiClockOutline,
    mdiImageMultipleOutline,
    mdiKeyChainVariant,
    mdiMagnify,
    mdiShieldAccountOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  type WaitDays = 7 | 14 | 30;
  const WAIT_OPTIONS: readonly WaitDays[] = [7, 14, 30];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const asWait = (days: number | null | undefined): WaitDays =>
    WAIT_OPTIONS.includes(days as WaitDays) ? (days as WaitDays) : 14;

  const mine = $derived(legacyContact.mine);
  let forMe = $state<LegacyContactForMeResponseDto[]>([]);
  let accounts = $state<UserResponseDto[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);
  let said = $state('');

  // the "Choose a legacy contact" sheet
  let choosing = $state(false);
  let query = $state('');
  let chosenId = $state('');
  let chosenWait = $state<WaitDays>(14);
  let sheetError = $state('');
  let lookingUp = $state(false);
  let saving = $state(false);
  let removing = $state(false);
  let busyOwnerId = $state<string | null>(null);

  // the Locked unlock (a 403 on naming a contact, or sealing the Locked key for one who accepted)
  let unlockOpen = $state(false);
  let retryAfterUnlock = $state<'save' | 'refresh' | null>(null);

  const meId = $derived(authManager.authenticated ? authManager.user.id : '');
  const visibility = $derived(serverConfigManager.value.userVisibility ?? UserVisibility.Everyone);
  /** Not everyone is listed, so a person can also be found by their exact email address (FL-1743). */
  const canLookUp = $derived(visibility !== UserVisibility.Everyone);

  /** A person known only by id and name, drawn as their initial. */
  const asUser = (person: LegacyPersonDto): UserResponseDto =>
    accounts.find((user) => user.id === person.id) ?? {
      id: person.id,
      name: person.name,
      email: '',
      avatarColor: UserAvatarColor.Primary,
      profileImagePath: '',
      profileChangedAt: '',
    };

  const dayText = (value: string | number) => formatDate(new Date(value), { day: 'numeric', month: 'short' }, $locale);
  const waitText = (days: number) => $t('frameleaf_legacy_wait_days', { values: { days } });

  const candidates = $derived(accounts.filter((user) => user.id !== meId));
  const needle = $derived(query.trim().toLowerCase());
  const shown = $derived(candidates.filter((user) => !needle || user.name.toLowerCase().includes(needle)));
  const chosen = $derived(candidates.find((user) => user.id === chosenId));

  /** "What happens if access is given": who it names, or "Your legacy contact" before anyone is chosen. */
  const releasePoints = (name: string) =>
    [
      $t('frameleaf_legacy_release_see', { values: { name } }),
      $t('frameleaf_legacy_release_read_only'),
      $t('frameleaf_legacy_release_locked', { values: { name } }),
      $t('frameleaf_legacy_release_albums'),
      $t('frameleaf_legacy_release_cancel'),
    ].map((text) => ({ text }));

  const load = async () => {
    loading = true;
    loadFailed = false;
    try {
      const [, incoming, users] = await Promise.all([
        loadLegacyContact(),
        getLegacyContactsForMe(),
        searchUsers({}).catch(() => [] as UserResponseDto[]),
      ]);
      forMe = incoming ?? [];
      accounts = users ?? [];
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  };

  onMount(() => {
    void load();
  });

  const openSheet = () => {
    chosenId = mine?.contact?.id ?? '';
    chosenWait = asWait(mine?.waitDays);
    query = '';
    sheetError = '';
    choosing = true;
  };

  const lookUp = async () => {
    const address = query.trim();
    if (!isFullAddress(address) || lookingUp) {
      return;
    }
    lookingUp = true;
    sheetError = '';
    try {
      const match = await findUserByAddress(address);
      if (!match || match.id === meId) {
        sheetError = $t('frameleaf_legacy_lookup_not_found');
        return;
      }
      accounts = withAddressMatch(accounts, match);
      chosenId = match.id;
      query = '';
    } catch {
      sheetError = $t('frameleaf_legacy_lookup_not_found');
    } finally {
      lookingUp = false;
    }
  };

  /** Names the contact, or changes the waiting time; the server asks for an unlocked session with a 403. */
  const save = async (contactId: string, waitDays: WaitDays) => {
    if (!contactId || saving) {
      return;
    }
    saving = true;
    said = '';
    sheetError = '';
    try {
      const updated = await setLegacyContact({ legacyContactUpdateDto: { contactId, waitDays } });
      legacyContact.mine = updated;
      choosing = false;
    } catch (error) {
      if (isHttpError(error) && error.status === 403) {
        chosenId = contactId;
        chosenWait = waitDays;
        retryAfterUnlock = 'save';
        unlockOpen = true;
        return;
      }
      const message = getServerErrorMessage(error) ?? $t('frameleaf_legacy_save_failed');
      if (choosing) {
        sheetError = message;
      } else {
        handleError(error, message);
      }
    } finally {
      saving = false;
    }
  };

  const onUnlocked = () => {
    const next = retryAfterUnlock;
    retryAfterUnlock = null;
    unlockOpen = false;
    if (next === 'save') {
      void save(chosenId, chosenWait);
    } else if (next === 'refresh') {
      void load();
    }
  };

  const remove = async () => {
    const contact = mine?.contact;
    if (!contact || removing) {
      return;
    }
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_legacy_remove_confirm_title'),
      prompt: $t('frameleaf_legacy_remove_confirm_body', { values: { name: contact.name } }),
      confirmText: $t('frameleaf_legacy_remove'),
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
      legacyContact.mine = {
        contact: null,
        waitDays: null,
        invitedAt: null,
        acceptedAt: null,
        claim: null,
        lockedReady: false,
      };
      said = $t('frameleaf_legacy_removed', { values: { name: contact.name } });
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_remove_failed'));
    } finally {
      removing = false;
    }
  };

  // ---- the contact's side ----
  /** Runs one of the contact's actions for an owner, saying what went wrong in place of a silent failure. */
  const act = async (entry: LegacyContactForMeResponseDto, work: () => Promise<void>) => {
    busyOwnerId = entry.owner.id;
    said = '';
    try {
      await work();
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_action_failed'));
      // the nightly release may have moved the request on first; show where it stands now
      void getLegacyContactsForMe()
        .then((incoming) => (forMe = incoming ?? []))
        .catch(() => {});
    } finally {
      busyOwnerId = null;
    }
  };
  const replace = (ownerId: string, next: LegacyContactForMeResponseDto) =>
    (forMe = forMe.map((item) => (item.owner.id === ownerId ? next : item)));

  const accept = (entry: LegacyContactForMeResponseDto) =>
    act(entry, async () => {
      replace(entry.owner.id, await acceptLegacyContact({ ownerId: entry.owner.id }));
      said = $t('frameleaf_legacy_accepted', { values: { owner: entry.owner.name } });
    });

  /** Decline an invitation, or step down later: either way they are no longer this person's contact. */
  const decline = async (entry: LegacyContactForMeResponseDto) => {
    if (entry.acceptedAt) {
      const confirmed = await confirmFrameleaf({
        title: $t('frameleaf_legacy_step_down_confirm', { values: { owner: entry.owner.name } }),
        prompt: $t('frameleaf_legacy_step_down_confirm_body', { values: { owner: entry.owner.name } }),
        confirmText: $t('frameleaf_legacy_step_down'),
        cancelText: $t('cancel'),
        danger: true,
      });
      if (!confirmed) {
        return;
      }
    }
    await act(entry, async () => {
      await declineLegacyContact({ ownerId: entry.owner.id });
      forMe = forMe.filter((item) => item.owner.id !== entry.owner.id);
      said = $t('frameleaf_legacy_declined', { values: { owner: entry.owner.name } });
    });
  };

  const request = async (entry: LegacyContactForMeResponseDto) => {
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_legacy_request_confirm', { values: { owner: entry.owner.name } }),
      prompt: $t('frameleaf_legacy_request_confirm_body', {
        values: { owner: entry.owner.name, date: dayText(Date.now() + entry.waitDays * DAY_MS) },
      }),
      confirmText: $t('frameleaf_legacy_request_action'),
      cancelText: $t('cancel'),
    });
    if (!confirmed) {
      return;
    }
    await act(entry, async () => {
      const claim = await createLegacyClaim({ ownerId: entry.owner.id });
      replace(entry.owner.id, { ...entry, claim });
    });
  };

  const withdraw = (entry: LegacyContactForMeResponseDto) =>
    act(entry, async () => {
      await withdrawLegacyClaim({ ownerId: entry.owner.id });
      replace(entry.owner.id, { ...entry, claim: null });
      said = $t('frameleaf_legacy_withdrawn', { values: { owner: entry.owner.name } });
    });

  type CardState = 'invited' | 'request' | 'requested' | 'released';
  const stateOf = (entry: LegacyContactForMeResponseDto): CardState => {
    if (!entry.acceptedAt) {
      return 'invited';
    }
    if (entry.claim?.outcome === 'waiting') {
      return 'requested';
    }
    return entry.claim?.outcome === 'released' ? 'released' : 'request';
  };
  const CARD_ICON: Record<CardState, string> = {
    invited: mdiShieldAccountOutline,
    request: mdiKeyChainVariant,
    requested: mdiClockOutline,
    released: mdiImageMultipleOutline,
  };

  /** How much of the wait has passed (0 to 1) and how many days are left, for the countdown. */
  const countdown = (requestedAt: string, releaseAt: string) => {
    const start = new Date(requestedAt).getTime();
    const end = new Date(releaseAt).getTime();
    const now = Date.now();
    return {
      fraction: end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 1,
      days: Math.max(0, Math.ceil((end - now) / DAY_MS)),
    };
  };
</script>

<KitPage>
  {#if loading}
    <div role="status" aria-label={$t('frameleaf_legacy_loading')}>
      <Skeleton variant="text" lines={4} width="24rem" />
    </div>
  {:else if loadFailed}
    <InlineError message={$t('frameleaf_legacy_error')} onRetry={() => void load()} />
  {:else}
    {#if said}
      <Said message={said} onDismiss={() => (said = '')} />
    {/if}

    {#each forMe as entry (entry.owner.id)}
      {@const owner = entry.owner.name}
      {@const state = stateOf(entry)}
      {@const busy = busyOwnerId === entry.owner.id}
      {@const wait = waitText(entry.waitDays)}
      {@const title =
        state === 'invited'
          ? $t('frameleaf_legacy_invited_title', { values: { owner } })
          : state === 'request'
            ? $t('frameleaf_legacy_request_title', { values: { owner } })
            : state === 'requested' && entry.claim
              ? $t('frameleaf_legacy_requested', { values: { date: dayText(entry.claim.requestedAt) } })
              : $t('frameleaf_legacy_released_title', { values: { owner } })}
      <section class="card" aria-label={title}>
        <div class="card-head">
          <PersonPhoto user={asUser(entry.owner)} size="lg" />
          <span class="card-icon" aria-hidden="true"><Icon icon={CARD_ICON[state]} size="22" /></span>
        </div>
        <h2>{title}</h2>
        {#if state === 'invited'}
          <p>{$t('frameleaf_legacy_invited_body', { values: { owner, wait } })}</p>
          <Points
            rows={[
              { text: $t('frameleaf_legacy_invited_read_only') },
              { text: $t('frameleaf_legacy_invited_locked') },
              { text: $t('frameleaf_legacy_invited_leave', { values: { owner } }) },
            ]}
          />
          <div class="card-actions">
            <Button disabled={busy} onclick={() => void decline(entry)}>{$t('frameleaf_legacy_decline')}</Button>
            <Button variant="primary" disabled={busy} onclick={() => void accept(entry)}>
              {$t('frameleaf_legacy_accept')}
            </Button>
          </div>
        {:else if state === 'request'}
          <p>{$t('frameleaf_legacy_request_body', { values: { owner, wait } })}</p>
          <div class="card-actions">
            <Button variant="quiet" disabled={busy} onclick={() => void decline(entry)}>
              {$t('frameleaf_legacy_step_down')}
            </Button>
            <Button variant="primary" disabled={busy} onclick={() => void request(entry)}>
              {$t('frameleaf_legacy_request_action')}
            </Button>
          </div>
        {:else if state === 'requested' && entry.claim}
          {@const left = countdown(entry.claim.requestedAt, entry.claim.releaseAt)}
          <p>
            {$t('frameleaf_legacy_requested_body', { values: { owner, date: dayText(entry.claim.releaseAt) } })}
          </p>
          <div class="countdown">
            <span class="track" aria-hidden="true"><span style:width="{Math.round(left.fraction * 100)}%"></span></span>
            <small>
              {$t('frameleaf_legacy_days_left', {
                values: { count: left.days, date: dayText(entry.claim.releaseAt) },
              })}
            </small>
          </div>
          <div class="card-actions">
            <Button disabled={busy} onclick={() => void withdraw(entry)}>{$t('frameleaf_legacy_withdraw')}</Button>
          </div>
        {:else}
          <p>{$t('frameleaf_legacy_released_body', { values: { owner, wait } })}</p>
          <div class="card-actions">
            <Button variant="primary" onclick={() => void goto(Route.viewPartner({ id: entry.owner.id }))}>
              {$t('frameleaf_legacy_open', { values: { owner } })}
            </Button>
          </div>
        {/if}
      </section>
    {/each}

    {#if mine?.contact}
      {@const name = mine.contact.name}
      {@const wait = waitText(asWait(mine.waitDays))}
      <Section title={$t('frameleaf_legacy_your_section')}>
        {#if mine.acceptedAt && !mine.lockedReady}
          <Notice tone="info" title={$t('frameleaf_legacy_locked_not_ready_title', { values: { name } })}>
            {$t('frameleaf_legacy_locked_not_ready_body', { values: { name } })}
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
        <div class="contact">
          <PersonPhoto user={asUser(mine.contact)} size="lg" />
          <div class="contact-copy">
            <strong>
              {mine.acceptedAt
                ? $t('frameleaf_legacy_active', { values: { name } })
                : $t('frameleaf_legacy_pending', { values: { name } })}
            </strong>
            <p>
              {mine.acceptedAt
                ? $t('frameleaf_legacy_active_body', { values: { name, wait } })
                : $t('frameleaf_legacy_pending_body', { values: { name } })}
            </p>
          </div>
          <Pill tone={mine.acceptedAt ? 'good' : 'warn'}>
            {mine.acceptedAt ? $t('frameleaf_legacy_pill_accepted') : $t('frameleaf_legacy_pill_asked')}
          </Pill>
          <div class="contact-actions">
            <Button onclick={openSheet}>{$t('frameleaf_legacy_change')}</Button>
            <Button variant="danger" disabled={removing} onclick={() => void remove()}>
              {$t('frameleaf_legacy_remove')}
            </Button>
          </div>
        </div>
        <Row label={$t('frameleaf_legacy_wait')} help={$t('frameleaf_legacy_wait_help')}>
          <SegmentedControl
            label={$t('frameleaf_legacy_wait')}
            value={String(asWait(mine.waitDays))}
            disabled={saving}
            options={WAIT_OPTIONS.map((days) => ({ value: String(days), label: waitText(days) }))}
            onChange={(value) => void save(mine.contact?.id ?? '', Number(value) as WaitDays)}
          />
        </Row>
      </Section>
    {:else}
      <div class="none">
        <span class="none-icon" aria-hidden="true"><Icon icon={mdiShieldAccountOutline} size="36" /></span>
        <strong>{$t('frameleaf_legacy_none')}</strong>
        <p>{$t('frameleaf_legacy_none_body')}</p>
        <Button variant="primary" onclick={openSheet}>
          <Icon icon={mdiAccountPlusOutline} size="1.125em" aria-hidden />
          {$t('frameleaf_legacy_choose')}
        </Button>
      </div>
    {/if}

    <Section title={$t('frameleaf_legacy_release_title')}>
      <div class="points">
        <Points rows={releasePoints(mine?.contact?.name ?? $t('frameleaf_legacy_release_someone'))} />
      </div>
    </Section>
  {/if}
</KitPage>

<Dialog title={$t('frameleaf_legacy_choose')} closeLabel={$t('close')} bind:open={choosing}>
  {#snippet actions()}
    <Button onclick={() => (choosing = false)}>{$t('cancel')}</Button>
    <Button variant="primary" disabled={!chosen || saving} onclick={() => void save(chosenId, chosenWait)}>
      {chosen ? $t('frameleaf_legacy_ask', { values: { name: chosen.name } }) : $t('frameleaf_legacy_ask_them')}
    </Button>
  {/snippet}
  <div class="sheet">
    {#if sheetError}
      <p class="error" role="alert">{sheetError}</p>
    {/if}
    <label class="search">
      <Icon icon={mdiMagnify} size="18" aria-hidden />
      <input
        type="search"
        data-initial-focus
        aria-label={$t('frameleaf_legacy_pick_search')}
        placeholder={$t('frameleaf_legacy_pick_search')}
        bind:value={query}
        onkeydown={(event) => {
          if (event.key === 'Enter' && canLookUp) {
            void lookUp();
          }
        }}
      />
    </label>
    <p class="help">
      {$t('frameleaf_legacy_pick_help')}
      {#if canLookUp}{$t('frameleaf_legacy_pick_lookup_help')}{/if}
    </p>
    {#if canLookUp && isFullAddress(query)}
      <div>
        <Button disabled={lookingUp} onclick={() => void lookUp()}>{$t('frameleaf_legacy_lookup_button')}</Button>
      </div>
    {:else if shown.length === 0}
      <p class="help">{$t('frameleaf_legacy_pick_no_match')}</p>
    {/if}
    {#if shown.length > 0}
      <ul role="radiogroup" aria-label={$t('frameleaf_legacy_title')}>
        {#each shown as user (user.id)}
          <li class:is-on={chosenId === user.id}>
            <label>
              <input type="radio" name="legacy-contact" value={user.id} bind:group={chosenId} />
              <PersonPhoto {user} size="md" />
              <strong>{user.name}</strong>
            </label>
          </li>
        {/each}
      </ul>
    {/if}
    <div class="block">
      <h3>{$t('frameleaf_legacy_wait')}</h3>
      <SegmentedControl
        label={$t('frameleaf_legacy_wait')}
        value={String(chosenWait)}
        options={WAIT_OPTIONS.map((days) => ({ value: String(days), label: waitText(days) }))}
        onChange={(value) => (chosenWait = Number(value) as WaitDays)}
      />
      <p class="help">{$t('frameleaf_legacy_wait_help')}</p>
    </div>
    <div class="explain block">
      <h3>
        {chosen
          ? $t('frameleaf_legacy_release_title_named', { values: { name: chosen.name } })
          : $t('frameleaf_legacy_release_title')}
      </h3>
      <Points rows={releasePoints(chosen?.name ?? $t('frameleaf_legacy_release_someone'))} />
    </div>
  </div>
</Dialog>

<LockedUnlockDialog bind:open={unlockOpen} {onUnlocked} />

<style>
  /* The contact's card (prototype `.hh-card`): one person who named you, and what you can do about it. */
  .card {
    display: grid;
    gap: var(--fl-space-4);
    max-width: 40rem;
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .card-head {
    position: relative;
    width: fit-content;
  }
  .card-icon {
    position: absolute;
    right: calc(-1 * var(--fl-space-3));
    bottom: calc(-1 * var(--fl-space-2));
    display: inline-flex;
    padding: var(--fl-space-1);
    color: var(--fl-accent);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: 50%;
  }
  .card h2 {
    margin: var(--fl-space-2) 0 0;
    font-size: var(--fl-font-headline);
    font-weight: 600;
  }
  .card p,
  .contact-copy p,
  .none p,
  .help {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .card-actions,
  .contact-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .card-actions {
    margin-top: var(--fl-space-2);
  }
  .countdown {
    display: grid;
    gap: var(--fl-space-2);
  }
  .track {
    display: block;
    height: 6px;
    overflow: hidden;
    background: var(--fl-raised);
    border-radius: var(--fl-radius-pill);
  }
  .track span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
  }
  .countdown small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  /* The owner's row (prototype `.hh-legacy-row`). */
  .contact {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0 var(--fl-space-5);
  }
  .contact-copy {
    display: grid;
    flex: 1 1 16rem;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .contact-copy strong,
  .none strong {
    font-weight: 600;
  }
  /* Nobody chosen yet (prototype `.hh-empty`). */
  .none {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-10) var(--fl-space-5);
    text-align: center;
    border: 1px dashed var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .none p {
    max-width: 30rem;
  }
  .none-icon {
    display: inline-flex;
    color: var(--fl-muted);
  }
  .points {
    padding: var(--fl-space-2) 0 var(--fl-space-5);
  }
  /* The sheet (prototype `Sheet` with `.hh-search`, `.hh-pick-list`, `.hh-block`). */
  .sheet {
    display: grid;
    gap: var(--fl-space-4);
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
    padding: 0 var(--fl-space-4);
    color: var(--fl-muted);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .search:focus-within {
    border-color: var(--fl-accent);
  }
  .search input {
    flex: 1;
    min-width: 0;
    color: var(--fl-text);
    font: inherit;
    background: transparent;
    border: 0;
    outline: none;
  }
  ul {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 16rem;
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
  li label:hover,
  li.is-on label {
    background: var(--fl-raised);
  }
  li input {
    width: 18px;
    height: 18px;
    accent-color: var(--fl-accent);
  }
  li strong {
    font-weight: 600;
  }
  .block {
    display: grid;
    gap: var(--fl-space-3);
  }
  .block h3 {
    margin: 0;
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .explain {
    padding: var(--fl-space-4);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-control);
  }
  .error {
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    font-size: var(--fl-font-small);
    background: color-mix(in srgb, var(--fl-danger) 14%, transparent);
    border-radius: var(--fl-radius-control);
  }
</style>
