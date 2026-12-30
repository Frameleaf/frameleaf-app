<script lang="ts">
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { findUserByAddress, withAddressMatch } from '$lib/utils/user-address-search';
  import {
    AlbumUserRole,
    createSharedSpace,
    searchUsers,
    type AlbumResponseDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { onMount, untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';

  /**
   * Several albums shared at once (FL-2485; owner, 2026-12-28): they go into one new shared space, so there is one
   * thing to share, by inviting people, by a link, or both. The server makes the space, its albums and its invitations
   * in one step, so a refusal leaves nothing behind. The caller opens the link's own form next.
   */
  interface Props {
    /** The person's own albums, none of them Locked (`canJoinSpace`). */
    albums: AlbumResponseDto[];
    /** How many of the albums chosen on the page can't go in. */
    left?: number;
    open?: boolean;
    onMade: (space: AlbumResponseDto, withLink: boolean) => unknown;
  }
  let { albums, left = 0, open = $bindable(false), onMade }: Props = $props();

  const NAME_MAX = 120;
  /** The most albums the server takes in one space at once. */
  const ALBUMS_MAX = 100;
  const formId = $props.id();

  const names = untrack(() => albums.map(({ albumName }) => albumName || $t('unnamed_album')));
  let name = $state(
    (names.length > 2
      ? `${names[0]} + ${names.length - 1}`
      : new Intl.ListFormat($locale ?? undefined, { type: 'conjunction' }).format(names)
    ).slice(0, NAME_MAX),
  );
  let withLink = $state(!isChildAccount());
  let people = $state<UserResponseDto[]>([]);
  let query = $state('');
  const invited = new SvelteSet<string>();
  let role = $state(AlbumUserRole.Viewer);
  let saving = $state(false);

  onMount(() => {
    // Empty when the server lists nobody: an address typed in full still finds its account.
    void searchUsers({})
      .then((users) => (people = users))
      .catch(() => {
        // a link can still be made
      });
  });
  const typed = $derived(query.trim().toLowerCase());
  $effect(() => {
    const asked = typed;
    void findUserByAddress(asked).then((found) => {
      if (found && asked === typed) {
        people = withAddressMatch(people, found);
      }
    });
  });
  const matches = $derived(
    people.filter(
      (user) =>
        user.id !== authManager.user.id &&
        (!typed || user.name.toLowerCase().includes(typed) || user.email?.toLowerCase() === typed),
    ),
  );
  const tooMany = $derived(albums.length > ALBUMS_MAX);
  const ready = $derived(!!name.trim() && (withLink || invited.size > 0) && !saving && !tooMany);

  const share = async () => {
    if (!ready) {
      return;
    }
    saving = true;
    try {
      const space = await createSharedSpace({
        sharedSpaceCreateDto: {
          albumName: name.trim(),
          albumIds: albums.map(({ id }) => id),
          albumUsers: [...invited].map((userId) => ({ userId, role })),
        },
      });
      open = false;
      onMade(space, withLink);
    } catch (error) {
      handleError(error, $t('frameleaf_albums_share_failed'));
    } finally {
      saving = false;
    }
  };
</script>

<Dialog title={$t('frameleaf_albums_share_many_title')} closeLabel={$t('close')} bind:open>
  <form
    id={formId}
    class="share"
    onsubmit={(event) => {
      event.preventDefault();
      void share();
    }}
  >
    <p>{$t('frameleaf_albums_share_many_body')}</p>
    {#if left > 0}
      <p>{$t('frameleaf_albums_share_many_left', { values: { count: left } })}</p>
    {/if}
    {#if tooMany}
      <p role="alert">{$t('frameleaf_albums_share_many_limit', { values: { count: ALBUMS_MAX } })}</p>
    {/if}
    <label class="field">
      <span>{$t('frameleaf_albums_share_space_name')}</span>
      <input type="text" bind:value={name} maxlength={NAME_MAX} required data-initial-focus />
    </label>
    {#if !isChildAccount()}
      <label class="choice">
        <input type="checkbox" bind:checked={withLink} />
        <span>
          <strong>{$t('frameleaf_albums_create_link')}</strong>
          <small>{$t('frameleaf_albums_share_make_link_note')}</small>
        </span>
      </label>
    {/if}
    <fieldset>
      <legend>{$t('frameleaf_album_share_people')}</legend>
      <input
        type="search"
        bind:value={query}
        placeholder={$t('frameleaf_spaces_invite_search')}
        aria-label={$t('frameleaf_spaces_invite_search')}
      />
      <div class="people">
        {#each matches as user (user.id)}
          <label class="choice">
            <input
              type="checkbox"
              checked={invited.has(user.id)}
              onchange={() => (invited.has(user.id) ? invited.delete(user.id) : invited.add(user.id))}
            />
            <UserAvatar {user} size="sm" noTitle />
            <strong>{user.name}</strong>
          </label>
        {:else}
          <p>{$t('frameleaf_album_share_no_match')}</p>
        {/each}
      </div>
    </fieldset>
    {#if invited.size > 0}
      <label class="field">
        <span>{$t('role')}</span>
        <select bind:value={role}>
          <option value={AlbumUserRole.Viewer}>{$t('frameleaf_album_role_viewer')}</option>
          <option value={AlbumUserRole.Editor}>{$t('frameleaf_album_role_editor')}</option>
        </select>
      </label>
    {/if}
  </form>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button variant="primary" type="submit" form={formId} disabled={!ready}>{$t('share')}</Button>
  {/snippet}
</Dialog>

<style>
  .share {
    display: grid;
    gap: var(--fl-space-4);
    width: min(32rem, 100%);
  }
  p {
    margin: 0;
    color: var(--fl-muted);
  }
  p[role='alert'] {
    color: var(--fl-danger);
  }
  .field {
    display: grid;
    gap: var(--fl-space-1h);
  }
  .field > span,
  legend {
    padding: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  input:not([type='checkbox']),
  select {
    width: 100%;
    min-height: 44px;
    padding: 0 var(--fl-space-3h);
    border: 1px solid var(--fl-border-strong);
    border-radius: var(--fl-shape-choice);
    background: var(--fl-panel);
    color: var(--fl-text);
    font: inherit;
  }
  :is(input, select):focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  fieldset {
    display: grid;
    gap: var(--fl-space-2);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-bottom: var(--fl-space-2);
  }
  .people {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 240px;
    overflow-y: auto;
  }
  .choice {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 44px;
    padding: var(--fl-space-1h) var(--fl-space-3);
    border-radius: var(--fl-shape-choice);
    cursor: pointer;
  }
  .choice:hover,
  .choice:has(:checked) {
    background: var(--fl-raised);
  }
  .choice input {
    flex: none;
    width: 20px;
    height: 20px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .choice span {
    display: grid;
  }
  .choice small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
</style>
