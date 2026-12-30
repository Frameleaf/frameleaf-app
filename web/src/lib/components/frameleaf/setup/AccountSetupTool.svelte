<script lang="ts">
  /**
   * "Set up your account" (FL-176): the prototype's `AccountSetupTool`
   * (`design/frameleaf/template/src/FirstRunSetup.jsx`) in place of the per-account onboarding
   * wizard. A one-time page of independent sections — link your Frameleaf account (FL-158's
   * `FrameleafAccountSection`), profile, appearance, privacy and notifications, and the mobile app —
   * done in any order. Done marks the account onboarded; the account menu reopens it.
   */
  import { goto } from '$app/navigation';
  // The setup screens are always dark: the brand kit's logo for dark backgrounds, unmodified.
  import logoDarkUrl from '$lib/assets/frameleaf/frameleaf-logo-dark.svg?url';
  import FrameleafSymbol from '$lib/components/frameleaf/setup/FrameleafSymbol.svelte';
  import FrameleafAccountSection from '$lib/components/frameleaf/access/FrameleafAccountSection.svelte';
  import AvatarEditorDialog from '$lib/components/frameleaf/AvatarEditorDialog.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import QrCode from '$lib/components/frameleaf/QrCode.svelte';
  import SetupSwitch from '$lib/components/frameleaf/setup/SetupSwitch.svelte';
  import UserAvatar from '$lib/components/shared-components/UserAvatar.svelte';
  import {
    accountToolProgress,
    accountToolSections,
    loadAccountTool,
    markSection,
    saveAccountTool,
    SETUP_THEME,
    type AccountSectionId,
  } from '$lib/frameleaf/first-run-setup';
  import '$lib/frameleaf/auth.css';
  import '$lib/frameleaf/first-run-setup.css';
  import '$lib/frameleaf/tokens.css';
  import { isChildAccount } from '$lib/frameleaf/child-account';
  import { look } from '$lib/frameleaf/look.svelte';
  import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
  import { pointTo } from '$lib/frameleaf/point-to';
  import { saveNotificationLanguage } from '$lib/frameleaf/notification-language';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { lang } from '$lib/stores/preferences.store';
  import { copyToClipboard } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { convertBCP47, languageChoices, languageCodeFor, setLanguage } from '$lib/utils/i18n';
  import { getFrameleafAccountLink, setUserOnboarding, updateMyPreferences, updateMyUser } from '@frameleaf/sdk';
  import { Icon, modalManager, themeManager, ThemePreference } from '@frameleaf/ui';
  import {
    mdiAccountCircleOutline,
    mdiCellphone,
    mdiCloudOffOutline,
    mdiCheck,
    mdiCloudOutline,
    mdiMoonWaningCrescent,
    mdiPaletteOutline,
    mdiShieldAccountOutline,
    mdiWhiteBalanceSunny,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    /** Where to go when setup is done: the page sign-in was asked for (FL-146), else the Library. */
    continueTo?: string;
  }

  const { continueTo }: Props = $props();

  /** Frameleaf 2.0 (FL-2497): the same parts in one column beside one photo. */
  const two = $derived(look2Pages.setup);

  const user = authManager.user;
  const preferences = authManager.preferences;
  let tool = $state(loadAccountTool(user.id));
  let name = $state(user.name);
  let theme = $state<'dark' | 'light'>(themeManager.value === 'light' ? 'light' : 'dark');
  // The saved language may be a regional tag (en-US) the language files don't have; match its base.
  let language = $state(languageCodeFor($lang) ?? 'en');
  let savingAppearance = $state(false);
  let albums = $state(preferences.emailNotifications.albumUpdate);
  let email = $state(preferences.emailNotifications.enabled);
  let memories = $state(preferences.memories.enabled);
  let error = $state('');
  let finishing = $state(false);

  const icons: Record<AccountSectionId, string> = {
    profile: mdiAccountCircleOutline,
    appearance: mdiPaletteOutline,
    privacy: mdiShieldAccountOutline,
    mobile: mdiCellphone,
    frameleaf: mdiCloudOutline,
  };
  /**
   * False once the server says it is not linked to Frameleaf, so nobody here can link an account. The
   * recommended card then gives way to one line saying so, and linking is left out of the count: a
   * recommendation whose only button is disabled read as something the person had failed to do (FL-1870).
   */
  let linkOffered = $state(!isChildAccount());
  const progress = $derived.by(() => {
    const all = accountToolProgress(tool);
    return linkOffered ? all : { done: all.done - (tool.done.includes('frameleaf') ? 1 : 0), total: all.total - 1 };
  });
  const isDone = (id: AccountSectionId) => tool.done.includes(id);
  const done = (id: AccountSectionId) => {
    tool = markSection(tool, id);
    saveAccountTool(user.id, tool);
  };

  onMount(async () => {
    try {
      const link = await getFrameleafAccountLink();
      if (link.linked) {
        done('frameleaf');
      }
      linkOffered = !isChildAccount() && (link.linked || link.available);
    } catch {
      // the section itself says when the link can't be read
    }
  });

  /** Frameleaf 2.0: a part that could not be saved is said where the page can show it, and brought into view. */
  const fail = (reason: unknown) => {
    error = getServerErrorMessage(reason) || $t('frameleaf_setup_error_generic');
    if (look.isV2) {
      void pointTo('.frs-tool > .auth-error');
    }
  };

  const save = async (id: AccountSectionId, call: () => Promise<unknown>) => {
    error = '';
    try {
      await call();
      done(id);
    } catch (error_) {
      fail(error_);
    }
  };

  const saveProfile = () =>
    save('profile', async () => {
      if (!name.trim() || name.trim() === user.name) {
        return;
      }
      await updateMyUser({ userUpdateMeDto: { name: name.trim() } });
      await authManager.load();
    });
  const saveAppearance = async () => {
    if (savingAppearance) {
      return;
    }
    const selectedLanguage = language;
    savingAppearance = true;
    try {
      await save('appearance', async () => {
        await saveNotificationLanguage(selectedLanguage);
        $lang = selectedLanguage;
        await setLanguage(selectedLanguage);
      });
    } finally {
      savingAppearance = false;
    }
  };
  const savePrivacy = () =>
    save('privacy', () =>
      updateMyPreferences({
        userPreferencesUpdateDto: {
          emailNotifications: { albumUpdate: albums, enabled: email },
          memories: { enabled: memories },
        },
      }),
    );

  const finish = async () => {
    finishing = true;
    error = '';
    try {
      await setUserOnboarding({ onboardingDto: { isOnboarded: true } });
      saveAccountTool(user.id, { ...tool });
      // The theme choice applies when this page closes; setup itself is always dark.
      themeManager.setPreference(theme === 'light' ? ThemePreference.Light : ThemePreference.Dark);
      await goto(continueTo ?? Route.photos(), { invalidateAll: true });
    } catch (error_) {
      fail(error_);
    } finally {
      finishing = false;
    }
  };
