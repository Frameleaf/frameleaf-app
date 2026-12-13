import type { ApiHttpError } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { driveConnection } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import DriveConnectForm from './DriveConnectForm.svelte';

const refusal = (message: string) => Object.assign(new Error(message), { status: 400, data: { message } });

const fill = async (address: string, username: string, password: string, nextcloud = true) => {
  await fireEvent.input(screen.getByLabelText(nextcloud ? 'Nextcloud address' : 'Server address'), {
    target: { value: address },
  });
  await fireEvent.input(screen.getByLabelText('Username'), { target: { value: username } });
  await fireEvent.input(screen.getByLabelText('App password'), { target: { value: password } });
};
const submit = () => screen.getByRole('button', { name: 'Test and connect' });

describe('Connect a Nextcloud or WebDAV server (FL-1016)', () => {
  const onConnected = vi.fn();
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.resetAllMocks();
    sdkMock.isHttpError.mockImplementation(
      (error: unknown): error is ApiHttpError => typeof error === 'object' && error !== null && 'status' in error,
    );
    sdkMock.createImportConnection.mockResolvedValue(driveConnection({ id: 'new', provider: 'webdav' }));
  });

  it('connects a Nextcloud with an app password and hands the connection on', async () => {
    render(DriveConnectForm, { onConnected });
    expect(screen.getByRole('region', { name: 'Connect your Nextcloud' })).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    await fill('https://cloud.example.test', 'taylor', 'abcd-efgh-ijkl');
    await fireEvent.click(submit());
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' })));
    expect(sdkMock.createImportConnection).toHaveBeenCalledWith({
      importConnectionCreateDto: {
        provider: 'webdav',
        displayName: 'Nextcloud (taylor on cloud.example.test)',
        credentials: {
          url: 'https://cloud.example.test',
          username: 'taylor',
          password: 'abcd-efgh-ijkl',
          nextcloud: true,
          allowPrivateAddress: false,
        },
      },
    });
  });

  it('asks for a server address when it is another WebDAV server', async () => {
    render(DriveConnectForm, { onConnected });
    await fireEvent.click(screen.getByRole('button', { name: 'Another WebDAV server' }));
    expect(screen.getByRole('region', { name: 'Connect a WebDAV server' })).toBeInTheDocument();
    await fill('https://dav.example.test/photos', 'taylor', 'abcd-efgh', false);
    await fireEvent.click(submit());
    await waitFor(() => expect(sdkMock.createImportConnection).toHaveBeenCalled());
    expect(sdkMock.createImportConnection.mock.calls[0][0].importConnectionCreateDto).toMatchObject({
      displayName: 'WebDAV (taylor on dav.example.test)',
      credentials: { nextcloud: false },
    });
  });

  it('says an app password under 8 characters is too short, and does not send it', async () => {
    render(DriveConnectForm, { onConnected });
    await fill('https://cloud.example.test', 'taylor', 'abc123');
    await fireEvent.blur(screen.getByLabelText('App password'));
    expect(screen.getByRole('alert')).toHaveTextContent('An app password has at least 8 characters. This one has 6.');
    expect(screen.getByLabelText('App password')).toHaveAttribute('aria-invalid', 'true');
    expect(submit()).toBeDisabled();
  });

  it('says when the server did not accept the username and app password', async () => {
    sdkMock.createImportConnection.mockRejectedValue(refusal('The server refused this sign-in. Sign in again.'));
    render(DriveConnectForm, { onConnected });
    await fill('https://cloud.example.test', 'taylor', 'abcd-efgh-ijkl');
    await fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server didn’t accept this username and app password. Make a new app password and try again.',
    );
    expect(onConnected).not.toHaveBeenCalled();
  });

  it('says when the server could not be reached, naming it', async () => {
    sdkMock.createImportConnection.mockRejectedValue(refusal('The server could not be reached'));
    render(DriveConnectForm, { onConnected });
    await fill('https://nas.example.test/dav', 'taylor', 'abcd-efgh-ijkl');
    await fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Frameleaf couldn’t reach nas.example.test. Check the address, and that the server is switched on.',
    );
    expect(screen.getByLabelText('Nextcloud address')).toHaveAttribute('aria-invalid', 'true');
  });

  it('warns about an http address and connects only once the home-network box is ticked', async () => {
    render(DriveConnectForm, { onConnected });
    await fill('http://nas.local/dav', 'taylor', 'abcd-efgh-ijkl');
    expect(screen.getByText('This address isn’t protected')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Use it anyway, on my home network' }));
    await fireEvent.click(submit());
    await waitFor(() => expect(sdkMock.createImportConnection).toHaveBeenCalled());
    expect(sdkMock.createImportConnection.mock.calls[0][0].importConnectionCreateDto.credentials).toMatchObject({
      allowPrivateAddress: true,
    });
  });

  it('drops the home-network question when the address is changed', async () => {
    sdkMock.createImportConnection.mockRejectedValueOnce(
      refusal('This is a private address. Allow private addresses to connect to it.'),
    );
    render(DriveConnectForm, { onConnected });
    await fill('https://nas.local', 'taylor', 'abcd-efgh-ijkl');
    await fireEvent.click(submit());
    await fireEvent.click(await screen.findByRole('checkbox'));
    await fill('https://cloud.example.test', 'taylor', 'abcd-efgh-ijkl');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await fireEvent.click(submit());
    await waitFor(() => expect(onConnected).toHaveBeenCalled());
    expect(sdkMock.createImportConnection.mock.lastCall?.[0].importConnectionCreateDto.credentials).toMatchObject({
      allowPrivateAddress: false,
    });
  });

  it('says anything else in the server’s own words', async () => {
    sdkMock.createImportConnection.mockRejectedValue(
      refusal('Only an administrator can connect to an address on the home network'),
    );
    render(DriveConnectForm, { onConnected });
    await fill('https://cloud.example.test', 'taylor', 'abcd-efgh-ijkl');
    await fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only an administrator can connect to an address on the home network',
    );
  });

  it('replaces the app password of a connection the server stopped accepting', async () => {
    const connection = driveConnection({
      id: 'c2',
      provider: 'webdav',
      displayName: 'Nextcloud (taylor on cloud.example.test)',
      status: 'sign_in_required',
    });
    sdkMock.updateImportConnection.mockResolvedValue({ ...connection, status: 'active' });
    render(DriveConnectForm, { connection, onConnected });
    await fill('https://cloud.example.test', 'taylor', 'new-app-password');
    await fireEvent.click(submit());
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ status: 'active' })));
    expect(sdkMock.updateImportConnection).toHaveBeenCalledWith({
      id: 'c2',
      importConnectionUpdateDto: expect.objectContaining({
        credentials: expect.objectContaining({ password: 'new-app-password' }),
      }),
    });
    expect(sdkMock.createImportConnection).not.toHaveBeenCalled();
  });
});
