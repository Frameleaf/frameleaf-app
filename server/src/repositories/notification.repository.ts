import { sql } from 'kysely';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely, Updateable } from 'kysely';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { NotificationSearchDto } from 'src/dtos/notification.dto.js';
import { DB } from 'src/schema/index.js';
import { NotificationTable } from 'src/schema/tables/notification.table.js';

const SOFT_DELETE_RETENTION_DAYS = 3;
const READ_AFTER_GRACE_DAYS = 2;
const READ_MIN_AGE_DAYS = 15;
const UNREAD_RETENTION_DAYS = 30;

const daysAgo = (days: number): Date => DateTime.now().minus({ days }).toJSDate();
const dedupeKeyExpr = () => sql<string>`"data"->>'dedupeKey'`;

export class NotificationRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  cleanup() {
    const softDeletedBefore = daysAgo(SOFT_DELETE_RETENTION_DAYS);
    const readBefore = daysAgo(READ_AFTER_GRACE_DAYS);
    const readCreatedBefore = daysAgo(READ_MIN_AGE_DAYS);
    const unreadCreatedBefore = daysAgo(UNREAD_RETENTION_DAYS);

    return this.db
      .deleteFrom('notification')
      .where((eb) =>
        eb.or([
          eb.and([eb('deletedAt', 'is not', null), eb('deletedAt', '<', softDeletedBefore)]),
          eb.and([eb('readAt', '<', readBefore), eb('createdAt', '<', readCreatedBefore)]),
          eb.and([eb('readAt', 'is', null), eb('createdAt', '<', unreadCreatedBefore)]),
        ]),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, {}] }, { name: 'unread', params: [DummyValue.UUID, { unread: true }] })
  search(userId: string, dto: NotificationSearchDto) {
    return this.db
      .selectFrom('notification')
      .select(columns.notification)
      .where((eb) =>
        eb.and({
          userId,
          id: dto.id,
          level: dto.level,
          type: dto.type,
          readAt: dto.unread ? null : undefined,
        }),
      )
      .where('deletedAt', 'is', null)
      .orderBy('createdAt', 'desc')
      .execute();
  }

  /**
   * Returns a matching notification id if `userId` already received one with `dedupeKey` after `since`,
   * regardless of read state, so repeating alerts emit at most once per window.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING, DummyValue.DATE] })
  async findRecentByDedupeKey(userId: string, dedupeKey: string, since: Date) {
    const match = await this.db
      .selectFrom('notification')
      .select('id')
      .where('userId', '=', userId)
      .where(dedupeKeyExpr(), '=', dedupeKey)
      .where('createdAt', '>', since)
      .executeTakeFirst();

    return match ?? null;
  }

  /**
   * Soft-deletes all active notifications for `userId` matching `dedupeKey` and returns the removed rows.
   */
  deleteByDedupeKey(userId: string, dedupeKey: string) {
    return this.db
      .updateTable('notification')
      .set({ deletedAt: DateTime.now().toJSDate() })
      .where('userId', '=', userId)
      .where(dedupeKeyExpr(), '=', dedupeKey)
      .where('deletedAt', 'is', null)
      .returning(columns.notification)
      .execute();
  }

  create(notification: Insertable<NotificationTable>, db = this.db) {
    return db.insertInto('notification').values(notification).returning(columns.notification).executeTakeFirstOrThrow();
  }

  get(id: string) {
    return this.db
      .selectFrom('notification')
      .select(columns.notification)
      .where('id', '=', id)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
  }

  update(id: string, notification: Updateable<NotificationTable>) {
    return this.db
      .updateTable('notification')
      .set(notification)
      .where('deletedAt', 'is', null)
      .where('id', '=', id)
      .returning(columns.notification)
      .executeTakeFirstOrThrow();
  }

  async updateAll(ids: string[], notification: Updateable<NotificationTable>) {
    await this.db.updateTable('notification').set(notification).where('id', 'in', ids).execute();
  }

  async delete(id: string) {
    await this.db
      .updateTable('notification')
      .set({ deletedAt: DateTime.now().toJSDate() })
      .where('id', '=', id)
      .execute();
  }

  async deleteAll(ids: string[]) {
    await this.db
      .updateTable('notification')
      .set({ deletedAt: DateTime.now().toJSDate() })
      .where('id', 'in', ids)
      .execute();
  }
}
