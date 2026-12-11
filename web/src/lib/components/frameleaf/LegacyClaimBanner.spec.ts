import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import LegacyClaimBanner from '$lib/components/frameleaf/LegacyClaimBanner.svelte';
import { legacyContact } from '$lib/frameleaf/legacy-contact.svelte';
import en from '../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me-1', name: 'Me', isAdmin: false } },
}));

const claim = {
  id: 'claim-1',
  requestedAt: '2026-12-01T00:00:00.000Z',
  releaseAt: '2026-12-15T00:00:00.000Z',
  outcome: 'waiting',
  decidedAt: null,
};
const mine = {
  contact: { id: 'alex-1', name: 'Alex' },
  waitDays: 14,
  invitedAt: '2026-11-01T00:00:00.000Z',
  acceptedAt: '2026-11-02T00:00:00.000Z',
  claim,
  lockedReady: true,
};

describe('LegacyClaimBanner (FL-851)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    legacyContact.mine = null;
    sdkMock.getLegacyContact.mockResolvedValue(mine);
  });

  it('stays out of the way when no request is waiting', async () => {
    sdkMock.getLegacyContact.mockResolvedValue({ ...mine, claim: null });
    render(LegacyClaimBanner);

    await waitFor(() => expect(sdkMock.getLegacyContact).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('cancels a waiting request from any page', async () => {
    sdkMock.refuseLegacyClaim.mockResolvedValue({
      ...claim,
      outcome: 'refused',
      decidedAt: '2026-12-09T00:00:00.000Z',
    });
    render(LegacyClaimBanner);

    expect(await screen.findByText('Alex asked for access to your library')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel the request' }));

    await waitFor(() => expect(sdkMock.refuseLegacyClaim).toHaveBeenCalledWith({ id: 'claim-1' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('stays closed for this browser session once closed', async () => {
    const first = render(LegacyClaimBanner);
    // the banner's own close button: a toast from an earlier test can still be on the page
    const banner = await screen.findByRole('alert');
    await fireEvent.click(within(banner).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    first.unmount();

    render(LegacyClaimBanner);
    await waitFor(() => expect(sdkMock.getLegacyContact).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
