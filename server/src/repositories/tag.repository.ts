import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  type InsertQueryBuilder,
  type Insertable,
  type Kysely,
  type QueryCreator,
  type Selectable,
  type Transaction,
  sql,
} from 'kysely';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import type { PostgresError } from 'postgres';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { type Tag, columns } from 'src/database.js';
import { Chunked, ChunkedSet, DATABASE_PARAMETER_CHUNK_SIZE, DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetMetadataKey } from 'src/enum.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { TagAssetTable } from 'src/schema/tables/tag-asset.table.js';
import { TagTable } from 'src/schema/tables/tag.table.js';
import {
  asUuid,
  dummy,
  getHiddenContentFilter,
  tagHasVisibleAssetOrNoAssets,
  tagIsSuppressed,
} from 'src/utils/database.js';

/** Search options for listing a user's tags with locked and hidden-content visibility rules. */
export type TagSearchOptions = HiddenContentQueryOptions & {
  hideLocked?: boolean;
  /** Case-insensitive substring filter applied to tag values. */
  search?: string;
  take?: number;
};

/** Patch for renaming, recoloring, or reparenting a tag (`parentId: null` moves it to root). */
export type TagUpdate = { name?: string; color?: string | null; parentId?: string | null };

/** Summary of a tag merge returned for downstream cache/search updates outside tag tables. */
export type TagMergeResult = {
  /** Surviving target tag after the merge. */
  tag: Tag;
  /** Mapping of each removed source tag id to the target tag id that absorbed it. */
  merged: { id: string; targetId: string }[];
  /** Asset ids that newly acquired a target tag during the merge. */
  taggedAssetIds: string[];
  /** All asset ids previously tagged with the merged tag or any of its descendants. */
  assetIds: string[];
};

const UNIQUE_VALUE_CONSTRAINT = 'tag_userId_value_uq';
const ERROR_TAG_NOT_FOUND = 'Tag not found';
const ERROR_TAG_EXISTS = 'A tag with that name already exists';
const ERROR_TAGS_CHANGED = 'The tags changed while they were being merged. Try again';

const toJsonbArray = (values: string[]) => sql<string[]>`${JSON.stringify(values)}::text::jsonb`;

const isDuplicateTagValueError = (error: unknown): boolean =>
  (error as PostgresError)?.constraint_name === UNIQUE_VALUE_CONSTRAINT;

const leafSegment = (tagValue: string): string => tagValue.split('/').at(-1) as string;

