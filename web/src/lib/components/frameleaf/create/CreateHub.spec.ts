import { CloudLinkState } from '@frameleaf/sdk';
import { cleanup, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';
import CreateHub from './CreateHub.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

/** FL-2318: only an administrator can link this server to Frameleaf Cloud, so only they are sent to set it up. */
describe('CreateHub on a server not linked to Frameleaf Cloud', () => {
  beforeAll(() => addMessages('dev', en));

  beforeEach(() => {
    sdkMock.getCloudCreations.mockResolvedValue({
      available: false,
      availableUsd: null,
      destinationId: null,
      inProgress: [],
      reason: 'not-set-up',
      recent: [],
    });
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [] } } as never);
    sdkMock.getCloudStatus.mockResolvedValue({ state: CloudLinkState.Unlinked, account: null } as never);
  });
  afterEach(() => {
    cleanup();
    authManager.reset();
  });

  it('tells a member who can link it, with no setup button that leads nowhere (FL-2318)', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    render(CreateHub);
    expect(await screen.findByText(en.frameleaf_create_not_linked_member)).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_create_not_linked_body)).toBeNull();
    expect(screen.queryByRole('link', { name: en.frameleaf_create_set_up_cloud })).toBeNull();
  });

  it('still sends an administrator to the Cloud settings to link it', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    render(CreateHub);
    const setup = await screen.findByRole('link', { name: en.frameleaf_create_set_up_cloud });
    expect(setup.getAttribute('href')).toContain('area=cloud');
    expect(screen.getByText(en.frameleaf_create_not_linked_body)).toBeInTheDocument();
  });

  // FL-2342: the account menu says "Link ended" for a link Frameleaf Cloud ended; Create must not say "not linked yet"
  it('tells an administrator that Frameleaf Cloud ended the link, and offers to link again', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudCreations.mockResolvedValue({
      available: false,
      availableUsd: null,
      destinationId: 'cloud',
      inProgress: [],
      reason: 'revoked',
      recent: [],
    });
    sdkMock.getCloudStatus.mockResolvedValue({
      state: CloudLinkState.Revoked,
      account: null,
      revoked: { reason: null },
    } as never);
    render(CreateHub);
    const again = await screen.findByRole('link', { name: en.frameleaf_cloud_link_again });
    expect(again.getAttribute('href')).toContain('area=cloud');
    expect(screen.getByText(new RegExp(en.frameleaf_cloud_revoked_no_reason))).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_create_not_linked_body)).toBeNull();
    expect(screen.queryByRole('link', { name: en.frameleaf_create_set_up_cloud })).toBeNull();
  });

  it('gives the reason Frameleaf Cloud gave for ending the link', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({
      state: CloudLinkState.Revoked,
      account: null,
      revoked: { reason: 'This server was removed from your account.' },
    } as never);
    render(CreateHub);
    expect(await screen.findByText(/This server was removed from your account\./)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(en.frameleaf_cloud_revoked_no_reason))).toBeNull();
  });
});
