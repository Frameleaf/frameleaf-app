<script lang="ts">
  /**
   * Server & updates › Server name & welcome (FL-368, after the approved prototype
   * `settings-v2/server/server-updates.jsx` `Identity`): the name, the welcome message and the time
   * zone in one group, local network discovery in plain words, and beside them "What people will
   * see" (ADMIN-P7), a sample of the phone app's server list and the sign-in page that follows what
   * is typed. "People can find each other when sharing" has moved to People & sharing.
   *
   * FL-426: the time zone is chosen here (`server.timeZone`). It starts as "Same as this computer",
   * the zone of the computer Frameleaf runs on, which is how every server kept time before. Under
   * Advanced, "Welcome message is" switches the message between plain text (the default, shown
   * exactly as typed) and web formatting, which is cleaned before it is shown. The sample and the
   * sign-in page draw the message with the same `WelcomeMessage`.
   *
   * OPS-14: the Public server URL (`server.externalDomain`) is under "Finding this server" too, so
   * any server can set the address its emails and shared links use; Frameleaf Cloud › Remote access
   * keeps its own copy beside the Frameleaf address and your own domain.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { goto } from '$app/navigation';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextArea from '$lib/components/frameleaf/settings/kit/TextArea.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
  import WelcomeMessage from '$lib/components/frameleaf/WelcomeMessage.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { timeZoneChoices, timeZoneLabel } from '$lib/frameleaf/time-zones';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getAboutInfo, LoginPageMessageFormat } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiImageOutline, mdiServerOutline } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const disabled = $derived(featureFlagsManager.value.configFile);
  const settingsDraft = requireSystemConfigDraft();
  const server = $derived(settingsDraft.draft.server);
  // the server always returns the help group (FL-488); the SDK marks it optional because it has a default
  const help = $derived(settingsDraft.draft.help!);
  const icloud = $derived(settingsDraft.draft.icloud!);

  /** The zone of the computer Frameleaf runs on, which "Same as this computer" means. */
  let computerZone = $state<string>();

  // FL-1886: the server's own logo, kept in the settings as an image data URL (`server.logo`). The limits are the
  // server's (`SERVER_LOGO_MAX_LENGTH`, `isServerLogo`), checked here so the reason is said beside the button.
  const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];
  const LOGO_MAX_LENGTH = 200_000;
  let logoInput = $state<HTMLInputElement>();
  let logoError = $state('');
  const chooseLogo = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    if (!LOGO_TYPES.includes(file.type)) {
      logoError = $t('frameleaf_server_identity_logo_wrong_type');
      return;
    }
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result)));
      reader.addEventListener('error', () => reject(reader.error));
      reader.readAsDataURL(file);
    }).catch(() => '');
    if (!url || url.length > LOGO_MAX_LENGTH) {
      logoError = $t('frameleaf_server_identity_logo_too_large');
      return;
    }
    logoError = '';
    settingsDraft.draft.server.logo = url;
  };
  onMount(() => {
    void getAboutInfo()
      .then((about) => (computerZone = about.systemTimeZone))
      .catch(() => {
        // Without it the choice still reads "Same as this computer".
      });
  });
  const labelOf = (zone: string) =>
    timeZoneLabel(zone, DateTime.now().setZone(zone).toFormat("yyyy-MM-dd'T'HH:mm"), $locale).label;
  /** Every zone, west to east (worked out once per language: there are several hundred). */
  const choices = $derived(
    timeZoneChoices({ locale: $locale }).map((choice) => ({ value: choice.value, label: choice.label })),
  );
  const zoneOptions = $derived.by(() => {
    const chosen = server.timeZone;
    // a saved zone the list leaves out (an offset such as Etc/GMT+5) still shows as chosen
    const saved =
      chosen && choices.every((choice) => choice.value !== chosen) ? [{ value: chosen, label: chosen }] : [];
    return [
      {
        value: '',
        label: computerZone
          ? $t('frameleaf_server_identity_zone_computer_named', { values: { zone: labelOf(computerZone) } })
          : $t('frameleaf_server_identity_zone_computer'),
      },
      ...saved,
      ...choices,
    ];
  });

  const formats = $derived([
    { value: LoginPageMessageFormat.Plain, label: $t('frameleaf_server_identity_format_plain') },
    { value: LoginPageMessageFormat.Html, label: $t('frameleaf_server_identity_format_html') },
  ]);
</script>

