import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely, Updateable } from 'kysely';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { ApiKeyTable } from 'src/schema/tables/api-key.table.js';
import { asUuid } from 'src/utils/database.js';

@Injectable()
export class ApiKeyRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  create(dto: Insertable<ApiKeyTable>) {
    return this.db.insertInto('api_key').values(dto).returning(columns.apiKey).executeTakeFirstOrThrow();
  }

  async update(userId: string, id: string, dto: Updateable<ApiKeyTable>) {
    return this.db
      .updateTable('api_key')
      .set(dto)
      .where('api_key.userId', '=', userId)
      .where('id', '=', asUuid(id))
      .returning(columns.apiKey)
      .executeTakeFirstOrThrow();
  }

  async delete(userId: string, id: string) {
    await this.db.deleteFrom('api_key').where('userId', '=', userId).where('id', '=', asUuid(id)).execute();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  getKey(hashedToken: Buffer) {
    return this.db
      .selectFrom('api_key')
      .select((eb) => [
        ...columns.authApiKey,
        jsonObjectFrom(
          eb
            .selectFrom('user')
            .select(columns.authUser)
            .whereRef('user.id', '=', 'api_key.userId')
            .where('user.deletedAt', 'is', null)
            .where('user.importClaimPending', '=', false)
            // FL-814: an account whose access ended is refused everywhere
            .where((eb) =>
              eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]),
            ),
        ).as('user'),
      ])
      .where('api_key.key', '=', hashedToken)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getById(userId: string, id: string) {
    return this.db
      .selectFrom('api_key')
      .select(columns.apiKey)
      .where('id', '=', asUuid(id))
      .where('userId', '=', userId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getByUserId(userId: string) {
    return this.db
      .selectFrom('api_key')
      .select(columns.apiKey)
      .where('userId', '=', userId)
      .orderBy('createdAt', 'desc')
      .execute();
  }

  /** FL-655: the keys Save to Frameleaf received by signing in, and from which browser. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getSignedInClients(userId: string): Promise<Record<string, string>> {
    const rows = await this.db
      .selectFrom('browser_extension_access')
      .select(['apiKeyId', 'client'])
      .where('userId', '=', userId)
      .execute();
    return Object.fromEntries(rows.map((row) => [row.apiKeyId, row.client]));
  }
}
