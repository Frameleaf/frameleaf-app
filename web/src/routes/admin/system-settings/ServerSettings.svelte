<script lang="ts">
  import { getAboutInfo, LoginPageMessageFormat } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiImageOutline, mdiServerOutline } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Logo from '$lib/components/frameleaf/Logo.svelte';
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
  import WelcomeMessage from '$lib/components/frameleaf/WelcomeMessage.svelte';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { timeZoneChoices, timeZoneLabel } from '$lib/frameleaf/time-zones';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';

  const ALLOWED_LOGO_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const;
  const MAX_LOGO_DATA_URL_CHARS = 200_000;

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const serverDraft = $derived(draftStore.draft.server);
  const helpDraft = $derived(draftStore.draft.help!);
  const icloudDraft = $derived(draftStore.draft.icloud!);

  let hostTimeZone = $state<string | undefined>(undefined);
  let filePickerEl = $state<HTMLInputElement | undefined>(undefined);
  let logoValidationError = $state('');

  onMount(() => {
    void getAboutInfo()
      .then((info) => {
        hostTimeZone = info.systemTimeZone;
      })
      .catch(() => {
        // Fallback label without host zone name still works offline.
      });
  });

  function readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result ?? '')));
      reader.addEventListener('error', () => reject(reader.error));
      reader.readAsDataURL(file);
    });
  }

  async function handleLogoSelection(selectedFile: File | undefined) {
    if (!selectedFile) {
      return;
    }

    if (!(ALLOWED_LOGO_MIMES as readonly string[]).includes(selectedFile.type)) {
      logoValidationError = $t('frameleaf_server_identity_logo_wrong_type');
      return;
    }

    let encodedUrl: string;
    try {
      encodedUrl = await readFileAsDataUrl(selectedFile);
    } catch {
      encodedUrl = '';
    }

    if (!encodedUrl || encodedUrl.length > MAX_LOGO_DATA_URL_CHARS) {
      logoValidationError = $t('frameleaf_server_identity_logo_too_large');
      return;
    }

    logoValidationError = '';
    draftStore.draft.server.logo = encodedUrl;
  }

  function clearCustomLogo() {
    logoValidationError = '';
    draftStore.draft.server.logo = '';
  }

  function describeHostZone(ianaZone: string): string {
    const localIso = DateTime.now().setZone(ianaZone).toFormat("yyyy-MM-dd'T'HH:mm");
    return timeZoneLabel(ianaZone, localIso, $locale).label;
  }

  const standardTimeZones = $derived(
    timeZoneChoices({ locale: $locale }).map((entry) => ({
      value: entry.value,
      label: entry.label,
    })),
  );

  const timeZoneOptions = $derived.by(() => {
    const selectedZone = serverDraft.timeZone;
    const defaultOption = {
      value: '',
      label: hostTimeZone
        ? $t('frameleaf_server_identity_zone_computer_named', { values: { zone: describeHostZone(hostTimeZone) } })
        : $t('frameleaf_server_identity_zone_computer'),
    };
    const unknownSavedOption =
      selectedZone && standardTimeZones.every((option) => option.value !== selectedZone)
        ? [{ value: selectedZone, label: selectedZone }]
        : [];
    return [defaultOption, ...unknownSavedOption, ...standardTimeZones];
  });

  const messageFormatOptions = $derived([
    { value: LoginPageMessageFormat.Plain, label: $t('frameleaf_server_identity_format_plain') },
    { value: LoginPageMessageFormat.Html, label: $t('frameleaf_server_identity_format_html') },
  ]);

  const nameHelpText = $derived(
    serverDraft.name.trim()
      ? $t('frameleaf_server_identity_name_help')
      : `${$t('frameleaf_server_identity_name_help')} ${$t('frameleaf_server_identity_name_empty')}`,
  );
</script>