</script>

{#snippet section(id: AccountSectionId, body: import('svelte').Snippet, action: string, onsave: () => void)}
  <section class="frs-tool-card" class:done={isDone(id)} aria-labelledby="frs-tool-{id}" data-section={id}>
    <header>
      <Icon icon={icons[id]} size="20" aria-hidden={true} />
      <h2 id="frs-tool-{id}">{$headingName($t(accountToolSections.find((entry) => entry.id === id)!.title))}</h2>
      {#if isDone(id)}
        <span class="frs-done-chip"
          ><Icon icon={mdiCheck} size="12" aria-hidden={true} /> {$t('frameleaf_setup_tool_done')}</span
        >
      {/if}
    </header>
    <div class="frs-tool-body">{@render body()}</div>
    <footer>
      <button
        type="button"
        class="button"
        onclick={onsave}
        disabled={isDone(id) || (id === 'appearance' && savingAppearance)}
      >
        {isDone(id) ? $t('frameleaf_setup_tool_saved') : action}
      </button>
    </footer>
  </section>
{/snippet}

{#snippet profile()}
  <div class="frs-avatars">
    <UserAvatar {user} size="lg" />
    <button type="button" class="auth-link" onclick={() => void modalManager.show(AvatarEditorDialog, {})}>
      {$t('edit_avatar')}
    </button>
  </div>
  <div class="auth-field">
    <label for="frs-profile-name">{$t('frameleaf_setup_tool_display_name')}</label>
    <input id="frs-profile-name" autocomplete="name" bind:value={name} />
  </div>
{/snippet}

{#snippet appearance()}
  <div class="frs-theme" role="radiogroup" aria-label={$t('theme')}>
    <span>{$t('theme')}</span>
    {#each [['dark', 'dark', mdiMoonWaningCrescent], ['light', 'light', mdiWhiteBalanceSunny]] as const as [value, label, icon] (value)}
      <label class:checked={theme === value}>
        <input
          type="radio"
          name="frs-tool-theme"
          checked={theme === value}
          onchange={() => (theme = value)}
          disabled={savingAppearance}
        />
        <Icon {icon} size="16" aria-hidden={true} />{$t(label)}
      </label>
    {/each}
  </div>
  <p class="auth-note">{$t('frameleaf_setup_tool_theme_note')}</p>
  {#if two}<two.SetupView />{/if}
  <div class="auth-field">
    <label for="frs-tool-language">{$t('language')}</label>
    <select id="frs-tool-language" bind:value={language} disabled={savingAppearance}>
      {#each languageChoices($lang, language) as entry (entry.code)}
        <option value={convertBCP47(entry.code)}>{entry.name}</option>
      {/each}
    </select>
  </div>
{/snippet}

{#snippet privacy()}
  <div class="frs-switches compact">
    <SetupSwitch
      label={$t('frameleaf_setup_tool_albums')}
      description={$t('frameleaf_setup_tool_albums_body')}
      checked={albums}
      onchange={(value) => (albums = value)}
    />
    <SetupSwitch
      label={$t('frameleaf_setup_tool_memories')}
      description={$t('frameleaf_setup_tool_memories_body')}
      checked={memories}
      onchange={(value) => (memories = value)}
    />
    <SetupSwitch
      label={$t('frameleaf_setup_tool_email')}
      description={$t('frameleaf_setup_tool_email_body')}
      checked={email}
      onchange={(value) => (email = value)}
    />
  </div>
{/snippet}

{#snippet mobile()}
  <div class="frs-mobile">
    <QrCode
      value={globalThis.location?.origin ?? ''}
      size={132}
      label={$t('frameleaf_setup_tool_qr')}
      copyLabel={$t('copy_link')}
      downloadLabel={$t('download')}
      errorLabel={$t('frameleaf_setup_error_generic')}
      showActions={false}
    />
    <div>
      <strong>{$t('frameleaf_setup_tool_mobile_title')}</strong>
      <span>{$t('frameleaf_setup_tool_mobile_body')}</span>
      {#if two}
        <button type="button" class="button" onclick={() => void copyToClipboard(globalThis.location?.origin ?? '')}
          >{$t('copy_link')}</button
        >
      {/if}
    </div>
  </div>
{/snippet}

<section class="frameleaf auth-screen frs-tool-root" data-theme={SETUP_THEME}>
  <div class="frs frs-tool-screen" class:su2={two}>
    {#if two}<two.SetupTop />{/if}
    <div class="frs-tool">
      <header class="frs-tool-head">
        {#if !two}<img src={logoDarkUrl} alt="Frameleaf" />{/if}
        <div>
          <h1>{$headingName($t('frameleaf_setup_tool_title'))}</h1>
          <p>{$t('frameleaf_setup_tool_lead')}</p>
        </div>
        {#if two}
          <div class="su2-progress">
            <progress value={progress.done} max={progress.total} aria-labelledby="frs-tool-progress"></progress>
            <span id="frs-tool-progress"
              >{$t('frameleaf_setup_tool_progress', { values: { done: progress.done, total: progress.total } })}</span
            >
          </div>
        {:else}
          <div
            class="frs-tool-progress"
            aria-label={$t('frameleaf_setup_tool_progress', { values: { done: progress.done, total: progress.total } })}
          >
            <svg viewBox="0 0 36 36" aria-hidden="true">
              <circle cx="18" cy="18" r="15.5" />
              <circle
                cx="18"
                cy="18"
                r="15.5"
                pathLength="1"
                style:stroke-dashoffset={1 - progress.done / progress.total}
              />
            </svg>
            <span>{progress.done}/{progress.total}</span>
          </div>
        {/if}
      </header>

      {#if linkOffered}
        <section class="frs-link-card" class:linked={isDone('frameleaf')} aria-labelledby="frs-tool-frameleaf">
          <div class="frs-link-art" aria-hidden="true"><FrameleafSymbol /></div>
          <div class="frs-link-copy">
            <span class="frs-eyebrow">{$t('frameleaf_setup_recommended')}</span>
            <h2 id="frs-tool-frameleaf">{$t('frameleaf_setup_tool_link_title')}</h2>
            <ul class="frs-ticks">
              <li>{$t('frameleaf_setup_tool_link_anywhere')}</li>
              <li>{$t('frameleaf_setup_tool_link_badge')}</li>
              <li>{$t('frameleaf_setup_tool_link_cloud')}</li>
            </ul>
            <small>{$t('frameleaf_setup_tool_link_note')}</small>
          </div>
          <div class="frs-link-action"><FrameleafAccountSection /></div>
        </section>
      {:else if !isChildAccount()}
        <p class="auth-note frs-link-unavailable">
          <Icon icon={mdiCloudOffOutline} size="18" aria-hidden={true} />
          {$t('frameleaf_personal_server_not_linked')}
        </p>
      {/if}

      {#if error}<p class="auth-error" role="alert">{error}</p>{/if}

      <div class="frs-tool-grid">
        {@render section('profile', profile, $t('save'), () => void saveProfile())}
        {@render section('appearance', appearance, $t('save'), () => void saveAppearance())}
        {@render section('privacy', privacy, $t('save'), () => void savePrivacy())}
        {@render section('mobile', mobile, $t('frameleaf_setup_tool_got_app'), () => done('mobile'))}
      </div>

      <footer class="frs-tool-foot">
        <span class="auth-note">{$t('frameleaf_setup_tool_reopen')}</span>
        <a class="auth-link" href={Route.logout()}>{$t('frameleaf_setup_sign_out')}</a>
        <button type="button" class="button primary" disabled={finishing} onclick={() => void finish()}>
          {$t('done')}
        </button>
      </footer>
    </div>
    {#if two}<two.SetupPhoto chapter="tool" />{/if}
  </div>
</section>

<style>
  .frs-tool-root {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--fl-canvas);
    color-scheme: dark;
  }
</style>
