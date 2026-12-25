import {
  AccountKind,
  AlbumKind,
  AlbumUserRole,
  type AccountRequestResponseDto,
  type AlbumResponseDto,
  type ServerFeaturesDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import AccountRequestsSection from './AccountRequestsSection.svelte';

const SAM = '7a1b0c2d-0000-4000-8000-0000000000b1';
const RECIPES = '6f3b1a52-4b9d-4c1e-8a7f-2d5e9c0b1a11';

const sam: AccountRequestResponseDto = {
  id: SAM,
  name: 'Sam Rivera',
  email: 'sam.rivera@example.test',
  message: 'Taylor’s cousin, from the lake trip',
  createdAt: new Date().toISOString(),
};
const jo: AccountRequestResponseDto = {
  id: '7a1b0c2d-0000-4000-8000-0000000000b2',
  name: 'Jo',
  email: 'jo@example.test',
  message: null,
  createdAt: '2026-11-02T10:00:00.000Z',
};
const recipes = {
  id: RECIPES,
  albumName: 'Family recipes',
  kind: AlbumKind.Space,
  albumUsers: [{ user: { name: 'Morgan' } }],
} as unknown as AlbumResponseDto;
const album = { ...recipes, id: 'album', albumName: 'Lake days', kind: AlbumKind.Album } as AlbumResponseDto;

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
  vi.spyOn(toastManager, 'primary').mockImplementation(() => {});
  vi.spyOn(toastManager, 'warning').mockImplementation(() => {});
  vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ email: true } as ServerFeaturesDto);
  railSession.reset();
  sdkMock.getAlbumRail.mockResolvedValue({
    albums: [recipes, album].map((item) => ({ ...item, role: AlbumUserRole.Owner })),
  } as never);
  sdkMock.getAlbumInfo.mockResolvedValue(recipes);
});

const show = (props: Partial<{ on: boolean; held: boolean; newSpace: number | null }> = {}) => {
  const onToggle = vi.fn();
  const onApproved = vi.fn();
  render(AccountRequestsSection, { on: true, newSpace: 200, onToggle, onApproved, ...props });
  return { onToggle, onApproved };
};

