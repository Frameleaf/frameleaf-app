import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, type Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { DB } from 'src/schema/index.js';
import type { DesktopDeviceTable } from 'src/schema/tables/desktop-device.table.js';

export type DesktopDeviceRow = Selectable<DesktopDeviceTable>;
export type DesktopDeviceCreate = Omit<
  Insertable<DesktopDeviceTable>,
  'id' | 'createdAt' | 'revokedAt' | 'authorizationEpoch'
>;

@Injectable()
export class DesktopDeviceRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /**
   * Unique account/installation identity survives retries; a replaced key is refused. A removed computer comes back
   * only through a sign-in made after its removal (`photoSessionId`): Desktop enrolls again on its own with the
   * session it had, which would undo the removal at once. It returns under a new authorization epoch, so nothing it
   * was given before the removal works again.
   */
  enroll(row: DesktopDeviceCreate, photoSessionId?: string): Promise<DesktopDeviceRow | undefined> {
    return this.db
      .insertInto('desktop_device')
      .values(row)
      .onConflict((oc) =>
        oc
          .columns(['userId', 'installationId'])
          .doUpdateSet({
            name: row.name,
            mode: row.mode,
            state: row.state,
            revokedAt: null,
            authorizationEpoch: sql`desktop_device."authorizationEpoch"
              + CASE WHEN desktop_device."revokedAt" IS NULL THEN 0 ELSE 1 END`,
          })
          .where('desktop_device.publicKey', '=', row.publicKey)
          .where('desktop_device.platform', '=', row.platform)
          .where('desktop_device.architecture', '=', row.architecture)
          .where((eb) =>
            eb.or([
              eb('desktop_device.revokedAt', 'is', null),
              eb.exists(
                eb
                  .selectFrom('session')
                  .select('session.id')
                  .where('session.id', '=', photoSessionId ?? null)
                  .where('session.userId', '=', row.userId)
                  // a session made from another one is no sign-in: it may come from one older than the removal
                  .where('session.parentId', 'is', null)
                  .whereRef('session.createdAt', '>', 'desktop_device.revokedAt'),
              ),
            ]),
          ),
      )
      .returningAll()
      .executeTakeFirst();
  }

  list(userId: string): Promise<DesktopDeviceRow[]> {
    return this.db
      .selectFrom('desktop_device')
      .selectAll()
      .where('userId', '=', userId)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  async endSession(userId: string, id: string): Promise<boolean> {
    const result = await this.db
      .updateTable('desktop_device')
      .set({ state: 'paused', authorizationEpoch: sql`"authorizationEpoch" + 1` })
      .where('id', '=', id)
      .where('userId', '=', userId)
      .where('revokedAt', 'is', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async revoke(userId: string, id: string): Promise<boolean> {
    const result = await this.db
      .updateTable('desktop_device')
      .set({
        state: 'revoked',
        revokedAt: sql`coalesce("revokedAt", now())`,
        authorizationEpoch: sql`"authorizationEpoch" + 1`,
      })
      .where('id', '=', id)
      .where('userId', '=', userId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }
}
