import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { driveConnection } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import SmugMugConnectForm from './SmugMugConnectForm.svelte';

describe('SmugMug connect form (FL-1047)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(globalThis, 'open').mockReturnValue({
      opener: null,
      location: { replace: vi.fn() },
      close: vi.fn(),
    } as unknown as Window);
  });

  it('starts OAuth 1.0a PIN sign-in with API key, secret and Locked toggle, then finishes with the code', async () => {
    sdkMock.startImportSignIn.mockResolvedValue({
      authorizationUrl: 'https://secure.smugmug.com/services/oauth/1.0a/authorize?oauth_token=REQ1',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      signInToken: 'sealed-token',
    });
    sdkMock.completeImportSignIn.mockResolvedValue({ state: 'connected', connectionId: 'smug-1' });
    const onConnected = vi.fn();

    render(SmugMugConnectForm, { onConnected });
    await fireEvent.input(screen.getByLabelText('SmugMug API key'), { target: { value: 'api-key-123456' } });
    await fireEvent.input(screen.getByLabelText('SmugMug API secret'), { target: { value: 'api-secret-123456' } });
    await fireEvent.click(screen.getByRole('switch', { name: 'Put hidden photos in Locked' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Continue to SmugMug' }));

    await waitFor(() =>
      expect(sdkMock.startImportSignIn).toHaveBeenCalledWith({
        provider: 'smugmug',
        importSignInStartDto: {
          apiKey: 'api-key-123456',
          apiSecret: 'api-secret-123456',
          lockPrivate: true,
        },
      }),
    );

    const codeInput = await screen.findByLabelText('Verification code');
    await fireEvent.input(codeInput, { target: { value: '654321' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }));

    await waitFor(() =>
      expect(sdkMock.completeImportSignIn).toHaveBeenCalledWith({
        provider: 'smugmug',
        importSignInCompleteDto: {
          signInToken: 'sealed-token',
          verifier: '654321',
        },
      }),
    );
    expect(onConnected).toHaveBeenCalledWith('smug-1');
  });

  it('allows direct connection when access token and secret are supplied in Advanced', async () => {
    sdkMock.createImportConnection.mockResolvedValue(driveConnection({ id: 'smug-direct', provider: 'smugmug' }));
    const onConnected = vi.fn();

    render(SmugMugConnectForm, { onConnected });
    await fireEvent.input(screen.getByLabelText('SmugMug API key'), { target: { value: 'api-key-123456' } });
    await fireEvent.input(screen.getByLabelText('SmugMug API secret'), { target: { value: 'api-secret-123456' } });
    await fireEvent.click(screen.getByText('Already have an access token?'));
    await fireEvent.input(screen.getByLabelText('Access token'), { target: { value: 'access-token-1234' } });
    await fireEvent.input(screen.getByLabelText('Access token secret'), { target: { value: 'access-secret-1234' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Test and connect' }));

    await waitFor(() =>
      expect(sdkMock.createImportConnection).toHaveBeenCalledWith({
        importConnectionCreateDto: {
          provider: 'smugmug',
          displayName: 'SmugMug',
          credentials: {
            apiKey: 'api-key-123456',
            apiSecret: 'api-secret-123456',
            accessToken: 'access-token-1234',
            accessTokenSecret: 'access-secret-1234',
            lockPrivate: false,
          },
        },
      }),
    );
    expect(onConnected).toHaveBeenCalledWith('smug-direct');
  });
});
