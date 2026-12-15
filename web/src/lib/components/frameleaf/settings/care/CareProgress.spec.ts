import { AssetTypeEnum, QueueCommand, QueueName, type AdminConfigDto, type QueueResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import en from '../../../../../../../i18n/en.json';
import CareProgress from './CareProgress.svelte';

const draft = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: {
    value: {
      configFile: false,
      smartSearch: true,
      facialRecognition: true,
      ocr: true,
      imageDescription: false,
      duplicateDetection: true,
    },
  },
}));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<object>()),
  requireSystemConfigDraft: () => draft.store,
  getSystemConfigDraft: () => draft.store,
}));

const config = () =>
  ({
    libraryCare: {
      healthScan: true,
      healthScanCronExpression: '0 02 * * *',
      checksumScan: true,
      integrityAudit: true,
      livePhotoRepair: true,
      rawRecovery: true,
      duplicateReview: true,
      incrementalEnrichment: true,
      manualMetadata: true,
    },
  }) as unknown as AdminConfigDto;

const newStore = () => {
  const store = new SystemConfigDraftStore(
    { config: config(), revision: 'r1' },
    { defaults: config(), load: vi.fn(), save: vi.fn() },
  ) as SystemConfigDraftStore & { draft: AdminConfigDto };
  draft.store = store;
  return store;
};

const queue = (name: QueueName, waiting = 0, { isPaused = false, active = 0 } = {}) =>
  ({
    name,
    isPaused,
    hasUnfinishedWork: waiting + active > 0,
    statistics: { active, completed: 0, delayed: 0, failed: 0, paused: 0, waiting },
  }) as QueueResponseDto;

const hero = () => within(screen.getByRole('region', { name: 'Reading progress' }));
const row = (name: string) => within(screen.getByText(name, { selector: 'strong' }).closest('li')!);

