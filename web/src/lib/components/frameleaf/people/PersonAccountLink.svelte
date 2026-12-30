<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import { normalizeSearchString } from '$lib/utils/string-utils';
  import {
    createPersonShare,
    deletePersonShare,
    getPersonShare,
    searchUsers,
    updatePerson,
    type PersonLinkedUserDto,
    type PersonResponseDto,
    type PersonShareResponseDto,
    type PersonUpdateDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAccountArrowRightOutline, mdiAccountCheckOutline, mdiShareVariantOutline } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-856, mock screen 4 (prototype `PERSON_COPY`): "This is…" links one of your people to an account on this
   * server; once linked, their photos can be shared with them in an album that keeps itself up to date. Only the
   * person's owner gets `linkedUser` from the server, so nothing here shows for anyone else. People are shown by
   * name and picture, never an address (FL-1743).
   */
  interface Props {
    person: PersonResponseDto;
    /** The person's display name ("Unnamed person" when there is none). */
    name: string;
    onPersonChange: (person: PersonResponseDto) => void;
    /** Set by "This is…" in the person's menu: asks at once, and is cleared. */
    asking?: boolean;
  }

  let { person, name, onPersonChange, asking = $bindable(false) }: Props = $props();

  const me = $derived(authManager.user.id);
  const linked = $derived(person.linkedUser ?? null);
  const isSelf = $derived(linked?.id === me);
  const account = $derived(linked ? (isSelf ? $t('frameleaf_people_link_you') : linked.name) : '');

  // The address is left out of the avatar too, so its tooltip and alt text say the name only.
  const avatarOf = (user: PersonLinkedUserDto | UserResponseDto) => ({ ...user, email: '' });

  // ---- the shared album, for an account other than yours
  let share = $state<PersonShareResponseDto>();
  let shareFor = '';
  let shareGeneration = 0;
  const loadShare = async (targetPersonId = person.id, expectedKey = shareFor) => {
    const generation = ++shareGeneration;
    try {
      const result = await getPersonShare({ id: targetPersonId });
      if (generation === shareGeneration && shareFor === expectedKey) {
        share = result;
      }
    } catch {
      // The card waits for the state; the link itself still works.
      if (generation === shareGeneration && shareFor === expectedKey) {
        share = undefined;
      }
    }
  };
  $effect(() => {
    const personId = person.id;
    const key = linked && !isSelf ? `${personId}:${linked.id}` : '';
    if (key !== shareFor) {
      shareFor = key;
      shareGeneration++;
      share = undefined;
      if (key) {
        void loadShare(personId, key);
      }
    }
  });

  // ---- "Who is Alex?"
  let pickOpen = $state(false);
  let users = $state<UserResponseDto[]>([]);
  let usersState = $state<'loading' | 'error' | 'ready'>('loading');
  let query = $state('');
  let chosen = $state<string | null>(null);
  let refusal = $state('');
  let busy = $state(false);

  const shown = $derived.by(() => {
    const needle = normalizeSearchString(query.trim());
    return users
      .filter((user) => !needle || normalizeSearchString(user.name).includes(needle))
      .sort((a, b) => (a.id === me ? -1 : b.id === me ? 1 : a.name.localeCompare(b.name)));
  });

  const loadUsers = async () => {
    usersState = 'loading';
    try {
      users = await searchUsers({});
      usersState = 'ready';
    } catch {
      usersState = 'error';
    }
  };

  const openPicker = () => {
    query = '';
    chosen = linked?.id ?? null;
    refusal = '';
    pickOpen = true;
    void loadUsers();
  };

  $effect(() => {
    if (asking) {
      asking = false;
      untrack(openPicker);
    }
  });

  const save = async (personUpdateDto: PersonUpdateDto) => {
    const updated = await updatePerson({ id: person.id, personUpdateDto });
    eventManager.emit('PersonUpdate', updated);
    onPersonChange(updated);
    return updated;
  };

  const link = async () => {
    const user = users.find(({ id }) => id === chosen);
    if (!user) {
      return;
    }
    if (share?.albumId) {
      // Linking someone else while sharing: the owner first says what happens to the shared album.
      pickOpen = false;
      pendingLink = user;
      unlinkOpen = true;
      return;
    }
    busy = true;
    refusal = '';
    try {
      await save({ linkedUserId: user.id });
      pickOpen = false;
      toastManager.primary(
        $t('frameleaf_people_link_linked_status', {
          values: { name, account: user.id === me ? $t('frameleaf_people_link_you') : user.name },
        }),
      );
    } catch (error) {
      refusal = getServerErrorMessage(error) ?? $t('frameleaf_people_link_failed', { values: { name } });
    } finally {
      busy = false;
    }
  };

  // ---- Unlink, and the choice about the shared album
  let unlinkOpen = $state(false);
  /** Set when the choice is asked because someone else is being linked, not for a plain unlink. */
  let pendingLink = $state<UserResponseDto>();

  const unlink = async (keepSharedAlbum?: boolean) => {
    busy = true;
    try {
      await save({ linkedUserId: pendingLink?.id ?? null, keepSharedAlbum });
      unlinkOpen = false;
      toastManager.primary(
        pendingLink
          ? $t('frameleaf_people_link_linked_status', { values: { name, account: pendingLink.name } })
          : $t('frameleaf_people_link_unlinked_status', { values: { name } }),
      );
      pendingLink = undefined;
    } catch (error) {
      handleError(error, $t('frameleaf_people_link_failed', { values: { name } }));
    } finally {
      busy = false;
    }
  };

  const startUnlink = () => {
    pendingLink = undefined;
    if (share?.albumId) {
      unlinkOpen = true;
    } else {
      void unlink();
    }
  };

  // ---- Share and stop sharing
  let confirmOpen = $state(false);

  const startShare = async () => {
    share = await createPersonShare({ id: person.id });
    toastManager.primary($t('frameleaf_people_link_shared_status', { values: { name: account } }));
  };

  const stopSharing = async () => {
    busy = true;
    try {
      await deletePersonShare({ id: person.id });
      toastManager.primary($t('frameleaf_people_link_stopped_status', { values: { name: account } }));
      await loadShare();
    } catch (error) {
      handleError(error, $t('frameleaf_people_link_stop_failed'));
    } finally {
      busy = false;
    }
  };
