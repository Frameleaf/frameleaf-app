import { AccountKind, FrameClockStyle, FrameNightMode } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { FramesApiError, framesApi, type FrameDevice, type FrameSettings } from '$lib/frameleaf/frames-api';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';
import FramesSettings from './FramesSettings.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/frameleaf/frames-api', async (originalImport) => {
  const module = await originalImport<typeof import('$lib/frameleaf/frames-api')>();
  return {
    ...module,
    framesApi: {
      getSettings: vi.fn(),
      updateSettings: vi.fn(),
      getDevices: vi.fn(),
      claim: vi.fn(),
      createOffer: vi.fn(),
      getOffer: vi.fn(),
      rename: vi.fn(),
      remove: vi.fn(),
    },
  };
});

const api = vi.mocked(framesApi);

const defaults = (): FrameSettings => ({
  sources: { highlights: true, memories: true, albumIds: [], personIds: [] },
  skips: { videos: true, blurryAndNearCopies: true, archived: true, sharedWithYou: false, unnamedPeople: false },
  look: {
    intervalSeconds: 60,
    clock: FrameClockStyle.Time,
    captions: true,
    twoUp: true,
    night: { enabled: true, from: '23:00', until: '07:00', mode: FrameNightMode.Off },
    depthMotion: true,
  },
});

const device = (overrides: Partial<FrameDevice> = {}): FrameDevice => ({
  id: 'kitchen',
  name: 'Kitchen tablet',
  kind: 'tablet',
  sources: null,
  pairedAt: '2026-11-02T12:00:00.000Z',
  pairedBy: { id: 'taylor', name: 'Taylor' },
  lastSeenAt: new Date().toISOString(),
  ...overrides,
});

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  Element.prototype.animate ??= () => ({ cancel: () => {}, finished: Promise.resolve() }) as unknown as Animation;
  Element.prototype.getAnimations ??= () => [];
});

beforeEach(() => {
  vi.clearAllMocks();
  addMessages('dev', en);
  authManager.setUser(userAdminFactory.build({ isAdmin: false, accountKind: AccountKind.Standard }));
  railSession.reset();
  sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
  sdkMock.getPeoplePicker.mockResolvedValue({ people: [], hasNextPage: false });
  api.getSettings.mockResolvedValue(defaults());
  api.updateSettings.mockImplementation((settings) => Promise.resolve(settings));
  api.getDevices.mockResolvedValue([
    device(),
    device({ id: 'den', name: 'Den TV', kind: 'androidtv', lastSeenAt: '2026-01-01T00:00:00.000Z' }),
  ]);
});

