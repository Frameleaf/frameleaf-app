import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely } from 'kysely';
import { GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { VersionHistoryTable } from 'src/schema/tables/version-history.table.js';

@Injectable()
export class VersionHistoryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql()
  getAll() {
    return this.selectLatestFirst().execute();
  }

  @GenerateSql()
  getLatest() {
    return this.selectLatestFirst().limit(1).executeTakeFirst();
  }

  create(entry: Insertable<VersionHistoryTable>) {
    return this.db.insertInto('version_history').values(entry).returningAll().executeTakeFirstOrThrow();
  }

  private selectLatestFirst() {
    return this.db.selectFrom('version_history').selectAll().orderBy('createdAt', 'desc');
  }
}
