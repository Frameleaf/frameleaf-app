<script lang="ts">
  import MaintenanceBackupList from '$lib/components/frameleaf/MaintenanceBackupList.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface SelectBackupProps {
    previous: () => void;
    end: () => void;
    expectedVersion: string;
  }

  let { previous, end, expectedVersion }: SelectBackupProps = $props();
</script>

<div class="auth-card">
  <div class="auth-heading">
    <h1>{$t('frameleaf_maintenance_restore_from_backup')}</h1>
  </div>

  <div class="backup-scroll">
    <MaintenanceBackupList {expectedVersion} />
  </div>

  <div class="maint-actions">
    <button type="button" class="button" onclick={end}>{$t('cancel')}</button>
    <button type="button" class="button" onclick={previous}>
      <Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />
      {$t('back')}
    </button>
  </div>
</div>

<style>
  .backup-scroll {
    max-height: 30rem;
    overflow: auto;
  }

  .button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
</style>
