import { render, screen, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { driveConnection } from '@test-data/frameleaf/cloud-drives';
import en from '../../../../../../../../i18n/en.json';
import ImportConnectorTiles from './ImportConnectorTiles.svelte';

const ALL = ['webdav', 'dropbox', 'onedrive', 'google-drive'];

describe('Import: cloud drives on the hub (FL-1016)', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    sdkMock.getImportConnectionProviders.mockResolvedValue({ providers: ALL });
    sdkMock.getImportConnections.mockResolvedValue([]);
  });

  it('offers a Beta tile for each kind of drive, each saying nothing is deleted at the source', async () => {
    render(ImportConnectorTiles);
    const drives = await screen.findByRole('region', { name: 'From a cloud drive' });
    const tiles = within(drives).getAllByRole('link');
    expect(tiles.map((tile) => tile.querySelector('strong')?.textContent)).toEqual([
      'Nextcloud or WebDAV',
      'Dropbox',
      'OneDrive',
      'Google Drive',
    ]);
    for (const tile of tiles) {
      expect(within(tile).getByText('Beta')).toBeInTheDocument();
      expect(within(tile).getByText('Nothing is deleted at the source.')).toBeInTheDocument();
    }
    expect(tiles[1]).toHaveAttribute(
      'href',
      '/user-settings?area=backup&section=cloud-drive&source=dropbox&step=connect',
    );
    // Nothing is connected, so there is no list of drives.
    expect(screen.queryByRole('region', { name: 'Your connected drives' })).not.toBeInTheDocument();
  });

  it('hides a kind of drive the server does not offer', async () => {
    sdkMock.getImportConnectionProviders.mockResolvedValue({ providers: ['webdav', 'fake'] });
    render(ImportConnectorTiles);
    const drives = await screen.findByRole('region', { name: 'From a cloud drive' });
    expect(within(drives).getAllByRole('link')).toHaveLength(1);
    expect(within(drives).queryByText('Dropbox')).not.toBeInTheDocument();
  });

  it('offers Flickr and chat exports, and SmugMug only where the server has it (FL-1045, FL-1047, FL-1048)', async () => {
    sdkMock.getImportConnectionProviders.mockResolvedValue({ providers: [...ALL, 'smugmug'] });
    render(ImportConnectorTiles);
    const services = screen.getByRole('region', { name: 'From a photo service or chat app' });
    await vi.waitFor(() => expect(within(services).getAllByRole('link')).toHaveLength(3));
    const tiles = within(services).getAllByRole('link');
    expect(tiles.map((tile) => tile.querySelector('strong')?.textContent)).toEqual([
      'Flickr',
      'SmugMug',
      'WhatsApp and Telegram',
    ]);
    expect(tiles[0]).toHaveAttribute('href', '/user-settings?area=backup&section=flickr');
    expect(tiles[1]).toHaveAttribute(
      'href',
      '/user-settings?area=backup&section=cloud-drive&source=smugmug&step=connect',
    );
    expect(tiles[2]).toHaveAttribute('href', '/user-settings?area=backup&section=chat-export');
    // SmugMug is not offered again as a cloud drive.
    const drives = screen.getByRole('region', { name: 'From a cloud drive' });
    expect(within(drives).queryByText('SmugMug')).not.toBeInTheDocument();
  });

  it('leaves SmugMug out when the server does not offer it', async () => {
    render(ImportConnectorTiles);
    await screen.findByRole('region', { name: 'From a cloud drive' });
    const services = screen.getByRole('region', { name: 'From a photo service or chat app' });
    expect(within(services).getAllByRole('link')).toHaveLength(2);
    expect(within(services).queryByText('SmugMug')).not.toBeInTheDocument();
  });

  it('lists your own drives with their last check, what they brought in and what needs you', async () => {
    sdkMock.getImportConnections.mockResolvedValue([
      driveConnection(),
      driveConnection({
        id: 'c2',
        provider: 'webdav',
        displayName: 'Nextcloud (taylor on cloud.example.test)',
        status: 'sign_in_required',
        roots: ['Photos'],
        importedItems: 6930,
      }),
      // A kind of source this page does not draw (the testing source) is left out.
      driveConnection({ id: 'c3', provider: 'fake' }),
    ]);
    render(ImportConnectorTiles);
    const yours = await screen.findByRole('region', { name: 'Your connected drives' });
    expect(
      within(yours).getByText('Only you see your own drives. Everyone on this server connects theirs.'),
    ).toBeInTheDocument();
    const rows = within(yours).getAllByRole('listitem');
    expect(rows).toHaveLength(2);

    expect(within(rows[0]).getByText('Dropbox')).toBeInTheDocument();
    expect(within(rows[0]).getByText('taylor@example.test · 2 folders')).toBeInTheDocument();
    expect(within(rows[0]).getByText(/^Checked on /)).toBeInTheDocument();
    expect(within(rows[0]).getByText('6,942 photos')).toBeInTheDocument();
    expect(within(rows[0]).getByRole('link', { name: 'Open Dropbox' })).toHaveAttribute(
      'href',
      '/user-settings?area=backup&section=cloud-drive&source=dropbox&connection=c1',
    );

    expect(within(rows[1]).getByText('Needs a new app password')).toBeInTheDocument();
    expect(within(rows[1]).getByText(/^Nothing has come in since /)).toBeInTheDocument();
    expect(within(rows[1]).getByRole('link', { name: 'Fix Nextcloud' })).toHaveAttribute(
      'href',
      '/user-settings?area=backup&section=cloud-drive&source=webdav&connection=c2&step=connected',
    );
  });

  it('still offers the tiles when the list of connections cannot be read', async () => {
    sdkMock.getImportConnections.mockRejectedValue(new Error('offline'));
    render(ImportConnectorTiles);
    const drives = await screen.findByRole('region', { name: 'From a cloud drive' });
    expect(within(drives).getAllByRole('link')).toHaveLength(4);
  });
});