describe('FramesSettings', () => {
  it('shows the frames, who paired them and the household settings', async () => {
    render(FramesSettings);
    expect(await screen.findByText('2 frames are paired, 1 showing photos now')).toBeInTheDocument();
    expect(screen.getByText('Kitchen tablet')).toBeInTheDocument();
    expect(screen.getByText('Showing photos now')).toBeInTheDocument();
    expect(screen.getByText('Idle')).toBeInTheDocument();
    expect(screen.getAllByText('by Taylor')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Rename Den TV' })).toBeInTheDocument();
    expect(screen.getByText('Never shown')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Skip photos shared with you' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByText('Each frame sleeps 11 PM to 7 AM, by its own clock.')).toBeInTheDocument();
  });

  it('saves a switch as soon as it changes', async () => {
    render(FramesSettings);
    await fireEvent.click(await screen.findByRole('switch', { name: 'Skip archived photos' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ skips: expect.objectContaining({ archived: false }) }),
      ),
    );
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('saves one change at a time, and one that fails takes nothing else with it', async () => {
    let fail!: (error: Error) => void;
    api.updateSettings.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    render(FramesSettings);
    await fireEvent.click(await screen.findByRole('switch', { name: 'Highlights' }));
    await fireEvent.click(screen.getByRole('switch', { name: 'Memories' }));
    expect(api.updateSettings).toHaveBeenCalledTimes(1);

    fail(new Error('down'));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledTimes(2));
    expect(api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ sources: expect.objectContaining({ highlights: true, memories: false }) }),
    );
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Highlights' })).toHaveAttribute('aria-checked', 'true'),
    );
    expect(screen.getByRole('switch', { name: 'Memories' })).toHaveAttribute('aria-checked', 'false');
  });

  it('removes a frame after the confirmation', async () => {
    api.remove.mockResolvedValue(undefined as never);
    render(FramesSettings);
    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Den TV' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Den TV?' });
    expect(within(dialog).getByText(/forgets the ones it saved/)).toBeInTheDocument();
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove frame' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('den'));
    expect(
      await screen.findByText('Den TV was removed. It stops showing photos the next time it reaches your server.'),
    ).toBeInTheDocument();
  });

  it('says when nothing is paired', async () => {
    api.getDevices.mockResolvedValue([]);
    render(FramesSettings);
    expect(await screen.findByText('No frames yet')).toBeInTheDocument();
    expect(screen.getByText('Nothing is paired')).toBeInTheDocument();
  });

  it('offers to try again when frames did not load', async () => {
    api.getDevices.mockRejectedValueOnce(new Error('down'));
    render(FramesSettings);
    await fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Kitchen tablet')).toBeInTheDocument();
  });

  it('is read-only for a child account', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: false, accountKind: AccountKind.Child }));
    render(FramesSettings);
    expect(
      await screen.findByText('Your account can’t add or remove frames. Ask an adult in your household.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a frame' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Den TV' })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Highlights' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start frame mode' })).toBeEnabled();
  });

  it('can’t add an eleventh frame', async () => {
    api.getDevices.mockResolvedValue(Array.from({ length: 10 }, (_, index) => device({ id: `frame-${index}` })));
    render(FramesSettings);
    expect(await screen.findByRole('button', { name: 'Add a frame' })).toBeDisabled();
    expect(screen.getByText('A household can pair up to 10 frames. Remove one to add another.')).toBeInTheDocument();
  });

  it('puts the cursor in the album search when the picker opens', async () => {
    render(FramesSettings);
    await fireEvent.click(await screen.findByRole('button', { name: 'Add an album' }));
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search albums' })).toHaveFocus());
  });

  describe('Add a frame', () => {
    it('shows a code for the frame and pairs when the frame enters it', async () => {
      api.createOffer.mockResolvedValue({ offerId: 'offer', code: 'K7M2QP', expiresAt: '2099-01-01T00:00:00.000Z' });
      api.getOffer.mockResolvedValue({ status: 'paired', device: device({ id: 'hall', name: 'Frame' }) });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        render(FramesSettings);
        await fireEvent.click(await screen.findByRole('button', { name: 'Add a frame' }));
        expect(await screen.findByLabelText('Pairing code K 7 M 2 Q P')).toBeInTheDocument();
        await vi.advanceTimersByTimeAsync(3500);
        expect(await screen.findByRole('textbox', { name: 'Name' })).toHaveFocus();
      } finally {
        vi.useRealTimers();
      }
    });

    it('says a code ran out even when the server stopped answering', async () => {
      api.createOffer.mockResolvedValue({
        offerId: 'offer',
        code: 'K7M2QP',
        expiresAt: new Date(Date.now() + 1000).toISOString(),
      });
      api.getOffer.mockRejectedValue(new Error('down'));
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        render(FramesSettings);
        await fireEvent.click(await screen.findByRole('button', { name: 'Add a frame' }));
        expect(await screen.findByLabelText('Pairing code K 7 M 2 Q P')).toBeInTheDocument();
        await vi.advanceTimersByTimeAsync(3500);
        expect(await screen.findByText('That code has expired')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('lists the frame once it is paired, and keeps the dialog when the name was not saved', async () => {
      api.createOffer.mockResolvedValue({ offerId: 'offer', code: 'K7M2QP', expiresAt: '2099-01-01T00:00:00.000Z' });
      api.claim.mockResolvedValueOnce(device({ id: 'hall', name: 'Frame' }));
      api.rename.mockRejectedValueOnce(new Error('down'));
      render(FramesSettings);
      await fireEvent.click(await screen.findByRole('button', { name: 'Add a frame' }));
      await fireEvent.click(await screen.findByRole('button', { name: 'The frame is showing a code instead' }));
      await fireEvent.input(await screen.findByRole('textbox', { name: 'Code on the frame' }), {
        target: { value: 'T4HW9D' },
      });
      await fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
      const name = await screen.findByRole('textbox', { name: 'Name' });
      expect(screen.getByText('3 frames are paired, 2 showing photos now')).toBeInTheDocument();

      await fireEvent.input(name, { target: { value: 'Hallway frame' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('That change wasn’t saved. Try again.');
      expect(name).toHaveValue('Hallway frame');
    });

    it('takes the code a frame shows, says when it is wrong, then names the frame', async () => {
      api.createOffer.mockResolvedValue({ offerId: 'offer', code: 'K7M2QP', expiresAt: '2099-01-01T00:00:00.000Z' });
      api.claim.mockRejectedValueOnce(new FramesApiError(400));
      api.claim.mockResolvedValueOnce(device({ id: 'hall', name: 'Frame' }));
      api.rename.mockImplementation((id, name) => Promise.resolve(device({ id, name })));
      render(FramesSettings);
      await fireEvent.click(await screen.findByRole('button', { name: 'Add a frame' }));
      await fireEvent.click(await screen.findByRole('button', { name: 'The frame is showing a code instead' }));

      const field = await screen.findByRole('textbox', { name: 'Code on the frame' });
      await waitFor(() => expect(field).toHaveFocus());
      await fireEvent.input(field, { target: { value: 't4hw9c' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
      expect(await screen.findByText(/That code didn’t match a frame/)).toBeInTheDocument();

      await fireEvent.input(field, { target: { value: 'T4HW9D' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
      const name = await screen.findByRole('textbox', { name: 'Name' });
      await waitFor(() => expect(name).toHaveFocus());
      expect(api.claim).toHaveBeenLastCalledWith('T4HW9D');

      await fireEvent.input(name, { target: { value: 'Hallway frame' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      await waitFor(() => expect(api.rename).toHaveBeenCalledWith('hall', 'Hallway frame'));
      expect(await screen.findByText('Hallway frame')).toBeInTheDocument();
    });
  });
});
