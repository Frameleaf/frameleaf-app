import { ConnectAlbumWorkspace, type OAuthAppGrantDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import ConnectedAppsSection from '$lib/components/frameleaf/access/ConnectedAppsSection.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { handleError } from '$lib/utils/handle-error';
import en from '../../../../../../i18n/en.json';

vi.mock('$lib/utils/handle-error', () => ({ handleError: vi.fn() }));

const grant = (overrides: Partial<OAuthAppGrantDto> = {}): OAuthAppGrantDto => ({
  id: 'grant-1',
  client: {
    id: 'client-1',
    name: 'Claude',
    verified: true,
    maker: 'Anthropic',
    knownApp: 'claude',
    returnTo: 'claude.ai',
  },
  scopes: ['library:read', 'people:read'],
  resource: null,
  accessPolicy: null,
  policyRevision: 0,
  availableAlbums: [],
  createdAt: '2026-11-04T10:00:00.000Z',
  lastUsedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  lastUsedVia: 'relay',
  ...overrides,
});

const plan = (remoteAccess: boolean, publicUrl: string | null = 'https://taylor-home.frameleaf.cloud', mcp = true) => {
  vi.spyOn(featureFlagsManager, 'value', 'get').mockReturnValue({ remoteAccess, mcp } as never);
  vi.spyOn(serverConfigManager, 'value', 'get').mockReturnValue({
    externalDomain: '',
    frameleaf: { publicUrl },
  } as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  sdkMock.isHttpError.mockImplementation((error) => typeof error === 'object' && !!error && 'status' in error);
  addMessages('dev', en);
  plan(true);
  // FL-2231: the page never probes the assistant address, so nothing answers 401 in the console
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 401 }));
});

