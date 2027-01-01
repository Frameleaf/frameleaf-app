import { ConflictException, Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { isDeepStrictEqual } from 'node:util';
import { AssetStatus, AssetType, AssetVisibility, JobName, QueueName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SqlQueueStore } from 'src/queue/store.js';
import { QUEUE_TIMING } from 'src/queue/types.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import {
  type AssetLocalEffectBundle,
  AssetLocalEffectRepository,
} from 'src/repositories/asset-local-effect.repository.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import { loadLatestPolicyWithin, provenPolicyVersionsWithin } from 'src/repositories/icloud-edit-policy.js';
import { lockICloudItemClaims } from 'src/repositories/icloud-item-claim-lock.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { DB } from 'src/schema/index.js';
import { linkLivePhotoAssets } from 'src/utils/asset.util.js';
import { selectBurstPrimary } from 'src/utils/icloud-records.js';
import { onStacksJoined } from 'src/utils/locked-stacks.js';
import { isLockedRow } from 'src/utils/locked.js';

export type ICloudRelationEvent =
  | {
      name: 'AssetHide';
      assetId: string;
      userId: string;
    }
  | {
      name: 'StackCreate' | 'StackUpdate';
      stackId: string;
      userId: string;
    };
type RelationState = {
  signature?: string;
  status?: 'applied' | 'needs-review' | 'pending';
  reason?: string;
  stackId?: string;
  appliedPrimaryAssetId?: string;
  motionAssetId?: string;
  editedMotionAssetId?: string;
  editedMotionStillAssetId?: string;
  memberAssetIds?: string[];
  events?: ICloudRelationEvent[];
  localPublication?: { effectId: string; streamEpoch: string; sequence: string };
};
type Origin = {
  sourceAssetId: string;
  id: string;
  assetId: string;
  signature: string;
  source: {
    _sync?: {
      relations?: RelationState;
    };
  };
};
type Resource = {
  id: string;
  sourceAssetId: string;
  libraryKey: string;
  role: string;
  assetId: string | null;
  status: string;
  sha256: Buffer | null;
  source: {
    _sync?: {
      relations?: RelationState;
    };
  };
};
type Target = {
  id: string;
  ownerId: string;
  type: AssetType;
  stackId: string | null;
  livePhotoVideoId: string | null;
  visibility: AssetVisibility;
  isLocked?: boolean;
};
@Injectable()
export class ICloudRelationsRepository {
  constructor(
    @InjectKysely()
    private readonly db: Kysely<DB>,
  ) {}
  /** The decision's committed marker is an outbox; queue admission and marker settlement share one transaction.
   * This producer never holds item/connection/asset locks, so queue-first completion ordering is preserved.
   */
  async enqueuePending(): Promise<number> {
    const effects = await new AssetLocalEffectRepository(this.db).enqueuePending();
    const relations = await this.db.transaction().execute(async (tx) => {
      await sql`INSERT INTO job_queue(name) VALUES(${QueueName.BackgroundTask}) ON CONFLICT DO NOTHING`.execute(tx);
      await sql`SELECT name FROM job_queue WHERE name=${QueueName.BackgroundTask} FOR NO KEY UPDATE`.execute(tx);
      const decisions = await tx
        .selectFrom('icloud_edit_decision as d')
        .selectAll()
        .where(sql<boolean>`d.events @> '[{"type":"local-relations"}]'::jsonb`)
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM public.icloud_resource r JOIN public.icloud_connection c ON c.id=r."connectionId"
          WHERE r."ownerId"=d."ownerId" AND c."ownerId"=d."ownerId" AND upper(r."sourceAssetId")=d.item AND r."auditRequestId" IS NULL AND c.state='connected')`,
        )
        .orderBy('d.id')
        .limit(25)
        .forUpdate()
        .skipLocked()
        .execute();
      for (const decision of decisions) {
        const { rows } = await sql<{
          id: string;
        }>`SELECT DISTINCT c.id FROM public.icloud_resource r JOIN public.icloud_connection c ON c.id=r."connectionId"
          WHERE r."ownerId"=${decision.ownerId}::uuid AND c."ownerId"=${decision.ownerId}::uuid AND upper(r."sourceAssetId")=${decision.item} AND r."auditRequestId" IS NULL AND c.state='connected' ORDER BY c.id LIMIT 101`.execute(
          tx,
        );
        if (rows.length > 100) throw new Error('edit_relations_connections_too_large');
        await new SqlQueueStore(this.db).enqueue(
          rows.map((row) => ({
            name: JobName.ICloudRelations,
            queue: QueueName.BackgroundTask,
            data: { id: row.id, ownerId: decision.ownerId },
            options: { deduplication: { id: `${JobName.ICloudRelations}:${row.id}`, keepLastIfActive: true } },
            safeToRetry: true,
            sensitive: true,
            deadlineMs: QUEUE_TIMING.opaqueDeadline,
          })),
          tx,
        );
        await tx.updateTable('icloud_edit_decision').set({ events: [] }).where('id', '=', decision.id).execute();
      }
      return decisions.length;
    });
    return effects + relations;
  }
  async resolveEffectOwner(): Promise<string | undefined> {
    return new AssetLocalEffectRepository(this.db).resolveOwnerTarget();
  }
  async dispatchOwnerEffects(
    ownerId: string,
    send: (bundle: AssetLocalEffectBundle) => Promise<void>,
  ): Promise<boolean> {
    return new AssetLocalEffectRepository(this.db).dispatch(ownerId, send);
  }
  /** Sensitive retry payloads are erased by the queue; the accepted dedup key retains the local target.
   * Resolve its owner from current server state, never from a replacement handler's empty/foreign payload.
   */
  async resolveLocalTarget(): Promise<{ id: string; ownerId: string }> {
    const context = queueExecution.getStore();
    if (context?.claim.name !== JobName.ICloudRelations || context.claim.queue !== QueueName.BackgroundTask)
      throw new Error('edit_relations_claim_lost');
    context.signal.throwIfAborted();
    const { rows } = await sql<{ id: string; ownerId: string }>`SELECT c.id,c."ownerId" FROM job j
      JOIN public.icloud_connection c ON j."dedupKey"=${JobName.ICloudRelations + ':'}||c.id::text
      WHERE j.id=${context.claim.id}::uuid AND j.token=${context.claim.token}::uuid AND j.name=${JobName.ICloudRelations}
        AND j.queue=${QueueName.BackgroundTask} AND j.state='active' AND j."leaseExpiresAt">clock_timestamp() AND j."cancelRequestedAt" IS NULL AND c.state='connected'`.execute(
      this.db,
    );
    if (rows.length !== 1) throw new Error('edit_relations_claim_lost');
    return rows[0];
  }
  /**
   * The first photo, in id order, whose relations are not the ones last settled. FL-2472: a look with no `after`
   * works out every settled photo's signature on its way there (half a second at 12,000 settled photos), so a run
   * names the photo it settled last and the look starts behind it.
   */
  private pending(db: Kysely<DB>, connectionId: string, ownerId: string, after?: string) {
    const behind = after ? sql`AND o."assetId">${after}::uuid` : sql``;
    return sql<Origin>`SELECT DISTINCT ON (o."assetId") o.id,o."assetId",o."sourceAssetId",o.source,version.signature
      FROM public.icloud_resource o JOIN asset a ON a.id=o."assetId"
      CROSS JOIN LATERAL (SELECT md5(coalesce(string_agg(r.id::text || ':' || r.fingerprint || ':' || coalesce(r."assetId"::text,'') || ':' || r.status || ':' || coalesce(authority.generation::text,'') || ':' || coalesce(authority."currentVersionId"::text,''),',' ORDER BY r.id),'empty')) AS signature
        FROM public.icloud_resource r LEFT JOIN public.icloud_edit_authority authority ON authority."ownerId"=r."ownerId" AND authority.item=upper(r."sourceAssetId") WHERE r."auditRequestId" IS NULL AND r."connectionId"=o."connectionId" AND r."ownerId"=${ownerId}::uuid
          AND coalesce((r.source->>'current')::boolean,true) AND r.role IN ('original','motion','edited-image','edited-video','edited-motion')
          AND EXISTS(SELECT 1 FROM public.icloud_resource family WHERE family."connectionId"=o."connectionId"
            AND family."auditRequestId" IS NULL AND family."ownerId"=${ownerId}::uuid AND family."assetId"=o."assetId" AND family.role='original'
            AND coalesce((family.source->>'current')::boolean,true) AND family."libraryKey"=r."libraryKey" AND family."sourceAssetId"=r."sourceAssetId")) version
      WHERE o."auditRequestId" IS NULL AND o."connectionId"=${connectionId}::uuid AND o."ownerId"=${ownerId}::uuid AND o.role='original'
        AND coalesce((o.source->>'current')::boolean,true) AND o.status IN ('committed','finalized','reused')
        AND a."ownerId"=${ownerId}::uuid AND a."deletedAt" IS NULL
        AND o.source#>>'{_sync,relations,signature}' IS DISTINCT FROM version.signature ${behind}
      ORDER BY o."assetId",o.id LIMIT 1`
      .execute(db)
      .then(({ rows }) => rows[0]);
  }
  private async nextEvent(connectionId: string, ownerId: string, db: Kysely<DB>) {
    return sql<{
      id: string;
      event: ICloudRelationEvent;
    }>`SELECT r.id,r.source#>'{_sync,relations,events,0}' AS event
      FROM public.icloud_resource r JOIN public.icloud_connection c ON c.id=r."connectionId"
      WHERE r."auditRequestId" IS NULL AND r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid AND c."ownerId"=${ownerId}::uuid
        AND c.state='connected' AND r.source#>'{_sync,relations,events,0}' IS NOT NULL ORDER BY r.id LIMIT 1`
      .execute(db)
      .then(({ rows }) => rows[0]);
  }
  private async acknowledgeEvent(id: string, ownerId: string, event: ICloudRelationEvent, db: Kysely<DB>) {
    await sql`UPDATE public.icloud_resource SET source=jsonb_set(source,'{_sync,relations,events}',(source#>'{_sync,relations,events}') - 0)
      WHERE id=${id}::uuid AND "ownerId"=${ownerId}::uuid AND source#>'{_sync,relations,events,0}'=${event}::jsonb`.execute(
      db,
    );
  }
  /**
   * Whoever writes, sends or acknowledges a connection's relation events does so one at a time, or an event written
   * meanwhile is lost. Taken after the connection's share lock, which leaves downloads going on beside it.
   */
  private async lockEvents(db: Kysely<DB>, connectionId: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`icloud-relations-events:${connectionId}`}, 0))`.execute(
      db,
    );
  }
  async dispatchEvent(
    connectionId: string,
    ownerId: string,
    send: (event: ICloudRelationEvent) => Promise<void>,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (db) => {
      const connection =
        await sql`SELECT id FROM public.icloud_connection WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected' FOR SHARE`.execute(
          db,
        );
      if (connection.rows.length === 0) {
        throw new Error('icloud_connection_not_found');
      }
      await this.lockEvents(db, connectionId);
      const pending = await this.nextEvent(connectionId, ownerId, db);
      if (!pending) {
        return false;
      }
      await this.fenceDrain(db);
      await send(pending.event);
      await this.fenceDrain(db);
      await this.acknowledgeEvent(pending.id, ownerId, pending.event, db);
      return true;
    });
  }
  /** A local drain's domain write may not outlive its actual accepted queue claim. */
  private async fenceDrain(db: Kysely<DB>) {
    const context = queueExecution.getStore();
    if (context?.claim.name !== JobName.ICloudRelations) return;
    context.signal.throwIfAborted();
    const claim = context.claim;
    const result =
      await sql`SELECT id FROM job WHERE id=${claim.id}::uuid AND token=${claim.token}::uuid AND state='active' AND "leaseExpiresAt">clock_timestamp() AND "cancelRequestedAt" IS NULL FOR SHARE`.execute(
        db,
      );
    if (result.rows.length !== 1) throw new Error('edit_relations_claim_lost');
  }
  /** Membership must be prefetched, fenced by every sorted item prefix, then reread under the connection lock. */
  private async family(db: Kysely<DB>, connectionId: string, ownerId: string, originalId: string) {
    const { rows } =
      await sql<Resource>`SELECT r.id,r."sourceAssetId",r."libraryKey",r.role,r."assetId",r.status,r.sha256,r.source
        FROM public.icloud_resource r WHERE r."auditRequestId" IS NULL AND r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid
          AND coalesce((r.source->>'current')::boolean,true) AND r.role IN ('original','motion','edited-image','edited-video','edited-motion')
          AND EXISTS(SELECT 1 FROM public.icloud_resource family WHERE family."connectionId"=r."connectionId" AND family."ownerId"=${ownerId}::uuid
            AND family."auditRequestId" IS NULL AND family.role='original' AND family."assetId"=${originalId}::uuid AND coalesce((family.source->>'current')::boolean,true)
            AND family."libraryKey"=r."libraryKey" AND family."sourceAssetId"=r."sourceAssetId")
        ORDER BY r.id LIMIT 101`.execute(db);
    return rows;
  }

  private async familyItems(db: Kysely<DB>, connectionId: string, ownerId: string, originalId: string) {
    const { rows } = await sql<{
      item: string;
    }>`SELECT DISTINCT upper("sourceAssetId") AS item FROM public.icloud_resource
      WHERE "connectionId"=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND "auditRequestId" IS NULL AND role='original'
        AND "assetId"=${originalId}::uuid AND coalesce((source->>'current')::boolean,true) ORDER BY item LIMIT 101`.execute(
      db,
    );
    if (rows.length > 100) throw new Error('resource_shared_family_too_large');
    return rows.map((r) => r.item);
  }
  /**
   * Settles one photo; true once none is left. A caller settling many passes the same `cursor` each time (FL-2472):
   * the photo settled is noted in it and the next call looks behind that one, answering false without the look that
   * says whether more is left. All is settled only when a look from the first photo finds nothing.
   */
  async reconcile(connectionId: string, ownerId: string, cursor?: { after?: string }): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let hint = await this.pending(this.db, connectionId, ownerId, cursor?.after);
      if (!hint && cursor?.after) {
        // none behind the last one: a photo before it may have changed since the run passed it
        cursor.after = undefined;
        hint = await this.pending(this.db, connectionId, ownerId);
      }
      const after = cursor?.after;
      if (!hint) {
        const connection =
          await sql`SELECT id FROM public.icloud_connection WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected'`.execute(
            this.db,
          );
        if (connection.rows.length === 0) throw new Error('icloud_connection_not_found');
        return true;
      }
      const prefetched = await this.family(this.db, connectionId, ownerId, hint.assetId);
      const prefix = await this.familyItems(this.db, connectionId, ownerId, hint.assetId);
      const result = await this.db.transaction().execute(async (db) => {
        await lockICloudItemClaims(db, ownerId, prefix);
        const connection =
          await sql`SELECT id FROM public.icloud_connection WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected' FOR SHARE`.execute(
            db,
          );
        if (connection.rows.length === 0) throw new Error('icloud_connection_not_found');
        await this.lockEvents(db, connectionId);
        const origin = await this.pending(db, connectionId, ownerId, after);
        // none behind the cursor says nothing about the photos before it: look again
        if (!origin) return after ? undefined : true;
        if (origin.id !== hint.id || origin.assetId !== hint.assetId) return;
        const currentItems = await this.familyItems(db, connectionId, ownerId, origin.assetId);
        if (JSON.stringify(currentItems) !== JSON.stringify(prefix)) return;
        const resources = await this.family(db, connectionId, ownerId, origin.assetId);
        if (
          resources.some((r) => !prefix.includes(r.sourceAssetId.toUpperCase())) ||
          JSON.stringify(resources.map((r) => [r.id, r.sourceAssetId, r.libraryKey, r.assetId])) !==
            JSON.stringify(prefetched.map((r) => [r.id, r.sourceAssetId, r.libraryKey, r.assetId]))
        )
          return;
        // Applied provenance must agree across every original back-reference; never borrow an arbitrary row.
        const applied = resources
          .filter((r) => r.role === 'original')
          .map((r) => r.source._sync?.relations)
          .filter((state): state is RelationState => !!state?.stackId);
        const snapshots = [
          ...new Set(
            applied.map((state) =>
              JSON.stringify([
                state.stackId,
                state.appliedPrimaryAssetId,
                [...(state.memberAssetIds ?? [])].sort(),
                state.motionAssetId,
                state.editedMotionAssetId,
                state.editedMotionStillAssetId,
              ]),
            ),
          ),
        ];
        const previous: RelationState = snapshots.length === 1 ? applied[0] : {};
        const state: RelationState = {
          ...previous,
          signature: origin.signature,
          status: 'applied',
          reason: undefined,
          events: [],
        };
        const coreResources = resources.filter((r) => r.role !== 'edited-motion');
        const readyEditedMotions = resources.filter(
          (r) =>
            r.role === 'edited-motion' && r.assetId !== null && ['committed', 'finalized', 'reused'].includes(r.status),
        );
        if (snapshots.length > 1) {
          state.status = 'needs-review';
          state.reason = 'source_stack_provenance_conflict';
        } else if (resources.length > 100) {
          state.status = 'needs-review';
          state.reason = 'resource_family_too_large';
        } else if (coreResources.some((r) => !r.assetId || !['committed', 'finalized', 'reused'].includes(r.status))) {
          const terminal = coreResources.some(
            (r) =>
              !['pending', 'retry', 'staging', 'validated', 'promoted', 'committed', 'finalized', 'reused'].includes(
                r.status,
              ),
          );
          state.status = terminal ? 'needs-review' : 'pending';
          state.reason = terminal ? 'resource_family_incomplete' : 'awaiting_resources';
          // Save this signature so a waiting or failed family cannot starve other
          // families. A changed resource status/mapping makes it eligible again.
        } else if (await this.recognizePublishedPolicy(db, ownerId, prefix, resources, origin, state)) {
          // An immutable publication already owns this projection. This drain is readonly.
        } else {
          const ledger = await db
            .selectFrom('icloud_edit_version')
            .select('assetId')
            .where('ownerId', '=', ownerId)
            .where('item', 'in', prefix)
            .limit(101)
            .execute();
          const ids = [
            ...new Set([
              ...coreResources.map((r) => r.assetId!),
              ...readyEditedMotions.map((r) => r.assetId!),
              ...(state.memberAssetIds ?? []),
              ...(state.editedMotionStillAssetId ? [state.editedMotionStillAssetId] : []),
              ...ledger.map((v) => v.assetId),
            ]),
          ].sort();
          if (ledger.length > 100) {
            state.status = 'needs-review';
            state.reason = 'resource_family_too_large';
          }

          const { rows: targets } =
            await sql<Target>`SELECT id,"ownerId",type,"stackId","livePhotoVideoId",visibility FROM asset
          WHERE id=ANY(${ids}::uuid[]) AND "ownerId"=${ownerId}::uuid AND "deletedAt" IS NULL AND status='active' ORDER BY id FOR UPDATE`.execute(
              db,
            );
          const requiredIds = [
            ...new Set([
              ...coreResources.map((r) => r.assetId!),
              ...readyEditedMotions.map((r) => r.assetId!),
              ...(state.memberAssetIds ?? []),
              ...ledger.map((v) => v.assetId),
            ]),
          ];
          const targetIdSet = new Set(targets.map((t) => t.id));
          if (ledger.length <= 100 && requiredIds.every((id) => targetIdSet.has(id))) {
            // Read lock records after acquiring asset rows, so a lock committed while waiting is visible.
            const locked = new Set(
              (await db.selectFrom('asset_lock').select('assetId').where('assetId', 'in', ids).execute()).map(
                (row) => row.assetId,
              ),
            );
            for (const target of targets) target.isLocked = locked.has(target.id);
            const still = targets.find((a) => a.id === origin.assetId)!;
            await this.fenceDrain(db);
            await this.linkMotion(db, ownerId, still, resources, readyEditedMotions, targets, state);
            await this.stack(db, ownerId, still, coreResources, targets, state);
          } else {
            state.status = 'needs-review';
            state.reason = 'resource_owner_or_trash_changed';
          }
        }
        await this.fenceDrain(db);
        for (const row of resources) {
          if (row.role !== 'original' || row.assetId !== origin.assetId) continue;
          const ownState =
            snapshots.length > 1
              ? {
                  ...row.source._sync?.relations,
                  signature: origin.signature,
                  status: 'needs-review',
                  reason: 'source_stack_provenance_conflict',
                  events: [],
                }
              : { ...state, events: row.id === origin.id ? state.events : [] };
          await sql`UPDATE public.icloud_resource SET source=jsonb_set(source,'{_sync}',coalesce(source->'_sync','{}')||jsonb_build_object('relations',${ownState}::jsonb),true)
          WHERE id=${row.id}::uuid AND "connectionId"=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND role='original' AND "assetId"=${origin.assetId}::uuid AND coalesce((source->>'current')::boolean,true)`.execute(
            db,
          );
        }
        return cursor ? false : !(await this.pending(db, connectionId, ownerId));
      });
      if (result === false && cursor) cursor.after = hint.assetId;
      if (result !== undefined) return result;
    }
    return false;
  }
  /** Verify the exact durable publication and all current facts, without republishing or changing primary. */
  private async recognizePublishedPolicy(
    db: Kysely<DB>,
    ownerId: string,
    items: string[],
    resources: Resource[],
    origin: Origin,
    state: RelationState,
  ): Promise<boolean> {
    const refuse = (reason: string) => {
      state.status = 'needs-review';
      state.reason = reason;
      return true;
    };
    let policy;
    try {
      policy = await loadLatestPolicyWithin(db, ownerId, items);
    } catch (error) {
      if (error instanceof ConflictException) return refuse('edit_policy_receipt_invalid');
      throw error;
    }
    if (!policy) return state.localPublication ? refuse('edit_policy_receipt_invalid') : false;
    const expected = {
      effectId: policy.effect.effectId,
      streamEpoch: policy.effect.streamEpoch,
      sequence: policy.effect.sequence,
    };
    const originals = resources.filter((r) => r.role === 'original');
    if (
      originals.length === 0 ||
      originals.some((r) => !isDeepStrictEqual(r.source._sync?.relations?.localPublication, expected))
    )
      return refuse('source_stack_provenance_conflict');
    const stack = policy.stack;
    if (
      originals.some(
        (r) =>
          r.source._sync?.relations?.stackId !== stack.stackId ||
          r.source._sync?.relations?.appliedPrimaryAssetId !== stack.primaryAssetId ||
          !isDeepStrictEqual(
            [...(r.source._sync?.relations?.memberAssetIds ?? [])].sort(),
            [...stack.memberAssetIds].sort(),
          ) ||
          (r.source._sync?.relations?.events ?? []).length,
      )
    )
      return refuse('source_stack_provenance_conflict');
    const authority = await db
      .selectFrom('icloud_edit_authority as a')
      .innerJoin('icloud_edit_version as v', 'v.id', 'a.currentVersionId')
      .select(['a.item', 'v.assetId', 'a.currentVersionId'])
      .where('a.ownerId', '=', ownerId)
      .where('a.item', 'in', items)
      .execute();
    if (authority.length !== items.length || authority.some((a) => a.assetId !== stack.primaryAssetId))
      return refuse('edit_administrative_policy_transition_required');
    const readyResources = resources.filter(
      (r) =>
        r.role !== 'edited-motion' || (r.assetId !== null && ['committed', 'finalized', 'reused'].includes(r.status)),
    );
    const requiredIds = [...new Set([...stack.memberAssetIds, ...readyResources.map((r) => r.assetId!)])].sort();
    const ids = [
      ...new Set([...requiredIds, ...(state.editedMotionStillAssetId ? [state.editedMotionStillAssetId] : [])]),
    ].sort();
    if (requiredIds.length > 100) return refuse('resource_family_too_large');
    const assets = await db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'type', 'status', 'stackId', 'livePhotoVideoId', 'visibility'])
      .where('id', 'in', ids)
      .orderBy('id')
      .forUpdate()
      .execute();
    const requiredIdSet = new Set(requiredIds);
    const requiredAssets = assets.filter((a) => requiredIdSet.has(a.id));
    if (
      requiredAssets.length !== requiredIds.length ||
      requiredAssets.some((a) => a.ownerId !== ownerId || ![AssetStatus.Active, AssetStatus.Trashed].includes(a.status))
    )
      return refuse('resource_owner_or_trash_changed');
    const actualStack = await db
      .selectFrom('stack')
      .select(['id', 'ownerId', 'primaryAssetId'])
      .where('id', '=', stack.stackId)
      .forUpdate()
      .executeTakeFirst();
    const members = await db
      .selectFrom('asset')
      .select('id')
      .where('stackId', '=', stack.stackId)
      .orderBy('id')
      .execute();
    if (
      !actualStack ||
      actualStack.ownerId !== ownerId ||
      actualStack.primaryAssetId !== stack.primaryAssetId ||
      !isDeepStrictEqual(
        members.map((a) => a.id),
        [...stack.memberAssetIds].sort(),
      ) ||
      assets.some((a) => stack.memberAssetIds.includes(a.id) && a.stackId !== stack.stackId)
    )
      return refuse('local_stack_override');
    const proofs = policy.proofs;
    if (!isDeepStrictEqual(proofs.map((p) => p.assetId).sort(), [...stack.memberAssetIds].sort()))
      return refuse('edit_policy_receipt_invalid');
    const versions = await provenPolicyVersionsWithin(
      db,
      ownerId,
      items,
      proofs.map((p) => p.versionId),
    );
    if (
      proofs.some((p) =>
        versions.every(
          (v) =>
            !(
              v.id === p.versionId &&
              v.assetId === p.assetId &&
              v.sha256.toString('hex') === p.sha256 &&
              v.isOriginal === p.isOriginal
            ),
        ),
      )
    )
      return refuse('edit_member_evidence_unproven');
    if (
      resources.some(
        (r) =>
          ['edited-image', 'edited-video'].includes(r.role) &&
          versions.every(
            (v) =>
              !(
                v.item === r.sourceAssetId.toUpperCase() &&
                v.assetId === r.assetId &&
                !v.isOriginal &&
                r.sha256?.equals(v.sha256)
              ),
          ),
      )
    )
      return refuse('edit_member_evidence_unproven');
    const decision = await db
      .selectFrom('icloud_edit_decision')
      .select('evidence')
      .where('id', '=', policy.effect.effectId)
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
    const sessionId = decision?.evidence.sessionId;
    if (typeof sessionId !== 'string') return refuse('edit_owner_session_required');
    const auth = await currentAuth(db, ownerId, sessionId, false);
    if (!auth) return refuse('edit_owner_session_required');
    const byteProofs = [
      ...proofs.map((p) => ({ assetId: p.assetId, sha256: p.sha256 })),
      ...readyResources
        .filter((r) => !stack.memberAssetIds.includes(r.assetId!))
        .map((r) => ({ assetId: r.assetId!, sha256: r.sha256?.toString('hex') })),
    ];
    if (byteProofs.some((p) => !p.sha256)) return refuse('edit_member_evidence_unproven');
    for (const status of [AssetStatus.Active, AssetStatus.Trashed] as const) {
      const group = byteProofs.filter((p) => assets.find((a) => a.id === p.assetId)?.status === status);
      if (group.length === 0) continue;
      const safe = await new IntegrityRepository(db)
        .getLifecycleSafetyQuery(
          auth,
          status,
          group.map((p) => p.sha256!),
        )
        .where(
          'asset.id',
          'in',
          group.map((p) => p.assetId),
        )
        .execute();
      if (group.some((p) => safe.every((a) => !(a.id === p.assetId && a.sha256 === p.sha256))))
        return refuse('edit_member_unavailable');
    }
    const motions = [...new Set(resources.filter((r) => r.role === 'motion').map((r) => r.assetId!))];
    const still = assets.find((a) => a.id === origin.assetId)!;
    if (
      motions.length > 1 ||
      (motions.length === 1 &&
        (state.motionAssetId !== motions[0] ||
          still.livePhotoVideoId !== motions[0] ||
          assets.find((a) => a.id === motions[0])?.visibility !== AssetVisibility.Hidden))
    )
      return refuse('local_live_photo_override');
    const readyEditedMotions = readyResources.filter((r) => r.role === 'edited-motion');
    if (readyEditedMotions.length > 0) {
      const editedMotionIds = [...new Set(readyEditedMotions.map((r) => r.assetId!))];
      const itemKey = `${readyEditedMotions[0].libraryKey}\0${readyEditedMotions[0].sourceAssetId}`;
      const sameItemStills = [
        ...new Set(
          resources
            .filter((r) => r.role === 'edited-image' && `${r.libraryKey}\0${r.sourceAssetId}` === itemKey)
            .map((r) => r.assetId!),
        ),
      ];
      const editedStill = sameItemStills.length === 1 ? assets.find((a) => a.id === sameItemStills[0]) : undefined;
      const editedMotion = editedMotionIds.length === 1 ? assets.find((a) => a.id === editedMotionIds[0]) : undefined;
      if (
        editedMotionIds.length !== 1 ||
        readyEditedMotions.some((r) => `${r.libraryKey}\0${r.sourceAssetId}` !== itemKey) ||
        !editedStill ||
        !editedMotion
      ) {
        return refuse('live_photo_identity_conflict');
      }
      const alreadyLinked =
        editedStill.livePhotoVideoId === editedMotion.id && editedMotion.visibility === AssetVisibility.Hidden;
      const previouslyOwnedForStill =
        state.editedMotionStillAssetId === editedStill.id && state.editedMotionAssetId !== undefined;
      if (alreadyLinked) {
        state.editedMotionAssetId = editedMotion.id;
        state.editedMotionStillAssetId = editedStill.id;
      } else if (
        editedStill.livePhotoVideoId === null &&
        (!previouslyOwnedForStill || state.editedMotionAssetId !== editedMotion.id)
      ) {
        // Adopt a newly arrived edited Live Photo companion for an already-published stack without mutating stack authority.
        const locked = new Set(
          (
            await db
              .selectFrom('asset_lock')
              .select('assetId')
              .where('assetId', 'in', [editedStill.id, editedMotion.id])
              .execute()
          ).map((row) => row.assetId),
        );
        const stillTarget: Target = { ...editedStill, isLocked: locked.has(editedStill.id) };
        const motionTarget: Target = { ...editedMotion, isLocked: locked.has(editedMotion.id) };
        await this.linkLivePair(db, ownerId, stillTarget, motionTarget, state, 'editedMotionAssetId');
      } else {
        return refuse('local_live_photo_override');
      }
    } else if (
      resources.every((r) => r.role !== 'edited-motion') &&
      state.editedMotionStillAssetId &&
      state.editedMotionAssetId
    ) {
      await this.retireEditedMotion(db, ownerId, assets, state);
    }
    state.localPublication = expected;
    state.stackId = stack.stackId;
    state.appliedPrimaryAssetId = stack.primaryAssetId;
    state.memberAssetIds = [...stack.memberAssetIds];
    return true;
  }
  private async linkLivePair(
    db: Kysely<DB>,
    ownerId: string,
    still: Target,
    motion: Target,
    state: RelationState,
    stateKey: 'motionAssetId' | 'editedMotionAssetId',
  ) {
    if (still.type !== AssetType.Image || motion.type !== AssetType.Video || still.id === motion.id) {
      state.status = 'needs-review';
      state.reason = 'live_photo_identity_conflict';
      return;
    }
    const previousMotionId =
      stateKey === 'motionAssetId'
        ? state.motionAssetId
        : state.editedMotionStillAssetId === still.id
          ? state.editedMotionAssetId
          : undefined;
    if (
      still.livePhotoVideoId !== motion.id &&
      ((still.livePhotoVideoId !== null && still.livePhotoVideoId !== previousMotionId) ||
        (previousMotionId !== undefined && still.livePhotoVideoId !== previousMotionId))
    ) {
      state.status = 'needs-review';
      state.reason = 'local_live_photo_override';
      return;
    }
    if (
      isLockedRow(still) !== isLockedRow(motion) ||
      ![AssetVisibility.Timeline, AssetVisibility.Hidden].includes(motion.visibility) ||
      (previousMotionId === motion.id && motion.visibility !== AssetVisibility.Hidden)
    ) {
      state.status = 'needs-review';
      state.reason = 'motion_visibility_override';
      return;
    }
    const memberships = await sql`SELECT 1 FROM album_asset WHERE "assetId"=${motion.id}::uuid LIMIT 1`.execute(db);
    if (memberships.rows.length > 0) {
      state.status = 'needs-review';
      state.reason = 'motion_has_manual_membership';
      return;
    }
    if (still.livePhotoVideoId !== motion.id || motion.visibility !== AssetVisibility.Hidden) {
      await linkLivePhotoAssets(
        {
          asset: {
            update: async (asset) => {
              await db
                .updateTable('asset')
                .set(asset)
                .where('id', '=', asset.id)
                .where('ownerId', '=', ownerId)
                .execute();
              return;
            },
          },
          album: new AlbumRepository(db),
        },
        { photoAssetId: still.id, motionAssetId: motion.id },
      );
      state.events!.push({ name: 'AssetHide', assetId: motion.id, userId: ownerId });
    }
    state[stateKey] = motion.id;
    if (stateKey === 'editedMotionAssetId') {
      state.editedMotionStillAssetId = still.id;
    }
  }

  private async retireEditedMotion(
    db: Kysely<DB>,
    ownerId: string,
    targets: Array<{ id: string; livePhotoVideoId: string | null }>,
    state: RelationState,
  ) {
    const stillId = state.editedMotionStillAssetId;
    const motionId = state.editedMotionAssetId;
    if (!stillId || !motionId) {
      return;
    }
    const existing = targets.find((asset) => asset.id === stillId);
    if (existing && existing.livePhotoVideoId === motionId) {
      await db
        .updateTable('asset')
        .set({ livePhotoVideoId: null })
        .where('id', '=', stillId)
        .where('ownerId', '=', ownerId)
        .where('livePhotoVideoId', '=', motionId)
        .execute();
      await db
        .updateTable('asset')
        .set({ deletedAt: new Date(), status: AssetStatus.Trashed })
        .where('id', '=', motionId)
        .where('ownerId', '=', ownerId)
        .where('visibility', '=', AssetVisibility.Hidden)
        .where('deletedAt', 'is', null)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb.selectFrom('asset as still').select('still.id').where('still.livePhotoVideoId', '=', motionId),
            ),
          ),
        )
        .execute();
    }
    state.editedMotionAssetId = undefined;
    state.editedMotionStillAssetId = undefined;
  }

  private async linkMotion(
    db: Kysely<DB>,
    ownerId: string,
    still: Target,
    resources: Resource[],
    readyEditedMotions: Resource[],
    targets: Target[],
    state: RelationState,
  ) {
    const motions = [...new Set(resources.filter((r) => r.role === 'motion').map((r) => r.assetId!))];
    if (motions.length > 0) {
      if (motions.length !== 1) {
        state.status = 'needs-review';
        state.reason = 'live_photo_identity_conflict';
        return;
      }
      const motion = targets.find((a) => a.id === motions[0])!;
      await this.linkLivePair(db, ownerId, still, motion, state, 'motionAssetId');
      if (state.status !== 'applied') {
        return;
      }
    }
    if (readyEditedMotions.length === 0) {
      // Only retire our owned link when iCloud retired the edited-motion resource (none current), not while one is pending.
      if (resources.every((r) => r.role !== 'edited-motion')) {
        await this.retireEditedMotion(db, ownerId, targets, state);
      }
      return;
    }
    const editedMotionIds = [...new Set(readyEditedMotions.map((r) => r.assetId!))];
    const itemKey = `${readyEditedMotions[0].libraryKey}\0${readyEditedMotions[0].sourceAssetId}`;
    const sameItemEditedStills = [
      ...new Set(
        resources
          .filter(
            (r) =>
              r.role === 'edited-image' &&
              `${r.libraryKey}\0${r.sourceAssetId}` === itemKey &&
              r.assetId !== null &&
              ['committed', 'finalized', 'reused'].includes(r.status),
          )
          .map((r) => r.assetId!),
      ),
    ];
    if (
      editedMotionIds.length !== 1 ||
      readyEditedMotions.some((r) => `${r.libraryKey}\0${r.sourceAssetId}` !== itemKey) ||
      sameItemEditedStills.length !== 1
    ) {
      state.status = 'needs-review';
      state.reason = 'live_photo_identity_conflict';
      return;
    }
    const editedStill = targets.find((a) => a.id === sameItemEditedStills[0])!;
    const editedMotion = targets.find((a) => a.id === editedMotionIds[0])!;
    await this.linkLivePair(db, ownerId, editedStill, editedMotion, state, 'editedMotionAssetId');
  }
  private async stack(
    db: Kysely<DB>,
    ownerId: string,
    original: Target,
    resources: Resource[],
    targets: Target[],
    state: RelationState,
  ) {
    const edits = resources.filter((r) => r.role === 'edited-image' || r.role === 'edited-video');
    if (edits.length === 0 && !state.stackId) {
      return;
    }
    const items = [
      ...new Set(resources.filter((r) => r.role === 'original').map((r) => r.sourceAssetId.toUpperCase())),
    ].sort();
    const canonicalIds: string[] = [];
    const acceptedIds = new Set<string>([original.id]);
    let unledgered = false;
    let ledgered = false;
    for (const item of items) {
      const ledger = await db
        .selectFrom('icloud_edit_authority')
        .select('item')
        .where('ownerId', '=', ownerId)
        .where('item', '=', item)
        .executeTakeFirst();
      if (!ledger) {
        // FL-2188: no screen asks an owner for a baseline, so an item nobody put under the edit ledger shows its
        // current iCloud edit on top, as Photos does; reverted (no current edit), it shows the original again
        unledgered = true;
        const edits = resources.filter(
          (r) =>
            r.sourceAssetId.toUpperCase() === item &&
            ['edited-image', 'edited-video'].includes(r.role) &&
            r.assetId &&
            ['committed', 'finalized', 'reused'].includes(r.status),
        );
        for (const { assetId } of edits) {
          const target =
            targets.find((t) => t.id === assetId) ??
            (await db
              .selectFrom('asset')
              .select(['id', 'ownerId', 'type', 'stackId', 'livePhotoVideoId', 'visibility'])
              .where('id', '=', assetId!)
              .where('ownerId', '=', ownerId)
              .where('deletedAt', 'is', null)
              .executeTakeFirst());
          if (!target) continue;
          if (!targets.includes(target)) targets.push(target);
          acceptedIds.add(target.id);
        }
        // the still is what Photos shows; a Live Photo's edited motion never becomes the primary
        const shown = edits.filter(({ assetId }) => acceptedIds.has(assetId!));
        const current = shown.find(({ role }) => role === 'edited-image') ?? shown[0];
        canonicalIds.push(current?.assetId ?? original.id);
        continue;
      }
      ledgered = true;
      const authority = await db
        .selectFrom('icloud_edit_authority as a')
        .innerJoin('icloud_edit_decision as d', 'd.id', 'a.baselineDecisionId')
        .innerJoin('icloud_edit_version as v', 'v.id', 'a.currentVersionId')
        .select(['a.currentVersionId', 'v.assetId', 'd.evidence'])
        .where('a.ownerId', '=', ownerId)
        .where('a.item', '=', item)
        .where('v.ownerId', '=', ownerId)
        .where('v.item', '=', item)
        .executeTakeFirst();
      if (!authority || typeof authority.evidence.sessionId !== 'string') {
        state.status = 'needs-review';
        state.reason = 'legacy_edit_order_unproven';
        return;
      }
      const versions = await db
        .selectFrom('icloud_edit_version')
        .selectAll()
        .where('ownerId', '=', ownerId)
        .where('item', '=', item)
        .orderBy('assetId')
        .limit(101)
        .execute();
      if (versions.length > 100) {
        state.status = 'needs-review';
        state.reason = 'resource_family_too_large';
        return;
      }
      // Every current edit and canonical target requires its own item ledger AND actual receipt.
      const required = [
        ...new Set([
          authority.assetId,
          ...resources
            .filter((r) => r.sourceAssetId.toUpperCase() === item && ['edited-image', 'edited-video'].includes(r.role))
            .map((r) => r.assetId!),
        ]),
      ].sort();
      for (const id of required) {
        const version = versions.find((v) => v.assetId === id);
        const receipt =
          version &&
          (await sql`SELECT id FROM public.icloud_source_identity WHERE "ownerId"=${ownerId}::uuid AND upper("cplAssetRecordName")=${item} AND "assetId"=${id}::uuid AND sha256=${version.sha256} AND role=${version.isOriginal ? 'original' : 'edit-render'} LIMIT 1`.execute(
            db,
          ));
        if (!version || !receipt?.rows.length) {
          state.status = 'needs-review';
          state.reason = 'edit_member_evidence_unproven';
          return;
        }
        const sourceRows = resources.filter(
          (r) =>
            r.assetId === id &&
            r.sourceAssetId.toUpperCase() === item &&
            ['edited-image', 'edited-video'].includes(r.role),
        );
        if (sourceRows.some((r) => !r.sha256?.equals(version.sha256))) {
          state.status = 'needs-review';
          state.reason = 'edit_member_evidence_changed';
          return;
        }
        await db
          .selectFrom('asset')
          .select('id')
          .where('id', '=', id)
          .where('ownerId', '=', ownerId)
          .forUpdate()
          .execute();
        const auth = await currentAuth(db, ownerId, authority.evidence.sessionId, true);
        const safe =
          auth &&
          (await new IntegrityRepository(db)
            .getSafetyQuery(auth, [version.sha256.toString('hex')])
            .where('asset.id', '=', id)
            .executeTakeFirst());
        if (!safe) {
          state.status = 'needs-review';
          state.reason = 'edit_member_unavailable';
          return;
        }
        if (targets.every((target) => target.id !== id)) {
          const target = await db
            .selectFrom('asset')
            .select(['id', 'ownerId', 'type', 'stackId', 'livePhotoVideoId', 'visibility'])
            .where('id', '=', id)
            .executeTakeFirstOrThrow();
          targets.push(target);
        }
        acceptedIds.add(id);
      }
      canonicalIds.push(authority.assetId);
    }
    // Existing source-owned membership is provenance too: every retained edit must still have
    // an accepted item ledger, an actual same-byte receipt and live access, never a stack-wide blessing.
    for (const id of state.memberAssetIds ?? []) {
      if (id === original.id || acceptedIds.has(id)) continue;
      // FL-2188: an earlier edit this source stacked stays in the stack, under the current one; once any item of
      // the family is ledgered, every retained member is held to the ledger's proof below
      if (unledgered && !ledgered) {
        acceptedIds.add(id);
        continue;
      }
      let proven = false;
      for (const item of items) {
        const version = await db
          .selectFrom('icloud_edit_version')
          .selectAll()
          .where('ownerId', '=', ownerId)
          .where('item', '=', item)
          .where('assetId', '=', id)
          .executeTakeFirst();
        if (!version) continue;
        const receipt =
          await sql`SELECT id FROM public.icloud_source_identity WHERE "ownerId"=${ownerId}::uuid AND upper("cplAssetRecordName")=${item} AND "assetId"=${id}::uuid AND sha256=${version.sha256} AND role=${version.isOriginal ? 'original' : 'edit-render'} LIMIT 1`.execute(
            db,
          );
        const authority = await db
          .selectFrom('icloud_edit_authority as a')
          .innerJoin('icloud_edit_decision as d', 'd.id', 'a.baselineDecisionId')
          .select('d.evidence')
          .where('a.ownerId', '=', ownerId)
          .where('a.item', '=', item)
          .executeTakeFirst();
        const auth =
          typeof authority?.evidence.sessionId === 'string' &&
          (await currentAuth(db, ownerId, authority.evidence.sessionId, true));
        if (
          receipt.rows.length > 0 &&
          auth &&
          (await new IntegrityRepository(db)
            .getSafetyQuery(auth, [version.sha256.toString('hex')])
            .where('asset.id', '=', id)
            .executeTakeFirst())
        ) {
          proven = true;
          break;
        }
      }
      if (!proven) {
        state.status = 'needs-review';
        state.reason = 'edit_member_evidence_unproven';
        return;
      }
      acceptedIds.add(id);
    }
    const distinct = [...new Set(canonicalIds)];
    if (distinct.length > 1 && !state.stackId) {
      state.status = 'needs-review';
      state.reason = 'shared_edit_primary_ambiguous';
      return;
    }
    const ids = [...acceptedIds];
    if (
      state.stackId &&
      targets.some(
        (target) =>
          ids.includes(target.id) && state.memberAssetIds?.includes(target.id) && target.stackId !== state.stackId,
      )
    ) {
      state.status = 'needs-review';
      state.reason = 'local_stack_membership_override';
      return;
    }
    const stackIds = [...new Set(targets.filter((a) => ids.includes(a.id) && a.stackId).map((a) => a.stackId!))];
    if (stackIds.some((id) => id !== state.stackId)) {
      state.status = 'needs-review';
      state.reason = 'manual_stack_conflict';
      return;
    }
    // Disagreement preserves a source-owned existing primary only under its actual membership/primary fence.
    const conflicting = distinct.length > 1;
    const primary = conflicting ? state.appliedPrimaryAssetId! : (distinct[0] ?? original.id);
    if (!state.stackId) {
      if (ids.length < 2) {
        return;
      }
      const stackId = await sql<{
        id: string;
      }>`INSERT INTO stack("ownerId","primaryAssetId") VALUES(${ownerId}::uuid,${primary}::uuid) RETURNING id`
        .execute(db)
        .then(({ rows }) => rows[0].id);
      await db.updateTable('asset').set({ stackId }).where('id', 'in', ids).where('ownerId', '=', ownerId).execute();
      // a stack that holds a Locked photo is Locked as a whole (FL-53)
      await onStacksJoined(db, [stackId]);
      state.stackId = stackId;
      state.memberAssetIds = ids;
      state.appliedPrimaryAssetId = primary;
      state.events!.push({ name: 'StackCreate', stackId, userId: ownerId });
      return;
    }
    const stack = await sql<{
      primaryAssetId: string;
    }>`SELECT "primaryAssetId" FROM stack WHERE id=${state.stackId}::uuid AND "ownerId"=${ownerId}::uuid FOR UPDATE`
      .execute(db)
      .then(({ rows }) => rows[0]);
    if (!stack) {
      state.status = 'needs-review';
      state.reason = 'source_stack_removed';
      return;
    }
    const membership = await db
      .selectFrom('asset')
      .select('id')
      .where('stackId', '=', state.stackId)
      .orderBy('id')
      .execute();
    if (JSON.stringify(membership.map((a) => a.id)) !== JSON.stringify([...(state.memberAssetIds ?? [])].sort())) {
      state.status = 'needs-review';
      state.reason = 'local_stack_membership_override';
      return;
    }
    await db
      .updateTable('asset')
      .set({ stackId: state.stackId })
      .where('id', 'in', ids)
      .where('ownerId', '=', ownerId)
      .where('stackId', 'is', null)
      .execute();
    await onStacksJoined(db, [state.stackId]);
    if (stack.primaryAssetId === state.appliedPrimaryAssetId) {
      await sql`UPDATE stack SET "primaryAssetId"=${primary}::uuid WHERE id=${state.stackId}::uuid AND "ownerId"=${ownerId}::uuid`.execute(
        db,
      );
      state.appliedPrimaryAssetId = primary;
    }
    state.memberAssetIds = [...new Set([...(state.memberAssetIds ?? []), ...ids])];
    if (conflicting) {
      state.status = 'needs-review';
      state.reason = 'shared_edit_primary_ambiguous';
    }
    state.events!.push({ name: 'StackUpdate', stackId: state.stackId, userId: ownerId });
  }

  /**
   * Groups finalized burst originals sharing `(libraryKey, burstId)` into a Frameleaf stack with Apple's
   * picked/representative frame as primary. Coexists safely with edit stacks, manual stacks, user stack
   * overrides, and locked-stack cascades (`onStacksJoined`).
   */
  async reconcileBursts(connectionId: string, ownerId: string): Promise<boolean> {
    return this.reconcileOneBurst(connectionId, ownerId);
  }

  private async reconcileOneBurst(connectionId: string, ownerId: string): Promise<boolean> {
    type BurstState = {
      signature: string;
      status: 'applied' | 'skipped';
      reason?: string;
      stackId?: string;
      appliedPrimaryAssetId?: string;
      memberAssetIds?: string[];
    };

    const nextGroup = await sql<{ libraryKey: string; burstId: string; signature: string }>`
      WITH grouped AS (
        SELECT
          r."libraryKey",
          r.source->>'burstId' AS "burstId",
          md5(string_agg(
            concat_ws(
              '|',
              r.id::text,
              coalesce(r."assetId"::text, ''),
              r.status,
              coalesce(r.source->>'burstFlags', ''),
              coalesce(r.source->>'fileCreatedAt', '')
            ),
            ',' ORDER BY r.id
          )) AS signature,
          count(DISTINCT r."assetId") FILTER (
            WHERE r."assetId" IS NOT NULL AND r.status IN ('committed', 'finalized', 'reused')
          ) AS ready_count,
          count(*) FILTER (
            WHERE r.status IN ('pending', 'retry', 'staging', 'validated', 'promoted')
          ) AS inflight_count
        FROM public.icloud_resource r
        WHERE r."auditRequestId" IS NULL
          AND r."connectionId" = ${connectionId}::uuid
          AND r."ownerId" = ${ownerId}::uuid
          AND r.role = 'original'
          AND coalesce((r.source->>'current')::boolean, true)
          AND nullif(btrim(r.source->>'burstId'), '') IS NOT NULL
        GROUP BY r."libraryKey", r.source->>'burstId'
      )
      SELECT g."libraryKey", g."burstId", g.signature
      FROM grouped g
      WHERE g.ready_count >= 2
        AND g.inflight_count = 0
        AND EXISTS (
          SELECT 1
          FROM public.icloud_resource r
          WHERE r."auditRequestId" IS NULL
            AND r."connectionId" = ${connectionId}::uuid
            AND r."ownerId" = ${ownerId}::uuid
            AND r.role = 'original'
            AND coalesce((r.source->>'current')::boolean, true)
            AND r."libraryKey" = g."libraryKey"
            AND r.source->>'burstId' = g."burstId"
            AND coalesce(r.source#>>'{_sync,burst,signature}', '') <> g.signature
        )
      ORDER BY g."libraryKey", g."burstId"
      LIMIT 1
    `
      .execute(this.db)
      .then(({ rows }) => rows[0]);

    if (!nextGroup) {
      return true;
    }

    await this.db.transaction().execute(async (db) => {
      const connection =
        await sql`SELECT id FROM public.icloud_connection WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected' FOR SHARE`.execute(
          db,
        );
      if (connection.rows.length === 0) {
        throw new Error('icloud_connection_not_found');
      }
      // Before reading prevBurst too, so concurrent reconcilers cannot act on stale stack provenance.
      await this.lockEvents(db, connectionId);

      const { rows } = await sql<{
        id: string;
        assetId: string | null;
        status: string;
        burstFlags: number | null;
        fileCreatedAt: string | null;
        prevBurst: BurstState | null;
      }>`
        SELECT
          r.id,
          r."assetId",
          r.status,
          CASE WHEN jsonb_typeof(r.source->'burstFlags') = 'number' THEN (r.source->>'burstFlags')::double precision ELSE NULL END AS "burstFlags",
          r.source->>'fileCreatedAt' AS "fileCreatedAt",
          r.source#>'{_sync,burst}' AS "prevBurst"
        FROM public.icloud_resource r
        WHERE r."auditRequestId" IS NULL
          AND r."connectionId" = ${connectionId}::uuid
          AND r."ownerId" = ${ownerId}::uuid
          AND r.role = 'original'
          AND coalesce((r.source->>'current')::boolean, true)
          AND r."libraryKey" = ${nextGroup.libraryKey}
          AND r.source->>'burstId' = ${nextGroup.burstId}
        ORDER BY r.id
        LIMIT 101
      `.execute(db);

      const resourceIds = rows.map((row) => row.id);
      if (resourceIds.length === 0) {
        return;
      }

      const previousStates = rows
        .map((row) => row.prevBurst)
        .filter((prev): prev is BurstState => Boolean(prev?.stackId));
      const previousStackIds = [...new Set(previousStates.map((prev) => prev.stackId!))];
      const previous = previousStackIds.length === 1 ? previousStates[0] : undefined;
      const retainedProvenance = previous
        ? {
            stackId: previous.stackId,
            appliedPrimaryAssetId: previous.appliedPrimaryAssetId,
            memberAssetIds: previous.memberAssetIds,
          }
        : {};

      const saveBurstState = async (state: BurstState, event?: ICloudRelationEvent) => {
        await this.fenceDrain(db);
        // Stamp the full group scope that the selector checks so oversized (>100) groups settle cleanly.
        await sql`
          UPDATE public.icloud_resource
          SET source = jsonb_set(
            jsonb_set(source, '{_sync}', coalesce(source->'_sync', '{}'::jsonb), true),
            '{_sync,burst}',
            ${state}::jsonb,
            true
          ),
          "updatedAt" = now()
          WHERE "auditRequestId" IS NULL
            AND "connectionId" = ${connectionId}::uuid
            AND "ownerId" = ${ownerId}::uuid
            AND role = 'original'
            AND coalesce((source->>'current')::boolean, true)
            AND "libraryKey" = ${nextGroup.libraryKey}
            AND source->>'burstId' = ${nextGroup.burstId}
        `.execute(db);
        if (event) {
          await sql`
            UPDATE public.icloud_resource
            SET source = jsonb_set(
              jsonb_set(
                jsonb_set(source, '{_sync}', coalesce(source->'_sync', '{}'::jsonb), true),
                '{_sync,relations}',
                coalesce(source#>'{_sync,relations}', '{}'::jsonb),
                true
              ),
              '{_sync,relations,events}',
              coalesce(source#>'{_sync,relations,events}', '[]'::jsonb) || jsonb_build_array(${event}::jsonb),
              true
            )
            WHERE id = ${resourceIds[0]}::uuid AND "ownerId" = ${ownerId}::uuid
          `.execute(db);
        }
        await this.fenceDrain(db);
      };

      const readyRows = rows.filter(
        (row): row is typeof row & { assetId: string } =>
          row.assetId !== null && ['committed', 'finalized', 'reused'].includes(row.status),
      );
      const uniqueByAsset = new Map<string, { assetId: string; burstFlags?: number; fileCreatedAt?: string }>();
      for (const row of readyRows) {
        if (!uniqueByAsset.has(row.assetId)) {
          uniqueByAsset.set(row.assetId, {
            assetId: row.assetId,
            ...(row.burstFlags !== null && { burstFlags: row.burstFlags }),
            ...(row.fileCreatedAt !== null && { fileCreatedAt: row.fileCreatedAt }),
          });
        }
      }
      const members = uniqueByAsset.values().toArray();
      if (rows.length > 100 || members.length < 2) {
        await saveBurstState({
          ...retainedProvenance,
          signature: nextGroup.signature,
          status: 'skipped',
          reason: rows.length > 100 ? 'burst_family_too_large' : 'burst_incomplete',
        });
        return;
      }

      const memberIds = members.map((m) => m.assetId).sort();
      const assets = await db
        .selectFrom('asset')
        .select(['id', 'ownerId', 'stackId', 'deletedAt'])
        .where('id', 'in', memberIds)
        .where('ownerId', '=', ownerId)
        .where('deletedAt', 'is', null)
        .orderBy('id')
        .forUpdate()
        .execute();

      if (assets.length < 2) {
        await saveBurstState({
          ...retainedProvenance,
          signature: nextGroup.signature,
          status: 'skipped',
          reason: 'burst_assets_unavailable',
        });
        return;
      }

      const liveIds = assets.map((a) => a.id);
      const liveMembers = members.filter((m) => liveIds.includes(m.assetId));
      const primary = selectBurstPrimary(liveMembers);

      if (previousStackIds.length > 1) {
        await saveBurstState({
          signature: nextGroup.signature,
          status: 'skipped',
          reason: 'source_stack_provenance_conflict',
        });
        return;
      }

      // Preserve edit stacks and manual user stacks: never hijack an asset already in another stack.
      const foreignStacks = assets.filter((a) => a.stackId !== null && a.stackId !== previous?.stackId);
      if (foreignStacks.length > 0) {
        await saveBurstState({
          ...retainedProvenance,
          signature: nextGroup.signature,
          status: 'skipped',
          reason: 'manual_stack_conflict',
        });
        return;
      }

      await this.fenceDrain(db);

      if (!previous?.stackId) {
        const stackId = await sql<{ id: string }>`
          INSERT INTO stack("ownerId", "primaryAssetId")
          VALUES (${ownerId}::uuid, ${primary}::uuid)
          RETURNING id
        `
          .execute(db)
          .then(({ rows: inserted }) => inserted[0].id);

        await db
          .updateTable('asset')
          .set({ stackId })
          .where('id', 'in', liveIds)
          .where('ownerId', '=', ownerId)
          .execute();
        await onStacksJoined(db, [stackId]);

        await saveBurstState(
          {
            signature: nextGroup.signature,
            status: 'applied',
            stackId,
            appliedPrimaryAssetId: primary,
            memberAssetIds: liveIds,
          },
          { name: 'StackCreate', stackId, userId: ownerId },
        );
        return;
      }

      const existingStack = await sql<{ primaryAssetId: string }>`
        SELECT "primaryAssetId" FROM stack
        WHERE id = ${previous.stackId}::uuid AND "ownerId" = ${ownerId}::uuid
        FOR UPDATE
      `
        .execute(db)
        .then(({ rows: stackRows }) => stackRows[0]);

      if (!existingStack) {
        await saveBurstState({
          ...retainedProvenance,
          signature: nextGroup.signature,
          status: 'skipped',
          reason: 'source_stack_removed',
        });
        return;
      }

      const currentMembers = await db
        .selectFrom('asset')
        .select('id')
        .where('stackId', '=', previous.stackId)
        .orderBy('id')
        .execute();
      if (
        JSON.stringify(currentMembers.map((a) => a.id)) !== JSON.stringify([...(previous.memberAssetIds ?? [])].sort())
      ) {
        await saveBurstState({
          ...retainedProvenance,
          signature: nextGroup.signature,
          status: 'skipped',
          reason: 'local_stack_membership_override',
        });
        return;
      }

      await db
        .updateTable('asset')
        .set({ stackId: previous.stackId })
        .where('id', 'in', liveIds)
        .where('ownerId', '=', ownerId)
        .where('stackId', 'is', null)
        .execute();
      await onStacksJoined(db, [previous.stackId]);

      let appliedPrimary = previous.appliedPrimaryAssetId ?? existingStack.primaryAssetId;
      if (existingStack.primaryAssetId === previous.appliedPrimaryAssetId && primary !== existingStack.primaryAssetId) {
        await sql`
          UPDATE stack SET "primaryAssetId" = ${primary}::uuid
          WHERE id = ${previous.stackId}::uuid AND "ownerId" = ${ownerId}::uuid
        `.execute(db);
        appliedPrimary = primary;
      }

      await saveBurstState(
        {
          signature: nextGroup.signature,
          status: 'applied',
          stackId: previous.stackId,
          appliedPrimaryAssetId: appliedPrimary,
          memberAssetIds: [...new Set([...(previous.memberAssetIds ?? []), ...liveIds])].sort(),
        },
        { name: 'StackUpdate', stackId: previous.stackId, userId: ownerId },
      );
    });

    return false;
  }
}
