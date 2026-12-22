import { CloudLinkState } from '@frameleaf/sdk';
import { cleanup, render, screen } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import PrintsUnlinked from '$lib/components/frameleaf/prints/PrintsUnlinked.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { userAdminFactory } from '@test-data/factories/user-factory';
import en from '../../../../../../i18n/en.json';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

/** FL-2347: Prints reads the Cloud link as Create and the account menu do, so an ended link reads as ended. */
describe('PrintsUnlinked', () => {
  beforeAll(() => addMessages('dev', en));
  afterEach(() => {
    cleanup();
    authManager.reset();
  });

  it('tells an administrator that Frameleaf Cloud ended the link, and offers to link again', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({
      state: CloudLinkState.Revoked,
      account: null,
      revoked: { reason: null },
    } as never);
    render(PrintsUnlinked);
    expect(await screen.findByRole('heading', { name: en.frameleaf_cloud_revoked_title })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(en.frameleaf_cloud_revoked_no_reason))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_cloud_link_again })).toBeInTheDocument();
    expect(screen.queryByText(en.frameleaf_prints_unlinked_design)).toBeNull();
    expect(screen.queryByRole('button', { name: en.frameleaf_prints_link_server })).toBeNull();
  });

  it('gives the reason Frameleaf Cloud gave for ending the link', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({
      state: CloudLinkState.Revoked,
      account: null,
      revoked: { reason: 'This server was removed from your account.' },
    } as never);
    render(PrintsUnlinked);
    expect(await screen.findByText(/This server was removed from your account\./)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(en.frameleaf_cloud_revoked_no_reason))).toBeNull();
  });

  it('asks to link a server that was never linked', async () => {
    authManager.setUser(userAdminFactory.build({ isAdmin: true }));
    sdkMock.getCloudStatus.mockResolvedValue({ state: CloudLinkState.Unlinked, account: null } as never);
    render(PrintsUnlinked);
    await vi.waitFor(() => expect(sdkMock.getCloudStatus).toHaveBeenCalled());
    expect(screen.getByRole('heading', { name: en.frameleaf_prints_unlinked_title })).toBeInTheDocument();
    expect(screen.getByText(en.frameleaf_prints_unlinked_design)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.frameleaf_prints_link_server })).toBeInTheDocument();
  });
});
