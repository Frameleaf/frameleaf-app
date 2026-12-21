<script lang="ts">
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { detectPriorInstall, type MaintenanceDetectInstallResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlert, mdiArrowRight, mdiCheck, mdiClose, mdiRefresh } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  const REQUIRED_FOLDERS = new Set(['profile', 'upload']);

  const FOLDER_LABEL_KEYS: Record<string, Translations> = {
    'encoded-video': 'frameleaf_maintenance_restore_folder_encoded_video',
    library: 'frameleaf_maintenance_restore_folder_library',
    upload: 'frameleaf_maintenance_restore_folder_upload',
    profile: 'frameleaf_maintenance_restore_folder_profile',
    thumbs: 'frameleaf_maintenance_restore_folder_thumbs',
    backups: 'frameleaf_maintenance_restore_folder_backups',
    exports: 'frameleaf_maintenance_restore_folder_exports',
  };

  interface DetectInstallProps {
    next: () => void;
    end: () => void;
  }

  let { next, end }: DetectInstallProps = $props();

  let installInfo = $state<MaintenanceDetectInstallResponseDto | undefined>(undefined);
  let isChecking = $state(false);
  let hasError = $state(false);

  let mounted = true;
  onDestroy(() => {
    mounted = false;
  });

  const isRequiredFolder = (folder: string) => REQUIRED_FOLDERS.has(folder);

  const labelForFolder = (folder: string) => {
    const key = Object.hasOwn(FOLDER_LABEL_KEYS, folder) ? FOLDER_LABEL_KEYS[folder] : undefined;
    return key ? $t(key) : folder;
  };

  const describeAccess = (writable: boolean, readable: boolean) => {
    if (writable) {
      return $t('maintenance_restore_library_folder_pass');
    }
    return readable
      ? $t('maintenance_restore_library_folder_write_fail')
      : $t('maintenance_restore_library_folder_read_fail');
  };

  const runInstallCheck = async () => {
    if (isChecking) {
      return;
    }

    isChecking = true;
    hasError = false;
    const isSameSession = authManager.captureSession();
    const isOwnerActive = () => mounted && isSameSession();

    try {
      const detected = await detectPriorInstall();
      if (isOwnerActive()) {
        installInfo = detected;
      }
    } catch (error) {
      if (isOwnerActive()) {
        hasError = true;
        handleError(error, $t('errors.something_went_wrong'));
      }
    } finally {
      if (mounted) {
        isChecking = false;
        if (!isSameSession()) {
          installInfo = undefined;
          hasError = true;
        }
      }
    }
  };

  onMount(() => {
    void runInstallCheck();
  });
</script>

<div class="auth-card">
  <div class="auth-heading">
    <h1>{$t('frameleaf_maintenance_restore_library')}</h1>
    <p>{$t('frameleaf_maintenance_restore_library_description')}</p>
  </div>

  {#if installInfo}
    <ul class="storage-checks">
      {#each installInfo.storage as entry (entry.folder)}
        <li data-tone={entry.writable ? 'ok' : 'error'}>
          <Icon icon={entry.writable ? mdiCheck : mdiClose} size="18" aria-hidden={true} />
          <span>{labelForFolder(entry.folder)} ({describeAccess(entry.writable, entry.readable)})</span>
        </li>
      {/each}

      {#each installInfo.storage as entry (entry.folder)}
        {#if entry.folder !== 'backups'}
          {@const needsFiles = isRequiredFolder(entry.folder)}
          <li data-tone={entry.files ? 'ok' : needsFiles ? 'error' : 'warning'}>
            <Icon icon={entry.files ? mdiCheck : needsFiles ? mdiClose : mdiAlert} size="18" aria-hidden={true} />
            <span>
              {#if entry.files}
                {$t('maintenance_restore_library_folder_has_files', {
                  values: { folder: labelForFolder(entry.folder), count: entry.files },
                })}
              {:else}
                {$t('maintenance_restore_library_folder_no_files', {
                  values: { folder: labelForFolder(entry.folder) },
                })}
                {#if needsFiles}
                  <em>{$t('maintenance_restore_library_hint_missing_files')}</em>
                {/if}
                {#if entry.folder === 'encoded-video' || entry.folder === 'thumbs'}
                  <em>{$t('maintenance_restore_library_hint_regenerate_later')}</em>
                {/if}
                {#if entry.folder === 'library'}
                  <em>{$t('frameleaf_maintenance_restore_library_hint_folders')}</em>
                {/if}
              {/if}
            </span>
          </li>
        {/if}
      {/each}
    </ul>

    {#if !hasError}
      <button type="button" class="button quiet refresh-action" onclick={runInstallCheck} disabled={isChecking}>
        <Icon icon={mdiRefresh} size="18" aria-hidden={true} />
        {$t('refresh')}
      </button>
    {/if}
  {:else if !hasError}
    <p class="hint-copy" role="status">{$t('frameleaf_maintenance_restore_library_loading')}</p>
  {/if}

  {#if hasError}
    <InlineError compact message={$t('errors.something_went_wrong')} onRetry={runInstallCheck} retrying={isChecking} />
  {/if}

  <p class="hint-copy">{$t('frameleaf_maintenance_restore_library_confirm')}</p>

  <div class="maint-actions">
    <button type="button" class="button" onclick={end}>{$t('cancel')}</button>
    <button type="button" class="button primary" onclick={next}>
      {$t('next')}
      <Icon icon={mdiArrowRight} size="18" aria-hidden={true} />
    </button>
  </div>
</div>

<style>
  .storage-checks {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
  }

  .storage-checks li {
    display: grid;
    grid-template-columns: 20px 1fr;
    gap: var(--fl-space-3);
    align-items: start;
  }

  .storage-checks li[data-tone='ok'] :global(svg) {
    color: var(--fl-teal);
  }

  .storage-checks li[data-tone='warning'] :global(svg) {
    color: var(--fl-warning);
  }

  .storage-checks li[data-tone='error'] :global(svg) {
    color: var(--fl-danger);
  }

  .storage-checks em {
    display: block;
    color: var(--fl-muted);
  }

  .hint-copy {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }

  .button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }

  .refresh-action {
    justify-self: start;
  }
</style>
