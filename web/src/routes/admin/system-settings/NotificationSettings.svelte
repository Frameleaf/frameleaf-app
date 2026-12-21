<script lang="ts">
  import {
    ConfigCredential,
    MailConnectionStatus,
    MailTransportType,
    sendTestEmailAdmin,
    type MailDisconnectResponseDto,
  } from '@frameleaf/sdk';
  import { mdiEmailAlertOutline, mdiEmailCheckOutline, mdiEmailOffOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import CredentialRow from '$lib/components/frameleaf/settings/CredentialRow.svelte';
  import Advanced from '$lib/components/frameleaf/settings/kit/Advanced.svelte';
  import Amount from '$lib/components/frameleaf/settings/kit/Amount.svelte';
  import Field from '$lib/components/frameleaf/settings/kit/Field.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import Tiles from '$lib/components/frameleaf/settings/kit/Tiles.svelte';
  import EmailWordingDialog from '$lib/components/frameleaf/settings/notifications/EmailWordingDialog.svelte';
  import {
    FIRST_LINE,
    senderOf,
    senderParts,
    shownSender,
    toTemplate,
    toWords,
    WORDINGS,
    type Wording,
  } from '$lib/components/frameleaf/settings/notifications/email-wording';
  import {
    MAIL_PROVIDERS,
    MICROSOFT_TILE,
    providerOf,
    signInProviderFor,
  } from '$lib/components/frameleaf/settings/notifications/mail-providers';
  import { MailSignInStore } from '$lib/components/frameleaf/settings/notifications/mail-sign-in.svelte';
  import MailSignInPanel from '$lib/components/frameleaf/settings/notifications/MailSignInPanel.svelte';
  import SettingActions from '$lib/components/frameleaf/settings/SettingActions.svelte';
  import { isCredentialConfigured } from '$lib/frameleaf/credentials';
  import { formatTime } from '$lib/frameleaf/date-format';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { systemConfigManager } from '$lib/managers/system-config-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getServerErrorMessage } from '$lib/utils/handle-error';

  const SAVED_TRANSPORT_KEYS = ['host', 'port', 'username', 'secure', 'ignoreCert'] as const;

  type TestSendState = { ok: true; at: Date; saved: boolean } | { ok: false; reason: string; account: boolean } | null;

  const draftStore = requireSystemConfigDraft();
  const isLocked = $derived(featureFlagsManager.value.configFile);
  const smtpDraft = $derived(draftStore.draft.notifications.smtp);
  const savedSmtp = $derived(draftStore.baseline.notifications.smtp);
  const emailTemplates = $derived(draftStore.draft.templates.email);

  let statusAnnouncement = $state('');
  let manualRevokeNotice = $state<{ who: string; href: string } | null>(null);
  let chosenProviderId = $state<string | undefined>(undefined);
  let explicitPasswordMode = $state<boolean | undefined>(undefined);
  let activeWordingDialog = $state<Wording | undefined>(undefined);
  let isSendingTest = $state(false);
  let testResult = $state<TestSendState>(null);

  const signInStore = new MailSignInStore(async (connectedAccount) => {
    await draftStore.refresh();
    manualRevokeNotice = null;
    statusAnnouncement = $t('frameleaf_notify_signin_said_connected', {
      values: {
        who: signInProviderFor(connectedAccount.provider)?.who ?? '',
        email: connectedAccount.email,
      },
    });
  });

  onMount(() => {
    void signInStore.load();
    return () => signInStore.stop();
  });

  const translateKey = (key: Translations) => $t(key);

  const inferredProvider = $derived(providerOf(smtpDraft.transport));
  const currentProviderId = $derived(chosenProviderId ?? inferredProvider);
  const signInDescriptor = $derived(signInProviderFor(currentProviderId));

  function isSignInUnavailable(id: 'gmail' | 'microsoft'): boolean {
    const providerInfo = signInProviderFor(id);
    const serverState = signInStore.state;
    if (!providerInfo || !serverState || serverState.unavailableReason) {
      return false;
    }
    return !serverState.providers.includes(providerInfo.provider) && serverState.connection?.provider !== id;
  }

  const gmailUsesSavedSmtp = $derived(
    (savedSmtp.transport.type ?? MailTransportType.Smtp) === MailTransportType.Smtp &&
      providerOf(savedSmtp.transport) === 'gmail',
  );

  const usingAppPassword = $derived(
    currentProviderId === 'gmail' && (explicitPasswordMode ?? (gmailUsesSavedSmtp || isSignInUnavailable('gmail'))),
  );

  const oauthProvider = $derived(signInDescriptor && !usingAppPassword ? signInDescriptor : undefined);
  const smtpPreset = $derived(
    oauthProvider ? undefined : MAIL_PROVIDERS.find((entry) => entry.id === currentProviderId),
  );
  const activeOAuthConnection = $derived(
    oauthProvider && signInStore.connection?.provider === oauthProvider.provider ? signInStore.connection : null,
  );
  const isOAuthConnected = $derived(activeOAuthConnection?.status === MailConnectionStatus.Connected);
  const hasReadyTransport = $derived(Boolean(currentProviderId) && (!oauthProvider || isOAuthConnected));

  const effectiveSenderAddress = $derived(
    oauthProvider
      ? (activeOAuthConnection?.email ?? '')
      : senderParts(smtpDraft.from).address || smtpDraft.transport.username,
  );

  const inboxDisplay = $derived.by(() => {
    const resolved = shownSender(smtpDraft.from, oauthProvider ? activeOAuthConnection?.email : undefined);
    return { name: resolved.name, address: resolved.address || effectiveSenderAddress };
  });

  const readableFirstLine = $derived(toWords(emailTemplates.invitationFirstLine ?? '', FIRST_LINE, translateKey));

  const providerTileOptions = $derived.by(() => {
    const standardTiles = MAIL_PROVIDERS.map((entry) => ({
      id: entry.id,
      name: entry.name,
      hint: $t(entry.hint),
    }));
    const includeMicrosoft =
      smtpDraft.transport.type === MailTransportType.Microsoft ||
      (Boolean(signInStore.state) && !isSignInUnavailable('microsoft'));
    const microsoftEntry = includeMicrosoft
      ? [{ id: MICROSOFT_TILE.id, name: MICROSOFT_TILE.name, hint: $t(MICROSOFT_TILE.hint) }]
      : [];
    return [
      ...standardTiles.slice(0, 2),
      ...microsoftEntry,
      ...standardTiles.slice(2),
      {
        id: 'other',
        name: $t('frameleaf_notify_delivery_other'),
        hint: $t('frameleaf_notify_delivery_other_hint'),
      },
    ];
  });

  const hasUnsavedTransportChanges = $derived(
    !oauthProvider && SAVED_TRANSPORT_KEYS.some((field) => smtpDraft.transport[field] !== savedSmtp.transport[field]),
  );

  const missingStoredPassword = $derived(
    !oauthProvider &&
      Boolean(smtpDraft.transport.username.trim()) &&
      !isCredentialConfigured(systemConfigManager.value, ConfigCredential.SmtpPassword),
  );

  const savedHostConfigured = $derived(Boolean(savedSmtp.transport.host.trim()));
  const savedSignInDescriptor = $derived(signInProviderFor(providerOf(savedSmtp.transport)));
  const savedOAuthConnection = $derived(
    savedSignInDescriptor &&
      (savedSmtp.transport.type ?? MailTransportType.Smtp) !== MailTransportType.Smtp &&
      signInStore.connection?.provider === savedSignInDescriptor.provider
      ? signInStore.connection
      : null,
  );

  const heroBanner = $derived.by(() => {
    if (!savedSmtp.enabled) {
      return {
        tone: 'quiet' as const,
        icon: mdiEmailOffOutline,
        title:
          savedHostConfigured || savedOAuthConnection
            ? $t('frameleaf_notify_hero_paused')
            : $t('frameleaf_notify_hero_off'),
        body: $t('frameleaf_notify_delivery_off_body'),
      };
    }

    if (savedSignInDescriptor && savedOAuthConnection?.status === MailConnectionStatus.NeedsSignIn) {
      return {
        tone: 'warn' as const,
        icon: mdiEmailAlertOutline,
        title: $t('frameleaf_notify_hero_stopped'),
        body: $t('frameleaf_notify_hero_stopped_signin', { values: { who: savedSignInDescriptor.who } }),
      };
    }

    return {
      tone: 'good' as const,
      icon: mdiEmailCheckOutline,
      title: $t('frameleaf_notify_hero_on'),
      body: savedOAuthConnection
        ? $t('frameleaf_notify_hero_on_from', { values: { email: savedOAuthConnection.email } })
        : $t('frameleaf_notify_hero_on_body'),
    };
  });

  function applySmtpPreset(providerId: string) {
    const matched = MAIL_PROVIDERS.find((entry) => entry.id === providerId);
    draftStore.draft.notifications.smtp.transport.type = MailTransportType.Smtp;
    if (matched) {
      draftStore.draft.notifications.smtp.transport.host = matched.host;
      draftStore.draft.notifications.smtp.transport.port = matched.port;
      draftStore.draft.notifications.smtp.transport.secure = matched.secure;
    }
  }

  function selectProviderTile(providerId: string) {
    chosenProviderId = providerId;
    explicitPasswordMode = undefined;
    const candidate = signInProviderFor(providerId);
    const shouldUseOAuth =
      candidate && !(providerId === 'gmail' && (gmailUsesSavedSmtp || isSignInUnavailable('gmail')));

    if (shouldUseOAuth) {
      if (signInStore.connection?.provider === candidate.provider) {
        draftStore.draft.notifications.smtp.transport.type = candidate.transport;
      }
      return;
    }

    applySmtpPreset(providerId);
  }

  function switchToGmailAppPassword() {
    explicitPasswordMode = true;
    applySmtpPreset('gmail');
  }

  function switchBackToGoogleSignIn() {
    explicitPasswordMode = false;
    draftStore.draft.notifications.smtp.transport.type = savedSmtp.transport.type;
    draftStore.draft.notifications.smtp.transport.host = savedSmtp.transport.host;
    draftStore.draft.notifications.smtp.transport.port = savedSmtp.transport.port;
    draftStore.draft.notifications.smtp.transport.secure = savedSmtp.transport.secure;
  }

  function updatePresetEmailAddress(address: string) {
    const currentParts = senderParts(smtpDraft.from);
    if (!currentParts.address || currentParts.address === smtpDraft.transport.username) {
      draftStore.draft.notifications.smtp.from = senderOf(currentParts.name, address);
    }
    draftStore.draft.notifications.smtp.transport.username = address;
  }

  function updateSenderDisplayName(name: string) {
    draftStore.draft.notifications.smtp.from = senderOf(name, effectiveSenderAddress);
  }

  function updateSenderEmail(address: string) {
    draftStore.draft.notifications.smtp.from = senderOf(senderParts(smtpDraft.from).name, address);
  }

  function updateInvitationFirstLine(plainWords: string) {
    draftStore.draft.templates.email.invitationFirstLine = toTemplate(plainWords, FIRST_LINE, translateKey);
  }

  function applyEditedWording(wording: Wording, plainWords: string) {
    const trimmed = plainWords.trim();
    draftStore.draft.templates.email[wording.key] = trimmed ? toTemplate(plainWords, wording, translateKey) : '';
    statusAnnouncement = $t(
      trimmed ? 'frameleaf_notify_wording_said_yours' : 'frameleaf_notify_wording_said_standard',
      { values: { name: $t(wording.name) } },
    );
  }

  async function handleAccountDisconnected(disconnectInfo: MailDisconnectResponseDto) {
    const providerInfo = signInProviderFor(disconnectInfo.provider);
    chosenProviderId = providerInfo?.id;
    explicitPasswordMode = undefined;
    await draftStore.refresh();
    manualRevokeNotice =
      !disconnectInfo.revoked && providerInfo?.permissions
        ? { who: providerInfo.who, href: providerInfo.permissions }
        : null;
    statusAnnouncement = $t('frameleaf_notify_signin_said_disconnected', {
      values: { who: providerInfo?.who ?? '' },
    });
  }

  async function handleSendTestEmail() {
    if (isSendingTest) {
      return;
    }
    isSendingTest = true;
    const oauthTarget = oauthProvider;
    const testedSnapshot = JSON.stringify(smtpDraft);

    try {
      await sendTestEmailAdmin({
        adminConfigSmtpDto: {
          enabled: smtpDraft.enabled,
          transport: {
            type: oauthTarget ? oauthTarget.transport : MailTransportType.Smtp,
            host: smtpDraft.transport.host,
            port: smtpDraft.transport.port,
            secure: smtpDraft.transport.secure,
            username: smtpDraft.transport.username,
            password: '',
            ignoreCert: smtpDraft.transport.ignoreCert,
          },
          from: smtpDraft.from,
          replyTo: smtpDraft.replyTo,
        },
      });

      const sentAt = new Date();
      testResult = { ok: true, at: sentAt, saved: false };

      if (!isLocked && !oauthTarget && testedSnapshot === JSON.stringify(smtpDraft)) {
        const persisted = await draftStore.saveKeys(['notifications']);
        testResult = { ok: true, at: sentAt, saved: persisted };
      }
    } catch (error) {
      testResult = {
        ok: false,
        reason: getServerErrorMessage(error) ?? $t('frameleaf_notify_test_failed_unknown'),
        account: Boolean(oauthTarget),
      };
      if (oauthTarget) {
        await signInStore.load();
      }
    } finally {
      isSendingTest = false;
    }
  }
</script>

<KitPage>
  <Said
    message={statusAnnouncement}
    onDismiss={() => {
      statusAnnouncement = '';
    }}
  />

  <Hero
    tone={heroBanner.tone}
    icon={heroBanner.icon}
    title={heroBanner.title}
    body={heroBanner.body}
    label={$t('frameleaf_notify_hero_label')}
  />

  <Section
    title={$t('frameleaf_notify_delivery_which')}
    description={$t('frameleaf_notify_delivery_which_description')}
  >
    <Tiles
      label={$t('frameleaf_notify_delivery_which')}
      value={currentProviderId}
      disabled={isLocked}
      options={providerTileOptions}
      onChange={selectProviderTile}
    />

    {#if manualRevokeNotice}
      <div class="revoke-banner">
        <Notice title={$t('frameleaf_notify_signin_leftover_title', { values: { who: manualRevokeNotice.who } })}>
          {#snippet action()}
            <TextLink href={manualRevokeNotice?.href} external>
              {$t('frameleaf_notify_signin_leftover_link', { values: { who: manualRevokeNotice?.who ?? '' } })}
            </TextLink>
          {/snippet}
          {$t('frameleaf_notify_signin_leftover_body', { values: { who: manualRevokeNotice.who } })}
        </Notice>
      </div>
    {/if}

    {#if oauthProvider}
      <MailSignInPanel
        signIn={oauthProvider}
        store={signInStore}
        disabled={isLocked}
        onDisconnected={handleAccountDisconnected}
      />
      {#if oauthProvider.id === 'gmail' && !isOAuthConnected && !isLocked}
        <p class="inline-note">
          <TextLink onclick={switchToGmailAppPassword}>
            {$t('frameleaf_notify_signin_use_password')}
          </TextLink>
        </p>
      {/if}
    {/if}

    {#if hasReadyTransport}
      <Row
        label={$t('frameleaf_notify_delivery_send')}
        help={smtpDraft.enabled ? $t('frameleaf_notify_delivery_send_on') : $t('frameleaf_notify_delivery_send_off')}
      >
        <Switch
          label={$t('frameleaf_notify_delivery_send')}
          checked={smtpDraft.enabled}
          held={isLocked}
          onChange={(enabled) => {
            draftStore.draft.notifications.smtp.enabled = enabled;
          }}
        />
      </Row>
    {/if}

    {#if currentProviderId && !oauthProvider}
      {#if smtpPreset}
        {#if signInDescriptor && !isSignInUnavailable('gmail') && !isLocked}
          <p class="inline-note row-divider">
            <TextLink onclick={switchBackToGoogleSignIn}>
              {$t('frameleaf_notify_signin_use_signin', { values: { who: signInDescriptor.who } })}
            </TextLink>{$t('frameleaf_notify_signin_use_signin_tail')}
          </p>
        {/if}

        <Row label={$t('frameleaf_notify_delivery_address')} help={$t('frameleaf_notify_delivery_address_help')}>
          <Field
            wide
            type="email"
            label={$t('frameleaf_notify_delivery_address')}
            value={smtpDraft.transport.username}
            disabled={isLocked}
            onChange={updatePresetEmailAddress}
          />
        </Row>

        <Row
          label={$t('frameleaf_notify_delivery_app_password')}
          help={$t('frameleaf_notify_delivery_app_password_help', { values: { provider: smtpPreset.name } })}
          link={{
            text: $t('frameleaf_notify_delivery_app_password_how', { values: { provider: smtpPreset.name } }),
            href: smtpPreset.guide,
            external: true,
          }}
        />
      {:else}
        <Row label={$t('frameleaf_notify_delivery_host')} help={$t('frameleaf_notify_delivery_host_help')}>
          <Field
            wide
            label={$t('frameleaf_notify_delivery_host')}
            value={smtpDraft.transport.host}
            placeholder="smtp.example.com"
            disabled={isLocked}
            onChange={(host) => {
              draftStore.draft.notifications.smtp.transport.host = host;
            }}
          />
        </Row>

        <Row label={$t('frameleaf_notify_delivery_account')} help={$t('frameleaf_notify_delivery_account_help')}>
          <Field
            wide
            label={$t('frameleaf_notify_delivery_account')}
            value={smtpDraft.transport.username}
            disabled={isLocked}
            onChange={(username) => {
              draftStore.draft.notifications.smtp.transport.username = username;
            }}
          />
        </Row>

        <Row
          label={$t('frameleaf_notify_delivery_secure')}
          help={smtpDraft.transport.secure
            ? $t('frameleaf_notify_delivery_secure_on')
            : $t('frameleaf_notify_delivery_secure_off')}
        >
          <Switch
            label={$t('frameleaf_notify_delivery_secure')}
            checked={smtpDraft.transport.secure}
            held={isLocked}
            onChange={(secure) => {
              draftStore.draft.notifications.smtp.transport.secure = secure;
            }}
          />
        </Row>

        <Row
          label={$t('frameleaf_notify_delivery_sender_address')}
          help={$t('frameleaf_notify_delivery_sender_address_help')}
        >
          <Field
            wide
            type="email"
            label={$t('frameleaf_notify_delivery_sender_address')}
            value={senderParts(smtpDraft.from).address}
            placeholder="photos@example.com"
            disabled={isLocked}
            onChange={updateSenderEmail}
          />
        </Row>
      {/if}

      <div class="password-row">
        <CredentialRow
          name={ConfigCredential.SmtpPassword}
          disabled={isLocked}
          reason={isLocked ? $t('frameleaf_credentials_config_file') : undefined}
        />
      </div>
    {/if}

    {#if hasReadyTransport}
      <Row label={$t('frameleaf_notify_inbox')} help={$t('frameleaf_notify_inbox_help')}>
        <span class="sender-preview" aria-live="polite">
          {#if inboxDisplay.name || inboxDisplay.address}
            <strong>{inboxDisplay.name || inboxDisplay.address}</strong>
            {#if inboxDisplay.name && inboxDisplay.address}
              <span class="muted-value">{inboxDisplay.address}</span>
            {/if}
          {:else}
            <span class="muted-value">{$t('frameleaf_notify_inbox_none')}</span>
          {/if}
        </span>
      </Row>

      <Advanced>
        <Row
          label={$t('frameleaf_notify_delivery_sender_name')}
          help={$t('frameleaf_notify_delivery_sender_name_help')}
        >
          <Field
            wide
            label={$t('frameleaf_notify_delivery_sender_name')}
            value={senderParts(smtpDraft.from).name}
            disabled={isLocked}
            onChange={updateSenderDisplayName}
          />
        </Row>

        <Row label={$t('frameleaf_notify_delivery_reply')} help={$t('frameleaf_notify_delivery_reply_help')}>
          <Field
            wide
            type="email"
            label={$t('frameleaf_notify_delivery_reply')}
            value={smtpDraft.replyTo}
            disabled={isLocked}
            onChange={(replyTo) => {
              draftStore.draft.notifications.smtp.replyTo = replyTo;
            }}
          />
        </Row>

        {#if oauthProvider}
          <Row label={$t('frameleaf_notify_delivery_type')} help={$t('frameleaf_notify_signin_how_sent_help')}>
            <span class="muted-value">
              {$t('frameleaf_notify_signin_how_sent', { values: { who: oauthProvider.who } })}
            </span>
          </Row>
        {:else}
          <Row
            label={$t('frameleaf_notify_delivery_port')}
            help={smtpPreset
              ? $t('frameleaf_notify_delivery_port_preset', { values: { provider: smtpPreset.name } })
              : $t('frameleaf_notify_delivery_port_help')}
          >
            <Amount
              label={$t('frameleaf_notify_delivery_port')}
              value={smtpDraft.transport.port}
              unit=""
              min={1}
              max={65_535}
              disabled={isLocked || Boolean(smtpPreset)}
              onChange={(port) => {
                draftStore.draft.notifications.smtp.transport.port = port;
              }}
            />
          </Row>

          <Row
            label={$t('frameleaf_notify_delivery_ignore_cert')}
            help={$t('frameleaf_notify_delivery_ignore_cert_help')}
          >
            <Switch
              label={$t('frameleaf_notify_delivery_ignore_cert')}
              checked={smtpDraft.transport.ignoreCert}
              held={isLocked}
              onChange={(ignoreCert) => {
                draftStore.draft.notifications.smtp.transport.ignoreCert = ignoreCert;
              }}
            />
          </Row>
        {/if}
      </Advanced>
    {/if}
  </Section>

  {#if hasReadyTransport}
    <Section
      title={$t('frameleaf_notify_test_title')}
      description={oauthProvider
        ? $t('frameleaf_notify_signin_test_description')
        : $t('frameleaf_notify_test_description')}
    >
      {#snippet action()}
        <Button
          disabled={isSendingTest || hasUnsavedTransportChanges || !smtpDraft.enabled}
          onclick={handleSendTestEmail}
        >
          {isSendingTest ? $t('frameleaf_notify_test_sending') : $t('frameleaf_notify_test_send')}
        </Button>
      {/snippet}

      {#if hasUnsavedTransportChanges || !smtpDraft.enabled}
        <p class="inline-note">
          {#if hasUnsavedTransportChanges}
            {missingStoredPassword
              ? $t('frameleaf_notify_test_save_first')
              : $t('frameleaf_notify_test_save_first_no_password')}
          {:else}
            {$t('frameleaf_notify_test_turn_on_first')}
          {/if}
        </p>
      {/if}

      {#if testResult}
        <div class="test-outcome">
          {#if testResult.ok}
            <Notice
              title={$t('frameleaf_notify_test_sent', {
                values: {
                  email: authManager.user.email,
                  time: formatTime(testResult.at, { hour: 'numeric', minute: '2-digit' }, $locale),
                },
              })}
            >
              {$t('frameleaf_notify_test_sent_body')}
              {#if testResult.saved}
                {$t('frameleaf_notify_test_saved')}
              {/if}
            </Notice>
          {:else}
            <Notice tone="warn" title={$t('frameleaf_notify_test_failed')}>
              {testResult.reason}
              {testResult.account ? '' : $t('frameleaf_notify_test_failed_body')}
            </Notice>
          {/if}
        </div>
      {/if}
    </Section>
  {/if}

  <Section title={$t('frameleaf_notify_wording_title')} description={$t('frameleaf_notify_wording_description')}>
    <Advanced summary={$t('frameleaf_notify_wording_change')}>
      {#each WORDINGS as wordingEntry (wordingEntry.key)}
        {@const customTemplate = emailTemplates[wordingEntry.key]}
        <Row label={$t(wordingEntry.name)} help={$t(wordingEntry.when)}>
          <span class="muted-value">
            {customTemplate ? $t('frameleaf_notify_wording_yours') : $t('frameleaf_notify_wording_standard')}
          </span>
          <Button
            disabled={isLocked}
            label={$t('frameleaf_notify_wording_edit_label', { values: { name: $t(wordingEntry.name) } })}
            onclick={() => {
              activeWordingDialog = wordingEntry;
            }}
          >
            {$t('frameleaf_notify_wording_edit')}
          </Button>
        </Row>
      {/each}

      <Row
        label={$t('frameleaf_notify_first_line')}
        help={emailTemplates.albumInviteTemplate
          ? `${$t('frameleaf_notify_first_line_help')} ${$t('frameleaf_notify_first_line_own_wording')}`
          : $t('frameleaf_notify_first_line_help')}
      >
        <Field
          wide
          label={$t('frameleaf_notify_first_line')}
          value={readableFirstLine}
          placeholder={$t('frameleaf_notify_first_line_placeholder')}
          disabled={isLocked}
          onChange={updateInvitationFirstLine}
        />
      </Row>

      <Row label={$t('frameleaf_notify_branding')} help={$t('frameleaf_notify_branding_help')}>
        <Switch
          label={$t('frameleaf_notify_branding')}
          checked={emailTemplates.showBranding ?? true}
          held={isLocked}
          onChange={(showBranding) => {
            draftStore.draft.templates.email.showBranding = showBranding;
          }}
        />
      </Row>
    </Advanced>
  </Section>

  {#if activeWordingDialog}
    <EmailWordingDialog
      wording={activeWordingDialog}
      words={toWords(emailTemplates[activeWordingDialog.key], activeWordingDialog, translateKey)}
      firstLine={readableFirstLine}
      showBranding={emailTemplates.showBranding ?? true}
      onUse={(plainWords) => {
        if (activeWordingDialog) {
          applyEditedWording(activeWordingDialog, plainWords);
        }
      }}
      onClose={() => {
        activeWordingDialog = undefined;
      }}
    />
  {/if}

  <SettingActions keys={['notifications', 'templates']} disabled={isLocked} />
</KitPage>

<style>
  .password-row {
    border-top: 1px solid var(--fl-border);
  }

  .revoke-banner {
    padding-bottom: var(--fl-space-4);
  }

  .inline-note {
    margin: 0;
    padding-bottom: var(--fl-space-5);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }

  .inline-note.row-divider {
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }

  .muted-value {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }

  .sender-preview {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: flex-end;
    gap: var(--fl-space-1) var(--fl-space-2);
    min-width: 0;
    font-size: var(--fl-font-callout);
    overflow-wrap: anywhere;
  }

  .sender-preview strong {
    font-weight: 600;
  }

  .test-outcome {
    padding-bottom: var(--fl-space-5);
  }
</style>
