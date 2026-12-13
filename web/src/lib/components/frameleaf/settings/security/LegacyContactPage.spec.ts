import { UserVisibility } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import LegacyContactPage from '$lib/components/frameleaf/settings/security/LegacyContactPage.svelte';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { legacyContact } from '$lib/frameleaf/legacy-contact.svelte';
import en from '../../../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me-1', name: 'Me', isAdmin: false } },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { userVisibility: UserVisibility.Everyone } },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/components/frameleaf/LockedUnlockDialog.svelte', () => ({ default: () => {} }));

const none = { contact: null, waitDays: null, invitedAt: null, acceptedAt: null, claim: null, lockedReady: false };
const alex = {
  contact: { id: 'alex-1', name: 'Alex' },
  waitDays: 14,
  invitedAt: '2026-11-01T00:00:00.000Z',
  acceptedAt: '2026-11-02T00:00:00.000Z',
  claim: null,
  lockedReady: true,
};
const fromSam = {
  owner: { id: 'sam-1', name: 'Sam' },
  waitDays: 14,
  invitedAt: '2026-12-01T00:00:00.000Z',
  acceptedAt: null,
  claim: null,
  lockedReady: false,
};
const waiting = {
  id: 'claim-2',
  requestedAt: '2026-12-09T00:00:00.000Z',
  releaseAt: '2026-12-23T00:00:00.000Z',
  outcome: 'waiting',
  decidedAt: null,
};

describe('LegacyContactPage (FL-851)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    legacyContact.mine = null;
    sdkMock.getLegacyContact.mockResolvedValue(none);
    sdkMock.getLegacyContactsForMe.mockResolvedValue([]);
    sdkMock.searchUsers.mockResolvedValue([
      { id: 'me-1', name: 'Me', email: 'me@example.test' },
      { id: 'alex-1', name: 'Alex', email: 'alex@example.test' },
    ] as never);
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);
  });

  it('chooses a legacy contact and a waiting time from the sheet', async () => {
    sdkMock.setLegacyContact.mockResolvedValue({ ...alex, waitDays: 30, acceptedAt: null });
    render(LegacyContactPage);

    expect(await screen.findByText('You haven’t chosen a legacy contact')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Choose a legacy contact' }));

    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).queryByRole('radio', { name: 'Me' })).not.toBeInTheDocument();
    await fireEvent.click(within(sheet).getByRole('radio', { name: 'Alex' }));
    await fireEvent.click(within(sheet).getByRole('button', { name: '30 days' }));
    await fireEvent.click(within(sheet).getByRole('button', { name: 'Ask Alex' }));

    await waitFor(() =>
      expect(sdkMock.setLegacyContact).toHaveBeenCalledWith({
        legacyContactUpdateDto: { contactId: 'alex-1', waitDays: 30 },
      }),
    );
    expect(await screen.findByText('Waiting for Alex to accept')).toBeInTheDocument();
    expect(screen.getByText('Asked')).toBeInTheDocument();
  });

  it('saves a new waiting time as soon as it is picked', async () => {
    sdkMock.getLegacyContact.mockResolvedValue(alex);
    sdkMock.setLegacyContact.mockResolvedValue({ ...alex, waitDays: 7 });
    render(LegacyContactPage);

    expect(await screen.findByText('Alex is your legacy contact')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: '7 days' }));

    await waitFor(() =>
      expect(sdkMock.setLegacyContact).toHaveBeenCalledWith({
        legacyContactUpdateDto: { contactId: 'alex-1', waitDays: 7 },
      }),
    );
  });

  it('removes the contact after asking, and says they were told', async () => {
    sdkMock.getLegacyContact.mockResolvedValue(alex);
    sdkMock.removeLegacyContact.mockResolvedValue(void 0 as never);
    render(LegacyContactPage);

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(sdkMock.removeLegacyContact).toHaveBeenCalled());
    expect(await screen.findByText('Alex is no longer your legacy contact. They’ve been told.')).toBeInTheDocument();
    expect(screen.getByText('You haven’t chosen a legacy contact')).toBeInTheDocument();
  });

  it('says Locked photos come as Locked copies, to the owner and to the person invited', async () => {
    sdkMock.getLegacyContact.mockResolvedValue(alex);
    sdkMock.getLegacyContactsForMe.mockResolvedValue([fromSam]);
    render(LegacyContactPage);

    expect(
      await screen.findByText('Alex also gets your Locked photos, as Locked copies they open with their own PIN.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Locked photos come as Locked copies. You open them with your own PIN.'),
    ).toBeInTheDocument();
  });

  it('lets the person invited accept, then ask for access', async () => {
    sdkMock.getLegacyContactsForMe.mockResolvedValue([fromSam]);
    sdkMock.acceptLegacyContact.mockResolvedValue({ ...fromSam, acceptedAt: '2026-12-09T00:00:00.000Z' });
    sdkMock.createLegacyClaim.mockResolvedValue(waiting);
    render(LegacyContactPage);

    expect(await screen.findByText('Sam asked you to be their legacy contact')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(sdkMock.acceptLegacyContact).toHaveBeenCalledWith({ ownerId: 'sam-1' }));

    await fireEvent.click(await screen.findByRole('button', { name: 'Ask for access' }));
    await waitFor(() => expect(sdkMock.createLegacyClaim).toHaveBeenCalledWith({ ownerId: 'sam-1' }));
    expect(await screen.findByRole('button', { name: 'Withdraw my request' })).toBeInTheDocument();
  });

  it('lets the person invited decline without a second question', async () => {
    sdkMock.getLegacyContactsForMe.mockResolvedValue([fromSam]);
    sdkMock.declineLegacyContact.mockResolvedValue(void 0 as never);
    render(LegacyContactPage);

    await fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));

    await waitFor(() => expect(sdkMock.declineLegacyContact).toHaveBeenCalledWith({ ownerId: 'sam-1' }));
    expect(confirmFrameleaf).not.toHaveBeenCalled();
    expect(await screen.findByText('You’re no longer Sam’s legacy contact. They’ve been told.')).toBeInTheDocument();
    expect(screen.queryByText('Sam asked you to be their legacy contact')).not.toBeInTheDocument();
  });

  it('withdraws a waiting request', async () => {
    sdkMock.getLegacyContactsForMe.mockResolvedValue([
      { ...fromSam, acceptedAt: '2026-12-02T00:00:00.000Z', claim: waiting },
    ]);
    sdkMock.withdrawLegacyClaim.mockResolvedValue(void 0 as never);
    render(LegacyContactPage);

    await fireEvent.click(await screen.findByRole('button', { name: 'Withdraw my request' }));

    await waitFor(() => expect(sdkMock.withdrawLegacyClaim).toHaveBeenCalledWith({ ownerId: 'sam-1' }));
    expect(
      await screen.findByText('Request withdrawn. Sam has been told, and nothing was shared.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask for access' })).toBeInTheDocument();
  });

  it('opens the library once access is given', async () => {
    sdkMock.getLegacyContactsForMe.mockResolvedValue([
      { ...fromSam, acceptedAt: '2026-12-02T00:00:00.000Z', claim: { ...waiting, outcome: 'released' } },
    ]);
    render(LegacyContactPage);

    expect(await screen.findByText('You can now see Sam’s library')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Sam’s library' })).toBeInTheDocument();
  });
});
