import { Injectable } from '@nestjs/common';
import { type Insertable, type Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { SyncEntityType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { SessionSyncCheckpointTable } from 'src/schema/tables/sync-checkpoint.table.js';

const ONE_MS_PAST_INTERVAL = "interval '-1 millisecond'";

@Injectable()
export class SyncCheckpointRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  getAll(sessionId: string) {
    return this.db
      .selectFrom('session_sync_checkpoint')
      .select(['type', 'ack'])
      .where('sessionId', '=', sessionId)
      .execute();
  }

  upsertAll(checkpoints: Insertable<SessionSyncCheckpointTable>[]) {
    return this.db
      .insertInto('session_sync_checkpoint')
      .values(checkpoints)
      .onConflict((conflict) =>
        conflict.columns(['sessionId', 'type']).doUpdateSet((eb) => ({
          ack: eb.ref('excluded.ack'),
        })),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  deleteAll(sessionId: string, entityTypes?: SyncEntityType[]) {
    return this.db
      .deleteFrom('session_sync_checkpoint')
      .where('sessionId', '=', sessionId)
      .$if(Boolean(entityTypes), (qb) => qb.where('type', 'in', entityTypes!))
      .execute();
  }

  @GenerateSql()
  getNow() {
    return this.db
      .selectNoFrom((eb) => [eb.fn<string>('uuidv7', [sql.raw(ONE_MS_PAST_INTERVAL)]).as('nowId')])
      .executeTakeFirstOrThrow();
  }

  /**
   * Like `getNow`, but before the start of every transaction that is still writing. A change id is made when its row is
   * written, so one written earlier can become visible after a later one; a cursor kept forever must not pass it.
   * Read this in a statement of its own, before the changes: what commits in between is then seen by the second one.
   */
  @GenerateSql()
  getSettledNow() {
    return this.db
      .selectNoFrom(
        sql<string>`
          uuidv7(
            (
              select least(coalesce(min(xact_start), clock_timestamp()), clock_timestamp()) - clock_timestamp()
              from pg_stat_activity
              where datname = current_database() and backend_xid is not null
            ) - interval '1 millisecond'
          )
        `.as('nowId'),
      )
      .executeTakeFirstOrThrow();
  }
}
