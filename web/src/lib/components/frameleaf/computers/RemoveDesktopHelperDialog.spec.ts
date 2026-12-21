import { DesktopPlatform } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import RemoveDesktopHelperDialog from '$lib/components/frameleaf/computers/RemoveDesktopHelperDialog.svelte';
import en from '../../../../../../i18n/en.json';

const mac = {
  id: 'd1111111-1111-1111-1111-111111111111',
  name: 'Studio Mac',
  platform: DesktopPlatform.Macos,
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

  it('confirms and removes a single linked computer while keeping the single layout stable during refresh', async () => {
    sdkMock.removeDesktopHelper.mockResolvedValue(undefined as never);
    let resolveRefresh!: () => void;
    const onRemoved = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, { name: 'Studio Mac', desktops: [mac], onRemoved, onClose });

    const dialog = screen.getByRole('dialog', { name: 'Remove Studio Mac?' });
    expect(
      within(dialog).getByText(/Its Frameleaf Desktop connection stops helping this server right away/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/This doesn’t uninstall Frameleaf Desktop/)).toBeInTheDocument();

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove computer' }));

    expect(sdkMock.removeDesktopHelper).toHaveBeenCalledWith({ id: mac.id });
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    // While refresh is still pending, stay in single-computer mode instead of flashing the duplicate list.
    expect(within(dialog).queryByText(/More than one computer/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Remove computer' })).toBeDisabled();

    resolveRefresh();
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
  });

  it('stays open and shows an error when removal fails, and reports false on cancel', async () => {
    sdkMock.removeDesktopHelper.mockRejectedValue(new Error('offline'));
    const onRemoved = vi.fn();
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, { name: 'Studio Mac', desktops: [mac], onRemoved, onClose });

    await fireEvent.click(screen.getByRole('button', { name: 'Remove computer' }));

    expect(await screen.findByText('Couldn’t remove that computer. Try again.')).toBeInTheDocument();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
  });

  it('distinguishes duplicate same-owner computers with last-seen info and short ID fallback', async () => {
    sdkMock.removeDesktopHelper.mockResolvedValue(undefined as never);
    const onRemoved = vi.fn();
    const onClose = vi.fn();
    render(RemoveDesktopHelperDialog, {
      name: 'Studio Mac',
      desktops: [
        { ...mac, id: 'aaaaaaaa-0000-0000-0000-000000000001', ready: false, lastSeenAt: null },
        { ...mac, id: 'bbbbbbbb-0000-0000-0000-000000000002', ready: false, lastSeenAt: null },
        {
          ...mac,
          id: 'cccccccc-0000-0000-0000-000000000003',
          ready: true,
          lastSeenAt: '2026-12-10T18:00:00.000Z',
          ownerName: 'Alex',
        },
      ],
      onRemoved,
      onClose,
    });

    const dialog = screen.getByRole('dialog', { name: 'Remove Studio Mac?' });
    const items = within(dialog).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    // Two identical offline Taylor entries show Never checked in + short IDs to tell them apart.
    expect(within(items[0]).getByText(/Signed in as Taylor · Never checked in · ID aaaaaaaa/)).toBeInTheDocument();
    expect(within(items[1]).getByText(/Signed in as Taylor · Never checked in · ID bbbbbbbb/)).toBeInTheDocument();
    // Distinct Alex entry shows Last seen without needing an ID suffix.
    expect(within(items[2]).getByText(/Signed in as Alex · Last seen/)).toBeInTheDocument();
    expect(within(items[2]).queryByText(/ID cccccccc/)).not.toBeInTheDocument();

    await fireEvent.click(within(items[1]).getByRole('button', { name: 'Remove' }));

    expect(sdkMock.removeDesktopHelper).toHaveBeenCalledWith({ id: 'bbbbbbbb-0000-0000-0000-000000000002' });
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1));
    const remainingItems = within(dialog).getAllByRole('listitem');
    expect(remainingItems).toHaveLength(2);
    // Focus moves to the next surviving row's Remove button after removing an individual entry.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(remainingItems[1]).getByRole('button', { name: 'Remove' })),
    );
    expect(onClose).not.toHaveBeenCalled();

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
  });
});