describe('Search and recognition progress (FL-366)', () => {
  beforeAll(() => {
    addMessages('dev', en);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getQueues.mockResolvedValue([]);
    sdkMock.getSummary.mockResolvedValue({ queues: { enrichmentPending: 0 } } as never);
  });

  it('says nothing is waiting when every queue is empty, and a feature that is off says so', async () => {
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Nothing is waiting to be read' })).toBeInTheDocument();
    expect(row('Visual search').getByText('Nothing waiting')).toBeInTheDocument();
    expect(row('Descriptions & tags').getByText('Off')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Finish now/ })).not.toBeInTheDocument();
  });

  it('counts what each feature still has to read', async () => {
    sdkMock.getQueues.mockResolvedValue([
      queue(QueueName.SmartSearch, 120),
      queue(QueueName.FaceDetection, 10, { active: 2 }),
    ]);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Still reading 132 photos' })).toBeInTheDocument();
    expect(row('Visual search').getByText('120 to read')).toBeInTheDocument();
    expect(row('Faces & identity').getByText('12 to read')).toBeInTheDocument();
    expect(row('Faces & identity').getByText('Reading now')).toBeInTheDocument();
  });

  it('says when work is paused and "Finish now" resumes it the way the Job manager does', async () => {
    sdkMock.getQueues.mockResolvedValue([queue(QueueName.Ocr, 40, { isPaused: true })]);
    sdkMock.updateQueue.mockResolvedValue(queue(QueueName.Ocr, 40));
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Reading is paused' })).toBeInTheDocument();
    await fireEvent.click(hero().getByRole('button', { name: 'Finish now' }));
    expect(sdkMock.updateQueue).toHaveBeenCalledWith({ name: QueueName.Ocr, queueUpdateDto: { isPaused: false } });
  });

  it('counts only what waits on the pause, and calls an empty paused task nothing (FL-2108)', async () => {
    sdkMock.getQueues.mockResolvedValue([
      queue(QueueName.FaceDetection, 5, { isPaused: true }),
      queue(QueueName.Ocr, 0, { isPaused: true }),
      queue(QueueName.SmartSearch, 1000),
    ]);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Finding faces is paused' })).toBeInTheDocument();
    expect(hero().getByText(/^5 items are waiting/)).toBeInTheDocument();
    expect(row('Visual search').getByText('1,000 to read')).toBeInTheDocument();
    expect(screen.getAllByText('Paused')).toHaveLength(1);
  });

  it('says paused for photos nothing has queued yet, and for paused pet recognition (FL-2108)', async () => {
    sdkMock.getQueues.mockResolvedValue([
      queue(QueueName.PetRecognition, 122, { isPaused: true }),
      queue(QueueName.MetadataExtraction, 0, { isPaused: true }),
    ]);
    sdkMock.getSummary.mockResolvedValue({ queues: { enrichmentPending: 8 } } as never);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Reading is paused' })).toBeInTheDocument();
    expect(hero().getByText(/^130 photos are waiting/)).toBeInTheDocument();
    expect(row('Faces & identity').getByText('122 to read')).toBeInTheDocument();
  });

  it('keeps its status region in the page before anything is said, so a message is announced (FL-1248)', async () => {
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    await hero().findByRole('heading', { name: 'Nothing is waiting to be read' });
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
  });

  it('lists photos only when redoing one item for Locked detection (FL-1249)', async () => {
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [] } } as never);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    await fireEvent.click(
      await screen.findByRole('button', { name: 'Read one photo or video again for Locked detection' }),
    );
    await waitFor(() =>
      expect(sdkMock.searchAssets).toHaveBeenCalledWith({
        metadataSearchDto: expect.objectContaining({ type: AssetTypeEnum.Image }),
      }),
    );
  });

  it('queues the photo details still to read', async () => {
    sdkMock.getSummary.mockResolvedValue({ queues: { enrichmentPending: 7 } } as never);
    sdkMock.runQueueCommandLegacy.mockResolvedValue({} as never);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Still reading 7 photos' })).toBeInTheDocument();
    await fireEvent.click(hero().getByRole('button', { name: 'Finish now' }));
    expect(sdkMock.runQueueCommandLegacy).toHaveBeenCalledWith({
      name: QueueName.MetadataExtraction,
      queueCommandDto: { command: QueueCommand.Start, force: false },
    });
  });

  it('"Keep what I wrote myself" off warns, and "Redo only what changed" writes its setting', async () => {
    const store = newStore();
    render(CareProgress, { pollMs: 60_000 });

    await fireEvent.click(await screen.findByRole('switch', { name: 'Keep what I wrote myself' }));
    expect(store.draft.libraryCare?.manualMetadata).toBe(false);
    expect(screen.getByText('Descriptions written by hand can now be replaced')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('switch', { name: 'Redo only what changed' }));
    expect(store.draft.libraryCare?.incrementalEnrichment).toBe(false);
  });

  it('says N of M read and about how long the rest takes (FL-521)', async () => {
    sdkMock.getLibraryProgress.mockResolvedValue({
      measuredSince: '2026-10-22T08:00:00.000Z',
      bestPhotos: { outdated: 0, tonight: false },
      features: [{ feature: 'search' as never, done: 1000, total: 4000, perHour: 1000, secondsLeft: 10_800 }],
    });
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    // The measure column says how far it has got, with a bar; the status says what is left.
    const meter = await screen.findByRole('meter', { name: 'Visual search: photos read' });
    expect(meter).toHaveAttribute('aria-valuetext', '1,000 of 4,000');
    expect(row('Visual search').getByText('3,000 to read')).toBeInTheDocument();
    expect(row('Visual search').getByText('about 3 hours left')).toBeInTheDocument();
  });

  it('says the work is waiting for a computer and names it (FL-521)', async () => {
    sdkMock.getLibraryProgress.mockResolvedValue({
      measuredSince: null,
      bestPhotos: { outdated: 0, tonight: false },
      features: [{ feature: 'faces' as never, done: 10, total: 50, perHour: null, secondsLeft: null }],
    });
    sdkMock.getMlCapabilities.mockResolvedValue({
      workloads: [
        {
          workload: 'face',
          available: false,
          routedDestinationId: 'office',
          destinations: [{ id: 'office', kind: 'lan', name: 'Office PC', checkedAt: null } as never],
        },
      ],
    } as never);
    newStore();
    render(CareProgress, { pollMs: 60_000 });

    expect(await hero().findByRole('heading', { name: 'Waiting for Office PC' })).toBeInTheDocument();
    expect(row('Faces & identity').getByText('Waiting for a computer')).toBeInTheDocument();
    expect(hero().getByRole('button', { name: 'Open Computers' })).toBeInTheDocument();
  });
});
