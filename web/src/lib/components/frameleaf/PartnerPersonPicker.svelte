<script lang="ts">
  /**
   * FL-784: choosing who to share your library with, after the approved prototype's `PersonPicker`
   * (SharingScope.jsx, screen 09): one search field, a line saying who is listed, and one row per person.
   * The list carries names only (FL-1871) and a row never shows an address. FL-865: someone the server does
   * not list is found by typing their exact email; the server is asked only once the text is a whole address.
   */
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { findUserByAddress, isFullAddress } from '$lib/utils/user-address-search';
  import type { UserResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiMagnify } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    people,
    picked = $bindable(''),
    listing,
    status = 'loaded',
    onFound,
  }: {
    /** Who can be picked: the caller already left out you and anyone who has your library. */
    people: UserResponseDto[];
    /** The id of the person picked; empty while nobody is. */
    picked?: string;
    /** Who the server lists for this person: everyone, people they share with, or nobody. */
    listing: 'admin' | 'everyone' | 'shared' | 'nobody';
    status?: 'loading' | 'loaded' | 'error';
    /** Someone found by their exact email, so the caller can add them to `people` if they can be picked. */
    onFound: (user: UserResponseDto) => void;
  } = $props();

  const uid = $props.id();
  let query = $state('');
  /** The person the typed address found, and what to say when it found nobody who can be picked. */
  let foundId = $state('');
  let note = $state<'' | 'none' | 'taken'>('');
  let alive = true;
  onDestroy(() => (alive = false));

  const wanted = $derived(query.trim().toLowerCase());
  const shown = $derived(
    wanted
      ? people.filter((user) => user.name.toLowerCase().includes(wanted) || (user.id === foundId && !note))
      : people,
  );
  const hint = $derived(
    {
      admin: $t('partner_scope_pick_hint_admin'),
      everyone: $t('partner_scope_pick_hint_everyone'),
      shared: $t('partner_scope_pick_hint_shared'),
      nobody: $t('partner_scope_pick_hint_nobody'),
    }[listing],
  );

  $effect(() => {
    const typed = wanted;
    untrack(() => {
      note = '';
      foundId = '';
      if (!isFullAddress(typed)) {
        if (typed && picked && !shown.some(({ id }) => id === picked)) {
          picked = '';
        }
        return;
      }
      // a whole address names one person: nobody stays picked until the server answers
      picked = '';
      void findUserByAddress(typed).then((found) => {
        if (!alive || typed !== query.trim().toLowerCase()) {
          return;
        }
        if (!found) {
          note = 'none';
          return;
        }
        onFound(found);
        if (people.some(({ id }) => id === found.id)) {
          foundId = found.id;
          picked = found.id;
        } else {
          note = 'taken';
        }
      });
    });
  });
</script>

<div class="picker">
  <label class="find">
    <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
    <input
      type="search"
      autocomplete="off"
      aria-label={$t('partner_scope_pick_find')}
      aria-describedby="{uid}-hint"
      placeholder={$t('partner_scope_pick_placeholder')}
      disabled={status !== 'loaded'}
      bind:value={query}
      data-initial-focus
    />
  </label>
  <p class="hint" id="{uid}-hint">{hint}</p>
  {#if status === 'loading'}
    <ul class="list" aria-busy="true" aria-label={$t('loading')}>
      {#each [0, 1] as index (index)}
        <li class="skeleton"><span></span><span></span></li>
      {/each}
    </ul>
  {:else if status === 'error'}
    <p class="empty" role="alert">{$t('partner_scope_pick_error')}</p>
  {:else}
    <ul class="list">
      {#each shown as user (user.id)}
        <li>
          <label class="person">
            <input type="radio" name="{uid}-person" value={user.id} bind:group={picked} />
            <UserAvatar {user} size="md" noTitle />
            <span>
              <strong>{user.name}</strong>
              {#if user.id === foundId}<small>{$t('partner_scope_pick_found')}</small>{/if}
            </span>
          </label>
        </li>
      {/each}
    </ul>
    {#if shown.length === 0}
      <p class="empty" role="status">
        {#if note === 'taken'}
          {$t('frameleaf_sharing_exact_email_taken')}
        {:else if wanted}
          {$t('frameleaf_sharing_exact_email_none')}
        {:else if listing === 'shared'}
          {$t('partner_scope_pick_empty_shared')}
        {:else}
          {$t('partner_scope_pick_empty_nobody')}
        {/if}
      </p>
    {/if}
  {/if}
</div>

<style>
  /* Sizes and gaps are the prototype's (sharing-scope.css), on the app's tokens. */
  .picker {
    display: grid;
    gap: var(--fl-space-2);
    padding-bottom: var(--fl-space-5);
  }
  .find {
    position: relative;
    display: block;
    margin: 0;
    color: var(--fl-text);
  }
  .find :global(svg) {
    position: absolute;
    left: var(--fl-space-3);
    top: 50%;
    transform: translateY(-50%);
    color: var(--fl-muted);
    pointer-events: none;
  }
  .find input {
    display: block;
    width: 100%;
    min-height: 44px;
    padding: 0 var(--fl-space-3) 0 38px; /* fl-tokens-allow: clears the search icon inside the field */
    color: var(--fl-text);
    font: inherit;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .find input:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .list {
    display: grid;
    gap: var(--fl-space-1);
    max-height: 344px;
    margin: var(--fl-space-2) 0 0;
    padding: 0;
    overflow: auto;
    list-style: none;
  }
  .list:empty {
    display: none;
  }
  .person {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 60px;
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-md);
    cursor: pointer;
  }
  .person:hover {
    background: var(--fl-hover);
  }
  .person:has(input:focus-visible) {
    outline: var(--fl-focus-ring);
    outline-offset: calc(-1 * var(--fl-focus-offset));
  }
  .person input {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .person span {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .person strong {
    overflow: hidden;
    font-weight: var(--fl-weight-semibold);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .person small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .skeleton {
    display: grid;
    grid-template-columns: 40px minmax(0, 220px);
    align-items: center;
    gap: var(--fl-space-4);
    min-height: 60px;
    padding: var(--fl-space-2) var(--fl-space-3);
  }
  .skeleton span {
    height: 40px;
    border-radius: var(--fl-radius-md);
    background: var(--fl-hover);
  }
  .skeleton span + span {
    height: 14px;
  }
  .empty {
    margin: 0;
    padding: var(--fl-space-4) 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
</style>
