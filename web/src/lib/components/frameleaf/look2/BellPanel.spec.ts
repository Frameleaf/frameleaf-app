import { NotificationLevel, NotificationType, WorkflowApprovalAnswer, type NotificationDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import BellPanel from '$lib/components/frameleaf/look2/BellPanel.svelte';
import { look2Bell } from '$lib/frameleaf/look2-bell.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const view = vi.hoisted(() => ({ isAdvanced: false }));
const toast = vi.hoisted(() => ({ primary: vi.fn() }));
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
    await mount([notice('1')]);
    sdkMock.deleteNotification.mockResolvedValue(undefined as never);
    await fireEvent.click(screen.getByRole('button', { name: /^Dismiss/ }));
    await waitFor(() => expect(toast.primary).toHaveBeenCalled());
    expect(sdkMock.deleteNotification).toHaveBeenCalledWith({ id: '1' });
    const { button } = toast.primary.mock.calls[0][0];
    sdkMock.restoreNotifications.mockResolvedValue(undefined as never);
    button(vi.fn()).onclick();
    expect(sdkMock.restoreNotifications).toHaveBeenCalledWith({ notificationRestoreDto: { ids: ['1'] } });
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
