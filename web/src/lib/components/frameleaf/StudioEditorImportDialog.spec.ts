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

  it('lists stand-ins with thumbnails on the report step (FL-2044)', async () => {
    sdkMock.getStudioEditorImport
      .mockResolvedValueOnce(checked('Summer in the Rockies') as never)
      .mockResolvedValueOnce({
        id: 'build',
        status: 'completed',
        stage: 'build',
        step: 'done',
        progress: 100,
        error: null,
        check: null,
        build: {
          projectId: '0195e2a0-0000-7000-8000-000000000010',
          name: 'Summer in the Rockies',
          source: 'premiere',
          fileName: 'Rockies.prproj',
          timeline: 0,
          notes: [
            {
              code: 'stand-in',
              clip: 'Intro logo',
              what: 'After Effects composition',
              became: 'The matching part of your movie stands in for it; the original clip is underneath, switched off',
              atSeconds: 41,
            },
          ],
          notices: [],
          media: { found: 1, matched: 0, added: 1, placeholders: 0, total: 1 },
          standIns: [
            {
              clip: 'Intro logo',
              what: 'After Effects composition',
              kind: 'after-effects',
              atSeconds: 41,
              assetId: '0195e2a0-0000-4000-8000-000000000901',
            },
          ],
        },
      } as never);
    sdkMock.startStudioEditorImport.mockResolvedValue({
      jobs: [{ id: 'build', timeline: 0, status: 'queued' }],
    } as never);

    render(StudioEditorImportDialog, { open: true, onBundle: vi.fn(), onOpenProject: vi.fn() });
    await chooseProject('Rockies.prproj');
    await fireEvent.click(await screen.findByRole('button', { name: 'continue' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_studio_editor_import_start' }));
    expect(await screen.findByText('frameleaf_studio_editor_import_stand_ins_title')).toBeInTheDocument();
    expect(screen.getByText('Intro logo')).toBeInTheDocument();
    expect(screen.getByText('After Effects composition')).toBeInTheDocument();
  });
});
