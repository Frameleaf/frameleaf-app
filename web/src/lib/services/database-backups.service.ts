import {
  deleteDatabaseBackup,
  getBaseUrl,
  MaintenanceAction,
  setMaintenanceMode,
  type DatabaseBackupUploadDto,
} from '@frameleaf/sdk';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { uploadRequest } from '$lib/utils';
import { openFilePicker } from '$lib/utils/file-uploader';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const emitBackupDeletionState = (filenames: string[], isDeleting: boolean) => {
  for (const filename of filenames) {
    eventManager.emit('BackupDeleteStatus', { filename, isDeleting });
  }
};

/**
 * Trigger a database restore in maintenance mode. Callers are responsible for
 * collecting explicit administrator confirmation prior to invoking this action.
 */
export const restoreDatabaseBackup = async (
  filename: string,
  { keepSafetyBackup }: { keepSafetyBackup?: boolean } = {},
): Promise<void> => {
  const $t = await getFormatter();

  try {
    await setMaintenanceMode({
      setMaintenanceModeDto: {
        action: MaintenanceAction.RestoreDatabase,
        restoreBackupFilename: filename,
        keepSafetyBackup,
      },
    });
  } catch (error) {
    handleError(error, $t('admin.maintenance_start_error'));
  }
};

/** Prompt for confirmation and delete one or more stored database backups. */
export const handleDeleteDatabaseBackup = async ({ date }: { date: string }, ...filenames: string[]): Promise<void> => {
  const $t = await getFormatter();
  const confirmed = await confirmFrameleaf({
    title: $t('admin.frameleaf_maintenance_backup_delete_title'),
    prompt: $t('admin.frameleaf_maintenance_backup_delete_body', { values: { date } }),
    confirmText: $t('admin.frameleaf_maintenance_backup_delete_action'),
    danger: true,
  });

  if (!confirmed) {
    return;
  }

  emitBackupDeletionState(filenames, true);
  try {
    await deleteDatabaseBackup({ databaseBackupDeleteDto: { backups: filenames } });
    for (const filename of filenames) {
      eventManager.emit('BackupDeleted', { filename });
    }
  } catch (error) {
    handleError(error, $t('admin.maintenance_delete_error'));
    emitBackupDeletionState(filenames, false);
  }
};

export const handleDownloadDatabaseBackup = (filename: string): void => {
  location.assign(`${getBaseUrl()}/admin/database-backups/${filename}`);
};

export const handleUploadDatabaseBackup = async (): Promise<void> => {
  const $t = await getFormatter();

  try {
    const [selectedFile] = await openFilePicker({ multiple: false });
    if (!selectedFile) {
      return;
    }

    const payload = new FormData();
    payload.append('file', selectedFile);

    await uploadRequest<DatabaseBackupUploadDto>({
      url: `${getBaseUrl()}/admin/database-backups/upload`,
      data: payload,
      onUploadProgress(progressEvent) {
        eventManager.emit('BackupUpload', {
          progress: progressEvent.loaded / progressEvent.total,
          isComplete: false,
        });
      },
    });

    eventManager.emit('BackupUpload', { progress: 1, isComplete: true });
  } catch (error) {
    handleError(error, $t('admin.maintenance_upload_backup_error'));
  } finally {
    eventManager.emit('BackupUpload', { progress: -1, isComplete: false });
  }
};
