<script lang="ts">
  import {
    checkOAuthProvider,
    ConfigCredential,
    OAuthTokenEndpointAuthMethod,
    SignInRequirement,
    unlinkAllOAuthAccountsAdmin,
    type OAuthCheckResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAccountKeyOutline, mdiAlertCircleOutline, mdiChevronRight } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import CredentialRow from '$lib/components/frameleaf/settings/CredentialRow.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Amount from '$lib/components/frameleaf/settings/kit/Amount.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Steps from '$lib/components/frameleaf/settings/kit/Steps.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import RegisteredApps from '$lib/components/frameleaf/settings/security/RegisteredApps.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { helpLinks } from '$lib/frameleaf/help-links.svelte';
  import { appCallback, FRAMELEAF_APP_CALLBACK, oauthAddressProblems } from '$lib/frameleaf/oauth-callbacks';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { cloudManager } from '$lib/managers/cloud-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { appOrigin } from '$lib/utils/base-path';
  import { handleError } from '$lib/utils/handle-error';

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const editableConfig = $derived(draftStore.draft);
  const savedConfig = $derived(draftStore.baseline);
  const isFrameleafLinked = $derived(cloudManager.status?.state === 'linked');

  // FL-2298: addresses the server would refuse are marked as they are typed, and a refused save marks the
  // settings it names, so nothing waits for Review changes or a message that does not say which field.
  const addressProblems = $derived(oauthAddressProblems(editableConfig.oauth));
  const refused = $derived(new Set(draftStore.error?.invalidPaths));
  const addressInvalid = (field: 'issuerUrl' | 'endSessionEndpoint' | 'accountManagementUrl') =>
    addressProblems.includes(field) || refused.has(`oauth.${field}`);

  const serverOrigin = appOrigin();
  const oauthDocsUrl = $derived(helpLinks.docs('administration/oauth'));

  let isProbingProvider = $state(false);
  let probeOutcome = $state<OAuthCheckResponseDto | null>(null);

  onMount(() => cloudManager.listen());

  const enabledSignInLabels = $derived.by(() => {
    const labels: string[] = [];
    if (editableConfig.passwordLogin.enabled) {
      labels.push($t('frameleaf_signin_way_password'));
    }
    if (isFrameleafLinked) {
      labels.push($t('frameleaf_signin_way_frameleaf'));
    }
    if (editableConfig.oauth.enabled) {
      labels.push($t('frameleaf_signin_way_provider'));
    }
    return labels;
  });

  const formattedWaysList = $derived(new Intl.ListFormat($locale, { type: 'disjunction' }).format(enabledSignInLabels));

  const mobileCallbackUri = $derived(
    appCallback(editableConfig.oauth.mobileOverrideEnabled, editableConfig.oauth.mobileRedirectUri),
  );

  const signInRequirementOptions = $derived([
    { value: SignInRequirement.AdministratorsAway, label: $t('frameleaf_signin_require_administrators_away') },
    { value: SignInRequirement.EveryoneAway, label: $t('frameleaf_signin_require_everyone_away') },
    { value: SignInRequirement.Everyone, label: $t('frameleaf_signin_require_everyone') },
  ]);

  const tokenAuthMethodOptions = $derived([
    { value: OAuthTokenEndpointAuthMethod.ClientSecretPost, label: $t('frameleaf_signin_proves_body') },
    { value: OAuthTokenEndpointAuthMethod.ClientSecretBasic, label: $t('frameleaf_signin_proves_header') },
  ]);

  const recoverySteps = $derived([
    { title: $t('frameleaf_signin_recover_step_1'), detail: $t('frameleaf_signin_recover_step_1_detail') },
    { title: $t('frameleaf_signin_recover_step_2'), detail: $t('frameleaf_signin_recover_step_2_detail') },
    { title: $t('frameleaf_signin_recover_step_3'), detail: $t('frameleaf_signin_recover_step_3_detail') },
  ]);

  function extractHostFromUrl(rawUrl: string): string {
    try {
      return new URL(rawUrl).host;
    } catch {
      return rawUrl;
    }
  }

  const providerProbeDescription = $derived.by(() => {
    if (isProbingProvider) {
      return $t('frameleaf_signin_checking');
    }
    if (probeOutcome?.ok && probeOutcome.issuer) {
      return $t('frameleaf_signin_check_ok', {
        values: { provider: extractHostFromUrl(probeOutcome.issuer) },
      });
    }
    if (probeOutcome) {
      return $t('frameleaf_signin_check_failed', {
        values: { error: probeOutcome.error ?? '' },
      });
    }
    return $t('frameleaf_signin_check_help');
  });

  const timeoutInSeconds = $derived(Math.max(1, Math.round(editableConfig.oauth.timeout / 1000)));

  function updateTimeoutSeconds(rawValue: unknown) {
    if (rawValue === null || rawValue === '') {
      return;
    }
    const clampedSeconds = Math.max(1, Math.round(Number(rawValue) || 1));
    editableConfig.oauth.timeout = clampedSeconds * 1000;
  }

  function toggleMobileRedirectOverride(enabled: boolean) {
    if (enabled && !editableConfig.oauth.mobileRedirectUri) {
      editableConfig.oauth.mobileRedirectUri = `${serverOrigin}/api/oauth/mobile-redirect`;
    }
    editableConfig.oauth.mobileOverrideEnabled = enabled;
  }

  async function probeOAuthConfiguration() {
    isProbingProvider = true;
    probeOutcome = null;
    try {
      probeOutcome = await checkOAuthProvider({
        oAuthCheckDto: {
          issuerUrl: editableConfig.oauth.issuerUrl,
          clientId: editableConfig.oauth.clientId,
          allowInsecureRequests: editableConfig.oauth.allowInsecureRequests,
        },
      });
    } catch {
      probeOutcome = {
        ok: false,
        issuer: null,
        error: $t('frameleaf_signin_check_incomplete'),
      };
    } finally {
      isProbingProvider = false;
    }
  }

  async function confirmUnlinkAllOAuth() {
    const accepted = await confirmFrameleaf({
      title: $t('admin.unlink_all_oauth_accounts'),
      prompt: $t('admin.unlink_all_oauth_accounts_prompt'),
      confirmText: $t('confirm'),
      danger: true,
    });

    if (!accepted) {
      return;
    }

    try {
      await unlinkAllOAuthAccountsAdmin();
      toastManager.primary();
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    }
  }
