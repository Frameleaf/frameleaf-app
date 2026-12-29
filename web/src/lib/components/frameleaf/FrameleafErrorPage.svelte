<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import Brand from '$lib/components/frameleaf/Brand.svelte';
  import type { ErrorPageAction } from '$lib/frameleaf/error-page';
  import { look } from '$lib/frameleaf/look.svelte';
  import { ICON_SIZE } from '$lib/frameleaf/tokens';
  import '$lib/frameleaf/tokens.css';
  import { Icon, Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * A Frameleaf error page (FL-55).
   *
   * A title that says what happened, one plain sentence about why and what to do, and the ways on.
   * No server message, no stack trace: those belong in the logs. The status code is shown small so a
   * person reporting a problem can quote it.
   *
   * `standalone` draws its own full-screen shell with the brand, for errors that replace the whole
   * app; otherwise it is a card for a page that keeps the app's rail and top bar around it, inside
   * a Frameleaf `Theme`.
   */
  interface Props {
    title: string;
    message: string;
    /** The HTTP status, shown small for reference. */
    code?: number;
    icon?: string;
    actions?: ErrorPageAction[];
    standalone?: boolean;
  }

  let { title, message, code, icon = mdiAlertCircleOutline, actions = [], standalone = false }: Props = $props();

  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
</script>

<svelte:head>
  <title>{title} - Frameleaf</title>
</svelte:head>

{#snippet card()}
  <section class="fl-error-card fl-reveal fl-continuous-corners" aria-labelledby="frameleaf-error-title">
    <span class="fl-error-icon" aria-hidden="true"><Icon {icon} size={ICON_SIZE.hero} /></span>
    <h1 id="frameleaf-error-title">{title}</h1>
    <p class="fl-error-message">{message}</p>
    {#if actions.length > 0}
      <div class="fl-error-actions">
        {#each actions as action (action.label)}
          {#if action.href}
            <a class="fl-error-action" class:primary={action.primary} href={action.href}>{action.label}</a>
          {:else}
            <button type="button" class="fl-error-action" class:primary={action.primary} onclick={action.onclick}>
              {action.label}
            </button>
          {/if}
        {/each}
      </div>
    {/if}
    {#if code}
      <p class="fl-error-code">{$t('frameleaf_error_code', { values: { code } })}</p>
    {/if}
  </section>
{/snippet}

{#if standalone}
  <main class="frameleaf fl-error-shell" data-theme={appTheme}>
    <a class="fl-error-brand" href={withBase('/photos')} aria-label={$t('frameleaf_error_go_photos')}>
      <!-- The 2.0 logo comes with the 2.0 shell; an error page never waits for a file, or fails without one. -->
      {#if look.shell}<look.shell.Look2Logo />{:else}<Brand />{/if}
    </a>
    {@render card()}
  </main>
{:else}
  <div class="frameleaf fl-error-inline" data-theme={appTheme}>
    {@render card()}
  </div>
{/if}

<style>
  .fl-error-shell {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-8);
    min-height: 100dvh;
    padding: var(--fl-space-6) var(--fl-space-4);
    color: var(--fl-text);
    background: var(--fl-canvas);
  }
  .fl-error-brand {
    display: inline-flex;
  }
  .fl-error-inline {
    display: flex;
    justify-content: center;
    padding: var(--fl-space-12) var(--fl-space-4);
    color: var(--fl-text);
    /* Inside the app shell the page behind shows through: only the card is a surface. */
    background: transparent;
  }
  .fl-error-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-3);
    width: min(28rem, 100%);
    padding: var(--fl-space-8) var(--fl-space-6);
    text-align: center;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-1);
  }
  @supports (corner-shape: squircle) {
    .fl-error-card {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }
  .fl-error-icon {
    display: inline-flex;
    color: var(--fl-muted);
  }
  h1 {
    margin: 0;
    font: var(--fl-type-title);
    letter-spacing: var(--fl-tracking-title);
  }
  .fl-error-message {
    margin: 0;
    color: var(--fl-muted);
    font: var(--fl-type-body);
  }
  .fl-error-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--fl-space-2);
    margin-block-start: var(--fl-space-2);
  }
  .fl-error-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: var(--fl-control-height);
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: var(--fl-type-body);
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    transition:
      transform var(--fl-duration) var(--fl-spring),
      background-color var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-error-action:hover {
    background: color-mix(in srgb, var(--fl-raised), var(--fl-text) 8%);
  }
  .fl-error-action.primary {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .fl-error-action.primary:hover {
    background: var(--fl-accent-hover);
  }
  .fl-error-code {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font: var(--fl-type-caption);
  }
  /* Frameleaf 2.0: flat, with the leaf corner. Here and not in a file of its own, because that file may be what failed. */
  :global([data-look='2']) .fl-error-card {
    gap: var(--fl-space-4);
    width: min(32rem, 100%);
    padding: var(--fl-space-10) var(--fl-space-8);
    border: 0;
    border-radius: var(--fl-shape-card);
    box-shadow: none;
    corner-shape: round;
  }
  :global([data-look='2']) h1 {
    font-size: 2rem;
    font-weight: 700;
    line-height: 1.1;
    letter-spacing: -0.03em;
    text-wrap: balance;
  }
  :global([data-look='2']) .fl-error-message {
    font-size: 1rem;
  }
  :global([data-look='2']) .fl-error-action {
    min-height: 44px;
    border-color: transparent;
    border-radius: var(--fl-shape-choice);
    corner-shape: round;
  }
  :global([data-look='2']) .fl-error-brand :global(.fl2-logo) {
    display: block;
    width: 178px;
    height: auto;
    font-family: 'Instrument Sans', var(--fl-family-ui);
    fill: var(--fl-text);
  }
  :global([data-look='2']) .fl-error-brand :global(.fl2-logo-leaf) {
    fill: var(--fl-brand-leaf);
  }
  @media (max-width: 480px) {
    .fl-error-actions {
      flex-direction: column;
      align-self: stretch;
    }
  }
</style>
