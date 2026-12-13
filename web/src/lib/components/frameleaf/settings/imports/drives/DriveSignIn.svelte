<script lang="ts">
  /**
   * Connect Dropbox, OneDrive or Google Drive by signing in (FL-1016; the approved prototype's
   * `ConnectSignIn` and `Waiting`, states 03a to 04a). The provider's own window opens for the
   * password; this page only ever holds the sealed value that finishes the sign-in, and asks the
   * server until the person has allowed or refused it, pressed Cancel or let it run out. Whether the
   * window is closed is not asked: a provider that isolates its page reads as closed while it is open.
   *
   * Sign-in passes through Frameleaf Cloud, so a server that is not linked to a Frameleaf account is
   * told to link it first (`GET /import-connections/{provider}/sign-in`). Given a `connectionId` the
   * same flow signs in again to a connection whose sign-in ran out.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveAllowed from '$lib/components/frameleaf/settings/imports/drives/DriveAllowed.svelte';
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import type { DriveSource } from '$lib/frameleaf/cloud-drives';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { completeImportSignIn, getImportSignIn, startImportSignIn } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    source,
    connectionId,
    onConnected,
    pollMs = 2000,
  }: {
    source: DriveSource;
    /** The connection to sign in to again; absent for a new one. */
    connectionId?: string;
    onConnected: (connectionId: string) => void;
    /** How often the server is asked whether the sign-in has finished. */
    pollMs?: number;
  } = $props();

  const who = $derived(source.signIn ?? source.name);
  const name = $derived(source.name);

  /** Why signing in cannot start from this server, when it cannot: `not-linked` or another reason. */
  let unavailable = $state<string>();
  let waiting = $state<{ url: string; token: string; expiresAt: number }>();
  /** The last sign-in ended without connecting; `text` is the server's own reason when it gave one. */
  let closed = $state<{ text?: string }>();
  let starting = $state(false);

  let popup: Window | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let gone = false;
  let asking = false;
  /** The sign-in whose time ran out with an answer still out: it may yet say it connected. */
  let ranOut: typeof waiting;

  onMount(async () => {
    try {
      const answer = await getImportSignIn({ provider: source.id });
      unavailable = answer && !answer.available ? (answer.reason ?? 'unavailable') : undefined;
    } catch {
      // Not knowing is not a refusal: starting the sign-in says what is wrong, if anything is.
      unavailable = undefined;
    }
  });

  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    waiting = undefined;
    asking = false;
  };
  onDestroy(() => {
    gone = true;
    ranOut = undefined;
    stop();
  });

  const openWindow = (url?: string) => {
    // Opened in the press itself so the browser allows it; the address follows once the server gives it.
    popup = window.open(url ?? '', 'frameleaf-drive-sign-in', 'popup,width=560,height=720');
    if (popup && url) {
      popup.opener = null;
    }
    return popup;
  };

  const ask = async () => {
    // An answer for a sign-in that was cancelled or started again changes nothing.
    const mine = waiting;
    if (!mine) {
      return;
    }
    if (asking) {
      if (Date.now() >= mine.expiresAt) {
        stop();
        ranOut = mine;
        closed = { text: $t('frameleaf_drive_closed_unsure') };
      }
      return;
    }
    asking = true;
    try {
      const answer = await completeImportSignIn({
        provider: source.id,
        importSignInCompleteDto: { signInToken: mine.token },
      });
      if (waiting !== mine && ranOut !== mine) {
        return;
      }
      if (answer?.state === 'connected' && answer.connectionId) {
        const id = answer.connectionId;
        ranOut = undefined;
        stop();
        popup?.close();
        onConnected(id);
        return;
      }
      const state = answer?.state ?? 'pending';
      if (state !== 'pending' || Date.now() >= mine.expiresAt) {
        stop();
        closed = {};
      }
    } catch (error) {
      if (waiting !== mine) {
        return;
      }
      stop();
      popup?.close();
      closed = { text: getServerErrorMessage(error) };
    } finally {
      if (waiting === mine) {
        asking = false;
      }
    }
  };

  const signIn = async () => {
    if (starting) {
      return;
    }
    starting = true;
    closed = ranOut = undefined;
    const opened = openWindow();
    try {
      const started = await startImportSignIn({
        provider: source.id,
        importSignInStartDto: connectionId ? { connectionId } : {},
      });
      if (gone) {
        opened?.close();
        return;
      }
      if (opened) {
        opened.opener = null;
        opened.location.replace(started.authorizationUrl);
      }
      waiting = {
        url: started.authorizationUrl,
        token: started.signInToken,
        expiresAt: Date.parse(started.expiresAt) || Date.now() + 10 * 60_000,
      };
      timer = setInterval(() => void ask(), pollMs);
    } catch (error) {
      opened?.close();
      closed = { text: getServerErrorMessage(error) };
    } finally {
      starting = false;
    }
  };

  const cancel = () => {
    stop();
    popup?.close();
    closed = {};
  };

  const rows = $derived(
    source.picks
      ? [
          { can: true, text: $t('frameleaf_drive_allowed_google_see') },
          { can: false, text: $t('frameleaf_drive_allowed_google_rest') },
          { can: false, text: $t('frameleaf_drive_allowed_google_change') },
        ]
      : [
          { can: true, text: $t('frameleaf_drive_allowed_see') },
          { can: false, text: $t('frameleaf_drive_allowed_change', { values: { name } }) },
        ],
  );
