<script lang="ts">
  /**
   * Memory settings (the gear on the Memories page): Show upcoming, Only favorites, movie recommendations and the
   * owner's show-less rules, each of which can be removed again (FL-62). Both looks show it.
   */
  import { clickOutside } from '$lib/actions/click-outside';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import type { MemoryActions } from '$lib/frameleaf/memory-actions.svelte';
  import { showLessRuleLabel } from '$lib/frameleaf/memory-stories';
  import { memoryManager } from '$lib/managers/memory-manager.svelte';
  import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import type { MemoryShowLessResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCogOutline, mdiRestore } from '@mdi/js';
  import type { Attachment } from 'svelte/attachments';
  import { t } from 'svelte-i18n';

  let { actions }: { actions: MemoryActions } = $props();

  let settingsOpen = $state(false);
  let gear: HTMLButtonElement | undefined = $state();
  const preferences = $derived(userPreferencesManager.memories);
  const ruleLabel = (rule: MemoryShowLessResponseDto) => showLessRuleLabel(rule, { t: $t, locale: $locale });

  const closeSettings = (refocus: boolean) => {
    settingsOpen = false;
    if (refocus) {
      gear?.focus();
    }
  };

  /** Memories.jsx:238: the first switch takes focus when the popover opens. */
  const focusFirst: Attachment<HTMLElement> = (element) => {
    element.querySelector<HTMLElement>('[role="switch"]')?.focus();
  };
</script>

<div class="fm-popover-wrap" use:clickOutside={{ onOutclick: () => closeSettings(false) }}>
  <button
    bind:this={gear}
    type="button"
    class="fm-icon-button"
    class:active={settingsOpen}
    aria-label={$t('frameleaf_memories_settings')}
    title={$t('frameleaf_memories_settings')}
    aria-haspopup="dialog"
    aria-expanded={settingsOpen}
    aria-controls={settingsOpen ? 'fm-settings' : undefined}
    onclick={() => (settingsOpen = !settingsOpen)}
  >
    <Icon icon={mdiCogOutline} size="18" aria-hidden="true" />
  </button>
  {#if settingsOpen}
    <div
      id="fm-settings"
      class="fm-popover"
      role="dialog"
      tabindex="-1"
      aria-label={$t('frameleaf_memories_settings')}
      onkeydown={(event) => {
        if (event.key !== 'Escape') {
          return;
        }
        event.stopPropagation();
        closeSettings(true);
      }}
      {@attach focusFirst}
    >
      <strong>{$t('frameleaf_memories_settings')}</strong>
      <button
        type="button"
        role="switch"
        aria-checked={preferences.showUpcoming}
        class="fm-switch"
        class:on={preferences.showUpcoming}
        onclick={() => void actions.applySetting({ showUpcoming: !preferences.showUpcoming })}
      >
        <span class="fm-switch-track" aria-hidden="true"></span>
        <span>
          {$t('frameleaf_memories_show_upcoming')}
          <small>{$t('frameleaf_memories_show_upcoming_description')}</small>
        </span>
      </button>
      <button
        type="button"
        role="switch"
        aria-checked={preferences.onlyFavorites}
        class="fm-switch"
        class:on={preferences.onlyFavorites}
        onclick={() => void actions.applySetting({ onlyFavorites: !preferences.onlyFavorites })}
      >
        <span class="fm-switch-track" aria-hidden="true"></span>
        <span>
          {$t('only_favorites')}
          <small>{$t('frameleaf_memories_only_favorites_description')}</small>
        </span>
      </button>
      <button
        type="button"
        role="switch"
        aria-checked={actions.autoMovies}
        disabled={actions.autoMoviesSaving}
        class="fm-switch"
        class:on={actions.autoMovies}
        onclick={() => void actions.toggleAutoMovies()}
      >
        <span class="fm-switch-track" aria-hidden="true"></span>
        <span>
          {$t('frameleaf_memories_auto_movies')}
          <small>{$t('frameleaf_memories_auto_movies_description')}</small>
        </span>
      </button>
      {#if memoryManager.showLess.length > 0}
        <div class="fm-show-less">
          <small>{$t('frameleaf_memories_show_less_heading')}</small>
          <ul>
            {#each memoryManager.showLess as rule (rule.kind + rule.value)}
              <li>
                <span>{ruleLabel(rule)}</span>
                <IconButton
                  label={$t('frameleaf_memories_show_less_remove', { values: { label: ruleLabel(rule) } })}
                  onclick={() => void actions.showAgain(rule)}
                >
                  <Icon icon={mdiRestore} size="16" />
                </IconButton>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
      <p class="fm-popover-note">{$t('frameleaf_memories_spaces_note')}</p>
    </div>
  {/if}
</div>

<style>
  /* The app's 44px control floor (discovery.css draws 34px). */
  .fm-icon-button {
    display: inline-grid;
    place-items: center;
    width: var(--fl-control-height);
    height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .fm-icon-button.active {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  /* discovery.css:284-352 */
  .fm-popover-wrap {
    position: relative;
  }
  .fm-popover {
    position: absolute;
    inset-inline-end: 0;
    top: calc(100% + 0.5rem);
    z-index: 20;
    width: min(18.75rem, calc(100vw - 2rem));
    padding: 0.875rem 1rem 0.75rem;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
  }
  .fm-popover > strong {
    display: block;
    margin-block-end: 0.5rem;
  }
  .fm-switch {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    width: 100%;
    min-height: 2.5rem;
    padding: 0.5rem 0;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    text-align: start;
    background: none;
    border: 0;
  }
  .fm-switch > span:last-child {
    display: flex;
    flex-direction: column;
    gap: 0.1875rem;
    min-width: 0;
  }
  .fm-switch small {
    color: var(--fl-muted);
    line-height: 1.4;
  }
  .fm-switch-track {
    position: relative;
    flex-shrink: 0;
    width: 2rem;
    height: 1.125rem;
    margin-block-start: 1px; /* fl-tokens-allow: hairline under the 2px step */
    background: var(--fl-border);
    border-radius: 0.75rem;
    transition: background var(--fl-motion) var(--fl-ease);
  }
  .fm-switch-track::after {
    content: '';
    position: absolute;
    top: 3px;
    inset-inline-start: 3px;
    width: 0.75rem;
    height: 0.75rem;
    background: var(--fl-text);
    border-radius: 50%;
    transition: transform var(--fl-motion) var(--fl-ease);
  }
  .fm-switch.on .fm-switch-track {
    background: var(--fl-accent);
  }
  .fm-switch.on .fm-switch-track::after {
    background: var(--fl-accent-text);
    transform: translateX(0.875rem);
  }
  :global([dir='rtl']) .fm-switch.on .fm-switch-track::after {
    transform: translateX(-0.875rem);
  }
  /* FL-829: memories.css .dv-popover-note */
  .fm-popover-note {
    margin: 0.5rem 0 0;
    padding-block-start: 0.75rem;
    border-block-start: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .fm-show-less {
    margin-block-start: 0.5rem;
    padding-block-start: 0.5rem;
    border-block-start: 1px solid var(--fl-border);
  }
  .fm-show-less small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .fm-show-less ul {
    display: flex;
    flex-direction: column;
    margin: 0.25rem 0 0;
    padding: 0;
    list-style: none;
  }
  .fm-show-less li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: var(--fl-font-small);
  }
</style>