describe('ConnectedAppsSection (FL-860)', () => {
  it('removes unavailable album selections when saving reduced access', async () => {
    const policy = {
      version: 1 as const,
      allLibraryRead: false,
      readAlbumIds: ['read', 'locked'],
      writableAlbumIds: ['deleted', 'mixed'],
      writeWorkspaces: [],
    };
    sdkMock.getOAuthAppGrants.mockResolvedValue([
      grant({
        scopes: ['library:read', 'boards:upload'],
        accessPolicy: policy,
        availableAlbums: [
          { id: 'read', name: 'Holiday', workspace: ConnectAlbumWorkspace.Photo, canWrite: true },
          { id: 'mixed', name: 'Mixed', workspace: ConnectAlbumWorkspace.Both, canWrite: false },
        ],
      }),
    ]);
    render(ConnectedAppsSection);
    await fireEvent.click(await screen.findByRole('button', { name: 'What Claude can do' }));
    expect(
      screen.getByText('Unavailable albums will be removed from this connection when you save.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Add to Mixed' })).not.toBeChecked();
    sdkMock.narrowOAuthAppAccessPolicy.mockResolvedValue({
      accessPolicy: { ...policy, readAlbumIds: [], writableAlbumIds: [] },
      policyRevision: 2,
    });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'See Holiday' }));
    await fireEvent.click(screen.getByRole('button', { name: en.save }));
    expect(await screen.findByText(en.frameleaf_connect_policy_saved)).toBeInTheDocument();
    expect(sdkMock.narrowOAuthAppAccessPolicy).toHaveBeenCalledWith({
      id: 'grant-1',
      connectAccessPolicy: { ...policy, readAlbumIds: [], writableAlbumIds: [] },
    });
  });

  it('persists a narrowed policy and leaves the selected policy intact after a failed save', async () => {
    const policy = {
      version: 1 as const,
      allLibraryRead: false,
      readAlbumIds: ['read'],
      writableAlbumIds: [] as string[],
      writeWorkspaces: [],
    };
    sdkMock.getOAuthAppGrants.mockResolvedValue([
      grant({
        scopes: ['library:read'],
        accessPolicy: policy,
        availableAlbums: [{ id: 'read', name: 'Holiday', workspace: ConnectAlbumWorkspace.Photo, canWrite: true }],
      }),
    ]);
    sdkMock.narrowOAuthAppAccessPolicy
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ accessPolicy: { ...policy, readAlbumIds: [] }, policyRevision: 2 });
    render(ConnectedAppsSection);
    await fireEvent.click(await screen.findByRole('button', { name: 'What Claude can do' }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'See Holiday' }));
    await fireEvent.click(screen.getByRole('button', { name: en.save }));
    await waitFor(() => expect(handleError).toHaveBeenCalledWith({ status: 503 }, en.frameleaf_connect_policy_failed));
    expect(screen.getByRole('checkbox', { name: 'See Holiday' })).not.toBeChecked();
    await fireEvent.click(screen.getByRole('button', { name: en.save }));
    expect(await screen.findByText(en.frameleaf_connect_policy_saved)).toBeInTheDocument();
    expect(sdkMock.narrowOAuthAppAccessPolicy).toHaveBeenLastCalledWith({
      id: 'grant-1',
      connectAccessPolicy: { ...policy, readAlbumIds: [] },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'What Claude can do' }));
    expect(screen.queryByRole('checkbox', { name: 'See Holiday' })).not.toBeInTheDocument();
  });

  it('offers only the currently granted albums when reducing access', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([
      grant({
        scopes: ['library:read', 'boards:upload'],
        accessPolicy: {
          version: 1,
          allLibraryRead: false,
          readAlbumIds: ['read'],
          writableAlbumIds: ['write'],
          writeWorkspaces: [],
        },
        availableAlbums: [
          { id: 'read', name: 'Holiday', workspace: ConnectAlbumWorkspace.Photo, canWrite: true },
          { id: 'write', name: 'Artwork', workspace: ConnectAlbumWorkspace.Design, canWrite: true },
          { id: 'other', name: 'Private', workspace: ConnectAlbumWorkspace.Photo, canWrite: true },
        ],
      }),
    ]);
    render(ConnectedAppsSection);
    await fireEvent.click(await screen.findByRole('button', { name: 'What Claude can do' }));
    expect(screen.getByRole('checkbox', { name: 'See Holiday' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Add to Artwork' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'See Private' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: en.frameleaf_connect_all_read })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.save })).toBeInTheDocument();
  });

  it('allows a configured HTTPS address without a Frameleaf relay plan', async () => {
    plan(false, null);
    vi.spyOn(serverConfigManager, 'value', 'get').mockReturnValue({
      externalDomain: 'https://photos.example.com',
      frameleaf: { publicUrl: null },
    } as never);
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);
    expect(await screen.findByText('https://photos.example.com/api/mcp')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_apps_setup_claude_1_title)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_apps_setup_needs_remote_title)).not.toBeInTheDocument();
  });

  it('lists your apps with what they can do, when they were used and how they connected', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([grant()]);
    render(ConnectedAppsSection);

    expect(await screen.findByText('Sees your photos and knows who’s who')).toBeInTheDocument();
    expect(screen.getAllByText('Claude').length).toBeGreaterThan(0);
    expect(screen.getByText('Sees your photos and knows who’s who')).toBeInTheDocument();
    expect(screen.getByText(/Through remote access · allowed/)).toBeInTheDocument();
    expect(screen.getByText(/1 app can use your library/)).toBeInTheDocument();
  });

  it('says when nothing is connected and offers to connect an assistant', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_hero_none)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: en.frameleaf_apps_connect_assistant })).toBeInTheDocument();
  });

  it('says when the list couldn’t be loaded and tries again', async () => {
    sdkMock.getOAuthAppGrants.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([grant()]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_hero_error)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_apps_try_again }));
    expect(await screen.findByText(/1 app can use your library/)).toBeInTheDocument();
  });

  it('warns about an app unused for 90 days', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([
      grant({ lastUsedAt: new Date(Date.now() - 100 * 86_400_000).toISOString() }),
    ]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(/Claude hasn’t been used for 3 months/)).toBeInTheDocument();
  });

  it('Remove asks first, revokes the grant and takes it off the list', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([grant()]);
    sdkMock.revokeOAuthAppGrant.mockResolvedValue(undefined as never);
    render(ConnectedAppsSection);

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Claude’s access' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/stops being able to use your library straight away/)).toBeInTheDocument();
    await fireEvent.click(within(dialog).getByRole('button', { name: en.frameleaf_apps_remove_access }));

    await waitFor(() => expect(sdkMock.revokeOAuthAppGrant).toHaveBeenCalledWith({ id: 'grant-1' }));
    expect(await screen.findByText('Claude can no longer use your library.')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_apps_hero_none)).toBeInTheDocument();
  });

  it('reports a removal that failed, but not one already gone (404)', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([grant()]);
    sdkMock.revokeOAuthAppGrant.mockRejectedValueOnce({ status: 500 });
    render(ConnectedAppsSection);

    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Claude’s access' }));
    await fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: en.frameleaf_apps_remove_access }),
    );
    await waitFor(() => expect(handleError).toHaveBeenCalledTimes(1));

    vi.mocked(handleError).mockClear();
    sdkMock.revokeOAuthAppGrant.mockRejectedValueOnce({ status: 404 });
    await fireEvent.click(await screen.findByRole('button', { name: 'Remove Claude’s access' }));
    await fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: en.frameleaf_apps_remove_access }),
    );
    await waitFor(() => expect(sdkMock.getOAuthAppGrants).toHaveBeenCalledTimes(3));
    expect(handleError).not.toHaveBeenCalled();
  });

  it('offers no assistant setup while the server has no assistant address', async () => {
    plan(true, 'https://taylor-home.frameleaf.cloud', false);
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_hero_none)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_apps_setup_title)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.frameleaf_apps_connect_assistant })).not.toBeInTheDocument();
  });

  it('learns about the assistant address from the server features, without a failing request (FL-2231)', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_setup_title)).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith('/api/mcp', expect.anything());
    expect(fetch).not.toHaveBeenCalled();
  });

  it('with remote access, shows the remote assistant address and the Claude steps', async () => {
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText('https://taylor-home.frameleaf.cloud/api/mcp')).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_apps_setup_claude_1_title)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_apps_setup_needs_remote_title)).not.toBeInTheDocument();
  });

  it('without a plan, shows only the home address and no Claude or ChatGPT steps', async () => {
    plan(false, null);
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_setup_needs_remote_title)).toBeInTheDocument();
    expect(screen.getByText(`${location.origin}/api/mcp`)).toBeInTheDocument();
    expect(screen.queryByText(/frameleaf\.cloud/)).not.toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_apps_setup_claude_1_title)).not.toBeInTheDocument();
    expect(screen.getByText(/Claude can’t reach a server that’s on your home network only/)).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_apps_setup_local }));
    expect(screen.getByText(en.frameleaf_apps_setup_local_1_title)).toBeInTheDocument();
  });

  it('a plan whose remote address is not published yet still shows the home address only', async () => {
    plan(true, null);
    sdkMock.getOAuthAppGrants.mockResolvedValue([]);
    render(ConnectedAppsSection);

    expect(await screen.findByText(en.frameleaf_apps_setup_needs_remote_title)).toBeInTheDocument();
  });
});
