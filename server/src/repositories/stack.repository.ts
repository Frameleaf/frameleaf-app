import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type RawBuilder,
  type Transaction,
  type Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import {
  associatedSeeds,
  requireEditFamilyCoverage,
  withEditFamilyTransaction,
} from 'src/repositories/icloud-edit-transaction.js';
import { DB } from 'src/schema/index.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { AUTO_STACK_PAIR_VERSION, AUTO_STACK_VERSION } from 'src/utils/auto-stack.js';
import {
  asUuid,
  getHiddenContentFilter,
  hasHiddenLockedPrimary,
  isMotionOfLockedStill,
  withAlbumVisibility,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { onStacksJoined } from 'src/utils/locked-stacks.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';

/** FL-953: an unstacked photo automatic stacking may group: a neighbour within the gap, or a camera burst frame. */
export type AutoStackCandidate = {
  id: string;
  fileCreatedAt: Date;
  autoStackId: string | null;
  /** Same camera, library, visibility and lock: only frames that share it may stack together. */
  partitionKey: string;
  /** CLIP cosine similarity to the frame before it in its partition; null without both embeddings. */
  prevSimilarity: number | null;
};

/** FL-953: the scores the best-of-burst pick weighs. */
export type AutoStackScores = {
  id: string;
  originalFileName: string;
  fileCreatedAt: Date;
  technicalScore: number | null;
  aestheticScore: number | null;
  /** The worst eyes in the photo: min over its faces of the lower of eyes open and eye sharpness. */
  eyeScore: number | null;
};

/** A photo eligible for automatic RAW+JPEG or filename-suffix pairing: unstacked, or in an automatic stack nobody changed. */
export type AutoStackPairCandidate = {
  id: string;
  originalFileName: string;
  originalPath: string;
  fileCreatedAt: Date;
  libraryId: string | null;
  stackId: string | null;
  /** Same library, visibility and lock: only photos that share it may stack together. */
  partitionKey: string;
};

/** An existing automatic RAW+JPEG or filename-suffix stack whose primary the owner has not overridden. */
export type AutoStackPairStack = {
  id: string;
  primaryAssetId: string;
  assets: Array<{ id: string; originalFileName: string; fileCreatedAt: Date }>;
};

/**
 * FL-953: a photo taken out of a stack by its owner is remembered, so automatic stacking never puts it back.
 * `assetIds` narrows it to the photos taken out; without it, every member of `stackIds` is remembered.
 */
// auto_stack_exclusion stays out of the DB type, which is at TypeScript's union limit (TS2590): plain SQL here
const rememberUnstacked = (tx: Transaction<DB>, stackIds: string[], assetIds?: string[]) =>
  sql`
    INSERT INTO auto_stack_exclusion ("assetId")
    SELECT id FROM asset
    WHERE "stackId" = ANY(${stackIds}::uuid[]) ${assetIds ? sql`AND id = ANY(${assetIds}::uuid[])` : sql``}
    ON CONFLICT ("assetId") DO NOTHING
  `.execute(tx);

export interface StackSearch extends HiddenContentQueryOptions, LockedVisibilityOptions {
  ownerId: string;
  primaryAssetId?: string;
}

/**
 * `lockedOwnerId`: the viewer, when their session is elevated. Only then are their own Locked
 * members listed, and only then is a stack whose primary is Locked returned at all (FL-34).
 */
type StackPrivacyOptions = HiddenContentQueryOptions & LockedVisibilityOptions;

/** FL-2188: Apple's names for a video's edit and the original it edits (`IMG_E1234.MOV`, `FullSizeRender.mov`). */
const APPLE_VIDEO_NAME = String.raw`^(img_e?\d+|fullsizerender([\s_-]*\d+)?)\.[^.]+$`;
const pairCandidateColumns = sql`a.id, a."originalFileName", a."originalPath", a."fileCreatedAt", a."libraryId", a."stackId",
  concat_ws(':', a.type, a."libraryId", a.visibility, ${isLocked('a')}) AS "partitionKey"`;
/** FL-2194: an automatic stack another photo may join. One whose top or members its owner changed has no `autoVersion`. */
const joinableStack = (assetStackId: RawBuilder<unknown>, onlyPairPrimary?: RawBuilder<unknown>) =>
  sql`EXISTS (SELECT 1 FROM stack st WHERE st.id = ${assetStackId} AND st."isAutomatic" AND ${
    onlyPairPrimary
      ? sql`st."autoVersion" = ${AUTO_STACK_PAIR_VERSION} AND st."primaryAssetId" = ${onlyPairPrimary}`
      : sql`st."autoVersion" IS NOT NULL`
  })`;
const pairCandidateFilter = sql`(a.type = ${AssetType.Image}
    OR (a.type = ${AssetType.Video} AND a."originalFileName" ~* ${APPLE_VIDEO_NAME}))
  AND a.status = ${AssetStatus.Active}
  AND a."deletedAt" IS NULL
  AND (a."stackId" IS NULL OR ${joinableStack(sql`a."stackId"`)})
  AND a.visibility <> ${AssetVisibility.Hidden}
  AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = a.id)
  AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = a.id)
  AND NOT EXISTS (SELECT 1 FROM icloud_resource r WHERE r."assetId" = a.id)`;

const withAssets = (eb: ExpressionBuilder<DB, 'stack'>, withTags = false, options: StackPrivacyOptions = {}) => {
  return jsonArrayFrom(
    eb
      .selectFrom('asset')
      .selectAll('asset')
      // FL-34: the lock, so a response reports `locked` and `mapStack` can leave it out
      .select(isLocked('asset').as('isLocked'))
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('asset_exif')
            .select(columns.exif)
            .whereRef('asset_exif.assetId', '=', 'asset.id')
            .as('exifInfo'),
        (join) => join.onTrue(),
      )
      .$if(withTags, (eb) =>
        eb.select((eb) =>
          jsonArrayFrom(
            eb
              .selectFrom('tag')
              .select(columns.tag)
              .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
              .whereRef('tag_asset.assetId', '=', 'asset.id'),
          ).as('tags'),
        ),
      )
      .select((eb) => eb.fn.toJson('exifInfo').as('exifInfo'))
      .where('asset.deletedAt', 'is', null)
      .whereRef('asset.stackId', '=', 'stack.id')
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('asset.fileCreatedAt', 'asc'),
  ).as('assets');
};

