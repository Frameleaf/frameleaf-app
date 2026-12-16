import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import RemoveDesktopHelperDialog from '$lib/components/frameleaf/computers/RemoveDesktopHelperDialog.svelte';
import en from '../../../../../../i18n/en.json';

const mac = {
  id: 'd1',
  name: 'Studio Mac',
  platform: 'macos' as const,
  ready: true,
  lastSeenAt: null,
  ownerName: 'Taylor',
  household: false,
};

describe('RemoveDesktopHelperDialog', () => {
  beforeAll(() => {
    addMessages('dev', en);
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('confirms and removes a single linked computer', async () => {
    sdkMock.removeDesktopHelper.mockResolvedValue(undefined as never);
    const onRemoved = vi.fn();
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, { name: 'Studio Mac', desktops: [mac], onRemoved, onClose });

    const dialog = screen.getByRole('dialog', { name: 'Remove Studio Mac?' });
    expect(within(dialog).getByText(/It stops helping this server right away/)).toBeInTheDocument();
    expect(within(dialog).getByText(/This doesn’t uninstall Frameleaf Desktop/)).toBeInTheDocument();

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove computer' }));

    expect(sdkMock.removeDesktopHelper).toHaveBeenCalledWith({ id: 'd1' });
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('stays open and shows an error when removal fails', async () => {
    sdkMock.removeDesktopHelper.mockRejectedValue(new Error('offline'));
    const onRemoved = vi.fn();
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, { name: 'Studio Mac', desktops: [mac], onRemoved, onClose });

    await fireEvent.click(screen.getByRole('button', { name: 'Remove computer' }));

    expect(await screen.findByText('Couldn’t remove that computer. Try again.')).toBeInTheDocument();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets an administrator choose which duplicate linked computer to remove', async () => {
    sdkMock.removeDesktopHelper.mockResolvedValue(undefined as never);
    const onRemoved = vi.fn();
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, {
      name: 'Studio Mac',
      desktops: [mac, { ...mac, id: 'd2', ready: false, ownerName: 'Alex' }],
      onRemoved,
      onClose,
    });

    const dialog = screen.getByRole('dialog', { name: 'Remove Studio Mac?' });
    const items = within(dialog).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText('Signed in as Taylor')).toBeInTheDocument();
    expect(within(items[1]).getByText('Signed in as Alex')).toBeInTheDocument();

    await fireEvent.click(within(items[1]).getByRole('button', { name: 'Remove' }));

    expect(sdkMock.removeDesktopHelper).toHaveBeenCalledWith({ id: 'd2' });
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    // Stays open with the remaining computer listed so the user can close or remove the other.
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
