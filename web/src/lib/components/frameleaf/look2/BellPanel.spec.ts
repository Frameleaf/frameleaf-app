import { NotificationLevel, NotificationType, WorkflowApprovalAnswer, type NotificationDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import Bell from '$lib/components/frameleaf/look2/Bell.svelte';
import BellPanel from '$lib/components/frameleaf/look2/BellPanel.svelte';
import { look2Bell } from '$lib/frameleaf/look2-bell.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const view = vi.hoisted(() => ({ isV2: true, isAdvanced: false }));
const toast = vi.hoisted(() => ({ primary: vi.fn(), sticky: vi.fn(), close: vi.fn() }));
vi.mock('$lib/frameleaf/toast', () => ({ stickyToast: toast.sticky, TOAST_ACTION_TIMEOUT_MS: 10_000 }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$lib/frameleaf/look.svelte', () => ({ look: view }));
vi.mock('$lib/frameleaf/user-notifications', () => ({ isNotificationsConfigured: () => false }));
vi.mock('@frameleaf/ui', async (original) => ({ ...(await original<object>()), toastManager: toast }));

const notice = (id: string, patch: Partial<NotificationDto> = {}): NotificationDto => ({
  id,
  createdAt: '2026-12-28T10:00:00.000Z',
  level: NotificationLevel.Info,
  type: NotificationType.AlbumUpdate,
  title: `Title ${id}`,
  ...patch,
});

describe('the 2.0 notification panel (FL-2491)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });
  beforeEach(() => {
    vi.resetAllMocks();
    toast.sticky.mockReturnValue(toast.close);
    view.isAdvanced = false;
    look2Bell.clear();
    authManager.setUser(userAdminFactory.build({ isAdmin: false }));
    authManager.setPreferences(preferencesFactory.build());
    sdkMock.getWorkflowApprovals.mockResolvedValue([]);
    sdkMock.getSharedSpaceInvitations.mockResolvedValue([]);
  });
  const mount = async (notifications: NotificationDto[]) => {
    sdkMock.getNotifications.mockResolvedValue(notifications);
    render(BellPanel, { props: { onClose: vi.fn() } });
    await waitFor(() => expect(look2Bell.loaded).toBe(true));
  };

  it('says there is nothing, and what would show up here', async () => {
    await mount([]);
    expect(screen.getByText(/anything that needs you show up here/)).toBeInTheDocument();
  });

  it('shows who it is from, up to four photos and the words of a comment', async () => {
    await mount([
      notice('1', {
        from: { id: 'u1', name: 'Rosa' } as never,
        assetIds: ['a1', 'a2'],
        comment: 'What a day',
      }),
    ]);
    expect(screen.getByText('“What a day”')).toBeInTheDocument();
    expect(document.querySelectorAll('.fl2-bell-photos img')).toHaveLength(2);
    expect(document.querySelector('.fl2-bell-face')).not.toBeNull();
  });

  it('dismisses with an Undo that brings it back', async () => {
    const all = [notice('1')];
    let kept = all;
    sdkMock.deleteNotifications.mockImplementation(() => Promise.resolve((kept = [])) as never);
    sdkMock.restoreNotifications.mockImplementation(() => Promise.resolve((kept = all)) as never);
    // in the bell itself, which is what reads the list again
    sdkMock.getNotifications.mockImplementation(() => Promise.resolve([...kept]));
    render(Bell);
    await fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
    await fireEvent.click(await screen.findByRole('button', { name: /^Dismiss/ }));
    expect(sdkMock.deleteNotifications).toHaveBeenCalledWith({ notificationDeleteAllDto: { ids: ['1'] } });
    // the toast is outside the panel, where Tab does not go: the panel has the same button
    const undo = await screen.findByRole('button', { name: 'Undo' });
    expect(toast.sticky).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Notification dismissed' }),
      10_000,
    );
    expect(toast.close).not.toHaveBeenCalled();
    expect(screen.queryByText('Title 1')).toBeNull();
    await fireEvent.click(undo);
    // taken back here, the toast no longer offers it
    expect(toast.close).toHaveBeenCalledOnce();
    expect(sdkMock.restoreNotifications).toHaveBeenCalledWith({ notificationRestoreDto: { ids: ['1'] } });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(await screen.findByText('Title 1')).toBeInTheDocument();
  });

  it('keeps what it read before when a part cannot be read, says so, and tries again', async () => {
    const approval = { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' };
    sdkMock.getWorkflowApprovals.mockResolvedValue([approval] as never);
    await mount([]);
    sdkMock.getWorkflowApprovals.mockRejectedValue(new TypeError('Failed to fetch'));
    await look2Bell.load();
    expect(look2Bell.count).toBe(1);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t be read/);
    sdkMock.getWorkflowApprovals.mockResolvedValue([]);
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(look2Bell.count).toBe(0);
  });

  it('never says there is nothing when it could not look', async () => {
    sdkMock.getNotifications.mockRejectedValue(new TypeError('Failed to fetch'));
    render(BellPanel, { props: { onClose: vi.fn() } });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/anything that needs you show up here/)).toBeNull();
  });

  it('does not bring back a row dismissed while marking all as read was refused', async () => {
    await mount([notice('1'), notice('2')]);
    let refuse = (_: Error) => {};
    sdkMock.updateNotifications.mockReturnValue(new Promise((_, reject) => (refuse = reject)) as never);
    sdkMock.deleteNotifications.mockResolvedValue(undefined as never);
    sdkMock.getNotifications.mockRejectedValue(new TypeError('Failed to fetch'));
    await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss Title 1' }));
    await screen.findByRole('button', { name: 'Undo' });
    refuse(new TypeError('Failed to fetch'));
    await waitFor(() => expect(look2Bell.items.map(({ id, read }) => [id, read])).toEqual([['2', false]]));
  });

  it('changes nothing for the next account when an answer or a read comes back late', async () => {
    let isCurrent = true;
    const session = vi.spyOn(authManager, 'captureSession').mockReturnValue(() => isCurrent);
    const approval = { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' };
    sdkMock.getWorkflowApprovals.mockResolvedValue([approval] as never);
    const asks = { type: NotificationType.Custom, data: { kind: 'automation', workflowId: 'w1', asksFirst: true } };
    await mount([notice('asks', asks), notice('new')]);
    const late: (() => void)[] = [];
    const wait = () =>
      new Promise<void>((resolve) => {
        late.push(resolve);
      }) as never;
    sdkMock.answerWorkflowApproval.mockImplementation(wait);
    sdkMock.updateNotifications.mockImplementation(wait);
    await fireEvent.click(screen.getByRole('button', { name: 'Yes to all' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    isCurrent = false;
    for (const resolve of late) {
      resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(late).toHaveLength(2);
    expect(sdkMock.deleteNotifications).not.toHaveBeenCalled();
    expect(toast.sticky).not.toHaveBeenCalled();
    expect(toast.primary).not.toHaveBeenCalled();
    session.mockRestore();
  });

  it('says nothing to the next account when the answered notices are put away late', async () => {
    let isCurrent = true;
    const session = vi.spyOn(authManager, 'captureSession').mockReturnValue(() => isCurrent);
    const approval = { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' };
    sdkMock.getWorkflowApprovals.mockResolvedValue([approval] as never);
    const asks = { type: NotificationType.Custom, data: { kind: 'automation', workflowId: 'w1', asksFirst: true } };
    await mount([notice('asks', asks)]);
    let putAway = () => {};
    sdkMock.deleteNotifications.mockReturnValue(new Promise<void>((resolve) => (putAway = resolve)) as never);
    await fireEvent.click(screen.getByRole('button', { name: 'Yes to all' }));
    await waitFor(() => expect(sdkMock.deleteNotifications).toHaveBeenCalled());
    isCurrent = false;
    putAway();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toast.primary).not.toHaveBeenCalled();
    session.mockRestore();
  });

  it('puts a row back when it could not be dismissed', async () => {
    await mount([notice('1'), notice('2')]);
    sdkMock.deleteNotifications.mockRejectedValue(new TypeError('Failed to fetch'));
    sdkMock.getNotifications.mockRejectedValue(new TypeError('Failed to fetch'));
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss Title 1' }));
    await waitFor(() => expect(screen.getByText('Title 1')).toBeInTheDocument());
    expect(look2Bell.items).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it.each([
    ['cloud-backup:failed', 'cloud'],
    ['cloud-backup:prune-failed', 'cloud'],
    ['cloud-backup:restore-failed', 'restore'],
    ['cloud-backup:drill:1', 'restore'],
  ])('opens the page that explains %s', async (dedupeKey, section) => {
    await mount([notice('1', { type: NotificationType.BackupFailed, data: { dedupeKey } })]);
    await fireEvent.click(screen.getByRole('button', { name: 'See why' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining(`area=backups&section=${section}`)));
  });

  it('answers an automation that asks first, photo by photo', async () => {
    sdkMock.getWorkflowApprovals.mockResolvedValue([
      { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' },
      { id: 'p2', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:01:00.000Z' },
    ] as never);
    await mount([]);
    const needs = screen.getByRole('region', { name: 'Needs You' });
    await fireEvent.click(within(needs).getByRole('button', { name: 'Yes to all' }));
    await waitFor(() => expect(sdkMock.answerWorkflowApproval).toHaveBeenCalledTimes(2));
    expect(sdkMock.answerWorkflowApproval).toHaveBeenCalledWith({
      id: 'p1',
      workflowApprovalAnswerDto: { answer: WorkflowApprovalAnswer.Yes },
    });
  });

  it('puts the “is asking first” notices away once every photo is answered, and not before', async () => {
    const request = (id: string) => ({
      id,
      workflowId: 'w1',
      workflowName: 'Tidy',
      askedAt: '2026-12-28T09:00:00.000Z',
    });
    sdkMock.getWorkflowApprovals.mockResolvedValue([request('p1'), request('p2')] as never);
    sdkMock.deleteNotifications.mockResolvedValue(undefined as never);
    view.isAdvanced = true;
    const asks = { type: NotificationType.Custom, data: { kind: 'automation', workflowId: 'w1', asksFirst: true } };
    await mount([notice('asks1', asks), notice('asks2', asks)]);
    expect(look2Bell.count).toBe(1);

    sdkMock.answerWorkflowApproval
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(new Error('offline'));
    await fireEvent.click(screen.getByRole('button', { name: 'Yes to all' }));
    await waitFor(() => expect(look2Bell.items[0].approval?.requests).toHaveLength(1));
    expect(look2Bell.items).toHaveLength(1);
    expect(sdkMock.deleteNotifications).not.toHaveBeenCalled();

    sdkMock.answerWorkflowApproval.mockResolvedValue(undefined as never);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Yes to all' })).toBeEnabled());
    await fireEvent.click(screen.getByRole('button', { name: 'Yes to all' }));
    await waitFor(() =>
      expect(sdkMock.deleteNotifications).toHaveBeenCalledWith({
        notificationDeleteAllDto: { ids: ['asks1', 'asks2'] },
      }),
    );
    expect(look2Bell.count).toBe(0);
  });

  it('accepts an invitation where it is', async () => {
    sdkMock.getSharedSpaceInvitations.mockResolvedValue([
      { id: 'a1', albumName: 'Trip', accepted: false, owner: { id: 'u1', name: 'Rosa' } },
    ] as never);
    await mount([notice('1', { type: NotificationType.AlbumInvite, data: { albumId: 'a1' } })]);
    expect(screen.getByText('Rosa invited you to Trip')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(sdkMock.acceptSharedSpaceInvitation).toHaveBeenCalledWith({ id: 'a1' }));
  });

  it('marks everything new as read, and folds what was seen', async () => {
    const readAt = '2026-12-28T11:00:00.000Z';
    await mount([notice('new'), ...['a', 'b', 'c', 'd', 'e'].map((id) => notice(id, { readAt }))]);
    expect(screen.queryByText('Title e')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /2 more/ }));
    expect(screen.getByText('Title e')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(sdkMock.updateNotifications).toHaveBeenCalledWith({
      notificationUpdateAllDto: { ids: ['new'], readAt: expect.any(String) },
    });
  });

  it('can show only the server in Advanced', async () => {
    view.isAdvanced = true;
    await mount([notice('photos'), notice('backup', { type: NotificationType.BackupFailed })]);
    await fireEvent.click(screen.getByRole('button', { name: /^Server/ }));
    expect(screen.queryByText('Title photos')).toBeNull();
    expect(screen.getByText('Title backup')).toBeInTheDocument();
  });
});