</script>

{#snippet unlinkAllButton()}
  <Button variant="danger" disabled={isLocked} onclick={confirmUnlinkAllOAuth}>
    {$t('frameleaf_signin_disconnect')}
  </Button>
{/snippet}

<form autocomplete="off" onsubmit={(event) => event.preventDefault()}>
  <KitPage>
    {#if enabledSignInLabels.length > 0}
      <Hero
        tone="good"
        icon={mdiAccountKeyOutline}
        title={$t('frameleaf_signin_hero_ways', { values: { count: enabledSignInLabels.length } })}
        body={$t('frameleaf_signin_hero_ways_body', { values: { ways: formattedWaysList } })}
        label={$t('frameleaf_cc_section_signin')}
      />
    {:else}
      <Hero
        tone="warn"
        icon={mdiAlertCircleOutline}
        title={$t('frameleaf_signin_hero_none')}
        body={$t('frameleaf_signin_answer_none')}
        label={$t('frameleaf_cc_section_signin')}
      />
    {/if}

    <Section title={$t('frameleaf_signin_ways')}>
      <Row label={$t('frameleaf_signin_password')} help={$t('frameleaf_signin_password_help')}>
        <Switch
          label={$t('frameleaf_signin_password_switch')}
          checked={editableConfig.passwordLogin.enabled}
          held={isLocked}
          onChange={(enabled) => {
            editableConfig.passwordLogin.enabled = enabled;
          }}
        />
      </Row>

      <Row
        label={$t('frameleaf_personal_title')}
        help={isFrameleafLinked ? $t('frameleaf_signin_frameleaf_on_help') : $t('frameleaf_signin_frameleaf_off_help')}
      >
        <span class="readout">{isFrameleafLinked ? $t('frameleaf_kit_on') : $t('frameleaf_kit_off')}</span>
        <Button
          label={$t('frameleaf_signin_open_frameleaf')}
          onclick={() => goto(commandCenterUrl('security', 'frameleaf-signin'))}
        >
          {$t('frameleaf_signin_open_own_provider')}
          <Icon icon={mdiChevronRight} size="1em" aria-hidden />
        </Button>
      </Row>

      <Row label={$t('frameleaf_signin_provider')} help={$t('frameleaf_signin_provider_help')}>
        <Switch
          label={$t('frameleaf_signin_provider')}
          checked={editableConfig.oauth.enabled}
          held={isLocked}
          onChange={(enabled) => {
            editableConfig.oauth.enabled = enabled;
          }}
        />
      </Row>

      {#if !editableConfig.passwordLogin.enabled}
        <Notice tone="warn" title={$t('frameleaf_signin_password_off_title')}>
          {$t('frameleaf_signin_password_off_body')}
        </Notice>
      {/if}
    </Section>

    <Section title={$t('frameleaf_signin_require_title')} description={$t('frameleaf_signin_require_description')}>
      <Row label={$t('frameleaf_signin_require_who')} help={$t('frameleaf_signin_require_who_help')}>
        <Select
          label={$t('frameleaf_signin_require_who')}
          value={editableConfig.signInPolicy?.require ?? SignInRequirement.AdministratorsAway}
          disabled={isLocked}
          options={signInRequirementOptions}
          onChange={(requirement) => {
            editableConfig.signInPolicy = {
              ...editableConfig.signInPolicy,
              require: requirement as SignInRequirement,
            };
          }}
        />
      </Row>

      <Row label={$t('frameleaf_signin_require_older_apps')} help={$t('frameleaf_signin_require_older_apps_help')}>
        <Switch
          label={$t('frameleaf_signin_require_older_apps')}
          checked={editableConfig.signInPolicy?.applyToOlderApps ?? false}
          held={isLocked}
          onChange={(applyToOlderApps) => {
            editableConfig.signInPolicy = {
              ...editableConfig.signInPolicy,
              applyToOlderApps,
            };
          }}
        />
      </Row>
    </Section>

    {#if editableConfig.oauth.enabled}
      <Section title={$t('frameleaf_signin_connect')} description={$t('frameleaf_signin_connect_description')}>
        <Row label={$t('frameleaf_signin_issuer_url')} help={$t('frameleaf_signin_issuer_url_description')}>
          <Field
            wide
            type="url"
            label={$t('frameleaf_signin_issuer_url')}
            value={editableConfig.oauth.issuerUrl}
            disabled={isLocked}
            invalid={!editableConfig.oauth.issuerUrl || addressInvalid('issuerUrl')}
            describedBy={addressInvalid('issuerUrl') ? 'oauth-issuer-problem' : undefined}
            onChange={(value) => {
              editableConfig.oauth.issuerUrl = value;
            }}
          />
          {#if addressInvalid('issuerUrl')}
            <p class="field-problem" id="oauth-issuer-problem">{$t('frameleaf_signin_address_invalid')}</p>
          {/if}
        </Row>

        <Row label={$t('frameleaf_signin_client_id_label')} help={$t('frameleaf_signin_client_id_help')}>
          <Field
            wide
            label={$t('frameleaf_signin_client_id_label')}
            value={editableConfig.oauth.clientId}
            disabled={isLocked}
            invalid={!editableConfig.oauth.clientId}
            onChange={(value) => {
              editableConfig.oauth.clientId = value;
            }}
          />
        </Row>

        <div class="secret-band">
          <CredentialRow
            name={ConfigCredential.OauthClientSecret}
            disabled={isLocked}
            reason={isLocked ? $t('frameleaf_credentials_config_file') : undefined}
          />
        </div>

        <Row label={$t('frameleaf_signin_check_label')} help={providerProbeDescription}>
          <Button
            disabled={isProbingProvider || !editableConfig.oauth.issuerUrl || !editableConfig.oauth.clientId}
            onclick={probeOAuthConfiguration}
          >
            {$t('frameleaf_signin_check')}
          </Button>
        </Row>

        <Advanced summary={$t('frameleaf_signin_addresses')}>
          <p class="helper-note">{$t('frameleaf_signin_addresses_help')}</p>

          <Row label={$t('frameleaf_signin_address_web')}>
            <span class="readout selectable-uri">{serverOrigin}/auth/login</span>
          </Row>

          <Row label={$t('frameleaf_signin_address_account')}>
            <span class="readout selectable-uri">{serverOrigin}/user-settings</span>
          </Row>

          <Row label={$t('frameleaf_signin_address_app')} help={$t('frameleaf_oauth_app_callbacks_description')}>
            {#if mobileCallbackUri}
              <span class="readout selectable-uri">{mobileCallbackUri}</span>
            {:else}
              <span class="callback-error" role="alert">
                {$t('frameleaf_oauth_app_callbacks_frameleaf_refused')}
              </span>
            {/if}
          </Row>
        </Advanced>
      </Section>

      <Section title={$t('frameleaf_signin_accounts')}>
        <Row label={$t('admin.oauth_auto_register')} help={$t('frameleaf_signin_auto_register_help')}>
          <Switch
            label={$t('admin.oauth_auto_register')}
            checked={editableConfig.oauth.autoRegister}
            held={isLocked}
            onChange={(enabled) => {
              editableConfig.oauth.autoRegister = enabled;
            }}
          />
        </Row>

        <Row label={$t('frameleaf_signin_new_space_label')} help={$t('frameleaf_signin_space_help')}>
          <Button onclick={() => goto(commandCenterUrl('users'))}>
            {$t('frameleaf_signin_open_users')}
          </Button>
        </Row>

        <Row label={$t('frameleaf_signin_button_words')} help={$t('frameleaf_signin_button_words_help')}>
          <Field
            wide
            label={$t('frameleaf_signin_button_words')}
            value={editableConfig.oauth.buttonText}
            disabled={isLocked}
            onChange={(value) => {
              editableConfig.oauth.buttonText = value;
            }}
          />
        </Row>

        <Advanced>
          <p class="helper-note">
            {$t('frameleaf_signin_oidc_hint')}
            {#if oauthDocsUrl}
              <TextLink href={oauthDocsUrl} external>{$t('frameleaf_signin_oidc_docs')}</TextLink>
            {/if}
          </p>

          {#if savedConfig.oauth.clientSecretConfigured}
            <Row label={$t('frameleaf_signin_proves')} help={$t('frameleaf_signin_proves_help')}>
              <Select
                label={$t('frameleaf_signin_proves')}
                value={editableConfig.oauth.tokenEndpointAuthMethod}
                disabled={isLocked}
                options={tokenAuthMethodOptions}
                onChange={(method) => {
                  editableConfig.oauth.tokenEndpointAuthMethod = method as OAuthTokenEndpointAuthMethod;
                }}
              />
            </Row>
          {/if}

          <Row label={$t('frameleaf_signin_scope')} help={$t('frameleaf_signin_scope_help')}>
            <Field
              label={$t('frameleaf_signin_scope')}
              value={editableConfig.oauth.scope}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.scope = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_signing')} help={$t('frameleaf_signin_signing_help')}>
            <Field
              label={$t('frameleaf_signin_signing')}
              value={editableConfig.oauth.signingAlgorithm}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.signingAlgorithm = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_profile_signing')} help={$t('frameleaf_signin_profile_signing_help')}>
            <Field
              label={$t('frameleaf_signin_profile_signing')}
              value={editableConfig.oauth.profileSigningAlgorithm}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.profileSigningAlgorithm = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_prompt')} help={$t('admin.oauth_prompt_description')}>
            <Field
              label={$t('frameleaf_signin_prompt')}
              value={editableConfig.oauth.prompt}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.prompt = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_end_session')} help={$t('admin.oauth_end_session_url_description')}>
            <Field
              wide
              type="url"
              label={$t('frameleaf_signin_end_session')}
              placeholder="https://"
              value={editableConfig.oauth.endSessionEndpoint}
              disabled={isLocked}
              invalid={addressInvalid('endSessionEndpoint')}
              describedBy={addressInvalid('endSessionEndpoint') ? 'oauth-end-session-problem' : undefined}
              onChange={(value) => {
                editableConfig.oauth.endSessionEndpoint = value;
              }}
            />
            {#if addressInvalid('endSessionEndpoint')}
              <p class="field-problem" id="oauth-end-session-problem">{$t('frameleaf_signin_address_invalid')}</p>
            {/if}
          </Row>

          <Row label={$t('frameleaf_signin_wait')} help={$t('frameleaf_signin_timeout_description')}>
            <Amount
              label={$t('frameleaf_signin_wait')}
              unit={$t('frameleaf_signin_seconds')}
              min={1}
              max={300}
              value={timeoutInSeconds}
              disabled={isLocked}
              onChange={updateTimeoutSeconds}
            />
          </Row>

          <Row label={$t('frameleaf_signin_insecure')} help={$t('frameleaf_signin_insecure_help')}>
            <Switch
              label={$t('frameleaf_signin_insecure')}
              checked={editableConfig.oauth.allowInsecureRequests}
              held={isLocked}
              onChange={(enabled) => {
                editableConfig.oauth.allowInsecureRequests = enabled;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_straight')} help={$t('frameleaf_signin_straight_help')}>
            <Switch
              label={$t('frameleaf_signin_straight')}
              checked={editableConfig.oauth.autoLaunch}
              held={isLocked}
              onChange={(enabled) => {
                editableConfig.oauth.autoLaunch = enabled;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_folder_claim')} help={$t('admin.oauth_storage_label_claim_description')}>
            <Field
              label={$t('frameleaf_signin_folder_claim')}
              value={editableConfig.oauth.storageLabelClaim}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.storageLabelClaim = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_role_claim')} help={$t('admin.oauth_role_claim_description')}>
            <Field
              label={$t('frameleaf_signin_role_claim')}
              value={editableConfig.oauth.roleClaim}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.roleClaim = value;
              }}
            />
          </Row>

          <Row label={$t('frameleaf_signin_quota_claim')} help={$t('admin.oauth_storage_quota_claim_description')}>
            <Field
              label={$t('frameleaf_signin_quota_claim')}
              value={editableConfig.oauth.storageQuotaClaim}
              disabled={isLocked}
              onChange={(value) => {
                editableConfig.oauth.storageQuotaClaim = value;
              }}
            />
          </Row>

          <Row
            label={$t('admin.oauth_account_management_url')}
            help={$t('admin.oauth_account_management_url_description')}
          >
            <Field
              wide
              type="url"
              label={$t('admin.oauth_account_management_url')}
              placeholder="https://"
              value={editableConfig.oauth.accountManagementUrl ?? ''}
              disabled={isLocked}
              invalid={addressInvalid('accountManagementUrl')}
              describedBy={addressInvalid('accountManagementUrl') ? 'oauth-account-problem' : undefined}
              onChange={(value) => {
                editableConfig.oauth.accountManagementUrl = value;
              }}
            />
            {#if addressInvalid('accountManagementUrl')}
              <p class="field-problem" id="oauth-account-problem">{$t('frameleaf_signin_address_invalid')}</p>
            {/if}
          </Row>

          <Row
            label={$t('frameleaf_signin_older_app')}
            help={$t('admin.oauth_mobile_redirect_uri_override_description', {
              values: { callback: FRAMELEAF_APP_CALLBACK },
            })}
          >
            <Switch
              label={$t('frameleaf_signin_older_app')}
              checked={editableConfig.oauth.mobileOverrideEnabled}
              held={isLocked}
              onChange={toggleMobileRedirectOverride}
            />
          </Row>

          {#if editableConfig.oauth.mobileOverrideEnabled}
            <Row label={$t('admin.oauth_mobile_redirect_uri')}>
              <Field
                wide
                type="url"
                label={$t('admin.oauth_mobile_redirect_uri')}
                value={editableConfig.oauth.mobileRedirectUri}
                disabled={isLocked}
                invalid={!editableConfig.oauth.mobileRedirectUri}
                onChange={(value) => {
                  editableConfig.oauth.mobileRedirectUri = value;
                }}
              />
            </Row>
          {/if}

          <Row label={$t('frameleaf_signin_changing')} help={$t('frameleaf_signin_disconnect_description')}>
            {@render unlinkAllButton()}
          </Row>
        </Advanced>
      </Section>
    {/if}

    <Section title={$t('frameleaf_apps_admin_title')} description={$t('frameleaf_apps_admin_description')}>
      <Row
        label={$t('frameleaf_apps_admin_allow_registration')}
        help={$t('frameleaf_apps_admin_allow_registration_description')}
      >
        <Switch
          label={$t('frameleaf_apps_admin_allow_registration')}
          checked={editableConfig.connectedApps?.allowRegistration ?? false}
          held={isLocked}
          onChange={(allowRegistration) => {
            editableConfig.connectedApps = { ...editableConfig.connectedApps, allowRegistration };
          }}
        />
      </Row>

      <Row label={$t('frameleaf_apps_admin_allow_mcp')} help={$t('frameleaf_apps_admin_allow_mcp_description')}>
        <Switch
          label={$t('frameleaf_apps_admin_allow_mcp')}
          checked={editableConfig.connectedApps?.allowMcp ?? true}
          held={isLocked}
          onChange={(allowMcp) => {
            editableConfig.connectedApps = { allowRegistration: false, ...editableConfig.connectedApps, allowMcp };
          }}
        />
      </Row>

      <RegisteredApps />
    </Section>

    <Section title={$t('frameleaf_signin_recover')} description={$t('frameleaf_signin_recover_description')}>
      <Steps stacked label={$t('frameleaf_signin_recover')} steps={recoverySteps} />

      <p class="helper-note">
        {$t('frameleaf_signin_recover_one')}
        <TextLink href={commandCenterUrl('users')}>{$t('frameleaf_signin_recover_one_link')}</TextLink>.
      </p>

      <Advanced summary={$t('frameleaf_signin_commands')}>
        <Row label={$t('frameleaf_signin_recover_step_1')}>
          <span class="readout selectable-uri">frameleaf-admin enable-password-login</span>
        </Row>
        <Row label={$t('frameleaf_signin_recover_step_2')}>
          <span class="readout selectable-uri">frameleaf-admin reset-admin-password</span>
        </Row>
      </Advanced>
    </Section>

    <SettingActions keys={['passwordLogin', 'signInPolicy', 'oauth', 'connectedApps']} disabled={isLocked} />
  </KitPage>
</form>

<style>
  .readout {
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
  }

  .selectable-uri {
    max-width: 380px;
    overflow-wrap: anywhere;
    user-select: all;
  }

  .helper-note {
    margin: 0;
    padding: var(--fl-space-3) 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }

  .secret-band {
    padding: var(--fl-space-2) 0;
    border-top: 1px solid var(--fl-border);
  }

  /* Under its field: the control row wraps, so the line takes a row of its own. */
  .field-problem {
    flex-basis: 100%;
    margin: 0;
    text-align: end;
    color: var(--fl-danger);
    font-size: var(--fl-font-small);
  }

  .callback-error {
    max-width: 380px;
    color: var(--fl-danger);
    font-size: var(--fl-font-small);
  }
</style>