@Injectable()
export class StackRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Complete associated family prefix, shared by ordinary manual writes and policy publication. */
  private async authorityWrite<T>(
    ownerId: string,
    assetIds: string[],
    stackIds: string[],
    write: (tx: Transaction<DB>) => Promise<T>,
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
    locks?: () => string[],
  ): Promise<T> {
    const priorMembers =
      stackIds.length > 0
        ? await this.db
            .selectFrom('asset')
            .select('id')
            .where('ownerId', '=', ownerId)
            .where('stackId', 'in', stackIds)
            .execute()
        : [];
    const selected = [...new Set([...assetIds, ...priorMembers.map((row) => row.id)])].sort();
    const hint = await associatedSeeds(this.db, ownerId, selected);
    const committed = await withEditFamilyTransaction(
      this.db,
      ownerId,
      { items: hint.items, assetIds: selected },
      async (tx) => {
        const binding = requireEditFamilyCoverage(tx, { items: hint.items, assetIds: selected }, false);
        const locked = binding.family.assetIds;
        if (locked.length > 0)
          await tx.selectFrom('asset').select('id').where('id', 'in', locked).orderBy('id').forUpdate().execute();
        const fresh = await associatedSeeds(tx, ownerId, locked);
        requireEditFamilyCoverage(tx, fresh, false);
        const liveStacks =
          stackIds.length > 0
            ? await tx
                .selectFrom('stack')
                .select(['id', 'ownerId'])
                .where('id', 'in', stackIds)
                .orderBy('id')
                .forUpdate()
                .execute()
            : [];
        if (liveStacks.some((row) => row.ownerId !== ownerId) || liveStacks.length !== stackIds.length)
          throw new ConflictException('edit_manual_stack_conflict');
        const currentMembers =
          stackIds.length > 0
            ? await tx.selectFrom('asset').select('id').where('stackId', 'in', stackIds).execute()
            : [];
        requireEditFamilyCoverage(tx, { items: fresh.items, assetIds: currentMembers.map((row) => row.id) }, false);
        const sequenced = fresh.items.length > 0;
        const verify = async () => {
          // Owner/status proof applies to every manual write, including a selection
          // without an accepted edit ledger. Association does not grant foreign membership.
          const owned =
            locked.length > 0
              ? await tx
                  .selectFrom('asset')
                  .select('id')
                  .where('id', 'in', locked)
                  .where('ownerId', '=', ownerId)
                  .where('status', 'in', [AssetStatus.Active, AssetStatus.Trashed])
                  .execute()
              : [];
          if (owned.length !== locked.length) throw new ConflictException('edit_evidence_unavailable');
          if (!sequenced) return;
          if (!auth || auth.sharedLink || auth.user.id !== ownerId || !auth.session)
            throw new ForbiddenException('edit_owner_session_required');
          const live = auth.system ? auth : await currentAuth(tx, ownerId, auth.session.id, false);
          if (!live) throw new ForbiddenException('edit_owner_session_required');
          const safe = await tx
            .selectFrom('asset')
            .select('asset.id')
            .where('asset.ownerId', '=', ownerId)
            .where('asset.id', 'in', locked)
            .where('asset.status', 'in', [AssetStatus.Active, AssetStatus.Trashed])
            .$if(!live.session?.hasElevatedPermission, (qb) =>
              qb.where(isNotLocked('asset')).where((eb) => eb.not(isMotionOfLockedStill(eb))),
            )
            .$call((qb) => withHiddenContentFilter(qb, getHiddenContentQueryOptions(live)))
            .execute();
          if (safe.length !== locked.length) throw new ConflictException('edit_evidence_unavailable');
        };
        await verify();
        if (
          sequenced &&
          locks &&
          (
            await tx
              .selectFrom('asset')
              .select('id')
              .where('id', 'in', locked)
              .where(isLocked('asset'))
              .limit(1)
              .execute()
          ).length > 0
        )
          await AssetLocalEffectRepository.refuseRelevantLegacyInteractive(tx, ownerId, locked);
        const value = await write(tx);
        if (sequenced) {
          const newlyLocked = locks?.() ?? [];
          requireEditFamilyCoverage(tx, { items: fresh.items, assetIds: newlyLocked }, false);
          const lockedCascade =
            newlyLocked.length > 0
              ? await AssetLocalEffectRepository.selectLockedAdmissions(tx, newlyLocked)
              : undefined;
          const rows = await tx
            .selectFrom('asset')
            .select(['id', 'status', 'stackId'])
            .where('id', 'in', locked)
            .orderBy('id')
            .execute();
          const ids = [...new Set(rows.flatMap((row) => (row.stackId ? [row.stackId] : [])))].sort();
          const stacks = [];
          for (const id of ids) {
            const stack = await tx
              .selectFrom('stack')
              .select(['id', 'primaryAssetId'])
              .where('id', '=', id)
              .where('ownerId', '=', ownerId)
              .executeTakeFirstOrThrow();
            const members = await tx.selectFrom('asset').select('id').where('stackId', '=', id).orderBy('id').execute();
            if (members.some((row) => !locked.includes(row.id))) throw new ConflictException('edit_family_unstable');
            stacks.push({
              stackId: id,
              primaryAssetId: stack.primaryAssetId,
              memberAssetIds: members.map((row) => row.id),
            });
          }
          await new AssetLocalEffectRepository(tx).append(tx, ownerId, randomUUID(), {
            origin: { kind: 'stack' },
            assets: rows.map((row) => ({
              assetId: row.id,
              status: row.status as AssetStatus.Active | AssetStatus.Trashed,
              revoke: false,
            })),
            stacks,
            ...(lockedCascade && { lockedCascade }),
          });
          await verify();
        }
        return { value, sequenced };
      },
    );
    capture?.(committed.sequenced);
    return committed.value;
  }

  async enqueueLocalEffects() {
    return new AssetLocalEffectRepository(this.db).enqueuePending();
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, excludeNsfw: true }] })
  search(query: StackSearch) {
    return this.db
      .selectFrom('stack')
      .selectAll('stack')
      .select((eb) => withAssets(eb, false, query))
      .where('stack.ownerId', '=', query.ownerId)
      .where((eb) => eb.not(hasHiddenLockedPrimary(eb, query.lockedOwnerId)))
      .$if(!!query.primaryAssetId, (eb) => eb.where('stack.primaryAssetId', '=', query.primaryAssetId!))
      .$if(!!getHiddenContentFilter(query), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((qb) => withHiddenContentFilter(qb, query, 'primaryAsset')),
      )
      .execute();
  }

  async create(
    entity: Omit<Insertable<StackTable>, 'primaryAssetId'>,
    assetIds: string[],
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    let joinedLocks: string[] = [];
    return this.authorityWrite(
      entity.ownerId,
      assetIds,
      [],
      async (tx) => {
        const stacks = await tx
          .selectFrom('stack')
          .where('stack.ownerId', '=', entity.ownerId)
          // FL-2188: a stack any member already sits in merges in, so a later phone edit stacked on its original
          // keeps the earlier edit with it instead of stranding it alone
          .where((eb) =>
            eb.or([
              eb('stack.primaryAssetId', 'in', assetIds),
              eb(
                'stack.id',
                'in',
                eb
                  .selectFrom('asset')
                  .select('asset.stackId')
                  .where('asset.id', 'in', assetIds)
                  .where('asset.stackId', 'is not', null),
              ),
            ]),
          )
          .select('stack.id')
          .select((eb) =>
            jsonArrayFrom(
              eb
                .selectFrom('asset')
                .select('asset.id')
                .whereRef('asset.stackId', '=', 'stack.id')
                .where('asset.deletedAt', 'is', null),
            ).as('assets'),
          )
          .execute();

        const uniqueIds = new Set<string>(assetIds);

        // children
        for (const stack of stacks) {
          if (stack.assets && stack.assets.length > 0) {
            for (const asset of stack.assets) {
              uniqueIds.add(asset.id);
            }
          }
        }

        if (stacks.length > 0) {
          await tx
            .deleteFrom('stack')
            .where(
              'id',
              'in',
              stacks.map((stack) => stack.id),
            )
            .execute();
        }

        const newRecord = await tx
          .insertInto('stack')
          .values({ ...entity, primaryAssetId: assetIds[0] })
          .returning('id')
          .executeTakeFirstOrThrow();

        await tx
          .updateTable('asset')
          .set({
            stackId: newRecord.id,
            updatedAt: new Date(),
          })
          .where('id', 'in', [...uniqueIds])
          .execute();

        // a stack that holds a Locked photo is Locked as a whole (FL-53)
        const lockedAssetIds = await onStacksJoined(tx, [newRecord.id]);
        joinedLocks = lockedAssetIds;

        const stack = await tx
          .selectFrom('stack')
          .selectAll('stack')
          .select(withAssets)
          .where('id', '=', newRecord.id)
          .executeTakeFirstOrThrow();

        // the photos that became Locked by joining it, for the caller's follow-up
        return { ...stack, lockedAssetIds };
      },
      auth,
      capture,
      () => joinedLocks,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string, auth?: AuthDto, capture?: (sequenced: boolean) => void): Promise<void> {
    await this.deleteAll([id], auth, capture);
  }

  /** `remember` (FL-953): false when automatic stacking removes its own stacks, so they may stack again later. */
  async deleteAll(
    ids: string[],
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
    remember = true,
  ): Promise<void> {
    if (ids.length === 0) return;
    const rows = await this.db.selectFrom('stack').select(['id', 'ownerId']).where('id', 'in', ids).execute();
    if (rows.length === 0) {
      capture?.(false);
      return;
    }
    const owners = [...new Set(rows.map((row) => row.ownerId))];
    if (owners.length !== 1) throw new ConflictException('edit_manual_stack_conflict');
    await this.authorityWrite(
      owners[0],
      [],
      rows.map((row) => row.id).sort(),
      async (tx) => {
        if (remember) await rememberUnstacked(tx, ids);
        await tx.deleteFrom('stack').where('id', 'in', ids).execute();
      },
      auth,
      capture,
    );
  }

  async unstackSelection(
    auth: AuthDto,
    stackIds: string[],
    assetIds: string[],
    elevated: boolean,
    capture?: (sequenced: boolean) => void,
  ) {
    const existing =
      stackIds.length > 0
        ? await this.db
            .selectFrom('stack')
            .select('id')
            .where('id', 'in', stackIds)
            .where('ownerId', '=', auth.user.id)
            .execute()
        : [];
    const targets = existing.map((row) => row.id).sort();
    if (targets.length === 0) return { deletedStackIds: [], unstackedAssetIds: [], lockedAssetIds: [] };
    return this.authorityWrite(
      auth.user.id,
      [],
      targets,
      async (tx) => {
        const members = await tx
          .selectFrom('asset')
          .select(['id', 'stackId'])
          .select(isLocked().as('isLocked'))
          .where('stackId', 'in', targets)
          .execute();
        const selected = new Set(assetIds);
        const requested = new Set(members.filter((row) => selected.has(row.id)).map((row) => row.stackId!));
        const blocked = new Set(elevated ? [] : members.filter((row) => row.isLocked).map((row) => row.stackId!));
        const deletedStackIds = [...requested].filter((id) => !blocked.has(id));
        if (deletedStackIds.length > 0) {
          await rememberUnstacked(tx, deletedStackIds);
          await tx.deleteFrom('stack').where('id', 'in', deletedStackIds).execute();
        }
        return {
          deletedStackIds,
          unstackedAssetIds: members
            .filter((row) => selected.has(row.id) && !blocked.has(row.stackId!))
            .map((row) => row.id),
          lockedAssetIds: members
            .filter((row) => selected.has(row.id) && blocked.has(row.stackId!))
            .map((row) => row.id),
        };
      },
      auth,
      capture,
    );
  }

  async update(
    id: string,
    entity: Updateable<StackTable>,
    options: StackPrivacyOptions = {},
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    const prior = await this.db
      .selectFrom('stack')
      .select('ownerId')
      .where('id', '=', asUuid(id))
      .executeTakeFirstOrThrow();
    return this.authorityWrite(
      prior.ownerId,
      [],
      [id],
      async (tx) => {
        if (entity.primaryAssetId) {
          const member = await tx
            .selectFrom('asset')
            .select('id')
            .where('id', '=', entity.primaryAssetId)
            .where('stackId', '=', id)
            .executeTakeFirst();
          if (!member) throw new BadRequestException('Primary asset must be in the stack');
        }
        return tx
          .updateTable('stack')
          .set(entity)
          .where('id', '=', asUuid(id))
          .returningAll('stack')
          .returning((eb) => withAssets(eb, true, options))
          .executeTakeFirstOrThrow();
      },
      auth,
      capture,
    );
  }

  async removeMember(stackId: string, assetId: string, auth: AuthDto, capture?: (sequenced: boolean) => void) {
    return this.authorityWrite(
      auth.user.id,
      [assetId],
      [stackId],
      async (tx) => {
        const stack = await tx
          .selectFrom('stack')
          .select('primaryAssetId')
          .where('id', '=', stackId)
          .executeTakeFirstOrThrow();
        const member = await tx
          .selectFrom('asset')
          .select('stackId')
          .where('id', '=', assetId)
          .executeTakeFirstOrThrow();
        if (member.stackId !== stackId || stack.primaryAssetId === assetId)
          throw new BadRequestException('Asset cannot be removed from stack');
        await rememberUnstacked(tx, [stackId], [assetId]);
        // its owner has arranged it now: automatic stacking neither adds to it nor picks its top
        await tx.updateTable('stack').set({ autoVersion: null }).where('id', '=', stackId).execute();
        await tx.updateTable('asset').set({ stackId: null }).where('id', '=', assetId).execute();
      },
      auth,
      capture,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getById(id: string, options: StackPrivacyOptions = {}) {
    return this.db
      .selectFrom('stack')
      .selectAll()
      .select((eb) => withAssets(eb, true, options))
      .where('id', '=', asUuid(id))
      .where((eb) => eb.not(hasHiddenLockedPrimary(eb, options.lockedOwnerId)))
      .$if(!!getHiddenContentFilter(options), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((qb) => withHiddenContentFilter(qb, options, 'primaryAsset')),
      )
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getForAssetRemoval(assetId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('stack', 'stack.id', 'asset.stackId')
      .select(['stackId as id', 'stack.primaryAssetId'])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
  }

  /** Ordinary copy joins both existing stack families and removes the merged source atomically. */
  async copyMembership(
    sourceAssetId: string,
    targetAssetId: string,
    auth: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    const rows = await this.db
      .selectFrom('asset')
      .select(['id', 'stackId'])
      .where('ownerId', '=', auth.user.id)
      .where('id', 'in', [sourceAssetId, targetAssetId])
      .execute();
    const source = rows.find((row) => row.id === sourceAssetId),
      target = rows.find((row) => row.id === targetAssetId);
    if (!source || !target) throw new BadRequestException('Asset not found');
    if (!source.stackId || source.stackId === target.stackId) {
      capture?.(false);
      return;
    }
    let joinedLocks: string[] = [];
    const sourceStackId = source.stackId;
    const ids = [...new Set([sourceStackId, ...(target.stackId ? [target.stackId] : [])])].sort();
    await this.authorityWrite(
      auth.user.id,
      [sourceAssetId, targetAssetId],
      ids,
      async (tx) => {
        const actual = await tx
          .selectFrom('asset')
          .select(['id', 'stackId'])
          .where('id', 'in', [sourceAssetId, targetAssetId])
          .execute();
        if (
          actual.find((row) => row.id === sourceAssetId)?.stackId !== source.stackId ||
          actual.find((row) => row.id === targetAssetId)?.stackId !== target.stackId
        )
          throw new ConflictException('edit_manual_stack_conflict');
        if (target.stackId) {
          await tx.updateTable('asset').set({ stackId: target.stackId }).where('stackId', '=', sourceStackId).execute();
          joinedLocks = await onStacksJoined(tx, [target.stackId]);
          await tx.deleteFrom('stack').where('id', '=', sourceStackId).execute();
        } else {
          await tx.updateTable('asset').set({ stackId: source.stackId }).where('id', '=', targetAssetId).execute();
          joinedLocks = await onStacksJoined(tx, [sourceStackId]);
        }
      },
      auth,
      capture,
      () => joinedLocks,
    );
  }

  @GenerateSql({ params: [{ sourceId: DummyValue.UUID, targetId: DummyValue.UUID }] })
  async merge({ sourceId, targetId }: { sourceId: string; targetId: string }): Promise<void> {
    const source = await this.db
      .selectFrom('stack')
      .select('ownerId')
      .where('id', '=', sourceId)
      .executeTakeFirstOrThrow();
    await this.authorityWrite(source.ownerId, [], [sourceId, targetId].sort(), async (tx) => {
      await tx.updateTable('asset').set({ stackId: targetId }).where('stackId', '=', sourceId).execute();
      await onStacksJoined(tx, [targetId]);
    });
  }

  /**
   * FL-953: the owner's unstacked photos automatic stacking may group, and the top photo of each automatic pair
   * (a RAW+JPEG burst is one burst, FL-2194). Same camera, library, visibility and
   * lock only (partition), never a partner copy (it follows its source's stacks), never a photo the owner took
   * out of a stack. Only frames with a neighbour within `gapMs`, or with a camera burst id, are returned.
   */
  @GenerateSql({ params: [DummyValue.UUID, 2000] })
  async getAutoStackCandidates(ownerId: string, gapMs: number): Promise<AutoStackCandidate[]> {
    // ponytail: one pass over the owner's photos each night; narrow to photos changed since the last run if it gets slow
    const { rows } = await sql<AutoStackCandidate>`
      WITH frame AS (
        SELECT a.id, a."fileCreatedAt", e."autoStackId", s.embedding,
          concat_ws(':', e.make, e.model, a."libraryId", a.visibility, ${isLocked('a')}) AS "partitionKey"
        FROM asset a
        JOIN asset_exif e ON e."assetId" = a.id
        LEFT JOIN smart_search s ON s."assetId" = a.id
        WHERE a."ownerId" = ${ownerId}::uuid
          AND a.type = ${AssetType.Image}
          AND a.status = ${AssetStatus.Active}
          AND a."deletedAt" IS NULL
          AND (a."stackId" IS NULL OR ${joinableStack(sql`a."stackId"`, sql`a.id`)})
          AND a.visibility <> ${AssetVisibility.Hidden}
          AND e.make IS NOT NULL
          AND e.model IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = a.id)
          AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = a.id)
      ), chained AS (
        SELECT frame.*,
          lag("fileCreatedAt") OVER w AS "prevAt",
          lead("fileCreatedAt") OVER w AS "nextAt",
          lag(embedding) OVER w AS "prevEmbedding"
        FROM frame
        WINDOW w AS (PARTITION BY "partitionKey" ORDER BY "fileCreatedAt", id)
      )
      SELECT id, "fileCreatedAt", "autoStackId", "partitionKey",
        CASE WHEN embedding IS NULL OR "prevEmbedding" IS NULL THEN NULL
          ELSE (1 - (embedding <=> "prevEmbedding"))::float8 END AS "prevSimilarity"
      FROM chained
      WHERE "autoStackId" IS NOT NULL
        OR "fileCreatedAt" - "prevAt" <= ${gapMs}::int * interval '1 millisecond'
        OR "nextAt" - "fileCreatedAt" <= ${gapMs}::int * interval '1 millisecond'
      ORDER BY "partitionKey", "fileCreatedAt", id
    `.execute(this.db);
    return rows;
  }

  /** FL-953: what the best-of-burst pick weighs, for these photos. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getAutoStackScores(assetIds: string[]): Promise<AutoStackScores[]> {
    if (assetIds.length === 0) return [];
    const { rows } = await sql<AutoStackScores>`
      SELECT a.id, a."originalFileName", a."fileCreatedAt", score."technicalScore", score."aestheticScore",
        (SELECT min(least(f."eyesOpen", coalesce(f."eyeSharpness", f."eyesOpen")))::float8
          FROM asset_face f
          WHERE f."assetId" = a.id AND f."deletedAt" IS NULL AND f."isVisible" AND f."eyesOpen" IS NOT NULL) AS "eyeScore"
      FROM asset a
      LEFT JOIN asset_best_photo_score score ON score."assetId" = a.id
      WHERE a.id = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return rows;
  }

  /**
   * Images eligible for automatic RAW+JPEG and filename-suffix pairing: unstacked, or in an automatic stack nobody
   * changed, which a variant added later joins. Same type, library, visibility
   * and lock only (partition), never a partner copy (FL-326: it follows its source's stacks), never a photo the
   * owner previously unstacked. Unlike burst detection, EXIF make/model are not required so edited exports and
   * stripped-EXIF pairs still match. Rows a library import brought in are ordinary assets and take part.
   * FL-2188: videos take part only under Apple's names (`IMG_E1234.MOV`, `FullSizeRender.mov`, and the
   * `IMG_1234.MOV` they edit); a Live Photo's motion is hidden and never does. An iCloud-synced file is left to
   * the iCloud sync, which stacks its edits itself and would see an automatic stack as a conflicting manual one.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoStackPairCandidates(ownerId: string): Promise<AutoStackPairCandidate[]> {
    const { rows } = await sql<AutoStackPairCandidate>`
      SELECT ${pairCandidateColumns}
      FROM asset a
      WHERE a."ownerId" = ${ownerId}::uuid AND ${pairCandidateFilter}
      ORDER BY a."fileCreatedAt", a.id
    `.execute(this.db);
    return rows;
  }

  /**
   * FL-2188: the pair candidates of one Apple-named asset just added: itself, the files whose names match
   * `namePatterns` (ILIKE, on the file-name trigram index) and the files taken at its exact instant (on the taken
   * index), so a `FullSizeRender` finds its original. Read right after an upload instead of the owner's library.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, [String.raw`IMG\_1234.%`]] })
  async getAppleEditPairCandidates(
    ownerId: string,
    assetId: string,
    namePatterns: string[],
  ): Promise<AutoStackPairCandidate[]> {
    const { rows } = await sql<AutoStackPairCandidate>`
      SELECT ${pairCandidateColumns}
      FROM asset t
      JOIN asset a ON a."ownerId" = t."ownerId"
      WHERE t.id = ${assetId}::uuid AND t."ownerId" = ${ownerId}::uuid AND ${pairCandidateFilter}
        AND (a.id = t.id
          OR f_unaccent(a."originalFileName") ILIKE ANY(${namePatterns}::text[])
          -- the same instant can fall on another local day in each file's own time zone: two days either way
          OR ((date_trunc('MONTH', a."localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') IN (
                date_trunc('MONTH', (t."localDateTime" AT TIME ZONE 'UTC') - interval '2 days') AT TIME ZONE 'UTC',
                date_trunc('MONTH', (t."localDateTime" AT TIME ZONE 'UTC') + interval '2 days') AT TIME ZONE 'UTC')
            AND (a."localDateTime" AT TIME ZONE 'UTC')::date
              BETWEEN (t."localDateTime" AT TIME ZONE 'UTC')::date - 2 AND (t."localDateTime" AT TIME ZONE 'UTC')::date + 2
            AND a."fileCreatedAt" = t."fileCreatedAt"))
      ORDER BY a."fileCreatedAt", a.id
    `.execute(this.db);
    return rows;
  }

  /** FL-953: the owner's automatic burst stacks whose top photo automatic stacking still picks (the owner has not). */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoPickedStacks(
    ownerId: string,
  ): Promise<Array<{ id: string; primaryAssetId: string; assetIds: string[] }>> {
    const { rows } = await sql<{ id: string; primaryAssetId: string; assetIds: string[] }>`
      SELECT st.id, st."primaryAssetId", json_agg(a.id ORDER BY a."fileCreatedAt", a.id) AS "assetIds"
      FROM stack st
      JOIN asset a ON a."stackId" = st.id AND a."deletedAt" IS NULL
      WHERE st."ownerId" = ${ownerId}::uuid AND st."isAutomatic" AND st."autoVersion" = ${AUTO_STACK_VERSION}
      GROUP BY st.id
    `.execute(this.db);
    return rows;
  }

  /** The owner's automatic RAW+JPEG / suffix stacks whose top photo automatic stacking still picks. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoPairStacks(ownerId: string): Promise<AutoStackPairStack[]> {
    const { rows } = await sql<AutoStackPairStack>`
      SELECT st.id, st."primaryAssetId",
        json_agg(
          json_build_object(
            'id', a.id,
            'originalFileName', a."originalFileName",
            'fileCreatedAt', a."fileCreatedAt"
          ) ORDER BY a."fileCreatedAt", a.id
        ) AS assets
      FROM stack st
      JOIN asset a ON a."stackId" = st.id AND a."deletedAt" IS NULL
      WHERE st."ownerId" = ${ownerId}::uuid AND st."isAutomatic" AND st."autoVersion" = ${AUTO_STACK_PAIR_VERSION}
      GROUP BY st.id
    `.execute(this.db);
    return rows;
  }

  /** FL-953: the owner's automatic stacks, removed when they turn automatic stacking off. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutomaticStackIds(ownerId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('stack')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('isAutomatic', '=', true)
      .orderBy('id')
      .execute();
    return rows.map((row) => row.id);
  }

  /** FL-953: which of these photos their owner took out of a stack. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getUnstackedAssetIds(assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) return [];
    const { rows } = await sql<{ assetId: string }>`
      SELECT "assetId" FROM auto_stack_exclusion WHERE "assetId" = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return rows.map((row) => row.assetId);
  }

  /**
   * FL-953: an automatic stack of `assetIds`, the first on top. Checked again under the rows' locks: a photo the
   * owner has stacked or unstacked since the candidates were read is left out. An automatic stack nobody changed that
   * holds one of them is joined, whole, and keeps its top photo unless that is one of `assetIds`; no other stack is
   * touched. Nothing is made when fewer than two photos are left, or they share a stack already.
   */
  async createAutomatic(
    ownerId: string,
    assetIds: string[],
    autoVersion: number,
    capture?: (sequenced: boolean) => void,
  ): Promise<{ id: string; joined: boolean } | undefined> {
    let joinedLocks: string[] = [];
    const existing = await this.db
      .selectFrom('stack')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('isAutomatic', '=', true)
      .where('autoVersion', 'is not', null)
      .where('id', 'in', (eb) =>
        eb.selectFrom('asset').select('stackId').where('id', 'in', assetIds).where('stackId', 'is not', null),
      )
      .orderBy('id')
      .execute();
    const existingIds = existing.map(({ id }) => id);
    return this.authorityWrite(
      ownerId,
      assetIds,
      existingIds,
      async (tx) => {
        const { rows } = await sql<{ id: string; partitionKey: string; stackId: string | null }>`
          SELECT id, "stackId", concat_ws(':', "libraryId", visibility, ${isLocked('asset')}) AS "partitionKey"
          FROM asset
          WHERE id = ANY(${assetIds}::uuid[]) AND "ownerId" = ${ownerId}::uuid
            AND ("stackId" IS NULL
              OR ("stackId" = ANY(${existingIds}::uuid[]) AND ${joinableStack(sql`asset."stackId"`)}))
            AND "deletedAt" IS NULL
            AND status = ${AssetStatus.Active}
            AND visibility <> ${AssetVisibility.Hidden}
            AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = asset.id)
            AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = asset.id)
            ${
              // the iCloud sync stacks a photo with its own edits; a burst is not its business
              autoVersion === AUTO_STACK_PAIR_VERSION
                ? sql`AND NOT EXISTS (SELECT 1 FROM icloud_resource r WHERE r."assetId" = asset.id)`
                : sql``
            }
          FOR UPDATE
        `.execute(tx);
        // Revalidate that every eligible member still shares one library, visibility and Locked partition
        // under the row locks so a concurrent lock/visibility change never propagates across a pair.
        if (new Set(rows.map(({ partitionKey }) => partitionKey)).size !== 1) {
          return;
        }
        const free = new Set(rows.map(({ id }) => id));
        const members = assetIds.filter((id) => free.has(id));
        const stackIds = [...new Set(rows.map(({ stackId }) => stackId))];
        if (members.length < 2 || (stackIds.length === 1 && stackIds[0])) {
          return;
        }
        const joining = stackIds.filter((id) => id !== null);
        // a burst stays a burst when a variant of one of its frames joins it
        const [target] =
          joining.length > 0
            ? await tx
                .selectFrom('stack')
                .select(['id', 'primaryAssetId', 'autoVersion'])
                .where('id', 'in', joining)
                .orderBy(sql`"autoVersion" = ${AUTO_STACK_VERSION}`, 'desc')
                .orderBy('id')
                .execute()
            : [];
        const stack =
          target ??
          (await tx
            .insertInto('stack')
            .values({ ownerId, primaryAssetId: members[0], isAutomatic: true, autoVersion })
            .returning('id')
            .executeTakeFirstOrThrow());
        await tx
          .updateTable('asset')
          .set({ stackId: stack.id, updatedAt: new Date() })
          .where((eb) =>
            eb.or([eb('id', 'in', members), ...(joining.length > 0 ? [eb('stackId', 'in', joining)] : [])]),
          )
          .execute();
        if (target) {
          // the others first: a photo tops only one stack
          await tx.deleteFrom('stack').where('id', 'in', joining).where('id', '!=', target.id).execute();
          await tx
            .updateTable('stack')
            .set({
              autoVersion: target.autoVersion === AUTO_STACK_VERSION ? AUTO_STACK_VERSION : autoVersion,
              ...(members.includes(target.primaryAssetId) && { primaryAssetId: members[0] }),
            })
            .where('id', '=', target.id)
            .execute();
        }
        joinedLocks = await onStacksJoined(tx, [stack.id]);
        return { id: stack.id, joined: !!target };
      },
      undefined,
      capture,
      () => joinedLocks,
    );
  }

  /** FL-953: the best frame on top of an automatic stack, unless the owner has chosen its top photo meanwhile. */
  async setAutoPrimary(id: string, ownerId: string, primaryAssetId: string, capture?: (sequenced: boolean) => void) {
    return this.authorityWrite(
      ownerId,
      [],
      [id],
      async (tx) => {
        const result = await tx
          .updateTable('stack')
          .set({ primaryAssetId })
          .where('id', '=', asUuid(id))
          .where('autoVersion', 'is not', null)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('asset')
                .select('asset.id')
                .where('asset.id', '=', primaryAssetId)
                .where('asset.stackId', '=', asUuid(id)),
            ),
          )
          .executeTakeFirst();
        return Number(result.numUpdatedRows) > 0;
      },
      undefined,
      capture,
    );
  }
}
