import { sql } from 'kysely';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely, Updateable } from 'kysely';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { NotificationSearchDto } from 'src/dtos/notification.dto.js';
import { DB } from 'src/schema/index.js';
import { NotificationTable } from 'src/schema/tables/notification.table.js';
import { anyUuid } from 'src/utils/database.js';

const SOFT_DELETE_RETENTION_DAYS = 3;
const READ_AFTER_GRACE_DAYS = 2;
const READ_MIN_AGE_DAYS = 15;
const UNREAD_RETENTION_DAYS = 30;

const daysAgo = (days: number): Date => DateTime.now().minus({ days }).toJSDate();
const dedupeKeyExpr = () => sql<string>`"data"->>'dedupeKey'`;

/** Where a notification's photos come from: an album, or a person who shared them. */
export type PhotoSource = {
  id: string;
  albumId?: string;
  ownerId?: string;
  since: Date;
  until: Date;
  limit: number;
};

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

  /** Brings deleted notifications back, until `cleanup` removes them for good. */
  async restoreAll(ids: string[]) {
    await this.db.updateTable('notification').set({ deletedAt: null }).where('id', 'in', ids).execute();
  }

  /** FL-2491: the people notifications are from. Deleted accounts are left out. */
  getSenders(ids: string[]) {
    return this.db
      .selectFrom('user')
      .select(columns.user)
      .where('id', '=', anyUuid(ids))
      .where('deletedAt', 'is', null)
      .execute();
  }

  /** FL-2491: the comments mentions and replies are about, as they read now. */
  getComments(ids: string[]) {
    return this.db
      .selectFrom('activity')
      .select(['id', 'albumId', 'assetId', 'userId', 'comment'])
      .where('id', '=', anyUuid(ids))
      .where('comment', 'is not', null)
      .execute();
  }

  /**
   * FL-2491: the newest photos of an album, or shared by a person, when each notification was made. Candidates only:
   * the caller still checks which of them the receiver may see. The receiver's own photos are not news to them.
   */
  async getPhotoCandidates(userId: string, sources: PhotoSource[]): Promise<Map<string, string[]>> {
    if (sources.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{ id: string; assetIds: string[] }>`
      select n.id, array(
        select p."assetId" from (
          select aa."assetId", aa."createdAt" from album_asset aa where aa."albumId" = n."albumId"
          union all
          select s."assetId", s."createdAt" from asset_user_share s
            where s."ownerId" = n."ownerId" and s."sharedWithId" = ${userId}::uuid
        ) p join asset a on a.id = p."assetId"
        where p."createdAt" between n.since and n.until and a."ownerId" <> ${userId}::uuid and a."deletedAt" is null
        order by p."createdAt" desc, p."assetId" limit n."limit") as "assetIds"
      from jsonb_to_recordset(${JSON.stringify(sources)}::text::jsonb)
        as n(id uuid, "albumId" uuid, "ownerId" uuid, since timestamptz, until timestamptz, "limit" int)`.execute(
      this.db,
    );
    return new Map(rows.map((row) => [row.id, row.assetIds]));
  }
}
