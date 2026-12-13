import { TakeoutPhase, TakeoutState, type TakeoutCountsDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import '$lib/__mocks__/sdk.mock';
import { DRIVE_SOURCES } from '$lib/frameleaf/cloud-drives';
import { driveConnection, driveItem, driveRun } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveDone from './DriveDone.svelte';

const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));

const finished = (counts: Partial<TakeoutCountsDto>) =>
  driveRun({
    state: TakeoutState.Completed,
    phase: TakeoutPhase.Completed,
    counts,
    albums: [
      { folder: 'Photos/Italy 2023', name: 'Italy 2023', count: 1810, selected: true, year: false },
      { folder: 'Photos/Family 2024', name: 'Family 2024', count: 5120, selected: true, year: false },
    ],
  });

describe('A finished cloud-drive import (FL-1016)', () => {
  const handlers = { onDaily: vi.fn(), onRetry: vi.fn(), onList: vi.fn(), onOpen: vi.fn(), onFinish: vi.fn() };
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => vi.resetAllMocks());

  it('says what was added, what was already here and that nothing is deleted at the source', async () => {
    render(DriveDone, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      run: finished({ imported: 6930, matched: 1512 }),
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: '6,930 photos and videos added' })).toBeInTheDocument();
    expect(
      screen.getByText(
        '1,512 you already had were not copied again; they joined their albums. 2 albums were made. Nothing is deleted at the source.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Could not be added' })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'See the new photos' }));
    expect(goto).toHaveBeenCalledWith('/recently-added');
    await fireEvent.click(screen.getByRole('button', { name: 'Open this connection' }));
    expect(handlers.onOpen).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(handlers.onFinish).toHaveBeenCalled();
  });

  it('lists what could not be added, with the reason, and tries again', async () => {
    render(DriveDone, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      run: finished({ imported: 6928, matched: 1512, failed: 2 }),
      failed: [driveItem(), driveItem({ id: 'i2', path: 'Photos/VID_0704.mp4', error: 'Dropbox stopped sending it.' })],
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: '6,928 photos and videos added, 2 could not be' })).toBeInTheDocument();
    const missed = screen.getByRole('region', { name: 'Could not be added' });
    expect(within(missed).getByText('They are still in Dropbox, unchanged.')).toBeInTheDocument();
    expect(within(missed).getByText('IMG_2231.HEIC')).toBeInTheDocument();
    expect(within(missed).getByText('The file is damaged and can’t be opened.')).toBeInTheDocument();
    expect(within(missed).getByText('VID_0704.mp4')).toBeInTheDocument();
    expect(within(missed).getAllByText('Not added')).toHaveLength(2);
    await fireEvent.click(within(missed).getByRole('button', { name: 'Try again' }));
    expect(handlers.onRetry).toHaveBeenCalled();
  });

  it('offers to read the list again when it could not be read', async () => {
    render(DriveDone, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      run: finished({ imported: 10, failed: 2 }),
      unlisted: true,
      ...handlers,
    });
    expect(screen.getByText(en.frameleaf_drive_missed_unlisted)).toBeInTheDocument();
    expect(screen.queryByText('And 2 more.')).not.toBeInTheDocument();
    expect(screen.queryByText(/albums were made/)).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.refresh }));
    expect(handlers.onList).toHaveBeenCalled();
    expect(handlers.onRetry).not.toHaveBeenCalled();
  });

  it('turns the daily check on or off from here', async () => {
    render(DriveDone, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection({ dailyCheck: false }),
      run: finished({ imported: 10 }),
      ...handlers,
    });
    expect(screen.getByText('Nothing more comes in from Dropbox unless you ask.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('switch', { name: 'Check for new photos daily' }));
    expect(handlers.onDaily).toHaveBeenCalledWith(true);
  });

  it('says so when nothing new was added', () => {
    render(DriveDone, {
      source: DRIVE_SOURCES.dropbox,
      connection: driveConnection(),
      run: finished({ matched: 12 }),
      ...handlers,
    });
    expect(screen.getByRole('heading', { name: 'Nothing new was added' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'See the new photos' })).not.toBeInTheDocument();
  });
});
