<script lang="ts">
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import PersonNameField from '$lib/components/frameleaf/people/PersonNameField.svelte';
  import { isUnnamedPerson } from '$lib/frameleaf/people';
  import type { PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCakeVariantOutline,
    mdiCallMerge,
    mdiCheck,
    mdiDotsVertical,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiHeart,
    mdiHeartOffOutline,
    mdiHeartOutline,
    mdiPencilOutline,
    mdiPlus,
    mdiRestore,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * Frameleaf People grid card (FL-37), ported from the prototype's `pl-card` in
   * design/frameleaf/template/src/People.jsx:861-931 (menu labels 720-764). Every action calls
   * the caller's handler; this component performs no network call of its own.
   *
   * FL-2141: while the page is selecting people the whole card is one tick target, and renaming and
   * the menu step aside.
   */

  interface Props {
    person: PersonResponseDto & { assetCount?: number };
    editing?: boolean;
    size?: number;
    onOpen: () => void;
    onStartRename: () => void;
    onCommitRename: (name: string) => void;
    onCancelRename: () => void;
    onToggleFavorite: () => void;
    onToggleHide: () => void;
    onMerge: () => void;
    onReset: () => void;
    /** A reset of this person is under way. */
    resetting?: boolean;
    onSetBirthday: () => void;
    /** The page is selecting people to hide: the card ticks instead of opening. */
    selecting?: boolean;
    selected?: boolean;
    onToggleSelect?: (event: MouseEvent) => void;
  }

  let {
    person,
    editing = false,
    size = 160,
    onOpen,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onToggleFavorite,
    onToggleHide,
    onMerge,
    onReset,
    resetting = false,
    onSetBirthday,
    selecting = false,
    selected = false,
    onToggleSelect,
  }: Props = $props();

  const unnamed = $derived(isUnnamedPerson(person));
  const name = $derived(unnamed ? $t('unnamed_person') : person.name);
</script>

{#snippet face()}
  <PersonAvatar {person} {size} fluid heroKey="person:{person.id}" />
  {#if person.isFavorite}
    <span class="pl-badge favorite" title={$t('favorite')}>
      <Icon icon={mdiHeart} size="14" aria-hidden="true" />
    </span>
  {/if}
  {#if person.isHidden}
    <span class="pl-badge hidden-badge" title={$t('frameleaf_people_hidden_badge')}>
      <Icon icon={mdiEyeOffOutline} size="14" aria-hidden="true" />
    </span>
  {/if}
{/snippet}

{#if selecting}
  <article class="pl-card is-selecting" class:is-hidden={person.isHidden} class:is-selected={selected}>
    <button
      type="button"
      class="pl-select"
      aria-pressed={selected}
      aria-label={$t('frameleaf_people_select_person', { values: { name } })}
      onclick={onToggleSelect}
    >
      <span class="pl-check" aria-hidden="true">
        {#if selected}<Icon icon={mdiCheck} size="16" />{/if}
      </span>
      <span class="pl-face" style:--pl-face-size="{size}px">{@render face()}</span>
      <span class="pl-meta">
        <span class="pl-name-plain" class:unnamed>{name}</span>
        {#if person.assetCount !== undefined}
          <span class="pl-count">{$t('frameleaf_people_items_count', { values: { count: person.assetCount } })}</span>
        {/if}
      </span>
    </button>
  </article>
{:else}
  <article class="pl-card" class:is-hidden={person.isHidden} class:is-editing={editing}>
    <button
      type="button"
      class="pl-face"
      style:--pl-face-size="{size}px"
      aria-label={$t('frameleaf_people_open_person', { values: { name } })}
      onclick={onOpen}
    >
      {@render face()}
    </button>
    <div class="pl-meta">
      {#if editing}
        <PersonNameField
          {person}
          placeholder={unnamed ? $t('add_a_name') : $t('name')}
          onCommit={onCommitRename}
          onCancel={onCancelRename}
        />
      {:else if unnamed}
        <button type="button" class="pl-add-name" onclick={onStartRename}>
          <Icon icon={mdiPlus} size="14" aria-hidden="true" />
          {$t('add_a_name')}
        </button>
      {:else}
        <button
          type="button"
          class="pl-name"
          title={$t('frameleaf_people_rename')}
          aria-label={$t('frameleaf_people_rename_person', { values: { name } })}
          onclick={onStartRename}
        >
          {name}
        </button>
      {/if}
      {#if person.assetCount !== undefined}
        <span class="pl-count">{$t('frameleaf_people_items_count', { values: { count: person.assetCount } })}</span>
      {/if}
    </div>
    <div class="pl-menu">
      <Menu label={$t('frameleaf_people_more_actions_for', { values: { name } })} align="end">
        {#snippet trigger()}
          <Icon icon={mdiDotsVertical} size="18" aria-hidden="true" />
        {/snippet}
        <MenuItem onSelect={onStartRename}>
          <Icon icon={mdiPencilOutline} size="16" aria-hidden="true" />
          <span>{unnamed ? $t('add_a_name') : $t('frameleaf_people_rename')}</span>
        </MenuItem>
        <MenuItem onSelect={onToggleFavorite}>
          <Icon icon={person.isFavorite ? mdiHeartOffOutline : mdiHeartOutline} size="16" aria-hidden="true" />
          <span>{person.isFavorite ? $t('frameleaf_people_remove_favorite') : $t('favorite')}</span>
        </MenuItem>
        <MenuItem onSelect={onToggleHide}>
          <Icon icon={person.isHidden ? mdiEyeOutline : mdiEyeOffOutline} size="16" aria-hidden="true" />
          <span>{person.isHidden ? $t('frameleaf_people_show_on_people') : $t('frameleaf_people_hide')}</span>
        </MenuItem>
        <hr />
        <MenuItem onSelect={onMerge}>
          <Icon icon={mdiCallMerge} size="16" aria-hidden="true" />
          <span>{$t('frameleaf_people_merge_into')}</span>
        </MenuItem>
        <MenuItem disabled={resetting} onSelect={onReset}>
          <Icon icon={mdiRestore} size="16" aria-hidden="true" />
          <span>{$t('frameleaf_people_reset')}</span>
        </MenuItem>
        <MenuItem onSelect={onSetBirthday}>
          <Icon icon={mdiCakeVariantOutline} size="16" aria-hidden="true" />
          <span
            >{person.birthDate || person.deathDate
              ? $t('frameleaf_people_dates_change')
              : $t('frameleaf_people_dates_add')}</span
          >
        </MenuItem>
      </Menu>
    </div>
  </article>
{/if}

<style>
  /* template/src/people.css `.pl-card` and friends. */
  .pl-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5) var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    transition: background var(--fl-motion) var(--fl-ease);
  }
  .pl-card:hover,
  .pl-card:focus-within {
    background: var(--fl-panel);
  }
  .pl-card.is-hidden .pl-face {
    opacity: 0.55;
  }
  /* FL-2141: select mode. The whole card is the button; a tick sits at its top left. */
  .pl-card.is-selecting {
    padding: 0;
  }
  .pl-card.is-selected,
  .pl-card.is-selected:hover {
    background: color-mix(in srgb, var(--fl-accent), transparent 80%);
  }
  .pl-select {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    padding: var(--fl-space-5) var(--fl-space-3) var(--fl-space-4);
    color: inherit;
    font: inherit;
    background: none;
    border: 0;
    border-radius: inherit;
    cursor: pointer;
    user-select: none;
  }
  .pl-select:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .pl-check {
    position: absolute;
    top: var(--fl-space-3);
    left: var(--fl-space-3);
    z-index: 1;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    color: var(--fl-accent-text);
    background: var(--fl-canvas);
    border: 2px solid var(--fl-muted);
    border-radius: 50%;
  }
  .is-selected .pl-check {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .pl-name-plain {
    max-width: 100%;
    padding: var(--fl-space-1) var(--fl-space-3);
    overflow: hidden;
    color: var(--fl-text);
    font-size: 16px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
    /* the rename button's border, so a card keeps its height when select mode starts */
    border: 1px solid transparent;
  }
  .pl-name-plain.unnamed {
    color: var(--fl-muted);
    font-weight: 400;
  }
  .pl-face {
    position: relative;
    display: flex;
    /* The face shrinks with a narrow column (two-up on a small phone) instead of overflowing it. */
    width: min(var(--pl-face-size), 100%);
    padding: 0;
    background: none;
    border: 0;
    border-radius: 18%;
    transition: transform var(--fl-motion) var(--fl-ease);
  }
  /*
   * The People grid alone keeps a square with softly rounded corners, so as much of each face
   * shows as possible (owner 2026-12-22). Every other people photo is a circle (app.css).
   */
  .pl-face :global(.fl-squircle) {
    border-radius: 18% !important;
  }
  .pl-face:hover {
    transform: scale(1.02);
  }
  .pl-face :global(.avatar) {
    border: 2px solid var(--fl-border);
  }
  .pl-badge {
    position: absolute;
    right: 6px;
    bottom: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 2px solid var(--fl-canvas);
    border-radius: 50%;
  }
  .pl-badge.favorite {
    color: var(--fl-danger);
  }
  .pl-badge.hidden-badge {
    right: auto;
    left: 6px;
    color: var(--fl-muted);
  }
  .pl-meta {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-1);
    width: 100%;
    min-width: 0;
  }
  .pl-name,
  .pl-add-name {
    max-width: 100%;
    padding: var(--fl-space-1) var(--fl-space-3);
    overflow: hidden;
    color: var(--fl-text);
    font-size: 16px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: none;
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
  }
  .pl-name:hover,
  .pl-add-name:hover {
    background: var(--fl-raised);
  }
  .pl-add-name {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-size);
    border-style: dashed;
    border-color: var(--fl-border);
  }
  .pl-count {
    font-variant-numeric: var(--fl-numeric);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pl-menu {
    position: absolute;
    top: 10px;
    right: 10px;
    opacity: 0;
    transition: opacity var(--fl-motion) var(--fl-ease);
  }
  /* people.css:529-533; the aria-expanded trigger belongs to the Menu child, hence :global. */
  .pl-card:hover .pl-menu,
  .pl-card:focus-within .pl-menu,
  .pl-menu:has(:global([aria-expanded='true'])) {
    opacity: 1;
  }
  @media (hover: none) {
    .pl-menu {
      opacity: 1;
    }
  }
  .pl-card.is-editing .pl-menu {
    opacity: 0;
    pointer-events: none;
  }
  /* The trigger is a full-height 44px control, 36px wide as people.css draws it, so it sits on the
     face's corner instead of hanging well past it; without the height floor the 18px icon left it a
     20px sliver floating above the face. */
  .pl-menu :global(.menu-root > button) {
    min-width: 36px;
    min-height: var(--fl-control-height);
    padding: 0;
    border-color: transparent;
  }
  .pl-menu :global([role='menu'] hr) {
    margin: var(--fl-space-2) var(--fl-space-1);
    border: 0;
    border-top: 1px solid var(--fl-border);
  }
  .pl-card :global(.name-field) {
    max-width: 100%;
  }
  @media (max-width: 700px) {
    .pl-card {
      padding: var(--fl-space-4) var(--fl-space-2) var(--fl-space-3);
    }
    /* People.jsx avatarSize: 128px on phones. */
    .pl-face {
      width: min(128px, 100%);
    }
    .pl-menu {
      top: 6px;
      right: 6px;
      opacity: 1;
    }
    .pl-name {
      font-size: 15px;
    }
  }
</style>
