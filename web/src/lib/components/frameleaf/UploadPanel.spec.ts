import { LibraryScope } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { get } from 'svelte/store';
import { uploadAssetsStore } from '$lib/stores/upload';
import { UploadState } from '$lib/types';
import { unfinishedUploads, type UnfinishedUpload } from '$lib/utils/upload-resume';
import en from '../../../../../i18n/en.json';
import UploadPanel from './UploadPanel.svelte';

/**
 * UploadPanel (FL-45) renders directly off `uploadAssetsStore`, the same store the real
 * upload manager writes to — these tests drive the panel by writing to that store the way
 * `fileUploadHandler` does, never by faking a timer-driven progress simulation.
 */

const media = vi.hoisted(() => ({ maxMd: false, isFullSidebar: true, reducedMotion: false, pointerCoarse: false }));
vi.mock('$lib/stores/media-query-manager.svelte', () => ({ mediaQueryManager: media }));

const makeFile = (name: string, size = 1024) => new File([new Uint8Array(size)], name, { type: 'image/jpeg' });

beforeEach(() => {
  addMessages('dev', en);
  uploadAssetsStore.reset();
  unfinishedUploads.set([]);
});

describe('UploadPanel', () => {
  it('renders nothing when there are no uploads', () => {
    const { container } = render(UploadPanel);
    expect(container.querySelector('.fl-panel')).toBeNull();
  });

  it('shows a row per queued file with its name', () => {
    uploadAssetsStore.addItem({ id: 'a', file: makeFile('sunset.jpg') });
    uploadAssetsStore.addItem({ id: 'b', file: makeFile('beach.jpg') });

    render(UploadPanel);

    expect(screen.getByText('sunset.jpg')).toBeInTheDocument();
    expect(screen.getByText('beach.jpg')).toBeInTheDocument();
  });

  it('is a region named Uploads (UploadPanel.jsx:327)', () => {
    uploadAssetsStore.addItem({ id: 'a', file: makeFile('sunset.jpg') });

    render(UploadPanel);

    expect(screen.getByRole('region', { name: en.frameleaf_transfer_uploads })).toBeInTheDocument();
  });

  it('shows the size and the prototype status in each row', () => {
    uploadAssetsStore.addItem({ id: 'wait', file: makeFile('wait.jpg') });
    uploadAssetsStore.addItem({ id: 'done', file: makeFile('done.jpg') });
    uploadAssetsStore.addItem({ id: 'same', file: makeFile('same.jpg') });
    uploadAssetsStore.addItem({ id: 'going', file: makeFile('going.jpg') });
    uploadAssetsStore.updateItem('done', { state: UploadState.DONE });
    uploadAssetsStore.updateItem('same', { state: UploadState.DUPLICATED, assetId: 'asset-1' });
    uploadAssetsStore.markStarted('going');
    uploadAssetsStore.updateItem('going', { progress: 42 });

    const { container } = render(UploadPanel);
    const meta = (id: string) =>
      [...container.querySelectorAll('.fl-row')]
        .find((row) => row.textContent?.includes(`${id}.jpg`))
        ?.querySelector('.fl-meta')
        ?.textContent?.trim();

    expect(meta('wait')).toMatch(/· Waiting$/);
    expect(meta('done')).toMatch(/· Uploaded$/);
    expect(meta('same')).toMatch(/· Already in your library$/);
    expect(meta('going')).toMatch(/· Uploading 42%$/);
  });

  it('shows the error of a failed upload without per-row controls, and retries from the footer', () => {
    uploadAssetsStore.addItem({ id: 'a', file: makeFile('broken.jpg') });
    uploadAssetsStore.updateItem('a', { state: UploadState.ERROR, error: 'The server rejected this file' });
    uploadAssetsStore.track('error');

    render(UploadPanel);

    expect(screen.getByText('The server rejected this file')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_transfer_retry_failed })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.dismiss })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('dismisses failed uploads only, keeping duplicates (U-1)', async () => {
    uploadAssetsStore.addItem({ id: 'same', file: makeFile('same.jpg') });
    uploadAssetsStore.addItem({ id: 'failed', file: makeFile('failed.jpg') });
    uploadAssetsStore.updateItem('same', { state: UploadState.DUPLICATED, assetId: 'asset-1' });
    uploadAssetsStore.track('duplicate');
    uploadAssetsStore.updateItem('failed', { state: UploadState.ERROR, error: 'nope' });
    uploadAssetsStore.track('error');

    render(UploadPanel);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_transfer_dismiss_errors }));

    expect(screen.queryByText('failed.jpg')).toBeNull();
    expect(screen.getByText('same.jpg')).toBeInTheDocument();
    // The counts drop the dismissed failure too, so the panel no longer asks for attention.
    expect(screen.queryByRole('button', { name: en.frameleaf_transfer_retry_failed })).toBeNull();
    expect(screen.getByText(en.frameleaf_transfer_upload_complete)).toBeInTheDocument();
  });

  it('styles a failed row as an error (M4: the status attribute is a name, not the numeric state)', () => {
    uploadAssetsStore.addItem({ id: 'failed', file: makeFile('failed.jpg') });
    uploadAssetsStore.addItem({ id: 'done', file: makeFile('done.jpg') });
    uploadAssetsStore.updateItem('failed', { state: UploadState.ERROR, error: 'nope' });
    uploadAssetsStore.updateItem('done', { state: UploadState.DONE });

    const { container } = render(UploadPanel);

    const failed = container.querySelector('.fl-row[data-status="error"]');
    expect(failed).toHaveTextContent('failed.jpg');
    expect(container.querySelector('.fl-row[data-status="done"]')).toHaveTextContent('done.jpg');
  });

  it('drops dismissed failures from the batch total (M5)', async () => {
    uploadAssetsStore.addItem({ id: 'going', file: makeFile('going.jpg') });
    uploadAssetsStore.addItem({ id: 'failed', file: makeFile('failed.jpg') });
    uploadAssetsStore.updateItem('failed', { state: UploadState.ERROR, error: 'nope' });
    uploadAssetsStore.track('error');
    uploadAssetsStore.markStarted('going');

    render(UploadPanel);
    expect(screen.getByText('Uploading 2 of 2')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_transfer_dismiss_errors }));

    expect(screen.getByText('Uploading 1 of 1')).toBeInTheDocument();
  });

  it('does not offer Dismiss errors for duplicates alone', () => {
    uploadAssetsStore.addItem({ id: 'same', file: makeFile('same.jpg') });
    uploadAssetsStore.updateItem('same', { state: UploadState.DUPLICATED, assetId: 'asset-1' });

    render(UploadPanel);

    expect(screen.queryByRole('button', { name: en.frameleaf_transfer_dismiss_errors })).toBeNull();
  });

  it('keeps the bar its own colour when a file fails and marks the failed share as a segment', () => {
    uploadAssetsStore.addItem({ id: 'ok', file: makeFile('ok.jpg', 9000) });
    uploadAssetsStore.addItem({ id: 'bad', file: makeFile('bad.jpg', 1000) });
    uploadAssetsStore.updateItem('ok', { state: UploadState.DONE });
    uploadAssetsStore.track('success');
    uploadAssetsStore.updateItem('bad', { state: UploadState.ERROR, error: 'nope' });
    uploadAssetsStore.track('error');

    const { container } = render(UploadPanel);
    const [done, failed] = [...container.querySelectorAll<HTMLElement>(':scope .fl-progress > span')];

    expect(done.style.width).toBe('90%');
    expect(failed).toHaveClass('fl-progress-failed');
    expect(failed.style.width).toBe('10%');
  });

  it('draws no failed segment when nothing failed', () => {
    uploadAssetsStore.addItem({ id: 'ok', file: makeFile('ok.jpg') });
    uploadAssetsStore.updateItem('ok', { state: UploadState.DONE });
    uploadAssetsStore.track('success');

    const { container } = render(UploadPanel);

    expect(container.querySelector('.fl-progress-failed')).toBeNull();
  });

  it('opens expanded on a phone, with Parallel uploads in the footer rather than behind Options (SHELL-P7)', () => {
    media.maxMd = true;
    uploadAssetsStore.addItem({ id: 'a', file: makeFile('a.jpg') });

    const { container } = render(UploadPanel);

    expect(screen.getByRole('region', { name: en.frameleaf_transfer_uploads })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: new RegExp(en.frameleaf_transfer_parallel_uploads) })).toBeVisible();
    expect(container.querySelector('details')).toBeNull();
    media.maxMd = false;
  });

  it('offers the way to what just arrived once everything has finished', () => {
    uploadAssetsStore.addItem({ id: 'ok', file: makeFile('ok.jpg') });
    uploadAssetsStore.updateItem('ok', { state: UploadState.DONE });
    uploadAssetsStore.track('success');

    render(UploadPanel);

    expect(screen.getByRole('link', { name: en.frameleaf_transfer_show_recent })).toHaveAttribute(
      'href',
      '/recently-added',
    );
    expect(screen.getByRole('button', { name: en.done })).toBeInTheDocument();
  });

  it('puts the panel away on Done, then clears the list', async () => {
    uploadAssetsStore.addItem({ id: 'ok', file: makeFile('ok.jpg') });
    uploadAssetsStore.updateItem('ok', { state: UploadState.DONE });
    uploadAssetsStore.track('success');

    render(UploadPanel);
    await fireEvent.click(screen.getByRole('button', { name: en.done }));

    await waitFor(() => expect(screen.queryByRole('region', { name: en.frameleaf_transfer_uploads })).toBeNull());
    await waitFor(() => expect(get(uploadAssetsStore)).toHaveLength(0));
  });

  it('minimises to a pill with the label and overall percent (U-2)', async () => {
    uploadAssetsStore.addItem({ id: 'a', file: makeFile('a.jpg') });
    uploadAssetsStore.addItem({ id: 'b', file: makeFile('b.jpg') });
    uploadAssetsStore.updateItem('a', { state: UploadState.DONE });
    uploadAssetsStore.track('success');

    render(UploadPanel);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_transfer_minimize_uploads }));

    const pill = screen.getByRole('button', { name: /^Show uploads\. Uploading 2 of 2\. 1 uploaded$/ });
    expect(pill).toHaveTextContent('Uploading 2 of 2');
    expect(pill).toHaveTextContent('50%');
  });

  it('offers Clear finished while uploads continue, keeping what is still going and what failed', async () => {
    uploadAssetsStore.addItem({ id: 'done', file: makeFile('done.jpg') });
    uploadAssetsStore.addItem({ id: 'same', file: makeFile('same.jpg') });
    uploadAssetsStore.addItem({ id: 'failed', file: makeFile('failed.jpg') });
    uploadAssetsStore.addItem({ id: 'going', file: makeFile('going.jpg') });
    uploadAssetsStore.updateItem('done', { state: UploadState.DONE });
    uploadAssetsStore.updateItem('same', { state: UploadState.DUPLICATED, assetId: 'asset-1' });
    uploadAssetsStore.updateItem('failed', { state: UploadState.ERROR, error: 'nope' });
    uploadAssetsStore.markStarted('going');

    render(UploadPanel);
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_transfer_clear_finished }));

    expect(screen.queryByText('done.jpg')).toBeNull();
    expect(screen.queryByText('same.jpg')).toBeNull();
    expect(screen.getByText('failed.jpg')).toBeInTheDocument();
    expect(screen.getByText('going.jpg')).toBeInTheDocument();
  });

  it('does not offer Clear finished once nothing is running (Done clears everything)', () => {
    uploadAssetsStore.addItem({ id: 'done', file: makeFile('done.jpg') });
    uploadAssetsStore.updateItem('done', { state: UploadState.DONE });

    render(UploadPanel);

    expect(screen.queryByRole('button', { name: en.frameleaf_transfer_clear_finished })).toBeNull();
  });

  describe('carrying on after a lost connection or a reload (FL-835)', () => {
    const MiB = 2 ** 20;
    const unfinished = (name: string): UnfinishedUpload => ({
      key: `owner:${name}:${200 * MiB}`,
      ownerId: 'owner',
      sha256: name,
      size: 200 * MiB,
      name,
      type: 'video/mp4',
      lastModified: 1,
      resourceUrl: `/api/assets/uploads/${name}`,
      offset: 50 * MiB,
      updatedAt: Date.now(),
    });

    it('says an upload is paused while there is no connection, and that it continues by itself', () => {
      uploadAssetsStore.addItem({ id: 'film', file: makeFile('film.mov') });
      uploadAssetsStore.markStarted('film');
      uploadAssetsStore.updateItem('film', { progress: 50, paused: true });

      const { container } = render(UploadPanel);

      expect(container.querySelector(':scope [data-status="paused"] .fl-meta')?.textContent).toContain(
        'continues when you’re back online',
      );
      expect(screen.getByText(en.frameleaf_transfer_uploads_paused)).toBeInTheDocument();
      expect(screen.getByText(en.frameleaf_transfer_offline_banner)).toBeInTheDocument();
    });

    it('says an upload is continuing from what the server already has', () => {
      uploadAssetsStore.addItem({ id: 'film', file: makeFile('film.mov') });
      uploadAssetsStore.markStarted('film');
      uploadAssetsStore.updateItem('film', { progress: 50, resumed: true });

      const { container } = render(UploadPanel);

      expect(container.querySelector(':scope [data-status="resuming"] .fl-meta')?.textContent).toContain(
        'Continuing from',
      );
      expect(screen.getByText('Continuing 1 upload')).toBeInTheDocument();
      expect(screen.queryByText(en.frameleaf_transfer_offline_banner)).toBeNull();
    });

    it('lists uploads the page closed on, with their file to pick, and forgets them when asked', async () => {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
      vi.stubGlobal('fetch', fetchMock);
      unfinishedUploads.set([unfinished('kayak.mov'), unfinished('drone.mp4')]);

      const { container } = render(UploadPanel);

      expect(screen.getByText('2 uploads to finish')).toBeInTheDocument();
      expect(container.querySelectorAll('[data-status="needs-file"]')).toHaveLength(2);
      // Each button names its file, so a screen reader can tell them apart.
      expect(
        screen.getAllByRole('button', { name: new RegExp(`^${en.frameleaf_transfer_choose_file} `) }),
      ).toHaveLength(2);
      expect(container.querySelector(':scope [data-status="needs-file"] .fl-meta')?.textContent).toContain(
        'already uploaded · pick the file to continue',
      );

      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_transfer_forget_unfinished }));

      await waitFor(() => expect(container.querySelector('.fl-panel')).toBeNull());
      expect(fetchMock).toHaveBeenCalledWith('/api/assets/uploads/kayak.mov', { method: 'DELETE' });
      expect(get(unfinishedUploads)).toEqual([]);
      vi.unstubAllGlobals();
    });

    it('says a file was skipped because it was deleted from the library', () => {
      uploadAssetsStore.addItem({ id: 'gone', file: makeFile('gone.jpg') });
      uploadAssetsStore.track('skipped');
      uploadAssetsStore.updateItem('gone', { state: UploadState.SKIPPED });

      const { container } = render(UploadPanel);

      expect(container.querySelector(':scope [data-status="skipped"] .fl-meta')?.textContent).toBe(
        en.frameleaf_transfer_meta_skipped,
      );
      expect(container.querySelector(':scope .fl-panel-head-text span')?.textContent).toContain('1 skipped');
    });
  });

  it('sends nobody to Recently added after an upload to Boards, which does not show there (FL-2512)', async () => {
    const done = (id: string, libraryScope?: LibraryScope) => {
      uploadAssetsStore.addItem({ id, file: makeFile(`${id}.jpg`), libraryScope });
      uploadAssetsStore.updateItem(id, { state: UploadState.DONE });
      uploadAssetsStore.track('success');
    };
    done('board', LibraryScope.Design);
    render(UploadPanel);
    expect(await screen.findByRole('button', { name: en.done })).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_transfer_show_recent)).toBeNull();
    done('photo');
    expect(await screen.findByText(en.frameleaf_transfer_show_recent)).toBeInTheDocument();
  });
});