<KitPage>
  <div class="identity-grid">
    <div class="settings-column">
      <Section title={$t('frameleaf_server_identity_name_section')}>
        <Row label={$t('frameleaf_server_identity_name')} help={nameHelpText}>
          <Field
            wide
            label={$t('frameleaf_server_identity_name')}
            value={serverDraft.name}
            placeholder={$t('frameleaf_server_identity_name_placeholder')}
            disabled={isLocked}
            onChange={(value) => {
              draftStore.draft.server.name = value;
            }}
          />
        </Row>

        <Row
          label={$t('frameleaf_server_identity_logo')}
          help={logoValidationError ||
            $t(serverDraft.logo ? 'frameleaf_server_identity_logo_own_help' : 'frameleaf_server_identity_logo_help')}
        >
          <div class="brand-controls">
            <span class="brand-swatch">
              <Logo
                variant="lockup"
                surface="auto"
                custom={serverDraft.logo}
                customName={$t('frameleaf_server_identity_logo')}
                class="h-6"
              />
            </span>
            <input
              bind:this={filePickerEl}
              type="file"
              accept={ALLOWED_LOGO_MIMES.join(',')}
              hidden
              onchange={(event) => {
                void handleLogoSelection(event.currentTarget.files?.[0]);
                event.currentTarget.value = '';
              }}
            />
            <Button disabled={isLocked} onclick={() => filePickerEl?.click()}>
              <Icon icon={mdiImageOutline} size="18" aria-hidden />
              {$t(
                serverDraft.logo ? 'frameleaf_server_identity_logo_another' : 'frameleaf_server_identity_logo_choose',
              )}
            </Button>
            {#if serverDraft.logo}
              <Button disabled={isLocked} onclick={clearCustomLogo}>
                {$t('frameleaf_server_identity_logo_frameleaf')}
              </Button>
            {/if}
          </div>
        </Row>

        <Row label={$t('frameleaf_server_identity_welcome')} help={$t('frameleaf_server_identity_welcome_help')}>
          <div class="welcome-field">
            <TextArea
              label={$t('frameleaf_server_identity_welcome')}
              rows={3}
              value={serverDraft.loginPageMessage}
              placeholder={$t('frameleaf_server_identity_welcome_placeholder')}
              disabled={isLocked}
              onChange={(value) => {
                draftStore.draft.server.loginPageMessage = value;
              }}
            />
          </div>
        </Row>

        <Row label={$t('frameleaf_server_identity_zone')} help={$t('frameleaf_server_identity_zone_help')}>
          <div class="timezone-field">
            <Select
              label={$t('frameleaf_server_identity_zone')}
              value={serverDraft.timeZone ?? ''}
              options={timeZoneOptions}
              disabled={isLocked}
              onChange={(value) => {
                draftStore.draft.server.timeZone = value;
              }}
            />
          </div>
        </Row>

        <Advanced>
          <Row label={$t('frameleaf_server_identity_format')} help={$t('frameleaf_server_identity_format_help')}>
            <SegmentedControl
              label={$t('frameleaf_server_identity_format')}
              value={serverDraft.loginPageMessageFormat ?? LoginPageMessageFormat.Plain}
              options={messageFormatOptions}
              disabled={isLocked}
              onChange={(formatValue) => {
                draftStore.draft.server.loginPageMessageFormat = formatValue as LoginPageMessageFormat;
              }}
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
            value={serverDraft.externalDomain}
            placeholder="https://photos.example.com"
            disabled={isLocked}
            onChange={(value) => {
              draftStore.draft.server.externalDomain = value.trim();
            }}
          />
        </Row>

        <Row
          label={$t('frameleaf_server_identity_lan')}
          help={serverDraft.lanDiscovery
            ? $t('frameleaf_server_identity_lan_on')
            : $t('frameleaf_server_identity_lan_off')}
        >
          <Switch
            label={$t('frameleaf_server_identity_lan')}
            checked={serverDraft.lanDiscovery}
            held={isLocked}
            onChange={(enabled) => {
              draftStore.draft.server.lanDiscovery = enabled;
            }}
          />
        </Row>

        <Row
          label={$t('frameleaf_server_automations_local')}
          help={serverDraft.automationsLocalNetwork
            ? $t('frameleaf_server_automations_local_on')
            : $t('frameleaf_server_automations_local_off')}
        >
          <Switch
            label={$t('frameleaf_server_automations_local')}
            checked={serverDraft.automationsLocalNetwork ?? false}
            held={isLocked}
            onChange={(enabled) => {
              draftStore.draft.server.automationsLocalNetwork = enabled;
            }}
          />
        </Row>
      </Section>

      <Section title={$t('frameleaf_help_panel_open')}>
        <Row label={$t('frameleaf_help_ask_setting')} help={$t('frameleaf_help_ask_setting_description')}>
          <Switch
            label={$t('frameleaf_help_ask_setting')}
            checked={helpDraft.askEnabled}
            held={isLocked}
            onChange={(enabled) => {
              helpDraft.askEnabled = enabled;
            }}
          />
        </Row>
      </Section>

      <Section title={$t('frameleaf_icloud_setting_title')}>
        <Row label={$t('frameleaf_icloud_setting')} help={$t('frameleaf_icloud_setting_description')}>
          <Switch
            label={$t('frameleaf_icloud_setting')}
            checked={icloudDraft.enabled}
            held={isLocked}
            onChange={(enabled) => {
              icloudDraft.enabled = enabled;
            }}
          />
        </Row>
      </Section>
    </div>

    <aside class="live-preview fl-continuous-corners" aria-label={$t('frameleaf_server_identity_preview')}>
      <h2>{$t('frameleaf_server_identity_preview')}</h2>

      <div>
        <p class="preview-caption">{$t('frameleaf_server_identity_preview_phone')}</p>
        <div class="preview-card preview-server-tile">
          <Icon icon={mdiServerOutline} size="22" aria-hidden />
          <div>
            <strong>{serverDraft.name.trim() || $t('frameleaf_server_identity_preview_unnamed')}</strong>
            <small>{$t('frameleaf_server_identity_preview_wifi')}</small>
          </div>
        </div>
      </div>

      <div>
        <p class="preview-caption">{$t('frameleaf_server_identity_preview_signin')}</p>
        <div class="preview-card preview-login-box">
          <strong>{$t('frameleaf_auth_welcome_title')}</strong>
          {#if serverDraft.loginPageMessage.trim()}
            <div class="preview-welcome-copy">
              <WelcomeMessage
                message={serverDraft.loginPageMessage}
                format={serverDraft.loginPageMessageFormat ?? LoginPageMessageFormat.Plain}
              />
            </div>
          {:else}
            <p class="preview-caption">{$t('frameleaf_server_identity_preview_no_message')}</p>
          {/if}
          <span>{$t('frameleaf_auth_email')}</span>
          <span>{$t('frameleaf_auth_password')}</span>
          <span class="preview-cta">{$t('frameleaf_auth_sign_in')}</span>
        </div>
      </div>

      <p class="preview-caption">{$t('frameleaf_server_identity_preview_note')}</p>
    </aside>
  </div>

  <SettingActions keys={['server', 'help', 'icloud']} disabled={isLocked} />
</KitPage>

<style>
  .identity-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(280px, 0.65fr);
    align-items: start;
    gap: var(--fl-space-6);
  }

  .settings-column {
    display: grid;
    gap: var(--fl-space-6);
    min-width: 0;
  }

  .brand-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--fl-space-3);
  }

  .brand-swatch {
    display: inline-flex;
    align-items: center;
    min-height: 40px;
    padding: 0 var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas, transparent);
  }

  .welcome-field,
  .timezone-field {
    width: 380px;
    max-width: 100%;
  }

  .welcome-field :global(.kit-area) {
    margin-bottom: 0;
  }

  .timezone-field :global(.kit-select) {
    width: 100%;
    text-overflow: ellipsis;
  }

  .live-preview {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }

  @supports (corner-shape: squircle) {
    .live-preview {
      border-radius: calc(var(--fl-radius-card) * 1.8);
    }
  }

  .live-preview h2 {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .preview-caption {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .preview-card {
    margin-top: var(--fl-space-2);
    padding: var(--fl-space-4);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }

  .preview-card strong {
    display: block;
    font-size: var(--fl-font-callout);
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .preview-server-tile {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: var(--fl-space-3);
  }

  .preview-server-tile :global(svg) {
    color: var(--fl-accent);
  }

  .preview-server-tile small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .preview-login-box {
    display: grid;
    gap: var(--fl-space-2);
  }

  .preview-login-box p,
  .preview-login-box .preview-welcome-copy {
    margin: 0;
    font-size: var(--fl-font-small);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }

  .preview-login-box > span {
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

  .preview-login-box > span.preview-cta {
    justify-content: center;
    color: var(--fl-accent-text);
    font-weight: 600;
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }

  @container kit (max-width: 860px) {
    .identity-grid {
      grid-template-columns: 1fr;
    }
  }

  @container kit (max-width: 620px) {
    .settings-column {
      gap: var(--fl-space-4);
    }

    .live-preview {
      padding: var(--fl-space-4);
    }
  }
</style>
