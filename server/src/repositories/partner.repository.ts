import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { ExpressionBuilder, Insertable, Kysely, NotNull } from 'kysely';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { LibraryScope } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { PartnerTable } from 'src/schema/tables/partner.table.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { isLocked } from 'src/utils/locked.js';
import { type PartnerScopeChoice, draftScope, inScope } from 'src/utils/partner-scope.js';

export interface PartnerIds {
  sharedById: string;
  sharedWithId: string;
}

export enum PartnerDirection {
  SharedBy = 'shared-by',
  SharedWith = 'shared-with',
}

const selectSharedByUser = (eb: ExpressionBuilder<DB, 'partner'>) =>
  jsonObjectFrom(
    eb.selectFrom('user as sharedBy').select(columns.user).whereRef('sharedBy.id', '=', 'partner.sharedById'),
  ).as('sharedBy');

const selectSharedWithUser = (eb: ExpressionBuilder<DB, 'partner'>) =>
  jsonObjectFrom(
    eb.selectFrom('user as sharedWith').select(columns.user).whereRef('sharedWith.id', '=', 'partner.sharedWithId'),
  ).as('sharedWith');

const insertPartnerRow = (db: Kysely<DB>, values: Insertable<PartnerTable>) =>
  db
    .insertInto('partner')
    .values(values)
    .returningAll()
    .returning(selectSharedByUser)
    .returning(selectSharedWithUser)
    .$narrowType<{ sharedWith: NotNull; sharedBy: NotNull }>()
    .executeTakeFirstOrThrow();

