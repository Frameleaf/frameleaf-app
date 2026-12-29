import { NotificationLevel, NotificationType, type NotificationDto } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import { bellCount, bellItems, bellParts, bellShown, bellTone, type BellSources } from '$lib/frameleaf/look2-bell';

const notice = (id: string, patch: Partial<NotificationDto> = {}): NotificationDto => ({
  id,
  createdAt: `2026-12-28T10:00:0${id.length}.000Z`,
  level: NotificationLevel.Info,
  type: NotificationType.AlbumUpdate,
  title: id,
  ...patch,
});
const from = (patch: Partial<BellSources>) =>
  bellItems({ notifications: [], spaces: [], households: [], approvals: [], ...patch });
const read = { readAt: '2026-12-28T11:00:00.000Z' };

describe('the 2.0 bell (FL-2491)', () => {
  it('sorts what waits for an answer, what is new and what was seen', () => {
    const items = from({
      notifications: [
        notice('new'),
        notice('seen', read),
        notice('backup', { type: NotificationType.BackupFailed, level: NotificationLevel.Error, ...read }),
      ],
    });
    expect(bellParts(items).map((part) => [part.id, part.items.map(({ id }) => id)])).toEqual([
      ['needs', ['backup']],
      ['new', ['new']],
      ['earlier', ['seen']],
    ]);
    // reading a failed backup does not take it off the bell
    expect(bellCount(items)).toBe(2);
    expect(bellTone(items.find(({ id }) => id === 'backup')!)).toBe('danger');
  });

  it('keeps an invitation waiting only while it can be answered', () => {
    const invite = notice('invite', { type: NotificationType.AlbumInvite, data: { albumId: 'a1' }, ...read });
    const space = { id: 'a1', albumName: 'Trip', accepted: false };
    expect(from({ notifications: [invite], spaces: [space as never] })[0]).toMatchObject({ needs: true, space });
    expect(from({ notifications: [invite], spaces: [{ ...space, accepted: true } as never] })[0].needs).toBe(false);
    expect(from({ notifications: [invite] })[0].needs).toBe(false);
  });

  it('shows an automation that asks first once, as the row with its answers', () => {
    const asks = notice('asks', {
      type: NotificationType.Custom,
      data: { kind: 'automation', workflowId: 'w1', asksFirst: true },
    });
    const approval = { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' };
    const items = from({ notifications: [asks], approvals: [approval as never] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'approval', needs: true, asked: ['asks'] });
    expect(from({ notifications: [asks] })).toHaveLength(1);
  });

  it('keeps an automation’s own messages, and older notices that do not say what they are, beside its question', () => {
    const own = notice('own', { type: NotificationType.Custom, data: { kind: 'automation', workflowId: 'w1' } });
    const approval = { id: 'p1', workflowId: 'w1', workflowName: 'Tidy', askedAt: '2026-12-28T09:00:00.000Z' };
    const items = from({ notifications: [own], approvals: [approval as never] });
    expect(items.map(({ id }) => id)).toEqual(['own', 'approval:w1']);
    expect(items[1].asked).toEqual([]);
  });

  it('separates people from the server', () => {
    const items = from({
      notifications: [notice('photos'), notice('backup', { type: NotificationType.BackupFailed })],
    });
    expect(bellShown(items, 'people').map(({ id }) => id)).toEqual(['photos']);
    expect(bellShown(items, 'server').map(({ id }) => id)).toEqual(['backup']);
    expect(bellShown(items, 'all')).toHaveLength(2);
  });

  it('survives a notification whose data is broken', () => {
    expect(from({ notifications: [notice('odd', { data: '{' as never })] })).toHaveLength(1);
  });
});