</script>

{#if person.linkedUser !== undefined}
  <div class="pl">
    {#if linked}
      <div class="pl-chip">
        <span class="pl-avatar" aria-hidden="true"><UserAvatar user={avatarOf(linked)} size="sm" noTitle /></span>
        <span class="pl-name">
          {isSelf
            ? $t('frameleaf_people_link_your_account')
            : $t('frameleaf_people_link_linked', { values: { name: linked.name } })}
        </span>
        <button type="button" class="pl-unlink" disabled={busy} onclick={startUnlink}>
          {$t('frameleaf_people_link_unlink')}
        </button>
      </div>
    {:else}
      <div class="pl-start">
        <Button onclick={openPicker}>
          <Icon icon={mdiAccountArrowRightOutline} size="18" aria-hidden="true" />
          {$t('frameleaf_people_link_this_is')}
        </Button>
        <p class="pl-help">{$t('frameleaf_people_link_this_is_help', { values: { name } })}</p>
      </div>
    {/if}

    {#if linked && !isSelf && share}
      {#if share.active}
        <section class="pl-card is-on" aria-label={$t('frameleaf_people_link_sharing', { values: { name: account } })}>
          <Icon icon={mdiAccountCheckOutline} size="22" aria-hidden="true" />
          <div class="pl-card-text">
            <h2>{$t('frameleaf_people_link_sharing', { values: { name: account } })}</h2>
            <p>{$t('frameleaf_people_link_sharing_body', { values: { count: share.count } })}</p>
          </div>
          <Button disabled={busy} onclick={() => void stopSharing()}>{$t('frameleaf_people_link_stop')}</Button>
        </section>
      {:else}
        <section class="pl-card" aria-label={$t('frameleaf_people_link_share_title', { values: { name, account } })}>
          <Icon icon={mdiShareVariantOutline} size="22" aria-hidden="true" />
          <div class="pl-card-text">
            <h2>{$t('frameleaf_people_link_share_title', { values: { name, account } })}</h2>
            <p>{$t('frameleaf_people_link_share_body', { values: { name: account } })}</p>
          </div>
          <Button variant="primary" onclick={() => (confirmOpen = true)}>
            {$t('frameleaf_people_link_share_action', { values: { name: account } })}
          </Button>
        </section>
      {/if}
    {/if}
  </div>

  <Dialog
    title={$t('frameleaf_people_link_pick_title', { values: { name } })}
    closeLabel={$t('close')}
    bind:open={pickOpen}
  >
    <div class="pl-pick">
      <input
        class="pl-search"
        type="search"
        data-initial-focus
        placeholder={$t('frameleaf_people_link_pick_search')}
        aria-label={$t('frameleaf_people_link_pick_search')}
        bind:value={query}
      />
      {#if usersState === 'loading'}
        <ListSkeleton rows={3} />
        <span class="sr-only" role="status">{$t('frameleaf_people_link_loading')}</span>
      {:else if usersState === 'error'}
        <p class="pl-note" role="alert">
          {$t('frameleaf_people_link_error')}
          <Button variant="quiet" onclick={() => void loadUsers()}>{$t('retry')}</Button>
        </p>
      {:else}
        <div
          class="pl-list"
          role="radiogroup"
          aria-label={$t('frameleaf_people_link_pick_title', { values: { name } })}
        >
          {#each shown as user (user.id)}
            <label class="pl-row">
              <input
                type="radio"
                name="person-link-account"
                value={user.id}
                checked={chosen === user.id}
                onchange={() => {
                  chosen = user.id;
                  refusal = '';
                }}
              />
              <span class="pl-avatar" aria-hidden="true"><UserAvatar user={avatarOf(user)} size="md" noTitle /></span>
              <span class="pl-row-text">
                <span class="pl-row-name">{user.name}</span>
                <small>
                  {user.id === me ? $t('frameleaf_people_link_your_account') : $t('frameleaf_people_link_pick_account')}
                </small>
              </span>
            </label>
          {/each}
        </div>
        {#if users.every(({ id }) => id === me)}
          <p class="pl-note">{$t('frameleaf_people_link_empty')}</p>
        {/if}
      {/if}
      {#if refusal}
        <p class="pl-refusal" role="alert">{refusal}</p>
      {:else}
        <p class="pl-note">{$t('frameleaf_people_link_pick_help')}</p>
      {/if}
    </div>
    {#snippet actions()}
      <Button onclick={() => (pickOpen = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={!chosen || chosen === linked?.id || busy} onclick={() => void link()}>
        {$t('frameleaf_people_link_link')}
      </Button>
    {/snippet}
  </Dialog>

  <Dialog
    title={pendingLink
      ? $t('frameleaf_people_link_change_title', { values: { name, account: pendingLink.name } })
      : $t('frameleaf_people_link_unlink_title', { values: { name } })}
    closeLabel={$t('close')}
    bind:open={unlinkOpen}
    onClosed={() => (pendingLink = undefined)}
  >
    <div class="pl-choice">
      <p>{$t('frameleaf_people_link_unlink_body', { values: { name, account } })}</p>
      <button type="button" class="pl-option" disabled={busy} onclick={() => void unlink(true)}>
        <strong>{$t('frameleaf_people_link_unlink_keep')}</strong>
        <span>{$t('frameleaf_people_link_unlink_keep_help', { values: { account } })}</span>
      </button>
      <button type="button" class="pl-option" disabled={busy} onclick={() => void unlink(false)}>
        <strong>{$t('frameleaf_people_link_stop')}</strong>
        <span>{$t('frameleaf_people_link_unlink_stop_help', { values: { account } })}</span>
      </button>
    </div>
    {#snippet actions()}
      <Button onclick={() => (unlinkOpen = false)}>{$t('cancel')}</Button>
    {/snippet}
  </Dialog>

  <ConfirmDialog
    bind:open={confirmOpen}
    title={$t('frameleaf_people_link_share_confirm', { values: { count: share?.count ?? 0, name, account } })}
    confirmText={$t('frameleaf_people_link_share_action', { values: { name: account } })}
    onConfirm={startShare}
  >
    {#snippet prompt()}
      <ul class="pl-points">
        <li>{$t('frameleaf_people_link_share_point_view', { values: { name: account } })}</li>
        <li>{$t('frameleaf_people_link_share_point_new', { values: { name } })}</li>
        <li>{$t('frameleaf_people_link_share_point_locked', { values: { name } })}</li>
        <li>{$t('frameleaf_people_link_share_point_stop', { values: { name: account } })}</li>
      </ul>
    {/snippet}
  </ConfirmDialog>
{/if}

<style>
  .pl {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    margin-top: var(--fl-space-2);
  }
  .pl-start {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .pl-help,
  .pl-note {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .pl-chip {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: var(--fl-space-3);
    min-height: 40px;
    padding: var(--fl-space-1) var(--fl-space-4) var(--fl-space-1) var(--fl-space-2);
    background: var(--fl-accent-soft);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  .pl-avatar {
    display: inline-flex;
    flex-shrink: 0;
  }
  .pl-name {
    font-weight: 500;
  }
  .pl-unlink {
    min-height: 32px;
    padding: 0;
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-small);
    text-decoration: underline;
    background: none;
    border: 0;
    cursor: pointer;
  }
  .pl-unlink:hover {
    color: var(--fl-text);
  }
  .pl-card {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-4);
    max-width: 52rem;
    padding: var(--fl-space-5);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .pl-card.is-on {
    border-color: var(--fl-accent);
  }
  .pl-card > :global(svg) {
    flex-shrink: 0;
    color: var(--fl-accent);
  }
  .pl-card-text {
    flex: 1;
    min-width: 0;
  }
  .pl-card h2 {
    margin: 0 0 var(--fl-space-2);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .pl-card p {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .pl-pick,
  .pl-choice {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
  }
  .pl-search {
    min-height: 40px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .pl-list {
    display: grid;
    gap: var(--fl-space-1);
    max-height: min(45dvh, 22rem);
    overflow: auto;
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .pl-row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 56px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius);
    cursor: pointer;
  }
  .pl-row:hover,
  .pl-row:has(input:checked) {
    background: var(--fl-raised);
  }
  .pl-row:has(input:focus-visible) {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .pl-row input {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .pl-row-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .pl-row-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pl-row-text small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pl-refusal {
    margin: 0;
    color: var(--fl-danger);
  }
  .pl-choice p {
    margin: 0;
    line-height: 1.5;
  }
  .pl-option {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    padding: var(--fl-space-4);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
  }
  .pl-option:hover {
    border-color: var(--fl-accent);
  }
  .pl-option span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pl-points {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
    padding-inline-start: var(--fl-space-5);
    line-height: 1.5;
  }
  @media (max-width: 700px) {
    .pl-card {
      flex-wrap: wrap;
    }
  }
</style>