</script>

{#if waiting}
  <Section title={$t('frameleaf_drive_waiting_title', { values: { who } })}>
    <DriveEmpty
      waiting
      title={$t('frameleaf_drive_waiting_for', { values: { who } })}
      body={$t('frameleaf_drive_waiting_body')}
    >
      {#snippet actions()}
        <Button onclick={() => openWindow(waiting?.url)}>{$t('frameleaf_drive_waiting_reopen')}</Button>
        <Button onclick={cancel}>{$t('cancel')}</Button>
      {/snippet}
    </DriveEmpty>
  </Section>
{:else}
  <Section
    title={$t('frameleaf_drive_sign_in_to', { values: { name } })}
    description={$t('frameleaf_drive_sign_in_description', { values: { who } })}
  >
    <div class="form">
      {#if unavailable === 'not-linked'}
        <Notice tone="warn" title={$t('frameleaf_drive_link_title')}>
          {#snippet action()}
            {#if authManager.user.isAdmin}
              <Button onclick={() => goto(commandCenterUrl('cloud', 'cloud-account'))}
                >{$t('frameleaf_drive_link_action')}</Button
              >
            {/if}
          {/snippet}
          {$t('frameleaf_drive_link_body', { values: { name } })}
        </Notice>
      {:else if unavailable}
        <Notice tone="warn" title={$t('frameleaf_drive_unavailable_title', { values: { who } })}>
          {$t('frameleaf_drive_unavailable_body')}
        </Notice>
      {/if}
      {#if closed}
        <Notice tone="warn" title={$t('frameleaf_drive_closed_title', { values: { name } })}>
          {closed.text ?? $t('frameleaf_drive_closed_body')}
        </Notice>
      {/if}
      <div>
        <p class="lead">{$t('frameleaf_drive_allowed_title')}</p>
        <DriveAllowed {rows} />
      </div>
      <p class="hint">
        {$t('frameleaf_drive_broker_note', { values: { name } })}
        {#if source.picks}{$t('frameleaf_drive_broker_note_google')}{/if}
      </p>
    </div>
    <DriveFoot>
      <Button variant="primary" disabled={!!unavailable || starting} onclick={signIn}>
        <Icon icon={source.icon} size="18" aria-hidden />
        {$t('frameleaf_drive_sign_in_with', { values: { who } })}
      </Button>
    </DriveFoot>
  </Section>
{/if}

<style>
  .form {
    display: grid;
    gap: var(--fl-space-5);
    max-width: 640px;
    padding-bottom: var(--fl-space-6);
  }
  .lead {
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .hint {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  @container kit (max-width: 620px) {
    .form {
      padding-bottom: var(--fl-space-4);
    }
  }
</style>
