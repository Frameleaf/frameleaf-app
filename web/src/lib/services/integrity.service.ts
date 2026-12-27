import {
  clearIntegrityReports,
  createJob,
  deleteIntegrityReport,
  dismissIntegrityReport,
  IntegrityReport,
  ManualJobName,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

const INTEGRITY_REPORT_CONFIG = {
  [IntegrityReport.UntrackedFile]: {
    bulkJob: ManualJobName.IntegrityUntrackedFilesDeleteAll,
    bulkActionKey: 'admin.frameleaf_maintenance_report_act_untracked',
    bulkActionLabelKey: 'admin.frameleaf_maintenance_report_act_untracked_label',
    // no count: the list also holds photos, which stay
    bulkTitleKey: 'admin.frameleaf_maintenance_report_act_untracked',
    bulkPromptKey: 'admin.frameleaf_maintenance_report_delete_untracked',
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_untracked',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_untracked_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_untracked',
  },
  [IntegrityReport.MissingFile]: {
    bulkJob: ManualJobName.IntegrityMissingFilesDeleteAll,
    bulkActionKey: 'admin.frameleaf_maintenance_report_act_trash',
    bulkActionLabelKey: 'admin.frameleaf_maintenance_report_act_trash_label',
    bulkTitleKey: 'admin.frameleaf_maintenance_report_act_trash_title',
    bulkPromptKey: 'admin.frameleaf_maintenance_report_act_missing',
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_trash',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_trash_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_trash',
  },
  [IntegrityReport.ChecksumMismatch]: {
    bulkJob: ManualJobName.IntegrityChecksumMismatchDeleteAll,
    bulkActionKey: 'admin.frameleaf_maintenance_report_act_trash',
    bulkActionLabelKey: 'admin.frameleaf_maintenance_report_act_trash_label',
    bulkTitleKey: 'admin.frameleaf_maintenance_report_act_trash_title',
    bulkPromptKey: 'admin.frameleaf_maintenance_report_act_checksum',
    findingActionKey: 'admin.frameleaf_maintenance_finding_act_trash',
    findingTitleKey: 'admin.frameleaf_maintenance_finding_act_trash_title',
    findingPromptKey: 'admin.frameleaf_maintenance_finding_delete_trash',
  },
} as const satisfies Record<
  IntegrityReport,
  {
    bulkJob: ManualJobName;
    bulkActionKey: string;
    bulkActionLabelKey: string;
    bulkTitleKey: string;
    bulkPromptKey: string;
    findingActionKey: string;
    findingTitleKey: string;
    findingPromptKey: string;
  }
>;

/** Translation key for the destructive bulk action label of an integrity check. */
export const integrityActionKey = (reportType: IntegrityReport) => INTEGRITY_REPORT_CONFIG[reportType].bulkActionKey;

/** Translation key for the accessible label of the destructive bulk action. */
export const integrityActionLabelKey = (reportType: IntegrityReport) =>
  INTEGRITY_REPORT_CONFIG[reportType].bulkActionLabelKey;

/** Translation key for the destructive action label of a single finding. */
export const integrityFindingActionKey = (reportType: IntegrityReport) =>
  INTEGRITY_REPORT_CONFIG[reportType].findingActionKey;

/** Queue a destructive bulk cleanup job for all findings of an integrity check after confirmation. */
export const handleRemoveAllIntegrityReportItems = async (reportType: IntegrityReport, count = 0): Promise<void> => {
  const $t = await getFormatter();
  const config = INTEGRITY_REPORT_CONFIG[reportType];

  const confirmed = await confirmFrameleaf({
    title: $t(config.bulkTitleKey, { values: { count } }),
    prompt: $t(config.bulkPromptKey),
    confirmText: $t(config.bulkActionKey),
    danger: true,
  });

  if (!confirmed) {
    return;
  }

  eventManager.emit('IntegrityReportDeleteStatus', { type: reportType, isDeleting: true });
  try {
    await createJob({ jobCreateDto: { name: config.bulkJob } });
    toastManager.success($t('admin.job_created'));
    eventManager.emit('IntegrityReportDeleted', { type: reportType });
  } catch (error) {
    handleError(error, $t('failed_to_delete_file'));
    eventManager.emit('IntegrityReportDeleteStatus', { type: reportType, isDeleting: false });
  }
};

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
