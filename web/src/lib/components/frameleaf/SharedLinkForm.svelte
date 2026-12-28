<script lang="ts">
  import Dialog from './Dialog.svelte';
  import SharedLinkFormBody from './SharedLinkFormBody.svelte';
  import type { SharedLinkResponseDto, SharedLinkType } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  /**
   * Create or edit a shared link in a dialog of its own: the design's `SharedLinkForm`
   * (`SharedLinkForm.jsx:88-509`). The fields, the rules between them and the "Link ready" step
   * live in `SharedLinkFormBody`, which the share sheet also shows in place.
   *
   * The form is the design's wide dialog, fields beside the preview card. Creating ends on the
   * "Link ready" step (address, Copy, QR code, Open) in the same dialog, at the ordinary width;
   * editing saves and closes.
   */
  let {
    open = $bindable(false),
    target,
    link,
    onClosed,
  }: {
    open?: boolean;
    target?: {
      type: SharedLinkType;
      albumId?: string;
      assetIds?: string[];
      name: string;
      /** For an album, the items its preview shows (its cover), since the form does not load the album. */
      previewAssetIds?: string[];
      /** For an album, how many items it holds. */
      count?: number;
      isSpace?: boolean;
    };
    link?: SharedLinkResponseDto;
    /** Called once the form (or its "Link ready" step) has closed. */
    onClosed?: () => void;
  } = $props();

  const ids = $props.id();
  const formId = `${ids}-form`;
  const editing = $derived(!!link);
  /**
   * The link just created: the dialog shows the "Link ready" step while it is set. It stays set
   * while the dialog leaves, so the step does not turn back into the form on its way out; the form
   * body clears it the next time it opens.
   */
  let created = $state<SharedLinkResponseDto | undefined>();
  let saving = $state(false);
  /** FL-887: the form is making or editing an upload-only link. */
  let uploadOnly = $state(false);

  let wasOpen = false;
  $effect(() => {
    if (!open && wasOpen) {
      onClosed?.();
    }
    wasOpen = open;
  });
</script>

<!-- One dialog for both steps: swapping dialogs would close the first and, with it, the whole form. -->
<Dialog
  title={created
    ? created.uploadOnly
      ? $t('frameleaf_upload_link.created_title')
      : $t('frameleaf_sharing.link_ready_title')
    : editing
      ? $t('frameleaf_sharing.edit_shared_link_title')
      : uploadOnly
        ? $t('frameleaf_upload_link.create_title')
        : $t('frameleaf_sharing.create_shared_link_title')}
  closeLabel={$t('close')}
  wide={!created}
  bind:open
>
  <SharedLinkFormBody
    active={open}
    {target}
    {link}
    {formId}
    bind:created
    bind:saving
    bind:uploadOnly
    onSaved={() => (open = false)}
  />
  {#snippet actions()}
    {#if created}
      <button type="button" class="button primary" onclick={() => (open = false)}>{$t('done')}</button>
    {:else}
      <button type="button" class="button" onclick={() => (open = false)}>{$t('cancel')}</button>
      <button type="submit" form={formId} class="button primary" disabled={saving}>
        {editing ? $t('save') : uploadOnly ? $t('frameleaf_upload_link.create') : $t('create_link')}
      </button>
    {/if}
  {/snippet}
</Dialog>
