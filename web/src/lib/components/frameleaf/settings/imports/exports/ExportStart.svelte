<script lang="ts">
  /**
   * The first screen of a Flickr or chat-export import (the approved prototype's `FlickrStart` and
   * `ChatStart`, states 02a, 05a and 05b): how to get the export, then the box to add it. For a chat
   * export the app is chosen first; the address keeps the choice.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import ExportNotes from '$lib/components/frameleaf/settings/imports/exports/ExportNotes.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Steps, { type Step } from '$lib/components/frameleaf/settings/kit/Steps.svelte';
  import { CHAT_APPS, type ChatApp, type ExportFormat } from '$lib/frameleaf/service-imports';
  import { Icon } from '@frameleaf/ui';
  import { mdiRadioboxBlank, mdiRadioboxMarked, mdiSendOutline, mdiTrayArrowUp, mdiWhatsapp } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    format,
    busy = false,
    onApp,
    onChoose,
  }: {
    format: ExportFormat;
    busy?: boolean;
    /** A chat export's app was chosen. */
    onApp?: (app: ChatApp) => void;
    /** Opens the file chooser. */
    onChoose: () => void;
  } = $props();

  const APP = {
    whatsapp: { name: 'WhatsApp', icon: mdiWhatsapp, blurb: 'frameleaf_chat_app_whatsapp_blurb' },
    telegram: { name: 'Telegram', icon: mdiSendOutline, blurb: 'frameleaf_chat_app_telegram_blurb' },
  } as const;

  /** Arrow keys move the choice, as in any radio group. */
  const step = (event: KeyboardEvent) => {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (!forward && !backward) {
      return;
    }
    event.preventDefault();
    if (busy) {
      return;
    }
    const at = CHAT_APPS.indexOf(format as ChatApp);
    const next = (at + (forward ? 1 : CHAT_APPS.length - 1)) % CHAT_APPS.length;
    onApp?.(CHAT_APPS[next]);
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  };

  const how = $derived.by((): Step[] => {
    if (format === 'flickr') {
      return [
        { title: $t('frameleaf_flickr_how_ask'), detail: $t('frameleaf_flickr_how_ask_detail') },
        { title: $t('frameleaf_flickr_how_wait'), detail: $t('frameleaf_flickr_how_wait_detail') },
        { title: $t('frameleaf_flickr_how_download'), detail: $t('frameleaf_flickr_how_download_detail') },
      ];
    }
    if (format === 'telegram') {
      return [
        { title: $t('frameleaf_chat_how_telegram_open'), detail: $t('frameleaf_chat_how_telegram_open_detail') },
        {
          title: $t('frameleaf_chat_how_telegram_export'),
          detail: $t('frameleaf_chat_how_telegram_export_detail'),
        },
        { title: $t('frameleaf_chat_how_telegram_add'), detail: $t('frameleaf_chat_how_telegram_add_detail') },
      ];
    }
    return [
      { title: $t('frameleaf_chat_how_whatsapp_open'), detail: $t('frameleaf_chat_how_whatsapp_open_detail') },
      { title: $t('frameleaf_chat_how_whatsapp_export'), detail: $t('frameleaf_chat_how_whatsapp_export_detail') },
      { title: $t('frameleaf_chat_how_whatsapp_add'), detail: $t('frameleaf_chat_how_whatsapp_add_detail') },
    ];
  });
</script>

{#if format !== 'flickr'}
  <Section title={$t('frameleaf_chat_which_title')} description={$t('frameleaf_chat_which_description')}>
    <div class="apps" role="radiogroup" aria-label={$t('frameleaf_chat_which_title')} tabindex="-1" onkeydown={step}>
      {#each CHAT_APPS as id (id)}
        {@const app = APP[id]}
        <button
          type="button"
          role="radio"
          aria-checked={format === id}
          tabindex={format === id ? 0 : -1}
          class="app"
          disabled={busy}
          class:is-on={format === id}
          onclick={() => onApp?.(id)}
        >
          <span class="app-icon" aria-hidden="true"><Icon icon={app.icon} size="24" /></span>
          <span class="app-text">
            <strong>{app.name}</strong>
            <small>{$t(app.blurb)}</small>
          </span>
          <span class="radio" aria-hidden="true">
            <Icon icon={format === id ? mdiRadioboxMarked : mdiRadioboxBlank} size="22" />
          </span>
        </button>
      {/each}
    </div>
  </Section>
{/if}

<Section
  title={format === 'flickr'
    ? $t('frameleaf_flickr_get_title')
    : $t('frameleaf_chat_get_title', { values: { name: APP[format].name } })}
  description={format === 'flickr' ? $t('frameleaf_flickr_get_description') : undefined}
>
  <div class="how">
    <Steps steps={how} label={$t('frameleaf_export_how_label')} />
  </div>
</Section>

<Section
  title={$t('frameleaf_export_upload_title')}
  description={format === 'flickr'
    ? $t('frameleaf_flickr_upload_description')
    : $t('frameleaf_chat_upload_description')}
>
  <DriveEmpty
    icon={mdiTrayArrowUp}
    title={format === 'flickr'
      ? $t('frameleaf_flickr_add_title')
      : format === 'telegram'
        ? $t('frameleaf_chat_add_title_telegram')
        : $t('frameleaf_chat_add_title_whatsapp')}
    body={format === 'flickr' ? $t('frameleaf_flickr_add_body') : $t('frameleaf_chat_add_body')}
  >
    {#snippet actions()}
      <Button variant="primary" disabled={busy} onclick={onChoose}>
        {format === 'flickr'
          ? $t('frameleaf_flickr_choose')
          : format === 'telegram'
            ? $t('frameleaf_chat_choose_telegram')
            : $t('frameleaf_chat_choose_whatsapp')}
      </Button>
    {/snippet}
  </DriveEmpty>
  <ExportNotes beta={format} unchanged={format} />
</Section>

<style>
  .how {
    padding-bottom: var(--fl-space-6);
  }
  .apps {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-3);
    padding-bottom: var(--fl-space-6);
  }
  .app {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    column-gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
    transition:
      background var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  .app:hover {
    background: color-mix(in srgb, var(--fl-text) 6%, var(--fl-raised));
    border-color: color-mix(in srgb, var(--fl-text) 24%, var(--fl-border));
  }
  .app:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .app.is-on {
    background: color-mix(in srgb, var(--fl-accent) 10%, var(--fl-raised));
    border-color: var(--fl-accent);
  }
  .app-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-space-3);
  }
  .app-text {
    display: grid;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .app-text strong {
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .app-text small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.45;
  }
  .radio {
    display: inline-flex;
    color: var(--fl-muted);
  }
  .app.is-on .radio {
    color: var(--fl-accent);
  }
  @container kit (max-width: 760px) {
    .apps {
      grid-template-columns: 1fr;
    }
  }
</style>
