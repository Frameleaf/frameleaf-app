<script lang="ts">
  /**
   * FL-2383: one-time code on Ready that installs the Frameleaf phone app and signs it in.
   * Calls `POST /auth/phone-code` for the signed-in session, renders `https://frameleaf.app/get#server=…&code=…`
   * as a QR code and copyable link, tracks the 10-minute expiry while Ready stays open, and lets
   * the user make a fresh code at any time.
   */
  import QrCode from '$lib/components/frameleaf/QrCode.svelte';
  import { t } from '$lib/frameleaf/american';
  import { copyToClipboard } from '$lib/utils';
  import { createPhoneSignInCode } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiContentCopy, mdiLoading, mdiRefresh } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';

  const PHONE_APP_GET_URL = 'https://frameleaf.app/get';
  const DEFAULT_TTL_MS = 10 * 60 * 1000;

  let { id = 'frs-phone' }: { id?: string } = $props();

  let link = $state<string | null>(null);
  let expired = $state(false);
  let loading = $state(false);
  let error = $state('');
  let copied = $state(false);

  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let requestSeq = 0;

  const clearExpiryTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const scheduleExpiry = (ttlMs: number) => {
    clearExpiryTimer();
    if (ttlMs <= 0) {
      expired = true;
      return;
    }
    expired = false;
    expiryTimer = setTimeout(() => {
      expired = true;
      expiryTimer = undefined;
    }, ttlMs);
  };

  const isLoopbackHostname = (hostname: string): boolean => {
    const clean = hostname.replaceAll(/^\[|\]$/g, '').toLowerCase();
    return clean === 'localhost' || clean === '::1' || /^127\./.test(clean);
  };

  const fallbackLink = (code: string): string | null => {
    if (typeof location === 'undefined' || !location.origin) {
      return null;
    }
    if (isLoopbackHostname(location.hostname)) {
      return null;
    }
    return `${PHONE_APP_GET_URL}#server=${encodeURIComponent(location.origin)}&code=${encodeURIComponent(code)}`;
  };

  const generate = async () => {
    const seq = ++requestSeq;
    loading = true;
    error = '';
    copied = false;
    clearExpiryTimer();
    try {
      const response = await createPhoneSignInCode();
      if (seq !== requestSeq) {
        return;
      }
      link = response.url ?? fallbackLink(response.code);
      const ttlMs =
        typeof response.expiresInSeconds === 'number' && Number.isFinite(response.expiresInSeconds)
          ? response.expiresInSeconds * 1000
          : DEFAULT_TTL_MS;
      scheduleExpiry(ttlMs);
    } catch {
      if (seq !== requestSeq) {
        return;
      }
      link = null;
      expired = false;
      error = $t('frameleaf_setup_phone_error');
    } finally {
      if (seq === requestSeq) {
        loading = false;
      }
    }
  };

  const copyLink = async () => {
    if (!link || expired) {
      return;
    }
    const seq = requestSeq;
    const ok = await copyToClipboard(link);
    if (!ok || seq !== requestSeq) {
      return;
    }
    copied = true;
    if (copiedTimer !== undefined) {
      clearTimeout(copiedTimer);
    }
    copiedTimer = setTimeout(() => {
      copied = false;
      copiedTimer = undefined;
    }, 2500);
  };

  onMount(() => {
    void generate();
  });

  onDestroy(() => {
    requestSeq += 1;
    clearExpiryTimer();
    if (copiedTimer !== undefined) {
      clearTimeout(copiedTimer);
    }
  });
</script>

<section class="frs-phone" aria-labelledby={id} data-expired={expired || undefined}>
  {#if link && !expired}
    <div class="frs-phone-qr">
      <QrCode
        value={link}
        size={124}
        label={$t('frameleaf_setup_phone_qr_label')}
        copyLabel={$t('frameleaf_setup_phone_copy_link')}
        downloadLabel={$t('download')}
        errorLabel={$t('frameleaf_setup_phone_qr_error')}
        showActions={false}
      />
    </div>
  {:else if loading}
    <div class="frs-phone-qr frs-phone-placeholder" aria-hidden="true">
      <Icon icon={mdiLoading} size="24" class="frs-spin" aria-hidden={true} />
    </div>
  {/if}
  <div class="frs-phone-copy">
    <h2 {id}>{$t('frameleaf_setup_phone_title')}</h2>
    <p>{$t('frameleaf_setup_phone_body')}</p>
    {#if error}
      <p class="auth-error frs-field-error" role="alert">{error}</p>
    {/if}
    <div class="frs-phone-actions">
      {#if link && !expired}
        <button type="button" class="button" onclick={() => void copyLink()} disabled={loading}>
          <Icon icon={copied ? mdiCheck : mdiContentCopy} size="16" aria-hidden={true} />
          {copied ? $t('frameleaf_setup_phone_copied') : $t('frameleaf_setup_phone_copy_link')}
        </button>
      {/if}
      <button
        type="button"
        class={expired ? 'button primary' : 'button'}
        onclick={() => void generate()}
        disabled={loading}
      >
        <Icon icon={loading ? mdiLoading : mdiRefresh} size="16" class={loading ? 'frs-spin' : ''} aria-hidden={true} />
        {$t('frameleaf_setup_phone_new_code')}
      </button>
    </div>
    <small role={expired ? 'status' : undefined}>
      {#if loading && !link}
        {$t('frameleaf_setup_phone_making')}
      {:else if expired}
        {$t('frameleaf_setup_phone_expired')}
      {:else}
        {$t('frameleaf_setup_phone_note')}
      {/if}
    </small>
  </div>
</section>
