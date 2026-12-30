<script lang="ts">
  import { DateTime } from 'luxon';
  /**
   * "Add a person" (FL-516, after the prototype's form in `settings-v2/cloud/People.jsx`), as a page
   * of its own: name, email, role, space (starting from "Space for new people"), and how they first
   * sign in.
   *
   * How they first sign in: with email set up, a single-use link to choose their own password (FL-538,
   * the prototype's default; you never see it); a temporary password Frameleaf makes up and shows you
   * once, which they must change the first time (with an optional email of their sign-in details); or,
   * when a sign-in provider is set up, signing in with it (no password at all).
   *
   * Their colour (FL-538): shown behind their initial until they add a picture; they can change it.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { guardUnsavedChanges } from '$lib/components/frameleaf/settings/unsaved-guard.svelte';
  import { settingsPageOf } from '$lib/frameleaf/settings-areas';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import SpacePicker from '$lib/components/frameleaf/settings/people/SpacePicker.svelte';
  import { bytesOfGb, spaceWords } from '$lib/components/frameleaf/settings/people/space';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleCreateUserAdmin } from '$lib/services/user-admin.service';
  import { copyToClipboard } from '$lib/utils';
  import { AccountKind, getConfig, searchUsersAdmin, UserAvatarColor, type UserAdminResponseDto } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    users: providedUsers,
    onDone,
  }: {
    users?: UserAdminResponseDto[];
    onDone: (created?: UserAdminResponseDto) => void;
  } = $props();

  const MAX_USERNAME_LENGTH = 64;
  /** Letters and digits that cannot be misread for one another. */
  const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const makePassword = () =>
    [...crypto.getRandomValues(new Uint32Array(14))].map((value) => ALPHABET[value % ALPHABET.length]).join('');

  let loadedUsers = $state<UserAdminResponseDto[]>([]);
  const allUsers = $derived(providedUsers ?? loadedUsers);
  const adultCandidates = $derived(allUsers.filter((item) => !item.deletedAt && item.accountKind !== 'child'));

  let name = $state('');
  let email = $state('');
  let username = $state('');
  let accountKind = $state<AccountKind>(AccountKind.Standard);
  let guardianIds = $state<string[]>([]);
  let accessEndsDate = $state('');
  let isAdmin = $state(false);
  let space = $state<number | null>(null);
  let spaceTouched = $state(false);
  /** The server's "Space for new people", which the help names; `space` is this person's own. */
  let newSpace = $state<number | null>(null);
  let storageLabel = $state('');
  type First = 'link' | 'password' | 'provider';
  const emailOn = $derived(featureFlagsManager.value.email);
  const trimmedEmail = $derived(email.trim());
  const trimmedUsername = $derived(username.trim());
  const hasEmail = $derived(trimmedEmail.includes('@'));
  const usernameInvalid = $derived(
    trimmedUsername.length > 0 && (trimmedUsername.includes('@') || [...trimmedUsername].length > MAX_USERNAME_LENGTH),
  );
  const canEmail = $derived(emailOn && hasEmail);
  let chosenFirst = $state<First>();
  /** The prototype starts on "Email them a link"; without email set up (or without an email address), on a temporary password. */
  const first = $derived.by<First>(() => {
    if (!hasEmail) {
      return 'password';
    }
    const candidate = chosenFirst ?? (canEmail ? 'link' : 'password');
    if (candidate === 'link' && !canEmail) {
      return 'password';
    }
    return candidate;
  });
  /** The prototype's colours, in its order; "Green" first, as it starts. */
  const COLOURS = [
    [UserAvatarColor.Green, 'frameleaf_userpage_colour_green'],
    [UserAvatarColor.Blue, 'frameleaf_userpage_colour_blue'],
    [UserAvatarColor.Purple, 'frameleaf_userpage_colour_purple'],
    [UserAvatarColor.Pink, 'frameleaf_userpage_colour_pink'],
    [UserAvatarColor.Red, 'frameleaf_userpage_colour_red'],
    [UserAvatarColor.Orange, 'frameleaf_userpage_colour_orange'],
    [UserAvatarColor.Yellow, 'frameleaf_userpage_colour_yellow'],
    [UserAvatarColor.Gray, 'frameleaf_userpage_colour_grey'],
  ] as const;
  let colour = $state<UserAvatarColor>(UserAvatarColor.Green);
  let notify = $state(false);
  /** The email or username belongs to another account: said on the field until it is changed. */
  let emailTaken = $state(false);
  let usernameTaken = $state(false);
  let saving = $state(false);
  /** After adding: who, and the temporary password to pass on (shown once). */
  let added = $state<{ user: UserAdminResponseDto; password?: string; link?: boolean }>();
  let copied = $state(false);
  /** What they type to sign in, as the server saved it, with its own label (FL-2122). */
  const signInName = $derived(
    added?.user.username
      ? { label: $t('frameleaf_userpage_username'), value: added.user.username }
      : { label: $t('frameleaf_userpage_email'), value: added?.user.email ?? '' },
  );
  const copyDetails = async () => {
    copied = await copyToClipboard(
      `${signInName.label}: ${signInName.value}\n${$t('frameleaf_userpage_added_temporary_password')}: ${added?.password}`,
    );
  };

  /** Nothing was added, and not because the email or username is taken: said at the top until they try again. */
  /** Set when saving failed: the server's reason, or '' when it gave none. */
  let failed = $state<string | false>(false);
  /** Today in this browser's time zone, as a date field writes it; a guest can't end before it. */
  const today = DateTime.local().toISODate() ?? '';
  const endsInPast = $derived(accountKind === AccountKind.Guest && !!accessEndsDate && accessEndsDate < today);

  const providerOn = $derived(featureFlagsManager.value.oauth);
  const unsaved = $derived(
    !added &&
      (name.trim() !== '' ||
        email.trim() !== '' ||
        username.trim() !== '' ||
        accountKind !== AccountKind.Standard ||
        guardianIds.length > 0 ||
        accessEndsDate !== '' ||
        isAdmin ||
        (spaceTouched && space !== (accountKind === AccountKind.Guest ? 0 : newSpace)) ||
        storageLabel.trim() !== '' ||
        colour !== UserAvatarColor.Green ||
        notify ||
        chosenFirst !== undefined),
  );
  guardUnsavedChanges(() => unsaved, {
    samePage: (from, to) =>
      settingsPageOf(from) === settingsPageOf(to) &&
      from.searchParams.get('create') === to.searchParams.get('create') &&
      from.searchParams.get('add') === to.searchParams.get('add'),
    onDiscard: () => {
      name = '';
      email = '';
      username = '';
      accountKind = AccountKind.Standard;
      guardianIds = [];
      accessEndsDate = '';
      isAdmin = false;
      space = newSpace;
      spaceTouched = false;
      storageLabel = '';
      colour = UserAvatarColor.Green;
      notify = false;
      chosenFirst = undefined;
    },
  });
  const valid = $derived(
    name.trim().length > 0 &&
      (hasEmail || (trimmedUsername.length > 0 && !usernameInvalid)) &&
      (!trimmedEmail || hasEmail) &&
      (accountKind !== AccountKind.Child || guardianIds.length > 0) &&
      !endsInPast,
  );

  const setAccountKind = (kind: AccountKind) => {
    accountKind = kind;
    if (kind !== AccountKind.Standard) {
      isAdmin = false;
    }
    if (kind === AccountKind.Guest && !spaceTouched) {
      space = 0;
    } else if (kind !== AccountKind.Guest && !spaceTouched) {
      space = newSpace;
    }
  };

  const toggleGuardian = (id: string) => {
    guardianIds = guardianIds.includes(id) ? guardianIds.filter((other) => other !== id) : [...guardianIds, id];
  };

  onMount(() => {
    void (async () => {
      try {
        const defaultQuota = (await getConfig()).user.newUserStorageQuota ?? null;
        newSpace = defaultQuota;
        if (!spaceTouched && accountKind !== AccountKind.Guest) {
          space = defaultQuota;
        }
      } catch {
        // stays "No limit"; the server applies "Space for new people" only when nothing is chosen
      }
    })();
    if (!providedUsers) {
      void (async () => {
        try {
          const list = await searchUsersAdmin({ withDeleted: false });
          if (Array.isArray(list)) {
            loadedUsers = list;
          }
        } catch {
          // guardians remain empty if the user list cannot be loaded
        }
      })();
    }
  });

  const add = async () => {
    saving = true;
    failed = false;
    try {
      const password = first === 'password' ? makePassword() : undefined;
      const accessEndsAt =
        accountKind === AccountKind.Guest && accessEndsDate
          ? new Date(`${accessEndsDate}T23:59:59`).toISOString()
          : undefined;
      const user = await handleCreateUserAdmin(
        {
          name: name.trim(),
          ...(trimmedEmail && { email: trimmedEmail }),
          ...(!hasEmail && trimmedUsername && { username: trimmedUsername }),
          ...(accountKind !== AccountKind.Standard && { accountKind }),
          ...(accountKind === AccountKind.Child && { guardianIds }),
          ...(accessEndsAt && { accessEndsAt }),
          isAdmin: accountKind === AccountKind.Standard && isAdmin,
          avatarColor: colour,
          quotaSizeInBytes: accountKind === AccountKind.Guest && !spaceTouched ? 0 : bytesOfGb(space),
          storageLabel: storageLabel.trim() || null,
          // with a link or a sign-in provider no password is set: the server accepts an empty one only then
          password: password ?? '',
          // without email set up (or without an email address) there is nothing to send it with
          ...(password && { shouldChangePassword: true, notify: notify && canEmail }),
          ...(first === 'link' && { passwordLink: true }),
        },
        {
          onEmailTaken: () => (emailTaken = true),
          onUsernameTaken: () => (usernameTaken = true),
          onFailed: (reason) => (failed = reason ?? ''),
        },
      );
      if (user) {
        added = { user, password, link: first === 'link' };
      }
    } finally {
      saving = false;
    }
  };
