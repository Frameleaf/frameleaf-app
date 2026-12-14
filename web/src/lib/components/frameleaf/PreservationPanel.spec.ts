import {
  MediaOperationStatus,
  PreservationPackageOrigin,
  PreservationPackageStatus,
  type PreservationPackageDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import en from '../../../../../i18n/en.json';
import PreservationPanel from './PreservationPanel.svelte';

const { location } = vi.hoisted(() => ({ location: { url: new URL('https://photos.example.test/') } }));
vi.mock('$app/state', () => ({ page: location }));
vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { user: { id: 'me', isAdmin: false } } }));

/** A package whose export is still running, so the panel keeps reading the list. */
const exporting = {
  id: 'package-1',
  name: 'Family archive',
  origin: PreservationPackageOrigin.Export,
  status: PreservationPackageStatus.Building,
  sizeBytes: null,
  createdAt: '2026-10-01T10:00:00.000Z',
  expiresAt: null,
  scopeDescription: null,
  counts: { copied: 1, total: 4, failed: 0, skipped: 0 },
  manifest: null,
  verification: null,
  downloadable: false,
  restorable: false,
  lockedContent: false,
  operation: {
    id: 'operation-1',
    status: MediaOperationStatus.Rendering,
    pauseRequestedAt: null,
    autoRetries: 0,
    totalUnits: '4',
    processedUnits: '1',
    progress: 25,
  },
} as unknown as PreservationPackageDto;

describe('PreservationPanel (FL-74)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.resetAllMocks();
    location.url.search = '';
    sdkMock.getPreservationRestores.mockResolvedValue([]);
  });

  afterEach(() => vi.useRealTimers());

  it('shows saved links separately when a package has no originals', async () => {
    sdkMock.getPreservationPackages.mockResolvedValue([
      {
        ...exporting,
        counts: { ...exporting.counts, copied: 0, total: 0 },
        operation: null,
        bookmarks: { selected: 3, written: 2, skipped: 1 },
      },
    ]);
    const { unmount } = render(PreservationPanel);
    expect(await screen.findByText(/2 of 3 saved links written · 1 skipped/)).toBeInTheDocument();
    unmount();
  });

  it('opens the requested package when it belongs to the signed-in account', async () => {
    location.url.searchParams.set('preservationPackage', 'requested');
    sdkMock.getPreservationPackages.mockResolvedValue([
      exporting,
      { ...exporting, id: 'requested', name: 'Summer', operation: null },
    ]);
    const { unmount } = render(PreservationPanel);
    expect(await screen.findByRole('dialog', { name: /Summer/ })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Family archive/ })).toBeNull();
    unmount();
  });

  it('keeps retry reachable for a cancelled album export', async () => {
    location.url.searchParams.set('preservationPackage', exporting.id);
    sdkMock.getPreservationPackages.mockResolvedValue([
      {
        ...exporting,
        operation: { ...exporting.operation!, status: MediaOperationStatus.Cancelled },
      },
    ]);
    const { unmount } = render(PreservationPanel);
    const dialog = await screen.findByRole('dialog', { name: /Family archive/ });
    expect(within(dialog).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    unmount();
  });

  it('leaves the dialog closed when the requested package is missing from the account', async () => {
    location.url.searchParams.set('preservationPackage', 'unknown');
    sdkMock.getPreservationPackages.mockResolvedValue([exporting]);
    const { unmount } = render(PreservationPanel);
    expect(await screen.findByText('Family archive')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    unmount();
  });

  it('says what a package holds in plain words, never a filter field (FL-2096)', async () => {
    sdkMock.getPreservationPackages.mockResolvedValue([
      { ...exporting, operation: null, scopeDescription: 'Library items matching: albumIds' },
    ]);
    const { unmount } = render(PreservationPanel);
    expect((await screen.findAllByText(/Albums · /)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/albumIds/)).toBeNull();
    unmount();
  });

  it.each([
    [en.frameleaf_preservation_restore_on_computer, en.frameleaf_preservation_restore_source_upload],
    [en.frameleaf_preservation_restore_on_server, en.frameleaf_preservation_restore_source_package],
  ])('opens the restore window from “%s” on its own tab (FL-2096)', async (card, tab) => {
    sdkMock.getPreservationPackages.mockResolvedValue([{ ...exporting, operation: null, restorable: true }]);
    const { unmount } = render(PreservationPanel);
    const row = () => screen.getByRole('button', { name: new RegExp(card) });
    await waitFor(() => expect(row()).toBeEnabled());
    await fireEvent.click(row());
    const dialog = await screen.findByRole('dialog', { name: en.frameleaf_preservation_restore_title });
    expect(within(dialog).getByRole('button', { name: tab })).toHaveAttribute('aria-pressed', 'true');
    unmount();
  });

  it('stops reading the packages once the panel is gone, even with a read on its way', async () => {
    vi.useFakeTimers();
    let answer: (value: PreservationPackageDto[]) => void = () => {};
    sdkMock.getPreservationPackages
      .mockResolvedValueOnce([exporting])
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as never)
      .mockResolvedValue([exporting]);
    const { unmount } = render(PreservationPanel);
    await vi.advanceTimersByTimeAsync(0);
    expect(screen.getByText('Family archive')).toBeInTheDocument();

    await vi.advanceTimersByTimeAsync(2500);
    expect(sdkMock.getPreservationPackages).toHaveBeenCalledTimes(2);

    unmount();
    answer([exporting]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(sdkMock.getPreservationPackages).toHaveBeenCalledTimes(2);
  });
});
