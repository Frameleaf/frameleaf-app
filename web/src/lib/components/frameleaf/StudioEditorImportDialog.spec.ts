import type { StudioEditorImportDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import StudioEditorImportDialog from './StudioEditorImportDialog.svelte';

const checked = (name: string) =>
  ({
    id: 'check',
    status: 'completed',
    progress: 100,
    check: {
      source: 'finalcut',
      media: [],
      timelines: [{ index: 0, name, clips: 1, transitions: 0, titles: 0, sound: 0, markers: 0, notes: [] }],
    },
  }) as unknown as StudioEditorImportDto;
const running = { id: 'check', status: 'preparing', progress: 10 } as unknown as StudioEditorImportDto;

const chooseProject = async (name: string) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"][accept*=".fcpxml"]')!;
  await fireEvent.change(input, { target: { files: [new File(['x'], name)] } });
  await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_studio_editor_import_check_button' }));
};

describe('importing a project from another editor', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sdkMock.getStudioEditorImport.mockReset();
    sdkMock.isHttpError.mockImplementation((error) => (error as { name?: string })?.name === 'HttpError');
    sdkMock.uploadStudioEditorImportFile.mockResolvedValue({ id: 'upload' } as never);
    sdkMock.createStudioEditorImport.mockResolvedValue(running as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps following the check when one read of it fails', async () => {
    sdkMock.getStudioEditorImport
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue(checked('Lake day') as never);
    render(StudioEditorImportDialog, { open: true, onBundle: vi.fn(), onOpenProject: vi.fn() });
    await chooseProject('Lake day.fcpxml');
    await vi.advanceTimersByTimeAsync(1600);
    expect(await screen.findByText('frameleaf_studio_editor_import_projects')).toBeInTheDocument();
  });

  it('stops when the check is gone', async () => {
    const gone = { name: 'HttpError', status: 404, data: null };
    sdkMock.getStudioEditorImport.mockRejectedValue(gone);
    render(StudioEditorImportDialog, { open: true, onBundle: vi.fn(), onOpenProject: vi.fn() });
    await chooseProject('Lake day.fcpxml');
    await waitFor(() => expect(sdkMock.getStudioEditorImport).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sdkMock.getStudioEditorImport).toHaveBeenCalledTimes(1);
  });

  it('shows nothing of a check that was closed before it finished', async () => {
    let finish!: (job: StudioEditorImportDto) => void;
    sdkMock.getStudioEditorImport.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never);
    const { rerender } = render(StudioEditorImportDialog, { open: true, onBundle: vi.fn(), onOpenProject: vi.fn() });
    await chooseProject('Lake day.fcpxml');
    await waitFor(() => expect(sdkMock.getStudioEditorImport).toHaveBeenCalled());
    await rerender({ open: false });
    await vi.advanceTimersByTimeAsync(1000);
    await rerender({ open: true });
    finish({ ...running, status: 'failed' } as StudioEditorImportDto);
    await vi.advanceTimersByTimeAsync(100);
    expect(screen.getByText('frameleaf_studio_editor_import_pick_intro')).toBeInTheDocument();
    expect(screen.queryByText('frameleaf_studio_editor_import_projects')).toBeNull();
  });
});