describe('Account requests on Settings › Users (FL-876)', () => {
  it('is off by default: the switch says so and nothing is loaded', async () => {
    const { onToggle } = show({ on: false });
    expect(screen.getByText('Off: the sign-in page has no way to ask. You add people yourself.')).toBeInTheDocument();
    expect(sdkMock.getAccountRequests).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('switch', { name: 'People can ask for an account' }));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('lists the requests waiting, with what each person wrote', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([sam, jo]);
    show();
    expect(await screen.findByText('Waiting for you (2)')).toBeInTheDocument();
    expect(screen.getByText('sam.rivera@example.test')).toBeInTheDocument();
    expect(screen.getByText('“Taylor’s cousin, from the lake trip”')).toBeInTheDocument();
    expect(screen.getByText('No message')).toBeInTheDocument();
    expect(screen.getByText(/^Asked today, /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve Sam Rivera' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline Jo' })).toBeInTheDocument();
  });

  it('says when nobody is waiting', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([]);
    show();
    expect(
      await screen.findByText('No requests waiting. New ones show here and in your notifications.'),
    ).toBeInTheDocument();
  });

  it('offers to try again when the list did not load', async () => {
    sdkMock.getAccountRequests.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([sam]);
    show();
    expect(await screen.findByText('Requests didn’t load')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Sam Rivera')).toBeInTheDocument();
  });

  it('approves as a member with the storage and the spaces chosen, and emails a link', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([sam]);
    sdkMock.approveAccountRequest.mockResolvedValue(undefined as never);
    const { onApproved } = show();

    await fireEvent.click(await screen.findByRole('button', { name: 'Approve Sam Rivera' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Approve Sam Rivera' }));
    expect(sheet.getByText('Member account. You can make Sam an administrator later from Users.')).toBeInTheDocument();
    expect(sheet.getByText(`${sam.email} · “${sam.message}”`)).toBeInTheDocument();
    expect(sheet.getByText('Sam chooses their own password')).toBeInTheDocument();
    // only spaces are offered, not ordinary albums
    expect(await sheet.findByText('Family recipes')).toBeInTheDocument();
    expect(sheet.queryByText('Lake days')).not.toBeInTheDocument();
    await fireEvent.click(sheet.getByRole('checkbox'));
    await fireEvent.click(sheet.getByRole('button', { name: 'Approve and email Sam' }));

    await waitFor(() =>
      expect(sdkMock.approveAccountRequest).toHaveBeenCalledWith({
        id: SAM,
        accountRequestApproveDto: {
          accountKind: AccountKind.Standard,
          quotaSizeInBytes: 200_000_000_000,
          spaceIds: [RECIPES],
        },
      }),
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve Sam Rivera' })).not.toBeInTheDocument());
    expect(onApproved).toHaveBeenCalled();
    expect(toastManager.primary).toHaveBeenCalledWith(
      'Sam Rivera is added as a member. An email with a link to choose a password is on its way to sam.rivera@example.test.',
    );
  });

  it('says when approving cannot work yet because the server has no email', async () => {
    vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ email: false } as ServerFeaturesDto);
    sdkMock.getAccountRequests.mockResolvedValue([sam]);
    show();
    expect(await screen.findByText('Email is not set up')).toBeInTheDocument();
  });

  it.each([
    ['says the account was made when only its email failed', 500, 1],
    ['does not say so when another administrator answered the request first', 400, 0],
  ])('%s', async (_name, status, warnings) => {
    vi.spyOn(toastManager, 'danger').mockImplementation(() => {});
    sdkMock.getAccountRequests.mockResolvedValueOnce([sam]).mockResolvedValue([]);
    sdkMock.isHttpError.mockReturnValue(true);
    sdkMock.approveAccountRequest.mockRejectedValue(Object.assign(new Error('refused'), { status, data: {} }));
    const { onApproved } = show();

    await fireEvent.click(await screen.findByRole('button', { name: 'Approve Sam Rivera' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Approve Sam Rivera' }));
    await fireEvent.click(sheet.getByRole('button', { name: 'Approve and email Sam' }));

    await waitFor(() => expect(onApproved).toHaveBeenCalled());
    expect(vi.mocked(toastManager.warning).mock.calls).toEqual(
      Array.from({ length: warnings }, () => [
        'Sam Rivera’s account is made, but the email with their link wasn’t sent. Send a new link from Users.',
      ]),
    );
  });

  it('can approve as a guest, never as an administrator', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([sam]);
    sdkMock.approveAccountRequest.mockResolvedValue(undefined as never);
    show();

    await fireEvent.click(await screen.findByRole('button', { name: 'Approve Sam Rivera' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Approve Sam Rivera' }));
    const kind = sheet.getByRole('combobox', { name: 'Account type' });
    expect([...kind.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Member', 'Guest']);
    await fireEvent.change(kind, { target: { value: AccountKind.Guest } });
    await fireEvent.click(sheet.getByRole('button', { name: 'Approve and email Sam' }));

    await waitFor(() =>
      expect(sdkMock.approveAccountRequest).toHaveBeenCalledWith({
        id: SAM,
        accountRequestApproveDto: { accountKind: AccountKind.Guest, quotaSizeInBytes: 0 },
      }),
    );
  });

  it('does not approve while the storage amount is not one it accepts', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([sam]);
    show();

    await fireEvent.click(await screen.findByRole('button', { name: 'Approve Sam Rivera' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Approve Sam Rivera' }));
    await fireEvent.change(sheet.getByRole('combobox', { name: 'Storage' }), { target: { value: 'other' } });
    const amount = sheet.getByRole('spinbutton');
    await fireEvent.input(amount, { target: { value: '0' } });
    await fireEvent.click(sheet.getByRole('button', { name: 'Approve and email Sam' }));

    expect(amount).toHaveFocus();
    expect(sdkMock.approveAccountRequest).not.toHaveBeenCalled();
  });

  it('declines after asking, and sends nothing', async () => {
    sdkMock.getAccountRequests.mockResolvedValue([sam]);
    sdkMock.declineAccountRequest.mockResolvedValue(undefined as never);
    show();

    await fireEvent.click(await screen.findByRole('button', { name: 'Decline Sam Rivera' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Decline Sam Rivera’s request?' }));
    expect(
      sheet.getByText('The request is removed and nothing is sent to Sam. They can ask again later.'),
    ).toBeInTheDocument();
    await fireEvent.click(sheet.getByRole('button', { name: 'Decline' }));

    await waitFor(() => expect(sdkMock.declineAccountRequest).toHaveBeenCalledWith({ id: SAM }));
    await waitFor(() => expect(toastManager.primary).toHaveBeenCalledWith('Declined. Sam Rivera’s request is gone.'));
    expect(sdkMock.approveAccountRequest).not.toHaveBeenCalled();
  });
});