<KitPage>
  <div class="columns">
    <div class="stack">
      <Section title={$t('frameleaf_server_identity_name_section')}>
        <Row
          label={$t('frameleaf_server_identity_name')}
          help={server.name.trim()
            ? $t('frameleaf_server_identity_name_help')
            : `${$t('frameleaf_server_identity_name_help')} ${$t('frameleaf_server_identity_name_empty')}`}
        >
          <Field
            wide
            label={$t('frameleaf_server_identity_name')}
            value={server.name}
            placeholder={$t('frameleaf_server_identity_name_placeholder')}
            {disabled}
            onChange={(value) => (settingsDraft.draft.server.name = value)}
          />
        </Row>
        <!-- FL-1886: the server's own logo in place of Frameleaf's, for everyone who uses this server. -->
        <Row
          label={$t('frameleaf_server_identity_logo')}
          help={logoError ||
            $t(server.logo ? 'frameleaf_server_identity_logo_own_help' : 'frameleaf_server_identity_logo_help')}
        >
          <div class="logo">
            <span class="logo-preview">
              <Logo
                variant="lockup"
                surface="auto"
                custom={server.logo}
                customName={$t('frameleaf_server_identity_logo')}
                class="h-6"
              />
            </span>
            <input
              bind:this={logoInput}
              type="file"
              accept={LOGO_TYPES.join(',')}
              hidden
              onchange={(event) => {
                void chooseLogo(event.currentTarget.files?.[0]);
                event.currentTarget.value = '';
              }}
            />
            <Button {disabled} onclick={() => logoInput?.click()}>
              <Icon icon={mdiImageOutline} size="18" aria-hidden />
              {$t(server.logo ? 'frameleaf_server_identity_logo_another' : 'frameleaf_server_identity_logo_choose')}
            </Button>
            {#if server.logo}
              <Button
                {disabled}
                onclick={() => {
                  logoError = '';
                  settingsDraft.draft.server.logo = '';
                }}
              >
                {$t('frameleaf_server_identity_logo_frameleaf')}
              </Button>
            {/if}
          </div>
        </Row>
        <Row label={$t('frameleaf_server_identity_welcome')} help={$t('frameleaf_server_identity_welcome_help')}>
          <div class="area">
            <TextArea
              label={$t('frameleaf_server_identity_welcome')}
              rows={3}
              value={server.loginPageMessage}
              placeholder={$t('frameleaf_server_identity_welcome_placeholder')}
              {disabled}
              onChange={(value) => (settingsDraft.draft.server.loginPageMessage = value)}
            />
          </div>
        </Row>
        <Row label={$t('frameleaf_server_identity_zone')} help={$t('frameleaf_server_identity_zone_help')}>
          <div class="zone">
            <Select
              label={$t('frameleaf_server_identity_zone')}
              value={server.timeZone ?? ''}
              options={zoneOptions}
              {disabled}
              onChange={(value) => (settingsDraft.draft.server.timeZone = value)}
            />
          </div>
        </Row>
        <Advanced>
          <Row label={$t('frameleaf_server_identity_format')} help={$t('frameleaf_server_identity_format_help')}>
            <SegmentedControl
              label={$t('frameleaf_server_identity_format')}
              value={server.loginPageMessageFormat ?? 'plain'}
              options={formats}
              {disabled}
              onChange={(value) =>
                (settingsDraft.draft.server.loginPageMessageFormat = value as LoginPageMessageFormat)}
            />
          </Row>
        </Advanced>
      </Section>

      <Section title={$t('frameleaf_server_identity_finding')}>
        <Row label={$t('frameleaf_remote_public_url_title')} help={$t('frameleaf_remote_public_url_description')}>
          <Field
            wide
            type="url"
            label={$t('frameleaf_remote_public_url_title')}
            value={server.externalDomain}
            placeholder="https://photos.example.com"
            {disabled}
            onChange={(value) => (settingsDraft.draft.server.externalDomain = value.trim())}
          />
        </Row>
        <Row
          label={$t('frameleaf_server_identity_lan')}
          help={server.lanDiscovery ? $t('frameleaf_server_identity_lan_on') : $t('frameleaf_server_identity_lan_off')}
        >
          <Switch
            label={$t('frameleaf_server_identity_lan')}
            checked={server.lanDiscovery}
            held={disabled}
            onChange={(value) => (settingsDraft.draft.server.lanDiscovery = value)}
          />
        </Row>
        <!-- FL-819: off by default; automations then only send Frameleaf events to public https addresses -->
        <Row
          label={$t('frameleaf_server_automations_local')}
          help={server.automationsLocalNetwork
            ? $t('frameleaf_server_automations_local_on')
            : $t('frameleaf_server_automations_local_off')}
        >
          <Switch
            label={$t('frameleaf_server_automations_local')}
            checked={server.automationsLocalNetwork ?? false}
            held={disabled}
            onChange={(value) => (settingsDraft.draft.server.automationsLocalNetwork = value)}
          />
        </Row>
        <Row label={$t('frameleaf_sharing_find_label')} help={$t('frameleaf_server_identity_find_moved')}>
          <Button onclick={() => goto(commandCenterUrl('sharing'))}>{$t('frameleaf_server_identity_find_open')}</Button>
        </Row>
      </Section>

      <!-- FL-489: Ask Frameleaf in the help panel; the help articles are always there. -->
      <Section title={$t('frameleaf_help_panel_open')}>
        <Row label={$t('frameleaf_help_ask_setting')} help={$t('frameleaf_help_ask_setting_description')}>
          <Switch
            label={$t('frameleaf_help_ask_setting')}
            checked={help.askEnabled}
            held={disabled}
            onChange={(value) => (help.askEnabled = value)}
          />
        </Row>
      </Section>

      <Section title={$t('frameleaf_icloud_setting_title')}>
        <Row label={$t('frameleaf_icloud_setting')} help={$t('frameleaf_icloud_setting_description')}>
          <Switch
            label={$t('frameleaf_icloud_setting')}
            checked={icloud.enabled}
            held={disabled}
            onChange={(value) => (icloud.enabled = value)}
          />
        </Row>
      </Section>
    </div>

    <aside class="preview fl-continuous-corners" aria-label={$t('frameleaf_server_identity_preview')}>
      <h2>{$t('frameleaf_server_identity_preview')}</h2>
      <div>
        <p class="hint">{$t('frameleaf_server_identity_preview_phone')}</p>
        <div class="sample sample-row">
          <Icon icon={mdiServerOutline} size="22" aria-hidden />
          <div>
            <strong>{server.name.trim() || $t('frameleaf_server_identity_preview_unnamed')}</strong>
            <small>{$t('frameleaf_server_identity_preview_wifi')}</small>
          </div>
        </div>
      </div>
      <div>
        <p class="hint">{$t('frameleaf_server_identity_preview_signin')}</p>
        <div class="sample sample-signin">
          <strong>{$t('frameleaf_auth_welcome_title')}</strong>
          {#if server.loginPageMessage.trim()}
            <div class="message">
              <WelcomeMessage message={server.loginPageMessage} format={server.loginPageMessageFormat ?? 'plain'} />
            </div>
          {:else}
            <p class="hint">{$t('frameleaf_server_identity_preview_no_message')}</p>
          {/if}
          <span>{$t('frameleaf_auth_email')}</span>
          <span>{$t('frameleaf_auth_password')}</span>
          <span class="is-button">{$t('frameleaf_auth_sign_in')}</span>
        </div>
      </div>
      <p class="hint">{$t('frameleaf_server_identity_preview_note')}</p>
    </aside>
  </div>

  <SettingActions keys={['server', 'help', 'icloud']} {disabled} />
</KitPage>

<style>
  /* The settings beside a sample of what they change (backup-v2.css `.bk2-columns`, `.bk2-preview`). */
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(280px, 0.65fr);
    align-items: start;
    gap: var(--fl-space-6);
  }
  .stack {
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
  }
  .logo {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--fl-space-3);
  }
  /* The logo as the top bar shows it. */
  .logo-preview {
    display: inline-flex;
    align-items: center;
    min-height: 40px;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas, transparent);
  }
  .area {
    width: 380px;
    max-width: 100%;
  }
  .area :global(.kit-area) {
    margin-bottom: 0;
  }
  /* As wide as the other fields: several hundred places would otherwise widen it to the longest name. */
  .zone {
    width: 380px;
    max-width: 100%;
  }
  .zone :global(.kit-select) {
    width: 100%;
    text-overflow: ellipsis;
  }
  .preview {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  @supports (corner-shape: squircle) {
    .preview {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }
  .preview h2 {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  /* Small samples of what other people will see (settings-v2/server.css `.srv-sample-*`). */
  .sample {
    margin-top: var(--fl-space-2);
    padding: var(--fl-space-4);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .sample strong {
    display: block;
    font-size: var(--fl-font-callout);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .sample-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-3);
  }
  .sample-row :global(svg) {
    color: var(--fl-accent);
  }
  .sample-row small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .sample-signin {
    display: grid;
    gap: var(--fl-space-2);
  }
  .sample-signin p,
  .sample-signin .message {
    margin: 0;
    font-size: var(--fl-font-small);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .sample-signin > span {
    display: flex;
    align-items: center;
    min-height: 36px;
    padding: 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .sample-signin > span.is-button {
    justify-content: center;
    color: var(--fl-accent-text);
    font-weight: 600;
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  @container kit (max-width: 860px) {
    .columns {
      grid-template-columns: 1fr;
    }
  }
  @container kit (max-width: 620px) {
    .stack {
      gap: var(--fl-space-4);
    }
    .preview {
      padding: var(--fl-space-4);
    }
  }
</style>
