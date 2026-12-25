<script lang="ts">
  /**
   * Account requests on Settings › Users (FL-876; approved mock: prototype `AccountRequests.jsx`, notes/sharing-scope
   * README §7, screens 97–103). The switch lets people ask from the sign-in page (`server.accountRequests`, saved
   * with the page's Save). The requests waiting are listed with Decline and Approve…. Approving chooses the account
   * type (member or guest, never an administrator), the storage and any shared spaces to join, and emails the person
   * a link to choose their own password. Declining sends nothing.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SpacePicker from '$lib/components/frameleaf/settings/people/SpacePicker.svelte';
  import { bytesOfGb, spaceWords } from '$lib/components/frameleaf/settings/people/space';
  import { groupNames } from '$lib/components/frameleaf/user-groups/user-groups';
  import { formatDate, formatTime } from '$lib/frameleaf/date-format';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AccountKind,
    AlbumKind,
    AlbumUserRole,
    approveAccountRequest,
    declineAccountRequest,
    getAccountRequests,
    getAlbumInfo,
    isHttpError,
    type AccountRequestResponseDto,
    type AlbumResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAccountClockOutline, mdiImageMultipleOutline } from '@mdi/js';
  import { untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  let {
    on,
    held = false,
    newSpace,
    onApproved,
    onToggle,
  }: {
    /** Whether people can ask (the settings draft). */
    on: boolean;
    /** A config file decides the settings: the switch shows the saved choice and cannot be changed here. */
    held?: boolean;
    /** "Space for new people", in decimal GB; null is no limit. */
    newSpace: number | null;
    /** A new account was made: the people list reloads. */
    onApproved?: () => void;
    onToggle: (on: boolean) => void;
  } = $props();

  let requests = $state<AccountRequestResponseDto[]>([]);
  let phase = $state<'loading' | 'ready' | 'error'>('loading');

  let load = 0;
  const loadRequests = async () => {
    const current = ++load;
    phase = 'loading';
    try {
      const result = await getAccountRequests();
      if (current === load) {
        requests = result;
        phase = 'ready';
      }
    } catch {
      if (current === load) {
        phase = 'error';
      }
    }
  };
  // Loaded while requests are on, and again each time they are turned on.
  $effect(() => {
    if (on) {
      untrack(() => void loadRequests());
    }
  });

  const firstName = (name: string) => name.trim().split(/\s+/, 1)[0] || name;

  /** "today, 9:12 AM", "yesterday, 6:40 PM" or "12 Nov". */
  const askedWords = (createdAt: string) => {
    const asked = new Date(createdAt);
    const today = new Date();
    const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const days = Math.round((day(today) - day(asked)) / 86_400_000);
    const time = formatTime(asked, undefined, $locale ?? undefined);
    if (days <= 0) {
      return $t('frameleaf_account_request_asked_today', { values: { time } });
    }
    if (days === 1) {
      return $t('frameleaf_account_request_asked_yesterday', { values: { time } });
    }
    const sameYear = asked.getFullYear() === today.getFullYear();
    const date = formatDate(
      asked,
      sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' },
      $locale ?? undefined,
    );
    return $t('frameleaf_account_request_asked_on', { values: { date } });
  };

  // ---- Approve ----
  let approving = $state<AccountRequestResponseDto>();
  let approveOpen = $state(false);
  let accountKind = $state<AccountKind>(AccountKind.Standard);
  let storage = $state<number | null>(null);
  let storageTouched = $state(false);
  let spaces = $state<AlbumResponseDto[]>([]);
  let joining = $state<string[]>([]);
  let approvingBusy = $state(false);
  let approveBody = $state<HTMLElement>();

  const openApprove = (request: AccountRequestResponseDto) => {
    approving = request;
    accountKind = AccountKind.Standard;
    storage = newSpace;
    storageTouched = false;
    joining = [];
    approveOpen = true;
    // shared spaces this administrator owns can be offered; the dialog works without them
    void railSession
      .loadListed()
      .then((albums) => albums.filter(({ kind, role }) => kind === AlbumKind.Space && role === AlbumUserRole.Owner))
      .then((owned) => Promise.all(owned.map(({ id }) => getAlbumInfo({ id }))))
      .then((found) => (spaces = found))
      .catch(() => (spaces = []));
  };

  /** FL-814: a guest starts with no space until an administrator picks some, as when adding a person. */
  const setAccountKind = (kind: AccountKind) => {
    accountKind = kind;
    if (!storageTouched) {
      storage = kind === AccountKind.Guest ? 0 : newSpace;
    }
  };

  const spaceMembers = (space: AlbumResponseDto) => {
    const names = [...new Set(space.albumUsers.map(({ user }) => user.name))];
    return groupNames($t, names, $locale);
  };

  const approve = async () => {
    const request = approving;
    if (!request || approvingBusy) {
      return;
    }
    // an amount that isn't accepted is never replaced by the last good one behind the administrator's back
    const wrong = approveBody?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
    if (wrong) {
      wrong.focus();
      return;
    }
    approvingBusy = true;
    try {
      await approveAccountRequest({
        id: request.id,
        accountRequestApproveDto: {
          accountKind,
          quotaSizeInBytes: bytesOfGb(storage),
          ...(joining.length > 0 && { spaceIds: joining }),
        },
      });
      requests = requests.filter(({ id }) => id !== request.id);
      approveOpen = false;
      onApproved?.();
      toastManager.primary(
        $t(
          accountKind === AccountKind.Guest
            ? 'frameleaf_account_request_approved_guest'
            : 'frameleaf_account_request_approved',
          { values: { name: request.name, email: request.email } },
        ),
      );
    } catch (error) {
      // the account may have been made all the same, with only its email failing: then the request is answered
      await loadRequests();
      const answered = phase === 'ready' && requests.every(({ id }) => id !== request.id);
      if (answered) {
        approveOpen = false;
        onApproved?.();
      }
      // a refusal (4xx) with the request gone means another administrator answered it first
      if (answered && isHttpError(error) && error.status >= 500) {
        toastManager.warning($t('frameleaf_account_request_approved_no_link', { values: { name: request.name } }));
      } else {
        handleError(error, $t('frameleaf_account_request_approve_failed'));
      }
    } finally {
      approvingBusy = false;
    }
  };

  // ---- Decline ----
  let declining = $state<AccountRequestResponseDto>();
  let declineOpen = $state(false);
  const decline = async () => {
    const request = declining;
    if (!request) {
      return;
    }
    await declineAccountRequest({ id: request.id });
    requests = requests.filter(({ id }) => id !== request.id);
    toastManager.primary($t('frameleaf_account_request_declined', { values: { name: request.name } }));
  };