@Injectable()
export class PartnerRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  getAll(userId: string) {
    return this.basePartnerQuery()
      .where((eb) => eb.or([eb('sharedWithId', '=', userId), eb('sharedById', '=', userId)]))
      .execute();
  }

  @GenerateSql({ params: [{ sharedWithId: DummyValue.UUID, sharedById: DummyValue.UUID }] })
  get({ sharedWithId, sharedById }: PartnerIds) {
    return this.basePartnerQuery()
      .where('sharedWithId', '=', sharedWithId)
      .where('sharedById', '=', sharedById)
      .executeTakeFirst();
  }

  create(values: Insertable<PartnerTable>) {
    return insertPartnerRow(this.db, values);
  }

  /**
   * Creates a scoped partnership atomically so a failure while storing the scope
   * never leaves an unrestricted partnership row behind.
   */
  createWithScope(values: PartnerIds, scope: PartnerScopeChoice) {
    return this.db.transaction().execute(async (tx) => {
      const partner = await insertPartnerRow(tx, values);
      await this.setScope(values, scope, tx);
      return partner;
    });
  }

  @GenerateSql({ params: [{ sharedWithId: DummyValue.UUID, sharedById: DummyValue.UUID }] })
  async remove({ sharedWithId, sharedById }: PartnerIds) {
    await this.db
      .deleteFrom('partner')
      .where('sharedWithId', '=', sharedWithId)
      .where('sharedById', '=', sharedById)
      .execute();
  }

  /** Returns the partnership's custom sharing scope, or undefined when sharing everything. */
  async getScope({ sharedById, sharedWithId }: PartnerIds): Promise<PartnerScopeChoice | undefined> {
    const scopeRow = await this.db
      .selectFrom('partner_scope')
      .select([sql<string | null>`"sinceDate"::text`.as('sinceDate'), 'albumIds', 'personIds', 'folders'])
      .where('sharedById', '=', sharedById)
      .where('sharedWithId', '=', sharedWithId)
      .executeTakeFirst();

    if (!scopeRow) {
      return undefined;
    }

    return {
      sinceDate: scopeRow.sinceDate,
      albumIds: scopeRow.albumIds,
      personIds: scopeRow.personIds,
      folders: scopeRow.folders,
    };
  }

  /** Persists a partnership's sharing scope, or removes it when `scope` is null to share everything. */
  async setScope(
    { sharedById, sharedWithId }: PartnerIds,
    scope: PartnerScopeChoice | null,
    db: Kysely<DB> = this.db,
  ): Promise<void> {
    if (!scope) {
      await db
        .deleteFrom('partner_scope')
        .where('sharedById', '=', sharedById)
        .where('sharedWithId', '=', sharedWithId)
        .execute();
      return;
    }

    const payload = {
      sinceDate: scope.sinceDate,
      albumIds: scope.albumIds,
      personIds: scope.personIds,
      folders: scope.folders,
      updatedAt: sql<Date>`now()`,
    };

    await db
      .insertInto('partner_scope')
      .values({ sharedById, sharedWithId, ...payload })
      .onConflict((oc) => oc.columns(['sharedById', 'sharedWithId']).doUpdateSet(payload))
      .execute();
  }

  /** Checks whether `albumId` is included in the partnership's active scope. */
  async isAlbumInScope({ sharedById, sharedWithId }: PartnerIds, albumId: string): Promise<boolean> {
    const scope = await this.getScope({ sharedById, sharedWithId });
    return !scope || scope.albumIds.includes(albumId.toLowerCase());
  }

  /**
   * Resolves owned plain albums and people for the given IDs in the caller's requested order,
   * omitting any IDs not owned by `ownerId`.
   */
  async getScopeLabels(
    ownerId: string,
    { albumIds, personIds }: Pick<PartnerScopeChoice, 'albumIds' | 'personIds'>,
  ): Promise<{ albums: Array<{ id: string; name: string }>; people: Array<{ id: string; name: string }> }> {
    const { rows } = await sql<{ kind: 'album' | 'person'; id: string; name: string }>`
      SELECT 'album' AS kind, al.id, al."albumName" AS name
      FROM public.album al
      WHERE al.id = ANY(${albumIds}::uuid[])
        AND al."deletedAt" IS NULL
        AND al.kind = 'album'
        AND EXISTS (
          SELECT 1
          FROM public.album_user au
          WHERE au."albumId" = al.id
            AND au."userId" = ${ownerId}::uuid
            AND au.role = 'owner'
        )
      UNION ALL
      SELECT DISTINCT ON (p."personGroupId") 'person', p."personGroupId", p.name
      FROM public.person p
      WHERE p."personGroupId" = ANY(${personIds}::uuid[])
        AND p."ownerId" = ${ownerId}::uuid
        AND p."isHidden" = false
    `.execute(this.db);

    const resolveOrdered = (targetKind: 'album' | 'person', requestedIds: string[]) => {
      const namesById = new Map<string, string>();
      for (const row of rows) {
        if (row.kind === targetKind) {
          namesById.set(row.id, row.name);
        }
      }
      return requestedIds.filter((id) => namesById.has(id)).map((id) => ({ id, name: namesById.get(id)! }));
    };

    return {
      albums: resolveOrdered('album', albumIds),
      people: resolveOrdered('person', personIds),
    };
  }

  /**
   * Counts total and locked personal-library assets matching `scope` (or all when `scope` is null).
   */
  async countInScope(ownerId: string, scope: PartnerScopeChoice | null): Promise<{ count: number; locked: number }> {
    const { rows } = await sql<{ count: number; locked: number }>`
      SELECT
        count(*)::int AS count,
        (count(*) FILTER (WHERE ${isLocked('a')}))::int AS locked
      FROM public.asset a
      ${scope ? sql`CROSS JOIN ${draftScope(scope)} s` : sql``}
      WHERE a."ownerId" = ${ownerId}::uuid
        AND a."deletedAt" IS NULL
        AND ${libraryScopePredicate(LibraryScope.Personal, 'a')}
        ${scope ? sql`AND ${inScope}` : sql``}
    `.execute(this.db);

    return {
      count: rows[0]?.count ?? 0,
      locked: rows[0]?.locked ?? 0,
    };
  }

  private basePartnerQuery() {
    return this.db
      .selectFrom('partner')
      .innerJoin('user as sharedBy', (join) =>
        join.onRef('partner.sharedById', '=', 'sharedBy.id').on('sharedBy.deletedAt', 'is', null),
      )
      .innerJoin('user as sharedWith', (join) =>
        join.onRef('partner.sharedWithId', '=', 'sharedWith.id').on('sharedWith.deletedAt', 'is', null),
      )
      .selectAll('partner')
      .select(selectSharedByUser)
      .select(selectSharedWithUser);
  }
}
