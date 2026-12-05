<script lang="ts">
  /**
   * Maintenance → Database backups → Recovery readiness (FL-71 CC-9): the template's recovery review
   * (`CommandCenter.jsx:2362-2375`, stages Metadata · Originals · Restore drill) on the server's record
   * of restore tests (`getBackupRestoreVerification`). An administrator restores a backup into an
   * isolated destination, checks it, then records which parts restored; the Overview's "Prove your
   * backup can restore" (`CommandCenter.jsx:1790-1800`) reads the same record. Recording is a
   * statement by the administrator, not a check the server runs, and the dialog says so.
   */
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getBackupRestoreVerification,
    recordBackupRestoreVerification,
    type BackupRestoreVerificationResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiBackupRestore } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let verification = $state<BackupRestoreVerificationResponseDto>();
  let failed = $state(false);
  let open = $state(false);
  let metadata = $state(false);
  let originals = $state(false);
  let working = $state(false);

  onMount(() => {
    getBackupRestoreVerification()
      .then((result) => (verification = result))
      .catch(() => (failed = true));
  });

  const when = (value: string) => formatDateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }, $locale);
  const proved = (value: string | null) =>
    value
      ? $t('admin.frameleaf_restore_test_proved', { values: { date: when(value) } })
      : $t('admin.frameleaf_restore_test_not_recorded');

  const start = () => {
    metadata = false;
    originals = false;
    open = true;
  };

  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    if (working || !(metadata || originals)) {
      return;
    }
    working = true;
    try {
      verification = await recordBackupRestoreVerification({
        backupRestoreVerificationRecordDto: { metadata, originals },
      });
      open = false;
    } catch (error) {
      handleError(error, $t('errors.something_went_wrong'));
    } finally {
      working = false;
    }
  };
</script>

<section class="restore-test" aria-labelledby="fl-restore-test-title">
  <header>
    <div>
      <h2 id="fl-restore-test-title">{$t('admin.frameleaf_restore_test_title')}</h2>
      <p>{$t('admin.frameleaf_restore_test_intro')}</p>
    </div>
    <Button onclick={start} disabled={!verification}>
      <Icon icon={mdiBackupRestore} size="16" aria-hidden={true} />
      {$t('admin.frameleaf_restore_test_record')}
    </Button>
  </header>
  {#if failed}
    <p role="alert">{$t('frameleaf_cc_load_failed')}</p>
  {:else if verification}
    <dl>
      <div>
        <dt>{$t('frameleaf_backup_cover_data')}</dt>
        <dd>{proved(verification.metadataVerifiedAt)}</dd>
      </div>
      <div>
        <dt>{$t('admin.frameleaf_restore_test_originals')}</dt>
        <dd>{proved(verification.originalsVerifiedAt)}</dd>
      </div>
      <div>
        <dt>{$t('admin.frameleaf_restore_test_next')}</dt>
        <dd>
          {verification.overdue
            ? $t('admin.frameleaf_restore_test_due_now')
            : $t('admin.frameleaf_restore_test_due', { values: { date: when(verification.dueAt!) } })}
        </dd>
      </div>
    </dl>
    {#if verification.verifiedBy}
      <p class="muted">
        {$t('admin.frameleaf_restore_test_recorded_by', { values: { name: verification.verifiedBy.name } })}
      </p>
    {/if}
  {:else}
    <div role="status" aria-busy="true">
      <span class="sr-only">{$t('loading')}</span>
      <Skeleton variant="text" lines={2} />
    </div>
  {/if}
</section>

<Dialog title={$t('admin.frameleaf_restore_test_record')} closeLabel={$t('close')} bind:open>
  <form onsubmit={save}>
    <p>{$t('admin.frameleaf_restore_test_steps')}</p>
    <label>
      <input type="checkbox" bind:checked={metadata} disabled={working} />
      {$t('admin.frameleaf_restore_test_metadata_check')}
    </label>
    <label>
      <input type="checkbox" bind:checked={originals} disabled={working} />
      {$t('admin.frameleaf_restore_test_originals_check')}
    </label>
    <p class="muted">
      {$t('admin.frameleaf_restore_test_statement', { values: { days: verification?.intervalDays ?? 90 } })}
    </p>
    <footer>
      <Button type="button" disabled={working} onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button type="submit" variant="primary" disabled={working || !(metadata || originals)}>
        {$t('admin.frameleaf_restore_test_save')}
      </Button>
    </footer>
  </form>
</Dialog>

<style>
  /* Maintenance.jsx `.mt-card`, as the backups card above it. */
  /* FL-1870: the card sits among settings-kit cards on Backup › Restore, so it takes their inner
     margin and text sizes instead of its own tighter, smaller ones. */
  .restore-test {
    margin-top: var(--fl-space-4);
    padding: var(--fl-space-5) var(--fl-space-6);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--fl-space-4);
    margin-bottom: var(--fl-space-3);
  }
  h2 {
    margin: 0 0 var(--fl-space-1);
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.1px;
  }
  header > div:first-child {
    flex: 1 1 320px;
    min-width: 0;
  }
  header p,
  .muted {
    max-width: 640px;
    margin: 0;
    font-size: var(--fl-font-callout);
    line-height: 1.5;
    color: var(--fl-muted);
  }
  .muted {
    margin-top: var(--fl-space-3);
  }
  dl {
    display: grid;
    margin: 0;
    font-size: var(--fl-font-callout);
  }
  dl div {
    padding: var(--fl-space-3) 0;
    border-top: 1px solid var(--fl-border);
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: var(--fl-space-4);
  }
  dt {
    color: var(--fl-muted);
  }
  dd {
    margin: 0;
    text-align: end;
  }
  form {
    display: grid;
    gap: var(--fl-space-3);
    min-width: min(28rem, 100%);
  }
  form p {
    margin: 0;
  }
  label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
</style>
