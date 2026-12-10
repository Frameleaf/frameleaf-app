import { UserVisibility } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import LegacyContactPage from '$lib/components/frameleaf/settings/security/LegacyContactPage.svelte';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import en from '../../../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me-1', name: 'Me', isAdmin: false } },
}));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { userVisibility: UserVisibility.Everyone } },
}));
vi.mock('$lib/frameleaf/confirm', () => ({ confirmFrameleaf: vi.fn() }));
vi.mock('$lib/components/frameleaf/LockedUnlockDialog.svelte', () => ({ default: () => {} }));

describe('LegacyContactPage (FL-833)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.getLegacyContact.mockResolvedValue({
      contact: null,
      waitDays: null,
      invitedAt: null,
      acceptedAt: null,
      claim: null,
      lockedReady: false,
    });
    sdkMock.getLegacyContactsForMe.mockResolvedValue([]);
    sdkMock.searchUsers.mockResolvedValue([
      { id: 'me-1', name: 'Me', email: 'me@example.test' },
      { id: 'alex-1', name: 'Alex', email: 'alex@example.test' },
    ] as never);
  });

  it('names a legacy contact with a chosen wait period', async () => {
    sdkMock.setLegacyContact.mockResolvedValue({
      contact: { id: 'alex-1', name: 'Alex' },
      waitDays: 30,
      invitedAt: '2026-12-09T00:00:00.000Z',
      acceptedAt: null,
      claim: null,
      lockedReady: false,
    });
    render(LegacyContactPage);

    const select = await screen.findByRole('combobox', { name: 'Trusted person' });
    await fireEvent.change(select, { target: { value: 'alex-1' } });
    await fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save legacy contact' }));

    await waitFor(() =>
      expect(sdkMock.setLegacyContact).toHaveBeenCalledWith({
        legacyContactUpdateDto: { contactId: 'alex-1', waitDays: 30 },
      }),
    );
    expect(await screen.findByText('Alex is now your legacy contact.')).toBeInTheDocument();
  });

  it('surfaces a waiting claim and lets the owner refuse it', async () => {
    sdkMock.getLegacyContact.mockResolvedValue({
      contact: { id: 'alex-1', name: 'Alex' },
      waitDays: 14,
      invitedAt: '2026-11-01T00:00:00.000Z',
      acceptedAt: '2026-11-02T00:00:00.000Z',
      claim: {
        id: 'claim-1',
        requestedAt: '2026-12-01T00:00:00.000Z',
        releaseAt: '2026-12-15T00:00:00.000Z',
        outcome: 'waiting',
        decidedAt: null,
      },
      lockedReady: true,
    });
    sdkMock.refuseLegacyClaim.mockResolvedValue({
      id: 'claim-1',
      requestedAt: '2026-12-01T00:00:00.000Z',
      releaseAt: '2026-12-15T00:00:00.000Z',
      outcome: 'refused',
      decidedAt: '2026-12-09T00:00:00.000Z',
    });
    render(LegacyContactPage);

    const refuseButtons = await screen.findAllByRole('button', { name: 'Refuse request' });
    await fireEvent.click(refuseButtons[0]);

    await waitFor(() => expect(sdkMock.refuseLegacyClaim).toHaveBeenCalledWith({ id: 'claim-1' }));
    expect(await screen.findByText('Request refused. Your legacy contact has been notified.')).toBeInTheDocument();
  });

  it('lets a named contact accept an invitation and then request access', async () => {
    sdkMock.getLegacyContactsForMe.mockResolvedValue([
      {
        owner: { id: 'sam-1', name: 'Sam' },
        waitDays: 14,
        invitedAt: '2026-12-01T00:00:00.000Z',
        acceptedAt: null,
        claim: null,
        lockedReady: false,
      },
    ]);
    sdkMock.acceptLegacyContact.mockResolvedValue({
      owner: { id: 'sam-1', name: 'Sam' },
      waitDays: 14,
      invitedAt: '2026-12-01T00:00:00.000Z',
      acceptedAt: '2026-12-09T00:00:00.000Z',
      claim: null,
      lockedReady: true,
    });
    sdkMock.createLegacyClaim.mockResolvedValue({
      id: 'claim-2',
      requestedAt: '2026-12-09T00:00:00.000Z',
      releaseAt: '2026-12-23T00:00:00.000Z',
      outcome: 'waiting',
      decidedAt: null,
    });
    vi.mocked(confirmFrameleaf).mockResolvedValue(true);

    render(LegacyContactPage);

    await fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(sdkMock.acceptLegacyContact).toHaveBeenCalledWith({ ownerId: 'sam-1' }));

    await fireEvent.click(await screen.findByRole('button', { name: 'Ask for access' }));
    await waitFor(() => expect(sdkMock.createLegacyClaim).toHaveBeenCalledWith({ ownerId: 'sam-1' }));
  });
});
