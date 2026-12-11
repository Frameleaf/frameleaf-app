<script lang="ts">
  /**
   * One person (FL-516, after the prototype's `Person` in `settings-v2/cloud/People.jsx`), in three
   * parts in place of seven tabs:
   *
   * - **About**: name, email, role and the space they have (a short list with "Other…"), saved together.
   * - **Sign-in & security**: helping someone back in (a temporary password, clearing their PIN,
   *   signing out their devices) through `AccountSecurityPanel`. Their password, PIN and Locked photos
   *   are never shown.
   * - **What they've turned on**: their own choices as a summary, read-only, with "Change for them…"
   *   (after a confirmation) opening the editor `AccountPreferencesEditor` as before. Account ID and the
   *   folder name on disk are under Advanced, with the account's recent changes.
   *
   * Then removing them, which says what happens and when (`AccountLifecyclePanel`).
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import AccountLifecyclePanel from '$lib/components/frameleaf/AccountLifecyclePanel.svelte';
  import AccountPreferencesEditor from '$lib/components/frameleaf/AccountPreferencesEditor.svelte';
  import AccountSecurityPanel from '$lib/components/frameleaf/AccountSecurityPanel.svelte';
  import DesktopMemberApproval from '$lib/components/frameleaf/DesktopMemberApproval.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import SpacePicker from '$lib/components/frameleaf/settings/people/SpacePicker.svelte';
  import { bytesOfGb, gbOfBytes, gibWords, spaceWords } from '$lib/components/frameleaf/settings/people/space';
  import { accountLifecycle, canChangeRole } from '$lib/frameleaf/accounts';
  import { goto } from '$app/navigation';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { handleUpdateUserAdmin } from '$lib/services/user-admin.service';
  import { copyToClipboard } from '$lib/utils';
  import {
    AccountKind,
    searchUsersAdmin,
    setChildPassword,
    type SessionResponseDto,
    type UserAdminResponseDto,
    type UserPreferencesResponseDto,
    type UserPreferencesUpdateDto,
  } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { handleError } from '$lib/utils/handle-error';
  import { t } from 'svelte-i18n';

  type Props = {
    user: UserAdminResponseDto;
    users?: UserAdminResponseDto[];
    preferences: UserPreferencesResponseDto;
    sessions: SessionResponseDto[];
    savePreferences: (update: UserPreferencesUpdateDto) => Promise<UserPreferencesResponseDto>;
    loadPreferences: () => Promise<UserPreferencesResponseDto>;
    onPreferencesSaved?: () => void;
    onOpenPrivacy?: () => void;
  };
  let {
    user,
    users: providedUsers,
    preferences,
    sessions,
    savePreferences,
    loadPreferences,
    onPreferencesSaved,
    onOpenPrivacy,
  }: Props = $props();

  const MAX_USERNAME_LENGTH = 64;
  const normalizeKind = (kind?: string): AccountKind =>
    kind === AccountKind.Child
      ? AccountKind.Child
      : kind === AccountKind.Guest
        ? AccountKind.Guest
        : AccountKind.Standard;
  const toDateInput = (iso?: string | null) => {
    if (!iso) {
      return '';
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return iso.slice(0, 10);
    }
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const sameIds = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

  const live = $derived(accountLifecycle(user) === 'active');
  const selfId = $derived(authManager.authenticated ? authManager.user.id : undefined);
  const isSelf = $derived(selfId === user.id);
  const isGuardianOfChild = $derived(
    user.accountKind === AccountKind.Child && !!selfId && (user.guardianIds ?? []).includes(selfId),
  );

  let loadedUsers = $state<UserAdminResponseDto[]>([]);
  const allUsers = $derived(providedUsers ?? loadedUsers);
  const adultCandidates = $derived(
    allUsers.filter((item) => item.id !== user.id && !item.deletedAt && item.accountKind !== AccountKind.Child),
  );

  // ---- About: one form, saved together ----
  let name = $state('');
  let email = $state('');
  let username = $state('');
  let accountKind = $state<AccountKind>(AccountKind.Standard);
  let guardianIds = $state<string[]>([]);
  let accessEndsDate = $state('');
  let isAdmin = $state(false);
  let space = $state<number | null>(null);
  let storageLabel = $state('');
  let saving = $state(false);
  const reset = () => {
    name = user.name;
    email = user.email;
    username = user.username ?? '';
    accountKind = normalizeKind(user.accountKind);
    guardianIds = [...(user.guardianIds ?? [])];
    accessEndsDate = toDateInput(user.accessEndsAt);
    isAdmin = user.isAdmin;
    space = gbOfBytes(user.quotaSizeInBytes);
    storageLabel = user.storageLabel ?? '';
  };
  $effect.pre(() => {
    void user;
    reset();
  });
  $effect(() => {
    if (!providedUsers && accountKind === AccountKind.Child && loadedUsers.length === 0) {
      void (async () => {
        try {
          const list = await searchUsersAdmin({ withDeleted: false });
          if (Array.isArray(list)) {
            loadedUsers = list;
          }
        } catch {
          // guardians stay as stored
        }
      })();
    }
  });

  const savedKind = $derived(normalizeKind(user.accountKind));
  const savedEndDate = $derived(toDateInput(user.accessEndsAt));
  const accessExpired = $derived(!!user.accessEndsAt && new Date(user.accessEndsAt).getTime() <= Date.now());
  const trimmedEmail = $derived(email.trim());
  const trimmedUsername = $derived(username.trim());
  const hasEmail = $derived(trimmedEmail.includes('@'));
  const usernameInvalid = $derived(
    trimmedUsername.length > 0 && (trimmedUsername.includes('@') || trimmedUsername.length > MAX_USERNAME_LENGTH),
  );
  const changed = $derived(
    name !== user.name ||
      email !== user.email ||
      username !== (user.username ?? '') ||
      accountKind !== savedKind ||
      (accountKind === AccountKind.Child && !sameIds(guardianIds, user.guardianIds ?? [])) ||
      accessEndsDate !== savedEndDate ||
      isAdmin !== user.isAdmin ||
      space !== gbOfBytes(user.quotaSizeInBytes) ||
      storageLabel !== (user.storageLabel ?? ''),
  );
  /** Today in this browser's time zone, as a date field writes it. */
  const today = new Date().toLocaleDateString('sv');
  /** A newly chosen end date can't have passed; one already stored (an ended guest) is left to be moved forward. */
  const endsInPast = $derived(!!accessEndsDate && accessEndsDate !== savedEndDate && accessEndsDate < today);
  const valid = $derived(
    name.trim().length > 0 &&
      (hasEmail || (trimmedUsername.length > 0 && !usernameInvalid)) &&
      (!trimmedEmail || hasEmail) &&
      !usernameInvalid &&
      (accountKind !== AccountKind.Child || guardianIds.length > 0) &&
      !endsInPast,
  );
  /** "Extend a month": a month after the end date, or after today when that has passed. */
  const extend = () => {
    const [year, month, day] = (accessEndsDate > today ? accessEndsDate : today).split('-').map(Number);
    // `month` is 1-based, so as a 0-based index it is already next month; keep the day inside that month (31 Jan → 28 Feb)
    const lastDay = new Date(year, month + 1, 0).getDate();
    accessEndsDate = new Date(year, month, Math.min(day, lastDay)).toLocaleDateString('sv');
  };

  const toggleGuardian = (id: string) => {
    guardianIds = guardianIds.includes(id) ? guardianIds.filter((other) => other !== id) : [...guardianIds, id];
  };

  const save = async () => {
    saving = true;
    try {
      const nextEndIso = accessEndsDate ? new Date(`${accessEndsDate}T23:59:59`).toISOString() : null;
      await handleUpdateUserAdmin(user, {
        ...(name !== user.name && { name: name.trim() }),
        ...(email !== user.email && { email: trimmedEmail || null }),
        ...(username !== (user.username ?? '') && { username: trimmedUsername || null }),
        ...(accountKind !== savedKind && { accountKind }),
        ...(accountKind === AccountKind.Child &&
          (accountKind !== savedKind || !sameIds(guardianIds, user.guardianIds ?? [])) && { guardianIds }),
        ...(accessEndsDate !== savedEndDate && { accessEndsAt: nextEndIso }),
        ...(isAdmin !== user.isAdmin && { isAdmin: accountKind === AccountKind.Standard && isAdmin }),
        ...(space !== gbOfBytes(user.quotaSizeInBytes) && { quotaSizeInBytes: bytesOfGb(space) }),
        ...(storageLabel !== (user.storageLabel ?? '') && { storageLabel: storageLabel.trim() || null }),
      });
    } finally {
      saving = false;
    }
  };

  // ---- Guardian child password reset (FL-814) ----
  let childPassword = $state('');
  let childPasswordOpen = $state(false);
  let settingChildPassword = $state(false);
  const submitChildPassword = async () => {
    if (childPassword.length < 8 || settingChildPassword) {
      return;
    }
    settingChildPassword = true;
    try {
      await setChildPassword({ id: user.id, userChildPasswordDto: { password: childPassword } });
      childPassword = '';
      childPasswordOpen = false;
      toastManager.primary($t('frameleaf_userpage_child_password_saved', { values: { name: user.name } }));
    } catch (error) {
      handleError(error, $t('errors.unable_to_reset_password'));
    } finally {
      settingChildPassword = false;
    }
  };

  // ---- Pause new uploads: saved as soon as it is switched (FL-538) ----
  let pausing = $state(false);
  // follows the saved choice, and shows a switch at once while it saves
  let paused = $derived(user.uploadsPaused);
  const setPaused = async (next: boolean) => {
    paused = next;
    pausing = true;
    try {
      if (!(await handleUpdateUserAdmin(user, { uploadsPaused: next }))) {
        paused = user.uploadsPaused;
      }
    } finally {
      pausing = false;
    }
  };

  // Unrounded, so a small library reads "45 MB" here as it does in the list, not "50 MB".
  const usedGb = $derived((user.quotaUsageInBytes ?? 0) / 1e9);
  /** An older account's whole-GiB quota, kept as its own choice until it is changed. */
  const kept = $derived.by(() => {
    const label = user.quotaSizeInBytes ? gibWords(user.quotaSizeInBytes) : undefined;
    return label ? { gb: gbOfBytes(user.quotaSizeInBytes)!, label } : undefined;
  });
  const spaceHelp = $derived.by(() => {
    const limit = gbOfBytes(user.quotaSizeInBytes);
    const used = spaceWords(usedGb);
    if (limit === null) {
      return $t('frameleaf_userpage_space_help_none', { values: { name: user.name, used } });
    }
    const limitWords = kept?.label ?? spaceWords(limit);
    return limit > usedGb
      ? $t('frameleaf_userpage_space_help', {
          values: { name: user.name, used, limit: limitWords, free: spaceWords(limit - usedGb) },
        })
      : $t('frameleaf_userpage_space_help_full', { values: { name: user.name, used, limit: limitWords } });
  });

  // ---- What they've turned on: a summary, and the editor only on request ----
  let changing = $state(false);
  let confirming = $state(false);
  const onOff = (on: boolean | undefined) => (on ? $t('frameleaf_userpage_on') : $t('frameleaf_userpage_off'));
  const facts = $derived([
    {
      label: $t('frameleaf_userpage_fact_memories'),
      value: onOff(preferences.memories?.enabled),
    },
    {
      label: $t('frameleaf_userpage_fact_people'),
      value: onOff(preferences.people?.enabled),
    },
    {
      label: $t('frameleaf_userpage_fact_extras'),
      value:
        [
          preferences.folders?.enabled && $t('frameleaf_userpage_fact_folders'),
          preferences.tags?.enabled && $t('frameleaf_userpage_fact_tags'),
          preferences.ratings?.enabled && $t('frameleaf_userpage_fact_ratings'),
        ]
          .filter(Boolean)
          .join(', ') || $t('frameleaf_userpage_off'),
    },
    {
      label: $t('frameleaf_userpage_fact_emails'),
      value: preferences.emailNotifications?.enabled
        ? [
            preferences.emailNotifications.albumInvite && $t('frameleaf_userpage_fact_album_invites'),
            preferences.emailNotifications.albumUpdate && $t('frameleaf_userpage_fact_album_updates'),
          ]
            .filter(Boolean)
            .join(', ') || $t('frameleaf_userpage_on')
        : $t('frameleaf_userpage_off'),
    },
  ]);

  let copied = $state(false);
  const copyId = async () => {
    await copyToClipboard(user.id);
    copied = true;
  };
