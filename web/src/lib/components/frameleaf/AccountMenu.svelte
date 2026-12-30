<script lang="ts">
  import { appPath } from '$lib/utils/base-path';
  import { page } from '$app/state';
  import { clickOutside } from '$lib/actions/click-outside';
  import { focusTrap } from '$lib/actions/focus-trap';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import AvatarEditorDialog from '$lib/components/frameleaf/AvatarEditorDialog.svelte';
  import { Route } from '$lib/route';
  import { formatUsd } from '$lib/frameleaf/cloud';
  import { readCloudLink } from '$lib/frameleaf/cloud-link-state';
  import { canAnimate, leave } from '$lib/frameleaf/motion';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { openAboutDialog, openSupportDialog } from '$lib/frameleaf/system-dialogs';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { helpPanel } from '$lib/frameleaf/help-panel.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { getCloudMlStatus, LookDesign, LookView } from '@frameleaf/sdk';
  import { Icon, modalManager, Theme, themeManager } from '@frameleaf/ui';
  import {
    mdiAccountCheckOutline,
    mdiAccountEditOutline,
    mdiCheck,
    mdiChevronDown,
    mdiChevronRight,
    mdiCloudOutline,
    mdiCogOutline,
    mdiCreationOutline,
    mdiHandHeartOutline,
    mdiHelpCircleOutline,
    mdiImageFrame,
    mdiImageMultipleOutline,
    mdiInformationOutline,
    mdiLifebuoy,
    mdiLockOpenVariantOutline,
    mdiLockOutline,
    mdiLogoutVariant,
    mdiMoonWaningCrescent,
    mdiShieldAccountOutline,
    mdiShieldLockOutline,
    mdiTuneVariant,
  } from '@mdi/js';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { t } from '$lib/frameleaf/american';

  /**
   * Frameleaf account menu (FL-30), ported from `SystemPanels.jsx`.
   *
   * Carries the identity, the Locked session controls, account settings,
   * administration for an administrator, the avatar editor, support and sign out.
   * The Locked state is owned by the top bar so the menu and the top bar's Locked icon
   * can never disagree.
   *
   * It opens and closes on the Pop pattern like every other menu (BRAND.md): it grows from the
   * corner under its button and fades out when dismissed. It stays a solid panel: it hangs inside
   * the frosted top bar, and a frosted surface inside another has nothing behind it to blur.
   */

  interface Props {
    isElevated: boolean;
    isSessionLoading: boolean;
    onUnlock: () => void;
    onLock: () => void;
  }

  let { isElevated, isSessionLoading, onUnlock, onLock }: Props = $props();

  let open = $state(false);
  let menu = $state<HTMLDivElement>();
  // True while the closed menu is still fading out; it stays mounted, inert, until the exit ends.
  let leaving = $state(false);
  let cancelLeave: (() => void) | undefined;

  /**
   * FL-157 (SystemPanels.jsx:738-761): the Frameleaf Cloud row shows the link state and, for an
   * administrator of a linked server, the AI credit the server last read. Read when the menu opens.
   * A link Frameleaf Cloud ended reads "Link ended", as the Cloud settings pages do (FL-2230), not "Not linked".
   */
  let cloud = $state<{ linked: boolean; revoked: boolean; account: string | null; creditUsd: number | null } | null>(
    null,
  );
  // Until the first answer the row holds its place with an empty line, so nothing shifts under the pointer.
  let cloudAsked = $state(false);
  const cloudConfigured = $derived(authManager.user.isAdmin || featureFlagsManager.value.frameleafCloud);

  const loadCloud = async () => {
    try {
      // FL-2342: the same read of the link as Create's
      const link = await readCloudLink();
      const wallet =
        link.linked && authManager.user.isAdmin ? ((await getCloudMlStatus().catch(() => null))?.wallet ?? null) : null;
      cloud = {
        linked: link.linked,
        revoked: link.revoked,
        account: link.account,
        creditUsd: wallet?.availableUsd ?? null,
      };
    } catch {
      cloud = null;
    } finally {
      cloudAsked = true;
    }
  };

  $effect(() => {
    if (open) {
      void loadCloud();
    }
  });

  // S-5 (SystemPanels.jsx:677-686): the Supporter badge shows for a supporter who has not hidden it.
  // The same rule draws the small mark on the trigger avatar (owner 2026-10-16, option a).
  const showSupporter = $derived(
    authManager.isPurchased && authManager.authenticated && authManager.preferences.purchase.showSupportBadge,
  );
  // Option c: once the server or the person has a key, the support entry thanks them instead of asking.
  const supported = $derived(authManager.isPurchased);

  const close = () => {
    if (!open) {
      return;
    }
    open = false;
    // Without the Web Animations API (and in unit tests) the menu simply unmounts.
    if (canAnimate(menu) && menu.isConnected) {
      leaving = true;
      cancelLeave = leave(menu, 'pop', () => (leaving = false));
    }
  };
  const toggle = () => {
    if (open) {
      close();
      return;
    }
    cancelLeave?.();
    cancelLeave = undefined;
    leaving = false;
    open = true;
  };
  const run = (action: () => void) => {
    close();
    action();
  };

  const items = () => (menu ? [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')] : []);

  const onMenuKeydown = (event: KeyboardEvent) => {
    const focusable = items();
    if (focusable.length === 0) {
      return;
    }

    const index = focusable.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        focusable[(index + 1) % focusable.length].focus();
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        focusable[(index <= 0 ? focusable.length : index) - 1].focus();
        break;
      }
      case 'Home': {
        event.preventDefault();
        focusable[0].focus();
        break;
      }
      case 'End': {
        event.preventDefault();
        focusable.at(-1)?.focus();
        break;
      }
    }
  };

  const openAvatarEditor = async () => {
    close();
    await modalManager.show(AvatarEditorDialog, {});
  };

  const openSupport = async () => {
    close();
    await openSupportDialog();
  };

  // Frame mode asks for the whole screen while the click still counts as the person’s gesture.
  // A modified click opens a new tab or window, so this one stays as it is.
  const startFrameMode = (event: MouseEvent) => {
    close();
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    void document.documentElement.requestFullscreen?.().catch(() => {});
  };

  const openAbout = async () => {
    close();
    await openAboutDialog();
  };
