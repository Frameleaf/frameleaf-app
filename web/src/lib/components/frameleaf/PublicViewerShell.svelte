<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PublicDownloadStrip from '$lib/components/frameleaf/PublicDownloadStrip.svelte';
  import PublicShellFrame from '$lib/components/frameleaf/PublicShellFrame.svelte';
  import { linkAddOffer, signInToAddHref } from '$lib/frameleaf/add-to-library';
  import { canSendCopies, sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import type { SharedLinkResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCheckboxMultipleMarkedOutline,
    mdiDownloadOutline,
    mdiExportVariant,
    mdiImagePlusOutline,
    mdiLogin,
    mdiSelectOff,
    mdiUpload,
  } from '@mdi/js';
  import { DateTime } from 'luxon';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * The public shared-link page's own shell (prototype `PublicViewer.jsx`, FL-56) inside the public
   * frame (`PublicShellFrame`: brand header and "Go to Frameleaf" footer): the share's title with
   * "Shared by … · N items · expires …", the three header actions — Add photos, Select / Done,
   * Download all / Download selected (n) — and the selection bar of Select mode.
   *
   * Every action is gated on the link exactly as the server returned it: Add photos only with
   * `allowUpload`, the download button only with `allowDownload`. The server enforces both again.
   *
   * FL-35 / FL-54: in Select mode a link that allows downloads and shows metadata (an original
   * carries its metadata) also offers "Send a copy…", the
   * browser's share sheet with the selected originals (App.jsx:818-846), where the browser can share
   * files. It is a copy, not another link: nothing about the share changes.
   *
   * "Shared by" reads the link's own `owner`, which carries only the owner's display name (FL-83). The
   * avatar is the name's initial: a public visitor cannot fetch the owner's profile image.
   *
   * FL-837 (prototype `PublicViewer.jsx`, Add to my library): a signed-in visitor who does not own the
   * link gets Add to my library in the Select mode bar, after Select all and Clear, when the link
   * allows downloads; with downloads off the bar says why it isn't there. A visitor who isn't signed
   * in gets "Sign in to add to your library" in the header, which comes back here afterwards.
   */
  interface Props {
    sharedLink: SharedLinkResponseDto;
    title: string;
    count: number;
    /** Select mode; a tile picked some other way (its checkbox) turns it on too. */
    selecting: boolean;
    selectedCount: number;
    onSelectingChange: (selecting: boolean) => void;
    onUpload: () => void;
    onDownloadAll: () => void;
    onDownloadSelected: () => void;
    /** Send copies of the selected items through the share sheet. */
    onSendCopy?: () => void;
    onSelectAll: () => void;
    onClear: () => void;
    /** FL-837: add the selected items to the signed-in visitor's own library. */
    onAddToLibrary?: () => void;
    /**
     * Leave the Select mode bar out: the owner of an individual link prunes it from the library's own
     * selection bar, which already counts the selection, so a second counter would repeat it.
     */
    noSelectBar?: boolean;
    children: Snippet;
  }

  let {
    sharedLink,
    title,
    count,
    selecting,
    selectedCount,
    onSelectingChange,
    onUpload,
    onDownloadAll,
    onDownloadSelected,
    onSendCopy,
    onSelectAll,
    onClear,
    onAddToLibrary,
    noSelectBar = false,
    children,
  }: Props = $props();

  const addOffer = $derived(
    onAddToLibrary ? linkAddOffer(sharedLink, authManager.authenticated ? authManager.user.id : undefined) : 'none',
  );
  const visitorName = $derived(
    authManager.authenticated && authManager.user?.id !== sharedLink.ownerId
      ? authManager.user?.name?.trim() || undefined
      : undefined,
  );

  const ownerName = $derived(sharedLink.owner?.name?.trim() || undefined);
  const expires = $derived(
    sharedLink.expiresAt ? DateTime.fromISO(sharedLink.expiresAt).toRelative({ locale: $locale }) : null,
  );
  const meta = $derived(
    [
      ownerName ? $t('frameleaf_public_shared_by', { values: { name: ownerName } }) : null,
      $t('frameleaf_public_item_count', { values: { count } }),
      expires ? $t('frameleaf_public_expires', { values: { when: expires } }) : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );
</script>

<PublicShellFrame>
  {#snippet header()}
    <div class="pv-title">
      <h1>{title}</h1>
      <span>
        {#if ownerName}
          <span class="pv-avatar" aria-hidden="true">{Array.from(ownerName)[0]?.toLocaleUpperCase()}</span>
        {/if}
        {meta}
      </span>
    </div>
    <!-- SHARING-P6: on phones the secondary actions show only their icons (the words stay for screen
         readers), so they fit beside the brand and the header takes two rows. -->
    <div class="pv-actions">
      {#if visitorName}
        <span class="pv-visitor" title={$t('frameleaf_public_signed_in_as', { values: { name: visitorName } })}>
          <span class="pv-avatar" aria-hidden="true">{Array.from(visitorName)[0]?.toLocaleUpperCase()}</span>
          <span class="pv-visitor-name">{visitorName}</span>
        </span>
      {/if}
      {#if addOffer === 'sign-in'}
        <Button variant="quiet" onclick={() => void goto(signInToAddHref(page.url))}>
          <Icon icon={mdiLogin} size="18" aria-hidden={true} />
          <span class="pv-label">{$t('frameleaf_add_to_library_sign_in')}</span>
        </Button>
      {/if}
      {#if sharedLink.allowUpload}
        <Button onclick={onUpload}>
          <Icon icon={mdiUpload} size="18" aria-hidden={true} />
          <span class="pv-label">{$t('add_photos')}</span>
        </Button>
      {/if}
      <Button pressed={selecting} onclick={() => onSelectingChange(!selecting)}>
        <Icon icon={selecting ? mdiSelectOff : mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden={true} />
        <span class="pv-label">{selecting ? $t('frameleaf_public_done') : $t('frameleaf_public_select')}</span>
      </Button>
      {#if selecting && onSendCopy && sendCopyPermitted(sharedLink) && canSendCopies()}
        <Button disabled={selectedCount === 0} onclick={onSendCopy}>
          <Icon icon={mdiExportVariant} size="18" aria-hidden={true} />
          <span class="pv-label">{$t('frameleaf_send_copy')}</span>
        </Button>
      {/if}
      {#if sharedLink.allowDownload}
        <Button
          variant="primary"
          disabled={selecting ? selectedCount === 0 : count === 0}
          onclick={selecting ? onDownloadSelected : onDownloadAll}
        >
          <Icon icon={mdiDownloadOutline} size="18" aria-hidden={true} />
          {selecting
            ? $t('frameleaf_public_download_selected', { values: { count: selectedCount } })
            : $t('frameleaf_public_download_all')}
        </Button>
      {/if}
    </div>
  {/snippet}

  {#snippet belowHeader()}
    {#if selecting && !noSelectBar}
      <div class="pv-selectbar" role="toolbar" aria-label={$t('frameleaf_public_selection')}>
        <span aria-live="polite"
          >{$t('frameleaf_public_selected_of', { values: { count: selectedCount, total: count } })}</span
        >
        <Button onclick={onSelectAll}>{$t('select_all')}</Button>
        <Button disabled={selectedCount === 0} onclick={onClear}>{$t('clear')}</Button>
        {#if addOffer === 'add'}
          <Button disabled={selectedCount === 0} onclick={onAddToLibrary}>
            <Icon icon={mdiImagePlusOutline} size="18" aria-hidden={true} />
            {$t('frameleaf_bulk_add_to_library')}
          </Button>
          <p class="pv-note">{$t('frameleaf_add_to_library_note')}</p>
        {:else if addOffer === 'downloads-off'}
          <p class="pv-note">{$t('frameleaf_add_to_library_downloads_off')}</p>
        {/if}
      </div>
    {/if}
    {#if sharedLink.allowDownload}
      <!-- PublicViewer.jsx:401-427: the archive job strip under the header, not the Downloads panel. -->
      <PublicDownloadStrip />
    {/if}
  {/snippet}

  {@render children()}
</PublicShellFrame>

<style>
  .pv-title {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--fl-space-1);
    min-width: 12rem;
  }
  .pv-title h1 {
    margin: 0;
    overflow: hidden;
    font-size: 1.125rem;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pv-title > span {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .pv-avatar {
    display: inline-grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .pv-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-2);
  }
  .pv-visitor {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: 0.25rem 0.625rem 0.25rem 0.25rem;
    border-radius: 999px;
    background: var(--fl-raised);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    line-height: 1.2;
  }
  .pv-visitor-name {
    max-width: 10rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* sharing.css phone header: brand and actions share the first row, the title runs full width under them. */
  @media (max-width: 700px) {
    .pv-title {
      flex-basis: 100%;
      order: 3;
      min-width: 0;
    }
    .pv-actions {
      flex-wrap: nowrap;
      margin-inline-start: auto;
      gap: var(--fl-space-2);
    }
    /* Visually hidden, still the button's name. */
    .pv-label {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
  }
  .pv-selectbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid var(--fl-border);
    background: var(--fl-panel);
    font-size: var(--fl-font-small);
  }
  .pv-selectbar > span {
    flex: 1;
  }
  .pv-note {
    flex-basis: 100%;
    margin: 0;
    color: var(--fl-muted);
  }
</style>
