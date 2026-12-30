import type { StudioSendBackDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { sendBackArchiveName, sendBackGroups } from '$lib/frameleaf/studio/send-back';
import StudioSendToEditorDialog from './StudioSendToEditorDialog.svelte';

const utils = vi.hoisted(() => ({ downloadBlob: vi.fn(), downloadUrlPost: vi.fn() }));
vi.mock('$lib/utils', async (original) => ({ ...(await original<typeof import('$lib/utils')>()), ...utils }));

const projectId = '0195e2a0-0000-7000-8000-000000000010';
const report = {
  name: 'Lake day',
  targets: [
    { target: 'premiere', fileName: 'Lake day.xml', staysBehind: [{ code: 'effects', clips: ['Kayak'] }] },
    { target: 'resolve', fileName: 'Lake day.otio', staysBehind: [] },
    {
      target: 'finalcut',
      fileName: 'Lake day.fcpxml',
      staysBehind: [
        { code: 'effects', clips: ['Kayak'] },
        { code: 'nests', clips: ['Ridge pan'] },
      ],
    },
    {
      target: 'aaf',
      fileName: 'Lake day.aaf',
      staysBehind: [
        { code: 'titles', clips: ['Lake day'] },
        { code: 'effects', clips: ['Kayak'] },
        { code: 'picture-moves', clips: ['Kayak'] },
      ],
    },
    {
      target: 'edl',
      fileName: 'Lake day.edl',
      staysBehind: [
        { code: 'titles', clips: ['Lake day'] },
        { code: 'upper-tracks', clips: ['Lake day'] },
        { code: 'effects', clips: ['Kayak'] },
      ],
    },
  ],
  media: { files: 4, sizeBytes: 4_200_000_000, unnamed: 0 },
} as unknown as StudioSendBackDto;

/**
 * Send to another editor (FL-1566): pick the editor, see what its file can't carry, download it.
 */
describe('Studio send to another editor dialog', () => {
  beforeEach(() => {
    sdkMock.getStudioSendBack.mockReset().mockResolvedValue(report);
    sdkMock.downloadStudioSendBack.mockReset().mockResolvedValue(new Blob(['<xmeml/>']));
    utils.downloadBlob.mockReset();
    utils.downloadUrlPost.mockReset();
  });

  const open = async () => {
    render(StudioSendToEditorDialog, { open: true, projectId });
    await waitFor(() => expect(screen.getByText('Kayak')).toBeInTheDocument());
  };

  it('offers the five editors, Premiere Pro first, with what its file leaves behind', async () => {
    await open();

    expect(sdkMock.getStudioSendBack).toHaveBeenCalledWith({ id: projectId });
    expect(screen.getByRole('radio', { name: /Premiere Pro/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /DaVinci Resolve/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Final Cut Pro XML/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Media Composer, Pro Tools/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /frameleaf_studio_send_back_any_editor/ })).toBeInTheDocument();
    expect(screen.getByText('frameleaf_studio_send_back_effects')).toBeInTheDocument();
  });

  it('downloads AAF for Media Composer and Pro Tools and lists titles and picture moves that stay behind', async () => {
    await open();
    await fireEvent.click(screen.getByRole('radio', { name: /Media Composer, Pro Tools/ }));
    expect(screen.getByText('frameleaf_studio_send_back_titles')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_studio_send_back_picture_moves')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_studio_send_back_download/ }));

    await waitFor(() => expect(utils.downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'Lake day.aaf'));
    expect(sdkMock.downloadStudioSendBack).toHaveBeenCalledWith({
      id: projectId,
      studioSendBackFileDto: { target: 'aaf' },
    });
    expect(screen.getByText('frameleaf_studio_send_back_how_aaf')).toBeInTheDocument();
  });

  it('downloads the file for the chosen editor and says how to open it', async () => {
    await open();
    await fireEvent.click(screen.getByRole('radio', { name: /Final Cut Pro XML/ }));
    expect(screen.getByText('Ridge pan')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_studio_send_back_download/ }));

    await waitFor(() => expect(utils.downloadBlob).toHaveBeenCalledWith(expect.any(Blob), 'Lake day.fcpxml'));
    expect(sdkMock.downloadStudioSendBack).toHaveBeenCalledWith({
      id: projectId,
      studioSendBackFileDto: { target: 'finalcut' },
    });
    expect(screen.getByText('frameleaf_studio_send_back_done')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_studio_send_back_how_finalcut')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'done' })).toBeInTheDocument();
  });

  it('lists an edit decision list as cuts only, with the tracks it leaves', async () => {
    await open();
    await fireEvent.click(screen.getByRole('radio', { name: /frameleaf_studio_send_back_any_editor/ }));

    expect(screen.getByText('frameleaf_studio_send_back_edl_cuts')).toBeInTheDocument();
    expect(screen.getByText('frameleaf_studio_send_back_upper_tracks')).toBeInTheDocument();
    expect(screen.queryByText('frameleaf_studio_send_back_effects')).toBeNull();
  });

  it('offers the media only with DaVinci Resolve, as an archive the browser streams', async () => {
    await open();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await fireEvent.click(screen.getByRole('radio', { name: /DaVinci Resolve/ }));
    expect(screen.getByText('frameleaf_studio_send_back_nothing')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('checkbox', { name: /frameleaf_studio_send_back_include_media/ }));
    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_studio_send_back_download/ }));

    expect(utils.downloadUrlPost).toHaveBeenCalledWith(
      expect.stringContaining(`/studio/projects/${projectId}/send-back/archive`),
      [],
      'Lake day.otioz',
    );
    expect(sdkMock.downloadStudioSendBack).not.toHaveBeenCalled();
    expect(screen.getByText('frameleaf_studio_send_back_downloading')).toBeInTheDocument();
  });

  it('says so when the file could not be made, and keeps the choice', async () => {
    sdkMock.downloadStudioSendBack.mockRejectedValue(new Error('offline'));
    await open();
    await fireEvent.click(screen.getByRole('button', { name: /frameleaf_studio_send_back_download/ }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('frameleaf_studio_send_back_failed'));
    expect(utils.downloadBlob).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: /Premiere Pro/ })).toBeChecked();
  });
});

describe('send-back groups', () => {
  it('groups what stays behind for the dialog', () => {
    expect(sendBackGroups('premiere', [{ code: 'grades', clips: ['A'] }])).toEqual([{ code: 'grades', clips: ['A'] }]);
    expect(sendBackGroups('resolve', [])).toEqual([]);
    expect(sendBackGroups('edl', [{ code: 'effects', clips: ['A'] }])).toEqual([{ code: 'edl_cuts', clips: [] }]);
    expect(sendBackArchiveName('Lake day.otio')).toBe('Lake day.otioz');
  });
});
