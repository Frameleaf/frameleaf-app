<script lang="ts">
  import Button from './Button.svelte';
  import PublicShellFrame from './PublicShellFrame.svelte';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { uploadThroughLink } from '$lib/frameleaf/upload-link';
  import type { SharedLinkResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiCheckCircleOutline,
    mdiClockOutline,
    mdiCloudUploadOutline,
    mdiEyeOffOutline,
    mdiImagePlusOutline,
    mdiTrayFull,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /**
   * FL-887: the page a visitor of an upload-only link sees (mock screen 6: visitor, sending, done, failed, full,
   * expired). It knows only the album's name and the owner's name: the link reads nothing else.
   */
  let { sharedLink, key, slug }: { sharedLink: SharedLinkResponseDto; key?: string; slug?: string } = $props();

  type Stage = 'start' | 'sending' | 'done' | 'failed' | 'full' | 'expired';

  const owner = $derived(sharedLink.owner?.name ?? '');
  const album = $derived(sharedLink.albumName ?? '');
  const askName = $derived(!!sharedLink.askUploaderName);
  const isPast = (at?: string | null) => !!at && Date.parse(at) <= Date.now();
  const startFull = () =>
    sharedLink.uploadLimit !== null &&
    sharedLink.uploadLimit !== undefined &&
    (sharedLink.uploadCount ?? 0) >= sharedLink.uploadLimit;

  let stage = $state<Stage>(isPast(sharedLink.expiresAt) ? 'expired' : startFull() ? 'full' : 'start');
  let name = $state('');
  let nameError = $state('');
  let total = $state(0);
  let sent = $state(0);
  let sentThisPage = $state(0);
  let failed = $state<File[]>([]);
  let dragging = $state(false);
  let fileInput = $state<HTMLInputElement>();
  let nameInput = $state<HTMLInputElement>();

  const endedOn = $derived(
    sharedLink.expiresAt ? formatDateTime(sharedLink.expiresAt, { dateStyle: 'long' }, $locale ?? undefined) : '',
  );

  const send = async (files: File[]) => {
    if (files.length === 0) {
      return;
    }
    if (askName && !name.trim()) {
      nameError = $t('frameleaf_upload_link.visitor_name_needed');
      nameInput?.focus();
      return;
    }
    nameError = '';
    stage = 'sending';
    total = files.length;
    sent = 0;
    const result = await uploadThroughLink(files, {
      key,
      slug,
      uploaderName: askName ? name.trim() : undefined,
      onSent: (count) => (sent = count),
    });
    sentThisPage += result.sent;
    failed = result.failed;
    if (result.expired) {
      stage = 'expired';
    } else if (result.full) {
      stage = 'full';
    } else {
      stage = result.failed.length > 0 ? 'failed' : 'done';
    }
  };

  const onPicked = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    void send(files);
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    dragging = false;
    void send([...(event.dataTransfer?.files ?? [])].filter((file) => /^(image|video)\//.test(file.type)));
  };

  const choose = () => fileInput?.click();
</script>

<PublicShellFrame hero footer={false}>
  <section class="ul-card" aria-labelledby="ul-title">
    {#if stage === 'expired'}
      <div class="ul-state">
        <Icon icon={mdiClockOutline} size="40" aria-hidden={true} />
        <h1 id="ul-title">{$t('frameleaf_upload_link.visitor_expired')}</h1>
        <p>{$t('frameleaf_upload_link.visitor_expired_body', { values: { date: endedOn, owner } })}</p>
      </div>
    {:else if stage === 'full'}
      <div class="ul-state">
        <Icon icon={mdiTrayFull} size="40" aria-hidden={true} />
        <h1 id="ul-title">{$t('frameleaf_upload_link.visitor_full')}</h1>
        <p>{$t('frameleaf_upload_link.visitor_full_body', { values: { owner } })}</p>
      </div>
    {:else if stage === 'done'}
      <div class="ul-state" role="status">
        <Icon icon={mdiCheckCircleOutline} size="40" aria-hidden={true} />
        <h1 id="ul-title">
          {name.trim()
            ? $t('frameleaf_upload_link.visitor_done', { values: { name: name.trim() } })
            : $t('frameleaf_upload_link.visitor_done_no_name')}
        </h1>
        <p>{$t('frameleaf_upload_link.visitor_done_body', { values: { count: sentThisPage, album } })}</p>
        <Button variant="primary" onclick={() => (stage = 'start')}>{$t('frameleaf_upload_link.visitor_more')}</Button>
      </div>
    {:else}
      <header class="ul-head">
        <h1 id="ul-title">{$t('frameleaf_upload_link.visitor_title', { values: { album } })}</h1>
        <p>{$t('frameleaf_upload_link.visitor_by', { values: { owner } })}</p>
      </header>

      {#if stage === 'failed'}
        <div class="ul-error" role="alert">
          <Icon icon={mdiAlertCircleOutline} size="18" aria-hidden={true} />
          <div>
            <strong>{$t('frameleaf_upload_link.visitor_error')}</strong>
            <p>{$t('frameleaf_upload_link.visitor_error_body', { values: { count: failed.length } })}</p>
            <Button onclick={() => void send(failed)}>{$t('frameleaf_upload_link.retry')}</Button>
          </div>
        </div>
      {/if}

      {#if askName}
        <div class="ul-field">
          <label for="ul-name">{$t('frameleaf_upload_link.visitor_name')}</label>
          <input
            id="ul-name"
            bind:this={nameInput}
            bind:value={name}
            maxlength="100"
            autocomplete="given-name"
            disabled={stage === 'sending'}
            placeholder={$t('frameleaf_upload_link.visitor_name_placeholder')}
            aria-invalid={!!nameError}
            aria-describedby="ul-name-help"
            oninput={() => (nameError = '')}
          />
          <small id="ul-name-help" class:ul-field-error={!!nameError}>
            {nameError || $t('frameleaf_upload_link.visitor_name_help', { values: { owner } })}
          </small>
        </div>
      {/if}

      {#if stage === 'sending'}
        <div class="ul-sending" role="status" aria-live="polite">
          <p>{$t('frameleaf_upload_link.visitor_sending', { values: { done: sent, total } })}</p>
          <progress
            max={total}
            value={sent}
            aria-label={$t('frameleaf_upload_link.visitor_sending', { values: { done: sent, total } })}
          ></progress>
        </div>
      {:else}
        <div
          class="ul-drop"
          class:is-dragging={dragging}
          role="group"
          aria-label={$t('frameleaf_upload_link.visitor_drop')}
          ondragover={(event) => {
            event.preventDefault();
            dragging = true;
          }}
          ondragleave={() => (dragging = false)}
          ondrop={onDrop}
        >
          <Icon icon={mdiCloudUploadOutline} size="32" aria-hidden={true} />
          <strong>{$t('frameleaf_upload_link.visitor_drop')}</strong>
          <Button variant="primary" onclick={choose}>
            <Icon icon={mdiImagePlusOutline} size="18" aria-hidden={true} />
            {$t('frameleaf_upload_link.visitor_choose')}
          </Button>
          <input
            bind:this={fileInput}
            class="ul-file"
            type="file"
            accept="image/*,video/*"
            multiple
            tabindex="-1"
            aria-hidden="true"
            onchange={onPicked}
          />
        </div>
      {/if}

      <p class="ul-privacy">
        <Icon icon={mdiEyeOffOutline} size="16" aria-hidden={true} />
        <!-- FL-2251: everyone the album is shared with sees what is added, not only its owner. -->
        {$t('frameleaf_upload_link.visitor_audience', { values: { owner, album } })}
      </p>
    {/if}
  </section>
</PublicShellFrame>

<style>
  .ul-card {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-6);
    width: min(34rem, 100%);
    padding: var(--fl-space-8);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-1);
  }
  .ul-head {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
  }
  .ul-head h1,
  .ul-state h1 {
    font-size: 1.25rem;
  }
  .ul-head p,
  .ul-state p {
    color: var(--fl-muted);
  }
  .ul-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    text-align: center;
  }
  .ul-field {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
  }
  .ul-field label {
    font-weight: 560;
  }
  .ul-field input {
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    padding: var(--fl-space-3) var(--fl-space-4);
  }
  .ul-field small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .ul-field .ul-field-error {
    color: var(--fl-danger);
  }
  .ul-drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-4);
    padding: var(--fl-space-10) var(--fl-space-6);
    border: 2px dashed var(--fl-border);
    border-radius: var(--fl-radius-card);
    text-align: center;
  }
  .ul-drop.is-dragging {
    border-color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent), transparent 92%);
  }
  .ul-file {
    display: none;
  }
  .ul-sending {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    padding: var(--fl-space-6) 0;
  }
  .ul-sending progress {
    width: 100%;
    accent-color: var(--fl-accent);
  }
  .ul-error {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    border-radius: var(--fl-radius-control);
    background: color-mix(in srgb, var(--fl-danger), transparent 88%);
  }
  .ul-error > div {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .ul-privacy {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-align: center;
  }
</style>
