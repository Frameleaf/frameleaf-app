import { type getPetCandidates, PetRecognitionRunStatus, type PetResponseDto } from '@frameleaf/sdk';
import { render } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { toastUndo } from '$lib/frameleaf/toast';
import { UUID_REGEX } from '$lib/uuid';
import { deferredPromise } from '@test-data/deferred';
import type { PageData } from './$types';
import PetsPage from './+page.svelte';

vi.mock(
  '$lib/components/layouts/UserPageLayout.svelte',
  async () => import('@test-data/mocks/UserPageLayout.mock.svelte'),
);
const card = vi.hoisted(() => ({ props: undefined as { onDelete: () => void } | undefined }));
vi.mock('$lib/components/frameleaf/pets/PetCard.svelte', () => ({
  default: (_anchor: unknown, props: { onDelete: () => void }) => {
    card.props = props;
  },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: () => Promise.resolve(true) }));
vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn(), toastAction: vi.fn() }));
vi.mock('$lib/components/frameleaf/pets/PetRecognitionPanel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/pets/PetReviewPanel.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/pets/MergePetsDialog.svelte', () => ({ default: () => {} }));

type Candidates = Awaited<ReturnType<typeof getPetCandidates>>;
const running = {
  candidates: [],
  recognitionAvailable: true,
  recognition: { run: { status: PetRecognitionRunStatus.Running } },
} as unknown as Candidates;

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  vi.useRealTimers();
});

it('stops polling a recognition run once the page is gone, even with a poll in flight', async () => {
  vi.useFakeTimers();
  const inFlight = deferredPromise<Candidates>();
  sdkMock.getPetCandidates.mockReturnValueOnce(inFlight.promise).mockResolvedValue(running);

  const view = render(PetsPage, {
    data: { pets: [], candidates: running, meta: { title: 'Pets' } } as unknown as PageData,
  });
  await vi.advanceTimersByTimeAsync(4000);
  expect(sdkMock.getPetCandidates).toHaveBeenCalledTimes(1);

  view.unmount();
  inFlight.resolve(running);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sdkMock.getPetCandidates).toHaveBeenCalledTimes(1);
});

// FL-1457 (FL-1412 M13): with no pets, the page says so in the one empty-page pattern.
it('says there are no pets yet in the empty-page pattern', () => {
  const idle = {
    candidates: [],
    recognitionAvailable: true,
    recognition: { run: { status: PetRecognitionRunStatus.Completed } },
  } as unknown as Candidates;
  sdkMock.getPetCandidates.mockResolvedValue(idle);
  const { getByTestId } = render(PetsPage, {
    data: { pets: [], candidates: idle, meta: { title: 'Pets' } } as unknown as PageData,
  });

  const empty = getByTestId('frameleaf-empty-state');
  expect(empty).toHaveTextContent('frameleaf_pets_empty');
  expect(empty.firstElementChild).toHaveClass('icon', 'framed');
});

// FL-2486: the server keeps a deleted pet for 30 days, and the message brings it back.
it('offers Undo after deleting a pet', async () => {
  const pet = { id: 'pet', name: 'Rex' } as PetResponseDto;
  const idle = { candidates: [], recognitionAvailable: true, recognition: { run: null } } as unknown as Candidates;
  sdkMock.getPetCandidates.mockResolvedValue(idle);
  sdkMock.getAllPets.mockResolvedValueOnce([]).mockResolvedValue([pet]);
  const { queryByTestId } = render(PetsPage, {
    data: { pets: [pet], candidates: idle, meta: { title: 'Pets' } } as unknown as PageData,
  });

  card.props!.onDelete();
  await vi.waitFor(() => expect(toastUndo).toHaveBeenCalledOnce());
  const { changeId } = sdkMock.deletePet.mock.calls[0][0];
  expect(sdkMock.deletePet).toHaveBeenCalledWith({ id: 'pet', changeId: expect.stringMatching(UUID_REGEX) });
  await vi.waitFor(() => expect(queryByTestId('frameleaf-empty-state')).not.toBeNull());

  void vi.mocked(toastUndo).mock.calls[0][1]();
  await vi.waitFor(() => expect(queryByTestId('frameleaf-empty-state')).toBeNull());
  expect(sdkMock.undoPetChange).toHaveBeenCalledWith({ id: changeId });
});
