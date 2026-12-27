import { IntegrityReport } from '@frameleaf/sdk';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import {
  handleClearIntegrityReports,
  handleDismissIntegrityReport,
  handleRemoveIntegrityReportItem,
} from '$lib/services/integrity.service';

const confirmFrameleaf = vi.fn();
const toastSuccess = vi.fn();
vi.mock('@frameleaf/ui', async (original) => ({
  ...(await original<object>()),
  toastManager: { success: (...args: unknown[]) => toastSuccess(...args) },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: (...args: unknown[]) => confirmFrameleaf(...args) }));
// the keys themselves, so the test reads which wording each check gets
// The rest of the module stays real: the date helper's stores load through it (FL-1805).
vi.mock('$lib/utils/i18n', async (original) => ({
  ...(await original<typeof import('$lib/utils/i18n')>()),
  getFormatter: () => (key: string, options?: { values?: Record<string, unknown> }) =>
    options?.values ? `${key} ${JSON.stringify(options.values)}` : key,
}));

describe('integrity actions', () => {
  beforeEach(() => {
    confirmFrameleaf.mockReset();
    // declined, so nothing is deleted or queued
    confirmFrameleaf.mockResolvedValue(false);
  });

  it('names the action on one finding the same way', async () => {
    await handleRemoveIntegrityReportItem('finding-1', IntegrityReport.UntrackedFile);
    expect(confirmFrameleaf).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'admin.frameleaf_maintenance_finding_act_untracked_title',
        confirmText: 'admin.frameleaf_maintenance_finding_act_untracked',
      }),
    );
    await handleRemoveIntegrityReportItem('finding-2', IntegrityReport.MissingFile);
    expect(confirmFrameleaf).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'admin.frameleaf_maintenance_finding_act_trash_title',
        confirmText: 'admin.frameleaf_maintenance_finding_act_trash',
      }),
    );
  });

  it('"Clear this list" forgets one check\'s findings without asking, and says nothing was deleted', async () => {
    sdkMock.clearIntegrityReports.mockResolvedValue({ cleared: 14 });
    const emit = vi.spyOn(eventManager, 'emit');

    expect(await handleClearIntegrityReports(IntegrityReport.UntrackedFile)).toBe(14);

    expect(confirmFrameleaf).not.toHaveBeenCalled();
    expect(sdkMock.clearIntegrityReports).toHaveBeenCalledWith({ $type: IntegrityReport.UntrackedFile });
    expect(sdkMock.createJob).not.toHaveBeenCalled();
    expect(sdkMock.deleteIntegrityReport).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('IntegrityReportDeleted', { type: IntegrityReport.UntrackedFile });
    expect(toastSuccess).toHaveBeenCalledWith('frameleaf_care_list_cleared {"count":14}');
  });

  it('"Remove from list" forgets one finding and leaves its file alone', async () => {
    sdkMock.dismissIntegrityReport.mockResolvedValue(undefined as never);
    const emit = vi.spyOn(eventManager, 'emit');

    expect(await handleDismissIntegrityReport('finding-1')).toBe(true);

    expect(confirmFrameleaf).not.toHaveBeenCalled();
    expect(sdkMock.dismissIntegrityReport).toHaveBeenCalledWith({ id: 'finding-1' });
    expect(sdkMock.deleteIntegrityReport).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('IntegrityReportDeleted', { id: 'finding-1' });
    expect(toastSuccess).toHaveBeenCalledWith('frameleaf_care_list_removed');
  });
});