</script>

<div class="fl-account" use:clickOutside={{ onOutclick: close, onEscape: close }}>
  <button
    type="button"
    class="fl-account-button"
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={$t(showSupporter ? 'frameleaf_account_menu_for_supporter' : 'frameleaf_account_menu_for', {
      values: { name: authManager.user.name },
    })}
    onclick={toggle}
  >
    <span class="fl-account-avatar">
      {#key authManager.user}
        <!-- 28px, as the prototype's `.profile img` (styles.css). -->
        <UserAvatar user={authManager.user} size="sm" noTitle />
      {/key}
      {#if showSupporter}
        <!-- The supporter mark: the menu's Supporter badge, small, on the avatar's corner. -->
        <span class="fl-supporter-mark" data-testid="supporter-mark" aria-hidden="true">
          <Icon icon={mdiHandHeartOutline} size="10" aria-hidden={true} />
        </span>
      {/if}
    </span>
    <span class="fl-account-name">{authManager.user.name}</span>
    <Icon icon={mdiChevronDown} size="1em" aria-hidden={true} />
  </button>

  {#if open || leaving}
    <div
      bind:this={menu}
      class="fl-menu fl-pop fl-origin-top-end"
      role="menu"
      tabindex="-1"
      inert={!open}
      aria-hidden={open ? undefined : 'true'}
      aria-label={$t('account_settings')}
      onkeydown={onMenuKeydown}
      use:focusTrap
    >
      <div class="fl-identity">
        <UserAvatar user={authManager.user} size="lg" noTitle />
        <div>
          <strong>
            {authManager.user.name}
            {#if authManager.user.isAdmin}<span class="account-tag">{$t('frameleaf_account_admin_tag')}</span>{/if}
            {#if showSupporter}
              <span class="supporter-badge">
                <Icon icon={mdiHandHeartOutline} size="12" aria-hidden={true} />
                {$t('supporter')}
              </span>
            {/if}
          </strong>
          <span>{authManager.user.email || authManager.user.username || ''}</span>
        </div>
      </div>
      {#if authManager.user.accountKind === 'child'}
        <p class="child-note">{$t('frameleaf_account_child_note')}</p>
      {/if}
      <hr />

      <button
        type="button"
        role="menuitemcheckbox"
        class="fl-item"
        aria-checked={isElevated}
        disabled={isSessionLoading}
        onclick={() => run(isElevated ? onLock : onUnlock)}
      >
        <Icon icon={isElevated ? mdiLockOpenVariantOutline : mdiLockOutline} size="1.125em" aria-hidden={true} />
        <span>
          {$headingName($t('frameleaf_locked_content'))}
          <small>{isElevated ? $t('frameleaf_locked_revealed') : $t('frameleaf_locked_hidden')}</small>
        </span>
        <!-- S-24 (SystemPanels.jsx:77-88, system.css:379-393): the item carries a switch affordance. -->
        <span class="fl-switch" aria-hidden="true"></span>
      </button>

      <a href={Route.locked()} role="menuitem" class="fl-item" onclick={close}>
        <Icon icon={mdiShieldLockOutline} size="1.125em" aria-hidden={true} />
        <span>
          {$headingName($t('frameleaf_open_locked'))}
          {#if !isElevated}<small>{$t('frameleaf_open_locked_hint')}</small>{/if}
        </span>
        <Icon icon={mdiChevronRight} size="1em" aria-hidden={true} />
      </a>

      <hr />

      {#if cloudConfigured}
        <a
          href={authManager.user.isAdmin
            ? commandCenterUrl('cloud', 'cloud-account')
            : commandCenterUrl('preferences', 'frameleaf-account')}
          role="menuitem"
          class="fl-item"
          onclick={close}
        >
          <Icon icon={mdiCloudOutline} size="1.125em" aria-hidden={true} />
          <span>
            {$t('frameleaf_settings_area_cloud')}
            {#if cloudAsked}
              <small class="fl-reveal">
                {cloud?.linked
                  ? cloud.account
                    ? $t('frameleaf_account_menu_cloud_linked_to', { values: { account: cloud.account } })
                    : $t('frameleaf_account_menu_cloud_linked')
                  : cloud?.revoked
                    ? $t('frameleaf_cloud_status_revoked')
                    : $t('frameleaf_account_menu_cloud_not_linked')}
              </small>
            {:else}
              <small aria-hidden="true">&nbsp;</small>
            {/if}
          </span>
          {#if cloud?.creditUsd !== null && cloud?.creditUsd !== undefined}
            <span class="cloud-pill fl-reveal" title={$t('frameleaf_account_menu_cloud_credit')}>
              {formatUsd(cloud.creditUsd, 2)}
            </span>
          {/if}
        </a>
      {/if}

      <a href={Route.buy()} role="menuitem" class="fl-item" onclick={close}>
        <Icon icon={mdiHandHeartOutline} size="1.125em" aria-hidden={true} />
        <span>
          {supported ? $t('frameleaf_support_thanks') : $t('buy')}
          <small
            >{supported
              ? $t('frameleaf_account_menu_support_hint_supporter')
              : $t('frameleaf_account_menu_support_hint')}</small
          >
        </span>
      </a>

      <hr />

      <!-- FL-848: frame mode fills this device’s screen with the household’s frame photos (FL-812). -->
      <a href={Route.frame()} role="menuitem" class="fl-item" onclick={startFrameMode}>
        <Icon icon={mdiImageFrame} size="1.125em" aria-hidden={true} />
        <span>
          {$headingName($t('frameleaf_frame_start'))}
          <small>{$t('frameleaf_frame_start_hint')}</small>
        </span>
      </a>

      <a href={Route.userSettings()} role="menuitem" class="fl-item" onclick={close}>
        <Icon icon={mdiCogOutline} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('account_settings'))}</span>
      </a>

      {#if authManager.user.isAdmin}
        <a
          href={Route.systemSettings()}
          role="menuitem"
          class="fl-item"
          aria-current={appPath(page.url.pathname).startsWith('/admin') ? 'page' : undefined}
          onclick={close}
        >
          <Icon icon={mdiShieldAccountOutline} size="1.125em" aria-hidden={true} />
          <span>{$headingName($t('administration'))}</span>
        </a>
      {/if}

      <button type="button" role="menuitem" class="fl-item" onclick={() => void openAvatarEditor()}>
        <Icon icon={mdiAccountEditOutline} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('edit_avatar'))}</span>
      </button>

      <!-- On a desktop the theme switch lives here, not in the top bar (approved design, 2026-11-04). -->
      <button
        type="button"
        role="menuitemcheckbox"
        class="fl-item"
        aria-checked={themeManager.value === Theme.Dark}
        onclick={() => themeManager.toggle()}
      >
        <Icon icon={mdiMoonWaningCrescent} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('frameleaf_dark_appearance'))}</span>
        <span class="fl-switch" aria-hidden="true"></span>
      </button>

      {#if look.isV2}
        {#each [LookView.Everyday, LookView.Advanced] as view (view)}
          <button
            type="button"
            role="menuitemradio"
            class="fl-item"
            aria-checked={look.view === view}
            onclick={() => run(() => void look.set({ view }))}
          >
            <Icon
              icon={view === LookView.Advanced ? mdiTuneVariant : mdiImageMultipleOutline}
              size="1.125em"
              aria-hidden={true}
            />
            <span>
              {$t(view === LookView.Advanced ? 'frameleaf_look_advanced' : 'frameleaf_look_everyday')}
            </span>
            {#if look.view === view}<Icon icon={mdiCheck} size="1.125em" aria-hidden={true} />{/if}
          </button>
        {/each}
      {/if}
      <button
        type="button"
        role="menuitem"
        class="fl-item"
        onclick={() => run(() => void look.set({ design: look.isV2 ? LookDesign.Classic : LookDesign.V2 }))}
      >
        <Icon icon={mdiCreationOutline} size="1.125em" aria-hidden={true} />
        <span>{$t(look.isV2 ? 'frameleaf_look_use_classic' : 'frameleaf_look_try_v2')}</span>
      </button>

      <!-- FL-176: the one-time "Set up your account" page can be reopened from here. As in App.jsx,
           administrators go through first-run setup instead, so they don't get it (SHELL-P5). -->
      {#if !authManager.user.isAdmin}
        <a href={Route.onboarding()} role="menuitem" class="fl-item" onclick={close}>
          <Icon icon={mdiAccountCheckOutline} size="1.125em" aria-hidden={true} />
          <span>{$headingName($t('frameleaf_setup_tool_title'))}</span>
        </a>
      {/if}

      <hr />

      <!-- 2.0's top bar has no Help button (FL-2481). -->
      {#if look.shell}
        <button type="button" role="menuitem" class="fl-item" onclick={() => run(() => (helpPanel.open = true))}>
          <Icon icon={mdiHelpCircleOutline} size="1.125em" aria-hidden={true} />
          <span>{$headingName($t('frameleaf_help_panel_open'))}</span>
        </button>
      {/if}

      <button type="button" role="menuitem" class="fl-item" onclick={() => void openSupport()}>
        <Icon icon={mdiLifebuoy} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('support_and_feedback'))}</span>
      </button>

      <button type="button" role="menuitem" class="fl-item" onclick={() => void openAbout()}>
        <Icon icon={mdiInformationOutline} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('frameleaf_about_menu_item'))}</span>
      </button>

      <hr />

      <!-- S-23 (SystemPanels.jsx:132-135, system.css:375-378): Sign out is the danger item. -->
      <a href={Route.logout()} role="menuitem" class="fl-item danger" onclick={close}>
        <Icon icon={mdiLogoutVariant} size="1.125em" aria-hidden={true} />
        <span>{$headingName($t('sign_out'))}</span>
      </a>
    </div>
  {/if}
</div>

<style>
  .fl-account {
    position: relative;
  }
  .cloud-pill {
    margin-inline-start: auto;
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    font-variant-numeric: var(--fl-numeric);
  }
  .fl-account-button {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    /* The full target, as the top bar's other buttons are. */
    min-height: var(--fl-control-target);
    padding: 0.25rem 0.5rem;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
  }
  .fl-account-button:hover {
    background: var(--fl-raised);
  }
  .fl-account-avatar {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
  }
  /* A 14px disc on the avatar's lower corner, ringed in the bar's surface so it reads on any photo. */
  .fl-supporter-mark {
    position: absolute;
    inset-inline-end: -3px;
    bottom: -3px;
    display: grid;
    place-items: center;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    box-shadow: 0 0 0 2px var(--fl-panel);
    pointer-events: none;
  }
  .fl-account-name {
    display: none;
    max-width: 10rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-menu {
    position: absolute;
    inset-inline-end: 0;
    top: calc(100% + 0.5rem);
    z-index: var(--fl-z-popover);
    display: flex;
    width: min(20rem, calc(100vw - 2rem));
    flex-direction: column;
    gap: 0.125rem;
    padding: 0.5rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    /* Sign out is the last item, so on a phone or a low window the menu scrolls instead of leaving the screen. */
    max-height: calc(100dvh - var(--fl-topbar-height) - env(safe-area-inset-bottom, 0px) - var(--fl-space-5));
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .fl-menu > :global(*) {
    flex-shrink: 0;
  }
  .fl-identity {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem;
  }
  .fl-identity div {
    display: flex;
    min-width: 0;
    flex-direction: column;
  }
  .fl-identity > div > span {
    color: var(--fl-muted);
    font-size: 0.75rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fl-identity strong {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  /* FL-827: a child's account says plainly why links and outside sharing are off. */
  .child-note {
    margin: 0;
    padding: var(--fl-space-1) var(--fl-space-2) var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.4;
  }
  /* design/frameleaf/template/src/system.css `.account-tag`, auth.css `.supporter-badge`. */
  .account-tag {
    font-size: var(--fl-font-micro);
    font-weight: 600;
    color: var(--fl-muted);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    padding: 0 var(--fl-space-2);
    line-height: 16px;
  }
  .supporter-badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-pill);
    padding: var(--fl-space-half) var(--fl-space-2);
  }
  hr {
    margin: 0.25rem 0;
    border: 0;
    border-top: 1px solid var(--fl-border);
  }
  .fl-item {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    width: 100%;
    padding: 0.5rem;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    text-align: start;
    text-decoration: none;
    font-size: 0.875rem;
  }
  .fl-item:hover:not(:disabled) {
    background: var(--fl-raised);
  }
  .fl-item:disabled {
    color: var(--fl-muted);
    cursor: default;
  }
  .fl-item > span:not(.fl-switch) {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
  }
  .fl-item.danger,
  .fl-item.danger :global(svg) {
    color: var(--fl-danger);
  }
  /*
   * system.css `.fl-switch` at the menu size (34 × 20, 14px knob), drawn as the Toggle primitive
   * draws its own: an off track is its 3:1 outline with a muted knob, an on track is the accent.
   */
  .fl-switch {
    position: relative;
    flex-shrink: 0;
    box-sizing: border-box;
    width: 34px;
    height: 20px;
    border: 1px solid var(--fl-border-strong);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    transition:
      background-color var(--fl-motion) var(--fl-ease),
      border-color var(--fl-motion) var(--fl-ease);
  }
  .fl-switch::after {
    content: '';
    position: absolute;
    top: 2px;
    inset-inline-start: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--fl-muted);
    transition:
      transform var(--fl-motion) var(--fl-snappy),
      background-color var(--fl-motion) var(--fl-ease);
  }
  .fl-item[aria-checked='true'] .fl-switch {
    border-color: var(--fl-accent);
    background: var(--fl-accent);
  }
  .fl-item[aria-checked='true'] .fl-switch::after {
    background: var(--fl-accent-text);
    transform: translateX(14px);
  }
  :global([dir='rtl']) .fl-item[aria-checked='true'] .fl-switch::after {
    transform: translateX(-14px);
  }
  .fl-item small {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  /*
   * The prototype hides the name at 1000px and below; up to 1280px the bar is still too tight to
   * show it without squeezing the search field, so the avatar stands alone there too.
   */
  @media (min-width: 1281px) {
    .fl-account-name {
      display: inline;
    }
  }
  /* Phones: a 44px target like the rest of the top bar's row, which counts on this width (TopBar.svelte). */
  @media (max-width: 47.99rem) {
    .fl-account-button {
      min-width: 44px;
      min-height: 44px;
      padding: var(--fl-space-half) var(--fl-space-1);
    }
  }
  /* Under 352px the row has no room for the chevron: the avatar alone, 44px wide, opens the menu. */
  @media (max-width: 351px) {
    .fl-account-button {
      padding-inline: var(--fl-space-half);
    }
    .fl-account-button > :global(svg) {
      display: none;
    }
  }
</style>