</script>

<KitPage>
  <Section title={$t('frameleaf_userpage_about')}>
    {#if accessExpired}
      <Notice tone="warn" title={$t('frameleaf_userpage_access_ended_title')}>
        {$t('frameleaf_userpage_access_ended_body')}
      </Notice>
    {/if}
    <Row label={$t('frameleaf_userpage_name')}>
      <Field label={$t('frameleaf_userpage_name')} value={name} disabled={!live} onChange={(value) => (name = value)} />
    </Row>
    <Row label={$t('frameleaf_userpage_email')} help={$t('frameleaf_userpage_email_optional_help')}>
      <Field
        wide
        type="email"
        label={$t('frameleaf_userpage_email')}
        value={email}
        disabled={!live}
        onChange={(value) => (email = value)}
      />
    </Row>
    <Row label={$t('frameleaf_userpage_username')} help={$t('frameleaf_userpage_username_help')}>
      <div class="field-col">
        <Field
          label={$t('frameleaf_userpage_username')}
          value={username}
          disabled={!live}
          invalid={usernameInvalid}
          onChange={(value) => (username = value)}
        />
        {#if usernameInvalid}
          <p class="error" role="alert">{$t('frameleaf_userpage_username_invalid')}</p>
        {/if}
      </div>
    </Row>
    <Row
      label={$t('frameleaf_userpage_kind')}
      help={accountKind === AccountKind.Child
        ? $t('frameleaf_userpage_kind_child_help')
        : accountKind === AccountKind.Guest
          ? $t('frameleaf_userpage_kind_guest_help')
          : $t('frameleaf_userpage_kind_standard_help')}
    >
      <SegmentedControl
        label={$t('frameleaf_userpage_kind')}
        value={accountKind}
        disabled={!live || isSelf}
        options={[
          { value: AccountKind.Standard, label: $t('frameleaf_userpage_kind_standard') },
          { value: AccountKind.Child, label: $t('frameleaf_userpage_kind_child') },
          { value: AccountKind.Guest, label: $t('frameleaf_userpage_kind_guest') },
        ]}
        onChange={(value) => {
          accountKind = value as AccountKind;
          if (accountKind !== AccountKind.Standard) {
            isAdmin = false;
          }
        }}
      />
    </Row>
    {#if accountKind === AccountKind.Child}
      <Row label={$t('frameleaf_userpage_guardians')} help={$t('frameleaf_userpage_guardians_help')}>
        <div class="guardians" role="group" aria-label={$t('frameleaf_userpage_guardians')}>
          {#each adultCandidates as candidate (candidate.id)}
            <label class="guardian-option">
              <input
                type="checkbox"
                disabled={!live}
                checked={guardianIds.includes(candidate.id)}
                onchange={() => toggleGuardian(candidate.id)}
              />
              <span>{candidate.name}</span>
            </label>
          {/each}
        </div>
      </Row>
    {/if}
    {#if accountKind === AccountKind.Guest || accessEndsDate}
      <Row label={$t('frameleaf_userpage_access_ends')} help={$t('frameleaf_userpage_access_ends_help')}>
        <div class="date-row">
          <input
            type="date"
            class="date-input"
            aria-label={$t('frameleaf_userpage_access_ends')}
            aria-invalid={endsInPast}
            aria-describedby={endsInPast ? 'person-ends-past' : undefined}
            disabled={!live}
            bind:value={accessEndsDate}
          />
          {#if live}
            <Button onclick={extend}>{$t('frameleaf_userpage_extend')}</Button>
          {/if}
          {#if accessEndsDate && live}
            <Button variant="quiet" onclick={() => (accessEndsDate = '')}>{$t('clear')}</Button>
          {/if}
        </div>
        {#if endsInPast}
          <p id="person-ends-past" class="error" role="alert">{$t('frameleaf_userpage_access_ends_past')}</p>
        {/if}
      </Row>
    {/if}
    {#if accountKind !== AccountKind.Standard}
      <Row
        label={$t('frameleaf_userpage_role')}
        help={accountKind === AccountKind.Child
          ? $t('frameleaf_userpage_child_role')
          : $t('frameleaf_userpage_guest_role')}
      >
        <span class="value">
          {accountKind === AccountKind.Child
            ? $t('frameleaf_userpage_kind_child')
            : $t('frameleaf_userpage_kind_guest')}
        </span>
      </Row>
    {:else}
      <Row
        label={$t('frameleaf_userpage_role')}
        help={isSelf ? $t('frameleaf_userpage_role_self') : $t('frameleaf_userpage_role_help')}
      >
        <SegmentedControl
          label={$t('frameleaf_userpage_role')}
          value={isAdmin ? 'admin' : 'member'}
          disabled={!live || !canChangeRole(user, selfId ?? '')}
          options={[
            { value: 'member', label: $t('frameleaf_userpage_role_member') },
            { value: 'admin', label: $t('frameleaf_userpage_role_admin') },
          ]}
          onChange={(value) => (isAdmin = value === 'admin')}
        />
      </Row>
    {/if}
    <Row label={$t('frameleaf_userpage_space')} help={spaceHelp}>
      <SpacePicker
        label={$t('frameleaf_userpage_space_for', { values: { name: user.name } })}
        value={space}
        {kept}
        disabled={!live}
        onChange={(value) => (space = value)}
      />
    </Row>
    <Row label={$t('frameleaf_userpage_pause')} help={$t('frameleaf_userpage_pause_help')}>
      <Switch
        label={$t('frameleaf_userpage_pause')}
        checked={paused}
        held={!live || pausing}
        onChange={(value) => void setPaused(value)}
      />
    </Row>
    {#if changed}
      <div class="actions">
        <Button variant="primary" disabled={!valid || saving} onclick={save}>{$t('frameleaf_userpage_save')}</Button>
        <Button disabled={saving} onclick={reset}>{$t('frameleaf_userpage_undo')}</Button>
      </div>
    {/if}
  </Section>

  <Section title={$t('frameleaf_userpage_security')} description={$t('frameleaf_userpage_security_description')}>
    {#snippet action()}
      <!-- FL-824: everything that happened on this account is in the household Activity log. -->
      <Button onclick={() => void goto(Route.activityLog({ who: user.id }))}>
        {$t('frameleaf_account_activity_log_all_of', { values: { name: user.name } })}
      </Button>
    {/snippet}
    <AccountSecurityPanel {user} {sessions}>
      {#if !user.isAdmin && !user.deletedAt}
        <DesktopMemberApproval userId={user.id} />
      {/if}
    </AccountSecurityPanel>
    {#if isGuardianOfChild && live}
      <Row label={$t('frameleaf_userpage_child_password_title')} help={$t('frameleaf_userpage_child_password_help')}>
        {#if childPasswordOpen}
          <div class="child-pw">
            <Field
              type="password"
              label={$t('frameleaf_userpage_child_password_new')}
              value={childPassword}
              disabled={settingChildPassword}
              onChange={(value) => (childPassword = value)}
            />
            <Button
              variant="primary"
              disabled={childPassword.length < 8 || settingChildPassword}
              onclick={() => void submitChildPassword()}
            >
              {$t('save')}
            </Button>
            <Button
              disabled={settingChildPassword}
              onclick={() => {
                childPassword = '';
                childPasswordOpen = false;
              }}
            >
              {$t('cancel')}
            </Button>
          </div>
        {:else}
          <Button onclick={() => (childPasswordOpen = true)}>
            {$t('frameleaf_userpage_child_password_action')}
          </Button>
        {/if}
      </Row>
    {/if}
  </Section>

  <Section
    title={$t('frameleaf_userpage_turned_on')}
    description={$t('frameleaf_userpage_turned_on_description', { values: { name: user.name } })}
  >
    {#snippet action()}
      <!-- As the prototype: "Change for them…" belongs to the whole group, at the end of its heading. -->
      {#if live && !changing && !confirming}
        <Button onclick={() => (confirming = true)}>{$t('frameleaf_userpage_change_for_them')}</Button>
      {/if}
    {/snippet}
    {#if changing}
      <AccountPreferencesEditor
        {preferences}
        accountName={user.name}
        editable={live}
        save={savePreferences}
        load={loadPreferences}
        {onOpenPrivacy}
        onSaved={onPreferencesSaved}
      />
      <div class="actions">
        <Button onclick={() => (changing = false)}>{$t('frameleaf_userpage_done')}</Button>
      </div>
    {:else}
      <Facts rows={facts} />
      {#if confirming}
        <Notice tone="warn" title={$t('frameleaf_userpage_change_title', { values: { name: user.name } })}>
          {$t('frameleaf_userpage_change_body', { values: { name: user.name } })}
          {#snippet action()}
            <Button
              variant="primary"
              onclick={() => {
                confirming = false;
                changing = true;
              }}
            >
              {$t('frameleaf_userpage_continue')}
            </Button>
            <Button onclick={() => (confirming = false)}>{$t('cancel')}</Button>
          {/snippet}
        </Notice>
      {/if}
    {/if}
    <Advanced summary={$t('frameleaf_userpage_advanced')}>
      <Row label={$t('frameleaf_userpage_account_id')} help={$t('frameleaf_userpage_account_id_help')}>
        <span class="id">{user.id}</span>
        <Button onclick={copyId}>{copied ? $t('frameleaf_userpage_copied') : $t('frameleaf_userpage_copy')}</Button>
      </Row>
      <Row label={$t('frameleaf_userpage_folder')} help={$t('frameleaf_userpage_folder_help')}>
        <Field
          label={$t('frameleaf_userpage_folder')}
          value={storageLabel}
          placeholder={$t('frameleaf_userpage_folder_automatic')}
          disabled={!live}
          onChange={(value) => (storageLabel = value)}
        />
      </Row>
    </Advanced>
  </Section>

  <AccountLifecyclePanel {user} />
</KitPage>

<style>
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-3);
  }
  .id {
    font-size: var(--fl-font-small);
    word-break: break-all;
  }
  .field-col {
    display: grid;
    justify-items: end;
    gap: var(--fl-space-1);
  }
  .value {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .error {
    margin: 0;
    color: var(--fl-danger);
    font-size: var(--fl-font-callout);
  }
  .guardians {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    justify-content: flex-end;
  }
  .guardian-option {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    cursor: pointer;
  }
  .date-row,
  .child-pw {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .date-input {
    height: var(--fl-control-height);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font: inherit;
  }
  .date-input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
