<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  import Brand from '$lib/components/frameleaf/Brand.svelte';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { serverLogo, serverLogoName } from '$lib/frameleaf/server-logo';
  import '$lib/frameleaf/tokens.css';
  import { Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * The frame every public shared-link state draws in (prototype `PublicViewer.jsx` `shell()`): the
   * brand header, the page, and the "Go to Frameleaf" footer. An open share adds its title and actions
   * to the header (`PublicViewerShell`); the password prompt and an unavailable or expired link are
   * centred states in the same frame (`hero`). No rail, top bar or account menu reaches a visitor.
   */
  interface Props {
    /** The share's title and actions, drawn after the brand. */
    header?: Snippet;
    /** Drawn between the header and the page, for the Select mode bar. */
    belowHeader?: Snippet;
    /** A centred state (password, unavailable) rather than the share's grid. */
    hero?: boolean;
    /** False when the page already offers "Go to Frameleaf" as its own button, so it is not shown twice. */
    footer?: boolean;
    children: Snippet;
  }

  let { header, belowHeader, hero = false, footer = true, children }: Props = $props();

  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  /** The 2.0 logo carries no name of its own, so the link says it. A server's own logo stays. */
  const look2 = $derived(!!look.shell && !serverLogo());
  /** FL-1886: visitors see the server's own logo too. */
  const brand = $derived({
    custom: serverLogo(),
    customName: serverLogoName() || $t('frameleaf_server_identity_logo'),
  });
</script>

<div class="frameleaf public-viewer" data-theme={appTheme}>
  <header class="pv-header">
    <a
      class="pv-brand"
      href={withBase('/')}
      aria-label={look2 ? $t('frameleaf_brand_name') : undefined}
      data-sveltekit-preload-data="hover"
    >
      <!-- SHARING-P6: on phones the mark alone, as in the app's top bar, so the actions fit beside it. -->
      {#if look2 && look.shell}
        <span class="pv-brand-full"><look.shell.Look2Logo /></span>
        <span class="pv-brand-mark"><look.shell.Look2Logo symbolOnly /></span>
      {:else}
        <span class="pv-brand-full"><Brand {...brand} /></span>
        <span class="pv-brand-mark"><Logo variant="symbol" size="tiny" clearSpace {...brand} /></span>
      {/if}
    </a>
    {@render header?.()}
  </header>

  {@render belowHeader?.()}

  <main class="pv-main" class:pv-hero={hero}>
    {@render children()}
  </main>

  {#if footer}
    <footer class="pv-footer">
      <a class="pv-exit" href={withBase('/')} data-sveltekit-preload-data="hover">{$t('frameleaf_public_go_home')}</a>
    </footer>
  {/if}
</div>

<style>
  .public-viewer {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    color: var(--fl-text);
    background: var(--fl-canvas);
  }
  .pv-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-5);
    /* sharing.css .pv-header: a 60px panel-coloured bar over the canvas, 16px phone gutter, 24px wide. */
    min-height: 60px;
    padding: var(--fl-space-2) var(--fl-space-4);
    background: color-mix(in srgb, var(--fl-panel), transparent 6%);
    border-bottom: 1px solid var(--fl-border);
  }
  .pv-brand {
    display: inline-flex;
    flex-shrink: 0;
    width: 8.5rem;
  }
  .pv-brand-full {
    display: contents;
  }
  .pv-brand-mark {
    display: none;
  }
  .pv-main {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 0 var(--fl-space-4);
  }
  .pv-main.pv-hero {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
  }
  .pv-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    padding: var(--fl-space-2) var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  /* sharing.css .pv-exit: a quiet way out, muted until hovered. */
  .pv-exit {
    padding-block: var(--fl-space-1);
    color: var(--fl-muted);
  }
  .pv-exit:hover {
    color: var(--fl-text);
  }
  /* SHARING-P6: on phones the brand and the share's actions share the first row. */
  @media (max-width: 700px) {
    .pv-header {
      column-gap: var(--fl-space-3);
    }
    .pv-brand {
      width: auto;
    }
    .pv-brand-full {
      display: none;
    }
    .pv-brand-mark {
      display: inline-flex;
    }
  }
  @media (min-width: 768px) {
    .pv-header,
    .pv-footer {
      padding-inline: var(--fl-space-6);
    }
    .pv-main:not(.pv-hero) {
      padding: 0 var(--fl-space-6);
    }
  }
</style>