</script>

<KitPage>
  {#if added}
    <Section title={$t('frameleaf_userpage_added', { values: { name: added.user.name } })} typed>
      {#if added.password}
        <Notice tone="warn" title={$t('frameleaf_userpage_added_password')}>
          {$t('frameleaf_userpage_added_password_body', { values: { name: added.user.name } })}
          {#snippet action()}
            <Button onclick={copyDetails}>
              {copied ? $t('frameleaf_userpage_copied') : $t('frameleaf_userpage_copy')}
            </Button>
          {/snippet}
        </Notice>
        <p class="credential"><span>{signInName.label}</span> <code>{signInName.value}</code></p>
        <p class="credential password">
          <span>{$t('frameleaf_userpage_added_temporary_password')}</span> <code>{added.password}</code>
        </p>
      {:else if added.link}
        <p class="hint">{$t('frameleaf_userpage_added_link', { values: { email: added.user.email } })}</p>
      {:else}
        <p class="hint">{$t('frameleaf_userpage_added_provider', { values: { email: added.user.email } })}</p>
      {/if}
      <div class="actions">
        <Button variant="primary" onclick={() => onDone(added?.user)}>{$t('frameleaf_userpage_open_person')}</Button>
        <Button onclick={() => onDone()}>{$t('frameleaf_userpage_back_to_users')}</Button>
      </div>
    </Section>
  {:else}
    <!-- The page heading says "Add a person" and what it means (UsersSection), so the card is only "About". -->
    <Section title={$t('frameleaf_userpage_about')}>
      {#if failed !== false}
        <Notice tone="warn" title={$t('frameleaf_userpage_add_failed')}>{failed}</Notice>
      {/if}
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
          options={[
            { value: AccountKind.Standard, label: $t('frameleaf_userpage_kind_standard') },
            { value: AccountKind.Child, label: $t('frameleaf_userpage_kind_child') },
            { value: AccountKind.Guest, label: $t('frameleaf_userpage_kind_guest') },
          ]}
          onChange={(value) => setAccountKind(value as AccountKind)}
        />
      </Row>
      <Row label={$t('frameleaf_userpage_name')}>
        <Field
          label={$t('frameleaf_userpage_name')}
          value={name}
          placeholder="Alex"
          onChange={(value) => (name = value)}
        />
      </Row>
      {#if accountKind === AccountKind.Child}
        <Row label={$t('frameleaf_userpage_guardians')} help={$t('frameleaf_userpage_guardians_help')}>
          {#if adultCandidates.length === 0}
            <p class="hint">{$t('frameleaf_userpage_guardians_none')}</p>
          {:else}
            <div class="guardians" role="group" aria-label={$t('frameleaf_userpage_guardians')}>
              {#each adultCandidates as candidate (candidate.id)}
                <label class="guardian-option">
                  <input
                    type="checkbox"
                    checked={guardianIds.includes(candidate.id)}
                    onchange={() => toggleGuardian(candidate.id)}
                  />
                  <span>{candidate.name}</span>
                </label>
              {/each}
            </div>
          {/if}
        </Row>
      {/if}
      {#if accountKind === AccountKind.Guest}
        <Row label={$t('frameleaf_userpage_access_ends')} help={$t('frameleaf_userpage_access_ends_help')}>
          <div class="field">
            <input
              type="date"
              class="date-input"
              aria-label={$t('frameleaf_userpage_access_ends')}
              aria-invalid={endsInPast}
              aria-describedby={endsInPast ? 'add-person-ends-past' : undefined}
              min={today}
              bind:value={accessEndsDate}
            />
            {#if endsInPast}
              <p id="add-person-ends-past" class="error" role="alert">{$t('frameleaf_userpage_access_ends_past')}</p>
            {/if}
          </div>
        </Row>
      {/if}
      <Row label={$t('frameleaf_userpage_email_optional')} help={$t('frameleaf_userpage_email_optional_help')}>
        <div class="field">
          <Field
            wide
            type="email"
            label={$t('frameleaf_userpage_email')}
            value={email}
            placeholder="alex@example.test"
            invalid={emailTaken}
            describedBy={emailTaken ? 'add-person-email-taken' : undefined}
            onChange={(value) => {
              email = value;
              emailTaken = false;
            }}
          />
          {#if emailTaken}
            <p id="add-person-email-taken" class="error" role="alert">{$t('frameleaf_userpage_email_taken')}</p>
          {/if}
        </div>
      </Row>
      {#if !hasEmail}
        <Row label={$t('frameleaf_userpage_username')} help={$t('frameleaf_userpage_username_help')}>
          <div class="field">
            <Field
              label={$t('frameleaf_userpage_username')}
              value={username}
              placeholder="alex"
              invalid={usernameTaken || usernameInvalid}
              describedBy={usernameTaken || usernameInvalid ? 'add-person-username-error' : undefined}
              onChange={(value) => {
                username = value;
                usernameTaken = false;
              }}
              onBlur={() => (username = trimmedUsername)}
            />
            {#if usernameTaken}
              <p id="add-person-username-error" class="error" role="alert">
                {$t('frameleaf_userpage_username_taken', { values: { name: trimmedUsername } })}
              </p>
            {:else if usernameInvalid}
              <p id="add-person-username-error" class="error" role="alert">
                {$t('frameleaf_userpage_username_invalid')}
              </p>
            {/if}
          </div>
        </Row>
      {/if}
      {#if accountKind === AccountKind.Standard}
        <Row label={$t('frameleaf_userpage_role')} help={$t('frameleaf_userpage_role_help')}>
          <SegmentedControl
            label={$t('frameleaf_userpage_role')}
            value={isAdmin ? 'admin' : 'member'}
            options={[
              { value: 'member', label: $t('frameleaf_userpage_role_member') },
              { value: 'admin', label: $t('frameleaf_userpage_role_admin') },
            ]}
            onChange={(value) => (isAdmin = value === 'admin')}
          />
        </Row>
      {/if}
      <Row
        label={$t('frameleaf_userpage_space')}
        help={$t('frameleaf_userpage_space_add_help', {
          values: { space: newSpace === null ? $t('frameleaf_userpage_space_none') : spaceWords(newSpace) },
        })}
      >
        <SpacePicker
          label={$t('frameleaf_userpage_space')}
          value={space}
          onChange={(value) => {
            space = value;
            spaceTouched = true;
          }}
        />
      </Row>
      <Row
        label={$t('frameleaf_userpage_first')}
        help={first === 'link'
          ? $t('frameleaf_userpage_first_link_help')
          : first === 'password'
            ? `${hasEmail ? '' : `${$t('frameleaf_userpage_first_link_needs_email')} `}${$t('frameleaf_userpage_first_password_help')}`
            : $t('frameleaf_userpage_first_provider_help')}
      >
        <SegmentedControl
          label={$t('frameleaf_userpage_first')}
          value={first}
          options={[
            ...(canEmail ? [{ value: 'link', label: $t('frameleaf_userpage_first_link') }] : []),
            { value: 'password', label: $t('frameleaf_userpage_first_password') },
            ...(providerOn && hasEmail ? [{ value: 'provider', label: $t('frameleaf_userpage_first_provider') }] : []),
          ]}
          onChange={(value) => (chosenFirst = value as First)}
        />
      </Row>
      {#if first === 'password'}
        <Row
          label={$t('frameleaf_userpage_notify')}
          help={canEmail ? $t('frameleaf_userpage_notify_help') : $t('frameleaf_userpage_notify_no_email')}
        >
          <Switch
            label={$t('frameleaf_userpage_notify')}
            checked={notify && canEmail}
            held={!canEmail}
            onChange={(value) => (notify = value)}
          />
        </Row>
      {/if}
      <Row label={$t('frameleaf_userpage_colour')} help={$t('frameleaf_userpage_colour_help')}>
        <div class="swatches" role="group" aria-label={$t('frameleaf_userpage_colour')}>
          {#each COLOURS as [value, key] (value)}
            <button
              type="button"
              aria-label={$t(key)}
              title={$t(key)}
              aria-pressed={colour === value}
              onclick={() => (colour = value)}
            >
              <UserAvatar
                user={{
                  id: '',
                  name: name.trim() || '?',
                  email: '',
                  profileImagePath: '',
                  avatarColor: value,
                  profileChangedAt: '',
                }}
                size="sm"
                noTitle
              />
            </button>
          {/each}
        </div>
      </Row>
      <Advanced summary={$t('frameleaf_userpage_advanced')}>
        <Row label={$t('frameleaf_userpage_folder')} help={$t('frameleaf_userpage_folder_add_help')}>
          <Field
            label={$t('frameleaf_userpage_folder')}
            value={storageLabel}
            placeholder="alex"
            onChange={(value) => (storageLabel = value)}
          />
        </Row>
      </Advanced>
      <div class="actions">
        <Button variant="primary" disabled={!valid || saving} onclick={add}
          >{$t('frameleaf_userpage_add_button')}</Button
        >
        <Button disabled={saving} onclick={() => onDone()}>{$t('cancel')}</Button>
      </div>
    </Section>
  {/if}
</KitPage>

<style>
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-4);
    /* FL-1870: the card has no bottom padding of its own, so the buttons bring the usual air. */
    padding-bottom: var(--fl-space-5);
  }
  .credential {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-1);
    margin: var(--fl-space-3) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .credential code {
    max-width: 100%;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    color: var(--fl-text);
    padding: var(--fl-space-2) var(--fl-space-3);
    font-size: var(--fl-font-callout);
    letter-spacing: 0.04em;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .swatches {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .swatches button {
    padding: var(--fl-space-half);
    background: none;
    border: 2px solid transparent;
    /* FL-1870: the ring follows the rounded-square swatch inside it (18% of the photo, plus the gap). */
    border-radius: 24%;
    cursor: pointer;
  }
  .swatches button[aria-pressed='true'] {
    border-color: var(--fl-accent);
  }
  .field {
    display: grid;
    justify-items: end;
    gap: var(--fl-space-1);
  }
  .error {
    margin: 0;
    color: var(--fl-danger);
    font-size: var(--fl-font-callout);
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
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
