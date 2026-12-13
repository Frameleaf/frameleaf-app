import { MediaOperationStatus, StudioMovieStep } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import ThroughTheYearsDialog from './ThroughTheYearsDialog.svelte';

vi.mock('$lib/managers/auth-manager.svelte', () => ({ authManager: { params: {} } }));

const people = [
  { id: 'emma', name: 'Emma', updatedAt: '2026-01-01T00:00:00.000Z', assetCount: 412 },
  { id: 'jamie', name: 'Jamie', updatedAt: '2026-01-01T00:00:00.000Z', assetCount: 96 },
  // Someone without a name is not offered.
  { id: 'unnamed', name: '', updatedAt: '2026-01-01T00:00:00.000Z', assetCount: 50 },
];
const face = { x: 0.4, y: 0.2, width: 0.2, height: 0.3 };
/** The first periods are months (under 3), the rest years. */
const periodsOf = (count: number, months: number) =>
  Array.from({ length: count }, (_, index) => ({
    key: index < months ? `2014-${String(index + 6).padStart(2, '0')}` : String(2013 + index),
    monthly: index < months,
    assetId: `asset-${index}`,
    face,
  }));
const years = (count: number, months = 2) => ({
  periods: periodsOf(count, months),
  minimumPeriods: 8,
  lengthSeconds: count * 0.8,
});
const projectId = '0195e2a0-0000-7000-8000-000000000010';
const job = (status: MediaOperationStatus, error: string | null = null) => ({
  id: 'job-1',
  status,
  step: StudioMovieStep.Music,
  progress: 40,
  error,
  result: status === MediaOperationStatus.Completed ? { projectId } : null,
});