</script>

<Section title={$t('frameleaf_account_request_section')} description={$t('frameleaf_account_request_section_lead')}>
  <Row
    label={$t('frameleaf_account_request_setting')}
    help={on ? $t('frameleaf_account_request_setting_on') : $t('frameleaf_account_request_setting_off')}
  >
    <Switch label={$t('frameleaf_account_request_setting')} checked={on} {held} onChange={onToggle} />
  </Row>

  {#if on}
    {#if !featureFlagsManager.value.email}
      <div class="notice">
        <Notice tone="warn" title={$t('frameleaf_account_request_no_email_title')}>
          {$t('frameleaf_account_request_no_email_body')}
        </Notice>
      </div>
    {/if}
    {#if phase === 'loading'}
      <div class="loading" role="status" aria-busy="true" aria-label={$t('frameleaf_account_request_loading')}>
        <Skeleton variant="block" height="3.5rem" />
        <Skeleton variant="block" height="3.5rem" />
      </div>
    {:else if phase === 'error'}
      <div class="notice">
        <Notice tone="warn" title={$t('frameleaf_account_request_error_title')}>
          {$t('frameleaf_account_request_error_body')}
          {#snippet action()}
            <Button onclick={() => void loadRequests()}>{$t('user_group_retry')}</Button>
          {/snippet}
        </Notice>
      </div>
    {:else}
      <h3 class="subhead">
        {requests.length > 0
          ? $t('frameleaf_account_request_waiting_count', { values: { count: requests.length } })
          : $t('frameleaf_account_request_waiting')}
      </h3>
      {#if requests.length > 0}
        <ItemList>
          {#each requests as request (request.id)}
            <Item
              icon={mdiAccountClockOutline}
              quiet
              name={request.name}
              detail={request.email}
              tone="warn"
              status={askedWords(request.createdAt)}
              note={request.message
                ? $t('frameleaf_account_request_quoted', { values: { message: request.message } })
                : $t('frameleaf_account_request_no_message')}
            >
              {#snippet action()}
                <div class="row-buttons">
                  <Button
                    label={$t('frameleaf_account_request_decline_label', { values: { name: request.name } })}
                    onclick={() => {
                      declining = request;
                      declineOpen = true;
                    }}>{$t('frameleaf_account_request_decline')}</Button
                  >
                  <Button
                    variant="primary"
                    label={$t('frameleaf_account_request_approve_label', { values: { name: request.name } })}
                    onclick={() => openApprove(request)}>{$t('frameleaf_account_request_approve')}</Button
                  >
                </div>
              {/snippet}
            </Item>
          {/each}
        </ItemList>
      {:else}
        <p class="hint">{$t('frameleaf_account_request_none')}</p>
      {/if}
    {/if}
  {/if}
</Section>

{#if approving}
  {@const request = approving}
  {@const first = firstName(request.name)}
  <Dialog
    bind:open={approveOpen}
    title={$t('frameleaf_account_request_approve_title', { values: { name: request.name } })}
    closeLabel={$t('close')}
    stay={approvingBusy}
    onClosed={() => (approving = undefined)}
  >
    <div class="approve" bind:this={approveBody}>
      <p class="who">
        {request.message
          ? `${request.email} · ${$t('frameleaf_account_request_quoted', { values: { message: request.message } })}`
          : request.email}
      </p>
      <div class="part">
        <span class="label">{$t('frameleaf_userpage_kind')}</span>
        <small id="approve-kind-help"
          >{accountKind === AccountKind.Guest
            ? $t('frameleaf_userpage_kind_guest_help')
            : $t('frameleaf_account_request_kind_help', { values: { name: first } })}</small
        >
        <div class="control">
          <Select
            label={$t('frameleaf_userpage_kind')}
            describedBy="approve-kind-help"
            value={accountKind}
            options={[
              { value: AccountKind.Standard, label: $t('frameleaf_account_request_kind_member') },
              { value: AccountKind.Guest, label: $t('frameleaf_account_request_kind_guest') },
            ]}
            onChange={(value) => setAccountKind(value as AccountKind)}
          />
        </div>
      </div>
      <div class="part">
        <span class="label">{$t('frameleaf_account_request_storage')}</span>
        {#if accountKind !== AccountKind.Guest}
          <small
            >{newSpace === null
              ? $t('frameleaf_account_request_storage_none')
              : $t('frameleaf_account_request_storage_help', { values: { space: spaceWords(newSpace) } })}</small
          >
        {/if}
        <div class="control">
          <SpacePicker
            label={$t('frameleaf_account_request_storage')}
            value={storage}
            onChange={(value) => {
              storage = value;
              storageTouched = true;
            }}
          />
        </div>
      </div>
      {#if spaces.length > 0}
        <div class="part">
          <span class="label">{$t('frameleaf_account_request_spaces')}</span>
          <small>{$t('frameleaf_account_request_spaces_help', { values: { name: first } })}</small>
          <ul class="checklist">
            {#each spaces as space (space.id)}
              <li>
                <label class="check">
                  <input
                    type="checkbox"
                    checked={joining.includes(space.id)}
                    onchange={(event) =>
                      (joining = event.currentTarget.checked
                        ? [...joining, space.id]
                        : joining.filter((id) => id !== space.id))}
                  />
                  <span class="check-icon" aria-hidden="true"><Icon icon={mdiImageMultipleOutline} size="20" /></span>
                  <span class="check-text">
                    <strong>{space.albumName}</strong>
                    <small>{spaceMembers(space)}</small>
                  </span>
                </label>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
      <Notice title={$t('frameleaf_account_request_password_title', { values: { name: first } })}>
        {$t('frameleaf_account_request_password_body', { values: { name: first } })}
      </Notice>
    </div>
    {#snippet actions()}
      <button type="button" class="button" disabled={approvingBusy} onclick={() => (approveOpen = false)}
        >{$t('cancel')}</button
      >
      <button type="button" class="button primary" data-initial-focus disabled={approvingBusy} onclick={approve}
        >{$t('frameleaf_account_request_approve_send', { values: { name: first } })}</button
      >
    {/snippet}
  </Dialog>
{/if}

{#if declining}
  {@const request = declining}
  <ConfirmDialog
    bind:open={declineOpen}
    title={$t('frameleaf_account_request_decline_title', { values: { name: request.name } })}
    prompt={$t('frameleaf_account_request_decline_body', { values: { name: firstName(request.name) } })}
    cancelText={$t('frameleaf_account_request_keep')}
    confirmText={$t('frameleaf_account_request_decline')}
    danger
    onConfirm={decline}
    onClose={() => (declining = undefined)}
  />
{/if}

<style>
  .subhead {
    margin: 0;
    padding: var(--fl-space-5) 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .hint {
    margin: 0;
    padding: 0 0 var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .loading {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) 0 var(--fl-space-5);
  }
  .notice {
    padding: var(--fl-space-4) 0 var(--fl-space-5);
  }
  .row-buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    justify-content: flex-end;
  }
  .approve {
    display: grid;
    gap: var(--fl-space-6);
  }
  .who {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .part {
    display: grid;
    gap: var(--fl-space-2);
  }
  .part > .label {
    font-weight: 600;
  }
  .part > small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .control {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    padding-top: var(--fl-space-1);
  }
  .checklist {
    display: grid;
    gap: var(--fl-space-2);
    margin: var(--fl-space-1) 0 0;
    padding: 0;
    list-style: none;
  }
  .check {
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 60px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    cursor: pointer;
  }
  .check input {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .check-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: var(--fl-radius-control);
    color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 12%, transparent);
  }
  .check-text {
    display: grid;
    gap: var(--fl-space-half);
  }
  .check-text small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
</style>
