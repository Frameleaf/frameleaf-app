import type { AdminConfigDto, ServerFeaturesDto } from '@frameleaf/sdk';
import type { ActionItem } from '@frameleaf/ui';
import { mdiContentCopy, mdiDownload, mdiUpload } from '@mdi/js';
import type { MessageFormatter } from 'svelte-i18n';
import { redactConfigForExport } from '$lib/frameleaf/system-config-draft';
import { copyToClipboard, downloadJson } from '$lib/utils';

const SETTINGS_EXPORT_FILENAME = 'frameleaf-settings.json';

const openJsonImportDialog = (onImport: (text: string) => void): void => {
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json';
  fileInput.style.display = 'none';

  const cleanup = () => fileInput.remove();

  fileInput.addEventListener('cancel', cleanup, { once: true });
  fileInput.addEventListener(
    'change',
    () => {
      const selectedFile = fileInput.files?.[0];
      if (!selectedFile) {
        cleanup();
        return;
      }

      selectedFile
        .text()
        .then(onImport)
        .catch((error) => console.error('Error reading the settings file', error))
        .finally(cleanup);
    },
    { once: true },
  );

  document.body.append(fileInput);
  fileInput.click();
};

/**
 * Copy, export, and import actions for administrator settings.
 * Exported configurations always strip credentials, and imports feed into the review draft.
 */
export const getSystemConfigActions = (
  $t: MessageFormatter,
  featureFlags: ServerFeaturesDto,
  config: AdminConfigDto,
  { onImport }: { onImport: (text: string) => void },
) => {
  const CopyToClipboard: ActionItem = {
    title: $t('copy_to_clipboard'),
    description: $t('admin.copy_config_to_clipboard_description'),
    icon: mdiContentCopy,
    onAction: () => copyToClipboard(redactConfigForExport(config)),
    shortcuts: { shift: true, key: 'c' },
  };

  const Download: ActionItem = {
    title: $t('export_as_json'),
    description: $t('admin.export_config_as_json_description'),
    icon: mdiDownload,
    onAction: () => downloadJson(redactConfigForExport(config), SETTINGS_EXPORT_FILENAME),
    shortcuts: [
      { shift: true, key: 's' },
      { shift: true, key: 'd' },
    ],
  };

  const Upload: ActionItem = {
    title: $t('import_from_json'),
    description: $t('admin.import_config_from_json_description'),
    icon: mdiUpload,
    $if: () => !featureFlags.configFile,
    onAction: () => openJsonImportDialog(onImport),
    shortcuts: { shift: true, key: 'u' },
  };

  return { CopyToClipboard, Download, Upload };
};