/** FL-1026: the Through the years dialog: pick a person, too few photos, building, error. */
describe('ThroughTheYearsDialog', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getPeoplePicker.mockResolvedValue({ people, hasNextPage: false });
    sdkMock.getMlCapabilities.mockResolvedValue({ workloads: [], studio: { generationWorker: true } } as never);
    sdkMock.getStudioMovieYears.mockResolvedValue(years(12) as never);
    sdkMock.createStudioMovie.mockResolvedValue({ id: 'job-1', status: MediaOperationStatus.Queued } as never);
    sdkMock.getStudioMovie.mockResolvedValue(job(MediaOperationStatus.Rendering) as never);
  });

  it('offers the named people and shows the photo picked for each period', async () => {
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    const who = await screen.findByRole('radiogroup', { name: 'Who' });
    expect(within(who).getAllByRole('radio')).toHaveLength(2);
    expect(within(who).getByRole('radio', { name: 'Emma' })).toHaveAttribute('aria-checked', 'true');
    expect(sdkMock.getStudioMovieYears).toHaveBeenCalledWith({ personId: 'emma' });

    expect(await screen.findByText('12 photos · Jun 2014 to 2024 · about 10 seconds')).toBeInTheDocument();
    const picked = within(screen.getByRole('list', { name: 'Photos picked' }));
    expect(picked.getAllByRole('listitem')).toHaveLength(12);
    expect(picked.getByText('Jul 2014')).toBeInTheDocument();
    expect(picked.getAllByText('Monthly')).toHaveLength(2);
    expect(screen.getByText(/Frameleaf picks a photo for each month while they are under 3/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Show the year on each photo' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Add music made for this movie' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Make movie' })).toBeEnabled();

    // Without the year on each photo, the picked photos lose their labels too.
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Show the year on each photo' }));
    expect(picked.queryByText('Jul 2014')).not.toBeInTheDocument();
  });

  it('says in plain words when too few years have photos, and does not make a movie', async () => {
    sdkMock.getStudioMovieYears.mockImplementation(({ personId }) =>
      Promise.resolve((personId === 'jamie' ? years(5, 0) : years(12)) as never),
    );
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    await fireEvent.click(await screen.findByRole('radio', { name: 'Jamie' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Only 5 years have photos of Jamie.'));
    const message = screen.getByRole('status');
    expect(message).toHaveTextContent(
      'Through the years needs at least 8. Name Jamie in more photos, or add older photos, and try again.',
    );
    expect(screen.queryByText(/about \d+ seconds/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make movie' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Make movie' }));
    expect(sdkMock.createStudioMovie).not.toHaveBeenCalled();
  });

  it.each([
    [5, 'Only 5 months have photos of Emma.'],
    [1, 'Only 5 months and years have photos of Emma.'],
  ])('counts months as months when %i of 5 periods are months', async (months, lead) => {
    sdkMock.getStudioMovieYears.mockResolvedValue(years(5, months) as never);
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(lead));
    expect(screen.getByRole('status')).toHaveTextContent('Through the years needs at least 8.');
    expect(screen.getByRole('button', { name: 'Make movie' })).toBeDisabled();
  });

  it('shows each picked face on the unedited photo its box was measured on', async () => {
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    const picked = await screen.findByRole('list', { name: 'Photos picked' });
    const sources = [...picked.querySelectorAll('img')].map((image) => image.getAttribute('src') ?? '');
    expect(sources).toHaveLength(12);
    expect(sources.every((source) => source.includes('edited=false'))).toBe(true);
  });

  it('makes the movie, shows it being made and opens the project when it is ready', async () => {
    const onOpenProject = vi.fn();
    sdkMock.getStudioMovie
      .mockResolvedValueOnce(job(MediaOperationStatus.Rendering) as never)
      .mockResolvedValue(job(MediaOperationStatus.Completed) as never);
    render(ThroughTheYearsDialog, { open: true, onOpenProject });

    await fireEvent.click(await screen.findByRole('button', { name: 'Make movie' }));

    expect(sdkMock.createStudioMovie).toHaveBeenCalledWith({
      studioMovieCreateDto: {
        personId: 'emma',
        template: 'through-the-years',
        yearLabels: true,
        music: 'generated',
        mood: 'warm',
        title: 'Emma through the years',
        sourceName: 'Emma',
      },
    });
    expect(await screen.findByTestId('years-building')).toHaveTextContent('Making your movie');
    await waitFor(() => expect(onOpenProject).toHaveBeenCalledWith(projectId), { timeout: 4000 });
  }, 10_000);

  it('asks for the people with the named ones first, so unnamed people never crowd them out', async () => {
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });
    await screen.findByRole('radiogroup', { name: 'Who' });
    expect(sdkMock.getPeoplePicker).toHaveBeenCalledWith({ size: 24 });
  });

  it('opens nothing when the movie is ready after the dialog was closed', async () => {
    const onOpenProject = vi.fn();
    let finishReading!: (value: never) => void;
    sdkMock.getStudioMovie.mockReturnValue(
      new Promise<never>((resolve) => {
        finishReading = resolve;
      }),
    );
    const { rerender } = render(ThroughTheYearsDialog, { open: true, onOpenProject });
    await fireEvent.click(await screen.findByRole('button', { name: 'Make movie' }));
    await waitFor(() => expect(sdkMock.getStudioMovie).toHaveBeenCalledOnce());

    await rerender({ open: false });
    finishReading(job(MediaOperationStatus.Completed) as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onOpenProject).not.toHaveBeenCalled();

    // Opening it again finds the finished movie.
    sdkMock.getStudioMovie.mockResolvedValue(job(MediaOperationStatus.Completed) as never);
    await rerender({ open: true });
    await waitFor(() => expect(onOpenProject).toHaveBeenCalledWith(projectId));
  });

  it('asks for no music when that is turned off or nothing can make it', async () => {
    sdkMock.getMlCapabilities.mockResolvedValue({ workloads: [], studio: {} } as never);
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    const music = await screen.findByRole('checkbox', { name: 'Add music made for this movie' });
    await waitFor(() => expect(music).toBeDisabled());
    expect(music).not.toBeChecked();
    await fireEvent.click(await screen.findByRole('button', { name: 'Make movie' }));

    const request = sdkMock.createStudioMovie.mock.calls[0][0].studioMovieCreateDto;
    expect(request).toMatchObject({ personId: 'emma', template: 'through-the-years' });
    expect(request).not.toHaveProperty('music');
    expect(request).not.toHaveProperty('mood');
  });

  it('shows the error in plain words and goes back to the choices', async () => {
    sdkMock.getStudioMovie.mockResolvedValue(
      job(MediaOperationStatus.Failed, 'The photos for this movie are no longer available') as never,
    );
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    await fireEvent.click(await screen.findByRole('button', { name: 'Make movie' }));

    const failed = await screen.findByTestId('years-failed');
    expect(failed).toHaveTextContent('The movie could not be made');
    expect(failed).toHaveTextContent('The photos for this movie are no longer available');

    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('radiogroup', { name: 'Who' })).toBeInTheDocument();
  });

  it('says what to do when nobody has a name yet', async () => {
    sdkMock.getPeoplePicker.mockResolvedValue({ people: [people[2]], hasNextPage: false });
    render(ThroughTheYearsDialog, { open: true, onOpenProject: vi.fn() });

    expect(await screen.findByText('Name someone in People first, then come back here.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make movie' })).toBeDisabled();
    expect(sdkMock.getStudioMovieYears).not.toHaveBeenCalled();
  });
});
