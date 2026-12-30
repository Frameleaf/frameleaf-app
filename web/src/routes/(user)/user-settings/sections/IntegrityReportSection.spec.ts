import { IntegrityReport, IntegrityReportFileKind, ManualJobName } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../../i18n/en.json';
import IntegrityReportSection from './IntegrityReportSection.svelte';

const handleCreateJob = vi.fn();
vi.mock('$lib/services/job.service', () => ({ handleCreateJob: (...args: unknown[]) => handleCreateJob(...args) }));

const finding = (id: string) => ({
  id,
  path: `/data/upload/${id}.png`,
  assetId: null,
  type: IntegrityReport.UntrackedFile,
  originalFileName: null,
  fileKind: IntegrityReportFileKind.Photo,
  ownerId: null,
  ownerName: null,
  viewable: true,
});

const queue = (waiting = 0) =>
  ({
    name: 'integrityCheck',
    isPaused: false,
    hasUnfinishedWork: waiting > 0,
    statistics: { active: 0, waiting, delayed: 0, paused: 0, completed: 0, failed: 0 },
  }) as never;
const idle = queue();

describe('IntegrityReportSection (FL-81)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getQueue.mockResolvedValue(idle);
  });

  it('re-reads the findings after "Recheck findings" even when the refresh finishes between polls', async () => {
    sdkMock.getIntegrityReport.mockResolvedValueOnce({ items: [finding('a')] }).mockResolvedValue({ items: [] });
    handleCreateJob.mockResolvedValue(true);

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 5 });
    expect(await screen.findByText('/data/upload/a.png')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.admin.frameleaf_maintenance_report_recheck }));

    expect(handleCreateJob).toHaveBeenCalledWith({ name: ManualJobName.IntegrityUntrackedFilesRefresh });
    await waitFor(() => expect(screen.queryByText('/data/upload/a.png')).not.toBeInTheDocument());
    expect(sdkMock.getIntegrityReport).toHaveBeenLastCalledWith({ $type: IntegrityReport.UntrackedFile });
  });

  it('waits while the refresh is still queued behind other work', async () => {
    sdkMock.getIntegrityReport.mockResolvedValueOnce({ items: [finding('a')] }).mockResolvedValue({ items: [] });
    sdkMock.getQueue.mockResolvedValue(queue(1));
    handleCreateJob.mockResolvedValue(true);

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 5 });
    expect(await screen.findByText('/data/upload/a.png')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.admin.frameleaf_maintenance_report_recheck }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sdkMock.getIntegrityReport).toHaveBeenCalledTimes(1);

    sdkMock.getQueue.mockResolvedValue(idle);
    await waitFor(() => expect(screen.queryByText('/data/upload/a.png')).not.toBeInTheDocument());
  });

  it('keeps the loaded findings when the refresh job could not be created', async () => {
    sdkMock.getIntegrityReport.mockResolvedValue({ items: [finding('a')] });
    handleCreateJob.mockResolvedValue(undefined);

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 5 });
    expect(await screen.findByText('/data/upload/a.png')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.admin.frameleaf_maintenance_report_recheck }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sdkMock.getIntegrityReport).toHaveBeenCalledTimes(1);
  });

  it('keeps watching the queue after one poll fails', async () => {
    sdkMock.getIntegrityReport.mockResolvedValueOnce({ items: [finding('a')] }).mockResolvedValue({ items: [] });
    sdkMock.getQueue.mockRejectedValueOnce(new Error('restarting')).mockResolvedValue(idle);
    handleCreateJob.mockResolvedValue(true);

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 5 });
    expect(await screen.findByText('/data/upload/a.png')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.admin.frameleaf_maintenance_report_recheck }));

    await waitFor(() => expect(screen.queryByText('/data/upload/a.png')).not.toBeInTheDocument());
  });

  it('loads the next page of findings with the cursor', async () => {
    sdkMock.getIntegrityReport
      .mockResolvedValueOnce({ items: [finding('a')], nextCursor: 'next' })
      .mockResolvedValueOnce({ items: [finding('b')] });

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 60_000 });
    await fireEvent.click(await screen.findByRole('button', { name: en.load_more }));

    expect(await screen.findByText('/data/upload/b.png')).toBeInTheDocument();
    expect(screen.getByText('/data/upload/a.png')).toBeInTheDocument();
    expect(sdkMock.getIntegrityReport).toHaveBeenLastCalledWith({
      $type: IntegrityReport.UntrackedFile,
      cursor: 'next',
    });
    expect(screen.queryByRole('button', { name: en.load_more })).not.toBeInTheDocument();
  });

  it('offers "Clear this list" and "Remove from list" before the destructive actions (FL-366)', async () => {
    sdkMock.getIntegrityReport.mockResolvedValue({ items: [finding('a'), finding('b')] });
    sdkMock.clearIntegrityReports.mockResolvedValue({ cleared: 2 });
    sdkMock.dismissIntegrityReport.mockResolvedValue(undefined as never);

    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 60_000 });
    expect(await screen.findByRole('heading', { name: 'Files not in a library report' })).toBeInTheDocument();

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove from list /data/upload/a.png' }));
    expect(sdkMock.dismissIntegrityReport).toHaveBeenCalledWith({ id: 'a' });
    await waitFor(() => expect(screen.queryByText('/data/upload/a.png')).not.toBeInTheDocument());
    expect(sdkMock.deleteIntegrityReport).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Clear this list' }));
    expect(sdkMock.clearIntegrityReports).toHaveBeenCalledWith({ $type: IntegrityReport.UntrackedFile });
    await waitFor(() => expect(screen.queryByText('/data/upload/b.png')).not.toBeInTheDocument());
    expect(sdkMock.createJob).not.toHaveBeenCalled();
  });

  it.each([
    [IntegrityReport.UntrackedFile, 'Open Photos Found on the Drive', 'section=found-files', /^Delete file /],
    [IntegrityReport.MissingFile, 'Open Damaged and Missing Files', 'section=files', /^Move to Trash /],
    [IntegrityReport.ChecksumMismatch, 'Open Damaged and Missing Files', 'section=files', /^Move to Trash /],
  ])('%s: acts on one file at a time, and leads to the pictures (FL-2465)', async (type, link, href, single) => {
    sdkMock.getIntegrityReport.mockResolvedValue({ items: [{ ...finding('a'), type }] });
    render(IntegrityReportSection, { type, pollMs: 60_000 });
    expect(await screen.findByText('/data/upload/a.png')).toBeInTheDocument();

    expect(screen.getAllByRole('button', { name: /delete|trash/i })).toEqual([
      screen.getByRole('button', { name: single }),
    ]);
    expect(screen.getByRole('link', { name: link })).toHaveAttribute('href', expect.stringContaining(href));
  });

  it('FL-2468: shows each file’s kind and a lock in place of Download and Delete for another account’s file', async () => {
    sdkMock.getIntegrityReport.mockResolvedValue({
      items: [
        { ...finding('a'), path: '/photos/library/taylor/DSC_1180.NEF.xmp', fileKind: IntegrityReportFileKind.Sidecar },
        {
          ...finding('b'),
          path: '/photos/upload/mia/IMG_9002.jpg',
          fileKind: IntegrityReportFileKind.Photo,
          ownerId: 'u-mia',
          ownerName: 'Mia',
          viewable: false,
        },
      ],
    });
    render(IntegrityReportSection, { type: IntegrityReport.UntrackedFile, pollMs: 60_000 });

    expect(await screen.findByText('XMP file')).toBeInTheDocument();
    expect(screen.getByText('Photo')).toBeInTheDocument();
    expect(screen.getByText('Mia’s')).toBeInTheDocument();

    // Own file has Download, Remove from list, and Delete file
    expect(screen.getByRole('link', { name: 'Download /photos/library/taylor/DSC_1180.NEF.xmp' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Delete file /photos/library/taylor/DSC_1180.NEF.xmp' }),
    ).toBeInTheDocument();

    // Another account's file has a lock in place of Download and Delete, while keeping Remove from list
    expect(screen.queryByRole('link', { name: 'Download /photos/upload/mia/IMG_9002.jpg' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete file /photos/upload/mia/IMG_9002.jpg' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Remove from list /photos/upload/mia/IMG_9002.jpg' }),
    ).toBeInTheDocument();
  });
});
