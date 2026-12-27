import { clearIntegrityReports, deleteIntegrityReport, dismissIntegrityReport, IntegrityReport } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

/** FL-2465: one finding at a time; nothing acts on a whole list, which may hold somebody's only copies. */
const INTEGRITY_REPORT_CONFIG = {
  [IntegrityReport.UntrackedFile]: {
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_untracked',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_untracked_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_untracked',
  },
  [IntegrityReport.MissingFile]: {
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_trash',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_trash_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_trash',
  },
  [IntegrityReport.ChecksumMismatch]: {
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_trash',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_trash_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_trash',
  },
} as const satisfies Record<
  IntegrityReport,
  {
    findingActionKey: string;
    findingTitleKey: string;
    findingPromptKey: string;
  }
>;

/** Translation key for the destructive action label of a single finding. */
export const integrityFindingActionKey = (reportType: IntegrityReport) =>
  INTEGRITY_REPORT_CONFIG[reportType].findingActionKey;

/** Delete or trash a single integrity finding after confirmation. */
export const handleRemoveIntegrityReportItem = async (reportId: string, reportType: IntegrityReport): Promise<void> => {
  const $t = await getFormatter();
  const config = INTEGRITY_REPORT_CONFIG[reportType];

  const confirmed = await confirmFrameleaf({
    title: $t(config.findingTitleKey),
    prompt: $t(config.findingPromptKey),
    confirmText: $t(config.findingActionKey),
    danger: true,
  });

  if (!confirmed) {
    return;
  }

  eventManager.emit('IntegrityReportDeleteStatus', { id: reportId, isDeleting: true });
  try {
    await deleteIntegrityReport({ id: reportId });
    eventManager.emit('IntegrityReportDeleted', { id: reportId });
  } catch (error) {
    handleError(error, $t('failed_to_delete_file'));
    eventManager.emit('IntegrityReportDeleteStatus', { id: reportId, isDeleting: false });
  }
};

/** Clear all stored findings for a check without modifying any media or disk files. */
export const handleClearIntegrityReports = async (reportType: IntegrityReport): Promise<number | undefined> => {
  const $t = await getFormatter();

  try {
    const { cleared } = await clearIntegrityReports({ $type: reportType });
    eventManager.emit('IntegrityReportDeleted', { type: reportType });
    toastManager.success($t('frameleaf_care_list_cleared', { values: { count: cleared } }));
    return cleared;
  } catch (error) {
    handleError(error, $t('frameleaf_care_list_clear_failed'));
  }
};

/** Dismiss a single integrity finding without modifying its underlying file or asset. */
export const handleDismissIntegrityReport = async (reportId: string): Promise<boolean | undefined> => {
  const $t = await getFormatter();

  try {
    await dismissIntegrityReport({ id: reportId });
    eventManager.emit('IntegrityReportDeleted', { id: reportId });
    toastManager.success($t('frameleaf_care_list_removed'));
    return true;
  } catch (error) {
    handleError(error, $t('frameleaf_care_list_remove_failed'));
  }
};