@Injectable()
export class TagRepository {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private logger: LoggingRepository,
  ) {
    this.db = publicationDatabase(this.db);
    this.logger.setContext(TagRepository.name);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.db.selectFrom('tag').select(columns.tag).where('id', '=', id).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getByValue(userId: string, value: string) {
    return this.db
      .selectFrom('tag')
      .select(columns.tag)
      .where('userId', '=', userId)
      .where('value', '=', value)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, value: DummyValue.STRING, parentId: DummyValue.UUID }] })
  async upsertValue({ userId, value, parentId: rawParentId }: { userId: string; value: string; parentId?: string }) {
    const parentId = rawParentId ?? null;
    const existing = await this.db
      .selectFrom('tag')
      .selectAll('tag')
      .where('tag.userId', '=', userId)
      .where('tag.value', '=', value)
      .where(sql<boolean>`"tag"."parentId" is not distinct from ${parentId}::uuid`)
      .where(
        sql<boolean>`exists (select 1 from tag_closure where tag_closure.id_ancestor = "tag"."id" and tag_closure.id_descendant = "tag"."id")`,
      )
      .executeTakeFirst();

    if (existing) {
      return existing;
    }

    return this.insertTagWithClosures((db) =>
      db
        .insertInto('tag')
        .values({ userId, value, parentId })
        .onConflict((conflict) => conflict.columns(['userId', 'value']).doUpdateSet({ parentId }))
        .returningAll(),
    );
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true, hideLocked: true }] })
  getAll(userId: string, options: TagSearchOptions = {}) {
    const suppressedTagIds = options.hiddenContent?.tagIds ?? [];
    return this.db
      .selectFrom('tag')
      .select(columns.tag)
      .where('userId', '=', userId)
      .$if(suppressedTagIds.length > 0, (qb) =>
        qb.where(sql<boolean>`not ${tagIsSuppressed(sql.ref('tag.id'), suppressedTagIds)}`),
      )
      .where(
        tagHasVisibleAssetOrNoAssets(sql.ref('tag.id'), getHiddenContentFilter(options), {
          hideLocked: options.hideLocked,
        }),
      )
      .$if(Boolean(options.search), (qb) =>
        qb.where(sql<boolean>`strpos(lower("tag"."value"), lower(${options.search})) > 0`),
      )
      .orderBy('value')
      .$if(Boolean(options.take), (qb) => qb.limit(options.take!))
      .execute();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, color: DummyValue.STRING, value: DummyValue.STRING }] })
  create(tag: Insertable<TagTable>) {
    return this.insertTagWithClosures((db) => db.insertInto('tag').values(tag).returningAll());
  }

  /** Renames, recolors, or reparents a tag, locking the owner's tag tree before mutating paths or closures. */
  @GenerateSql({ params: [DummyValue.UUID, { name: DummyValue.STRING, color: DummyValue.STRING }] })
  async update(id: string, { name, color, parentId }: TagUpdate) {
    try {
      return await this.db.transaction().execute(async (tx) => {
        if (name === undefined && parentId === undefined) {
          return tx
            .updateTable('tag')
            .set({ color })
            .where('id', '=', id)
            .returningAll()
            .executeTakeFirstOrThrow(() => new NotFoundException(ERROR_TAG_NOT_FOUND));
        }

        await this.lockOwnerTags(tx, id);
        return this.applyMoveOrRename(tx, id, { name, color, parentId });
      });
    } catch (error) {
      if (isDuplicateTagValueError(error)) {
        throw new BadRequestException(ERROR_TAG_EXISTS);
      }
      throw error;
    }
  }

  /** Merges a source tag and its subtree into `targetId` within the caller's transaction. */
  async merge(tx: Transaction<DB>, id: string, targetId: string): Promise<TagMergeResult> {
    try {
      await this.lockOwnerTags(tx, id);
      const source = await tx
        .selectFrom('tag')
        .select('userId')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(() => new NotFoundException(ERROR_TAG_NOT_FOUND));

      await tx
        .selectFrom('tag')
        .select('id')
        .where('id', '=', targetId)
        .where('userId', '=', source.userId)
        .executeTakeFirstOrThrow(() => new NotFoundException(ERROR_TAG_NOT_FOUND));

      if (await this.isAncestor(tx, id, targetId)) {
        throw new BadRequestException('A tag cannot be merged into itself or one of its descendants');
      }

      const affectedRows = await tx
        .selectFrom('tag_asset')
        .innerJoin('tag_closure', 'tag_closure.id_descendant', 'tag_asset.tagId')
        .select('tag_asset.assetId')
        .distinct()
        .where('tag_closure.id_ancestor', '=', id)
        .execute();

      // Free the source tag's path before moving child tags that might adopt that path.
      await this.applyMoveOrRename(tx, id, { name: id });

      const merged: TagMergeResult['merged'] = [];
      const newlyTaggedAssets = new Set<string>();

      const mergeSubtree = async (sourceId: string, destinationId: string) => {
        await tx
          .insertInto('bookmark_tag')
          .columns(['tagId', 'bookmarkId'])
          .expression((eb) =>
            eb
              .selectFrom('bookmark_tag as carried')
              .select([sql<string>`${destinationId}::uuid`.as('tagId'), 'carried.bookmarkId'])
              .where('carried.tagId', '=', sourceId),
          )
          .onConflict((conflict) => conflict.doNothing())
          .execute();

        const addedAssets = await tx
          .insertInto('tag_asset')
          .columns(['tagId', 'assetId'])
          .expression((eb) =>
            eb
              .selectFrom('tag_asset as carried')
              .select([sql<string>`${destinationId}::uuid`.as('tagId'), 'carried.assetId'])
              .where('carried.tagId', '=', sourceId),
          )
          .onConflict((conflict) => conflict.doNothing())
          .returning('assetId')
          .execute();

        for (const { assetId } of addedAssets) {
          newlyTaggedAssets.add(assetId);
        }

        const destination = await tx
          .selectFrom('tag')
          .select('value')
          .where('id', '=', destinationId)
          .executeTakeFirstOrThrow();

        const directChildren = await tx
          .selectFrom('tag')
          .select(['id', 'value'])
          .where('parentId', '=', sourceId)
          .orderBy('id')
          .execute();

        for (const child of directChildren) {
          const matchingSibling = await tx
            .selectFrom('tag')
            .select('id')
            .where('userId', '=', source.userId)
            .where('value', '=', `${destination.value}/${leafSegment(child.value)}`)
            .executeTakeFirst();

          if (matchingSibling) {
            await mergeSubtree(child.id, matchingSibling.id);
          } else {
            await this.applyMoveOrRename(tx, child.id, { parentId: destinationId });
          }
        }

        await this.updateRulesForMergedTag(tx, source.userId, sourceId, destinationId);
        await tx.deleteFrom('tag_asset').where('tagId', '=', sourceId).execute();
        await tx.deleteFrom('tag').where('id', '=', sourceId).execute();
        merged.push({ id: sourceId, targetId: destinationId });
      };

      await mergeSubtree(id, targetId);

      const survivingTag = await tx
        .selectFrom('tag')
        .select(columns.tag)
        .where('id', '=', targetId)
        .executeTakeFirstOrThrow();

      return {
        tag: survivingTag,
        merged,
        taggedAssetIds: [...newlyTaggedAssets],
        assetIds: affectedRows.map(({ assetId }) => assetId),
      };
    } catch (error) {
      if (isDuplicateTagValueError(error)) {
        throw new BadRequestException(ERROR_TAGS_CHANGED);
      }
      throw error;
    }
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    return this.db.transaction().execute((tx) =>
      publicationTransaction.run(tx, async () => {
        await this.lockOwnerTags(tx, id);
        const assetIds = await this.getSubtreeAssetIds(id);
        await tx.deleteFrom('tag').where('id', '=', id).execute();
        return assetIds;
      }),
    );
  }

  /** Returns distinct asset ids carrying `tagId` or any descendant tag in its subtree. */
  async getSubtreeAssetIds(tagId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('tag_asset')
      .innerJoin('tag_closure', 'tag_closure.id_descendant', 'tag_asset.tagId')
      .where('tag_closure.id_ancestor', '=', tagId)
      .select('tag_asset.assetId')
      .distinct()
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  @ChunkedSet({ paramIndex: 1 })
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async getAssetIds(tagId: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }

    const rows = await this.db
      .selectFrom('tag_asset')
      .select(['assetId as assetId'])
      .where('tagId', '=', tagId)
      .where('assetId', 'in', assetIds)
      .execute();

    return new Set(rows.map(({ assetId }) => assetId));
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async addAssetIds(tagId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    await this.upsertAssetIds(assetIds.map((assetId) => ({ tagId, assetId })));
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @Chunked({ paramIndex: 1 })
  async removeAssetIds(tagId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    await this.db.deleteFrom('tag_asset').where('tagId', '=', tagId).where('assetId', 'in', assetIds).execute();
  }

  @GenerateSql({ params: [[{ assetId: DummyValue.UUID, tagIds: DummyValue.UUID }]] })
  upsertAssetIds(items: Insertable<TagAssetTable>[]) {
    if (items.length === 0) {
      return Promise.resolve([]);
    }

    const run = async (tx: Kysely<DB>) => {
      const insertedAll: Selectable<TagAssetTable>[] = [];
      const batchSize = Math.floor(DATABASE_PARAMETER_CHUNK_SIZE / 3);
      for (const batch of chunk(items, batchSize)) {
        const inserted = await tx
          .insertInto('tag_asset')
          .values(batch)
          .onConflict((conflict) => conflict.doNothing())
          .returningAll()
          .execute();
        insertedAll.push(...inserted);
      }
      return insertedAll;
    };

    return this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run);
  }

  /** Untags an asset from the owner's tags matching any exact value in `values`; returns how many it had. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, [DummyValue.STRING]] })
  async removeAssetTagValues(assetId: string, userId: string, values: string[]): Promise<number> {
    if (values.length === 0) {
      return 0;
    }

    const { numDeletedRows } = await this.db
      .deleteFrom('tag_asset')
      .where('assetId', '=', assetId)
      .where('tagId', 'in', (eb) =>
        eb.selectFrom('tag').select('tag.id').where('tag.userId', '=', userId).where('tag.value', 'in', values),
      )
      .executeTakeFirst();
    return Number(numDeletedRows);
  }

  /** Pages the photos carrying any tag in `values`, with the visual search embedding they are judged by. */
  @GenerateSql({ params: [[DummyValue.STRING], DummyValue.UUID, 500] })
  getTaggedEmbeddings(values: string[], afterAssetId: string | undefined, limit: number) {
    return this.db
      .selectFrom('smart_search')
      .innerJoin('asset', 'asset.id', 'smart_search.assetId')
      .select(['smart_search.assetId', 'smart_search.embedding', 'asset.ownerId'])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('tag_asset')
            .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
            .select('tag_asset.assetId')
            .whereRef('tag_asset.assetId', '=', 'smart_search.assetId')
            .whereRef('tag.userId', '=', 'asset.ownerId')
            .where('tag.value', '=', (inner) => inner.fn.any(inner.val(values))),
        ),
      )
      .$if(Boolean(afterAssetId), (qb) => qb.where('smart_search.assetId', '>', afterAssetId!))
      .orderBy('smart_search.assetId')
      .limit(limit)
      .execute();
  }

  /** Pages assets whose AI description enrichment applied any tag value in `values`. */
  getDescriptionTaggedAssets(values: string[], afterAssetId: string | undefined, limit: number) {
    return this.db
      .selectFrom('asset_metadata')
      .innerJoin('asset', 'asset.id', 'asset_metadata.assetId')
      .select(['asset_metadata.assetId', 'asset.ownerId'])
      .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
      .where(sql<boolean>`"asset_metadata"."value"->'description'->'appliedTagValues' ?| ${values}::text[]`)
      .$if(Boolean(afterAssetId), (qb) => qb.where('asset_metadata.assetId', '>', afterAssetId!))
      .orderBy('asset_metadata.assetId')
      .limit(limit)
      .execute();
  }

  /** Removes selected AI-applied tag values from an asset and updates its enrichment metadata under row lock. */
  removeDescriptionTagValues(
    assetId: string,
    userId: string,
    choose: (applied: string[]) => string[],
    kysely?: Kysely<DB>,
  ): Promise<string[]> {
    const run = async (tx: Kysely<DB>) => {
      const metadataRow = await tx
        .selectFrom('asset_metadata')
        .select(sql<unknown>`"value"->'description'`.as('description'))
        .where('assetId', '=', assetId)
        .where('key', '=', AssetMetadataKey.MlEnrichment)
        .forUpdate()
        .executeTakeFirst();

      const description = metadataRow?.description as
        { status?: unknown; appliedTagValues?: unknown } | null | undefined;
      if (description?.status !== 'success' || !Array.isArray(description.appliedTagValues)) {
        return [];
      }

      const appliedValues = description.appliedTagValues.filter((entry): entry is string => typeof entry === 'string');
      const valuesToRemove = [...new Set(choose(appliedValues))];
      if (valuesToRemove.length === 0) {
        return [];
      }

      await tx
        .deleteFrom('tag_asset')
        .where('assetId', '=', assetId)
        .where('tagId', 'in', (eb) =>
          eb
            .selectFrom('tag')
            .select('tag.id')
            .where('tag.userId', '=', userId)
            .where('tag.value', 'in', valuesToRemove),
        )
        .execute();

      const filterJsonArrayAtPath = (jsonPath: string) => sql<unknown>`coalesce(
        (
          select jsonb_agg(element order by position)
          from jsonb_array_elements("value" #> ${jsonPath}::text[]) with ordinality as list(element, position)
          where not ((element #>> '{}') = any(${valuesToRemove}::text[]))
        ),
        '[]'::jsonb
      )`;

      await tx
        .updateTable('asset_metadata')
        .set({
          value: sql`jsonb_set(
            case
              when jsonb_typeof("value" #> '{description,result,tags}') = 'array'
                then jsonb_set("value", '{description,result,tags}', ${filterJsonArrayAtPath('{description,result,tags}')})
              else "value"
            end,
            '{description,appliedTagValues}',
            ${filterJsonArrayAtPath('{description,appliedTagValues}')}
          )`,
        })
        .where('assetId', '=', assetId)
        .where('key', '=', AssetMetadataKey.MlEnrichment)
        .execute();

      return valuesToRemove;
    };

    return kysely ? run(kysely) : this.db.transaction().execute(run);
  }

  /** Deletes owner tags matching `values` that have neither tagged assets nor child tags. */
  async deleteUnusedTagValues(userId: string, values: string[]): Promise<number> {
    if (values.length === 0) {
      return 0;
    }

    return this.db.transaction().execute(async (tx) => {
      const lockedCandidates = await tx
        .selectFrom('tag')
        .select('tag.id')
        .where('tag.userId', '=', userId)
        .where('tag.value', 'in', values)
        .orderBy('tag.id')
        .forUpdate()
        .execute();

      if (lockedCandidates.length === 0) {
        return 0;
      }

      const result = await tx
        .deleteFrom('tag')
        .where(
          'tag.id',
          'in',
          lockedCandidates.map(({ id }) => id),
        )
        .where(({ not, exists, selectFrom }) =>
          not(exists(selectFrom('tag_asset').select('tag_asset.tagId').whereRef('tag_asset.tagId', '=', 'tag.id'))),
        )
        .where(({ not, exists, selectFrom }) =>
          not(exists(selectFrom('tag as child').select('child.id').whereRef('child.parentId', '=', 'tag.id'))),
        )
        .executeTakeFirst();

      return Number(result.numDeletedRows);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  replaceAssetTags(assetId: string, tagIds: string[]) {
    const run = async (tx: Kysely<DB>) => {
      await tx.deleteFrom('tag_asset').where('assetId', '=', assetId).execute();

      if (tagIds.length === 0) {
        return;
      }

      return tx
        .insertInto('tag_asset')
        .columns(['assetId', 'tagId'])
        .expression((eb) =>
          eb
            .selectFrom(dummy)
            .select([asUuid(assetId).as('assetId'), sql<string>`unnest(${tagIds}::uuid[])`.as('tagId')]),
        )
        .onConflict((conflict) => conflict.doNothing())
        .returningAll()
        .execute();
    };

    return this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run);
  }

  async deleteEmptyTags() {
    const result = await this.db
      .deleteFrom('tag')
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('tag_closure')
              .whereRef('tag.id', '=', 'tag_closure.id_ancestor')
              .innerJoin('tag_asset', 'tag_closure.id_descendant', 'tag_asset.tagId'),
          ),
        ),
      )
      .executeTakeFirst();

    const deletedCount = Number(result.numDeletedRows);
    if (deletedCount > 0) {
      this.logger.log(`Deleted ${deletedCount} empty tags`);
    }
  }

  insertTagWithClosures(insertTag: (db: QueryCreator<DB>) => InsertQueryBuilder<DB, 'tag', Selectable<TagTable>>) {
    return this.db
      .with('created_tag', insertTag)
      .with('created_tag_closures', (db) =>
        db
          .insertInto('tag_closure')
          .columns(['id_ancestor', 'id_descendant'])
          .expression((eb) =>
            eb
              .selectFrom('created_tag')
              .select(['created_tag.id as id_ancestor', 'created_tag.id as id_descendant'])
              .unionAll(
                eb
                  .selectFrom('created_tag')
                  .innerJoin('tag_closure', 'tag_closure.id_descendant', 'created_tag.parentId')
                  .select(['tag_closure.id_ancestor', 'created_tag.id as id_descendant']),
              ),
          )
          .onConflict((conflict) => conflict.doNothing()),
      )
      .selectFrom('created_tag')
      .selectAll()
      .executeTakeFirstOrThrow();
  }

  private async lockOwnerTags(tx: Transaction<DB>, id: string) {
    await tx
      .selectFrom('tag')
      .select('id')
      .where('userId', '=', (eb) => eb.selectFrom('tag as moved').select('moved.userId').where('moved.id', '=', id))
      .orderBy('id')
      .forUpdate()
      .execute();
  }

  private async applyMoveOrRename(tx: Transaction<DB>, id: string, { name, color, parentId }: TagUpdate) {
    const current = await tx
      .selectFrom('tag')
      .select(['userId', 'value', 'parentId'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(() => new NotFoundException(ERROR_TAG_NOT_FOUND));

    const nextValue = await this.computeUpdatedTagValue(tx, id, current, name, parentId);
    if (nextValue !== current.value) {
      const conflict = await tx
        .selectFrom('tag')
        .select('id')
        .where('userId', '=', current.userId)
        .where('value', '=', nextValue)
        .executeTakeFirst();
      if (conflict) {
        throw new BadRequestException(ERROR_TAG_EXISTS);
      }
    }

    const updated = await tx
      .updateTable('tag')
      .set({ value: nextValue, color, ...(parentId !== undefined && { parentId }) })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();

    if (parentId !== undefined && parentId !== current.parentId) {
      await this.rerootSubtreeClosures(tx, id, parentId);
    }

    if (nextValue !== current.value) {
      await this.rewriteDescendantValues(tx, id, nextValue);
    }

    return updated;
  }

  private async computeUpdatedTagValue(
    tx: Transaction<DB>,
    id: string,
    current: { userId: string; value: string },
    name: string | undefined,
    parentId: string | null | undefined,
  ): Promise<string> {
    const leaf = name || leafSegment(current.value);

    if (parentId === undefined) {
      const segments = current.value.split('/');
      segments[segments.length - 1] = leaf;
      return segments.join('/');
    }

    if (parentId === null) {
      return leaf;
    }

    if (parentId === id || (await this.isAncestor(tx, id, parentId))) {
      throw new BadRequestException('A tag cannot be moved under itself or one of its descendants');
    }

    const parent = await tx
      .selectFrom('tag')
      .select('value')
      .where('id', '=', parentId)
      .where('userId', '=', current.userId)
      .executeTakeFirstOrThrow(() => new NotFoundException(ERROR_TAG_NOT_FOUND));

    return `${parent.value}/${leaf}`;
  }

  private async rerootSubtreeClosures(tx: Transaction<DB>, id: string, parentId: string | null) {
    const subtree = tx.selectFrom('tag_closure').select('id_descendant').where('id_ancestor', '=', id);
    await tx
      .deleteFrom('tag_closure')
      .where('id_descendant', 'in', subtree)
      .where('id_ancestor', 'not in', subtree)
      .execute();

    if (parentId !== null) {
      await tx
        .insertInto('tag_closure')
        .columns(['id_ancestor', 'id_descendant'])
        .expression((eb) =>
          eb
            .selectFrom('tag_closure as ancestor')
            .innerJoin('tag_closure as descendant', (join) => join.on('descendant.id_ancestor', '=', id))
            .where('ancestor.id_descendant', '=', parentId)
            .select(['ancestor.id_ancestor', 'descendant.id_descendant']),
        )
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
  }

  private async updateRulesForMergedTag(tx: Transaction<DB>, ownerId: string, sourceId: string, targetId: string) {
    const rules = await tx
      .selectFrom('classification_rule')
      .select(['id', 'tagIds', 'tagId'])
      .where('ownerId', '=', ownerId)
      .where((eb) => eb.or([eb('tagId', '=', sourceId), sql<boolean>`"tagIds" @> ${toJsonbArray([sourceId])}`]))
      .orderBy('id')
      .forUpdate()
      .execute();

    for (const rule of rules) {
      const nextTagIds = [...new Set(rule.tagIds.map((entry) => (entry === sourceId ? targetId : entry)))];
      const redirectedTagId = rule.tagId === sourceId ? targetId : rule.tagId;
      const nextTagId = redirectedTagId && nextTagIds.includes(redirectedTagId) ? null : redirectedTagId;

      await tx
        .updateTable('classification_rule')
        .set({ tagIds: toJsonbArray(nextTagIds), tagId: nextTagId, updatedAt: sql`now()` })
        .where('id', '=', rule.id)
        .execute();

      if (nextTagId !== rule.tagId) {
        await tx
          .updateTable('classification_match')
          .set({ tagContributed: false, updatedAt: sql`now()` })
          .where('ruleId', '=', rule.id)
          .where('tagContributed', '=', true)
          .execute();
      }
    }
  }

  private async rewriteDescendantValues(tx: Transaction<DB>, id: string, rootValue: string) {
    await tx
      .withRecursive('descendants(id, value)', (qb) => {
        const directChildren = qb
          .selectFrom('tag as child')
          .select((eb) => [
            'child.id as id',
            eb
              .fn<string>('concat', [
                eb.cast<string>(eb.val(rootValue), 'text'),
                eb.cast<string>(eb.val('/'), 'text'),
                eb.fn<string>('regexp_replace', ['child.value', eb.val('^.*/'), eb.val('')]),
              ])
              .as('value'),
          ])
          .where('child.parentId', '=', id);

        const nestedChildren = qb
          .selectFrom('tag as child')
          .innerJoin('descendants as parent', 'parent.id', 'child.parentId')
          .select((eb) => [
            'child.id as id',
            eb
              .fn<string>('concat', [
                'parent.value',
                eb.cast<string>(eb.val('/'), 'text'),
                eb.fn<string>('regexp_replace', ['child.value', eb.val('^.*/'), eb.val('')]),
              ])
              .as('value'),
          ]);

        return directChildren.unionAll(nestedChildren);
      })
      .updateTable('tag')
      .from('descendants')
      .set((eb) => ({ value: eb.ref('descendants.value') }))
      .whereRef('tag.id', '=', 'descendants.id')
      .execute();
  }

  private async isAncestor(tx: Transaction<DB>, ancestorId: string, descendantId: string): Promise<boolean> {
    const row = await tx
      .selectFrom('tag_closure')
      .select('id_ancestor')
      .where('id_ancestor', '=', ancestorId)
      .where('id_descendant', '=', descendantId)
      .executeTakeFirst();
    return Boolean(row);
  }
}
