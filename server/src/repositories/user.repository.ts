import { ConflictException, Injectable } from '@nestjs/common';
import { type ExpressionBuilder, type Insertable, type Kysely, type Transaction, type Updateable, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { StoredPinnedCollection } from 'src/dtos/pinned-collection.dto.js';
import type { UserMetadata, UserMetadataItem } from 'src/types.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility, UserMetadataKey, UserStatus } from 'src/enum.js';
import { canRedeemImportedAccountClaim } from 'src/library-import/account-claim-policy.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { UTILITY_ACTIVITY_RETENTION_DAYS } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { UserGuardianTables } from 'src/schema/tables/user-guardian.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { cloudProcessingOptOuts } from 'src/utils/cloud-processing-choice.js';
import { bestPhotoRank, getBestPhotoScoreTable } from 'src/utils/cover-references.js';
import { asUuid, isNotLockedAsset, nsfwAssetIdExists } from 'src/utils/database.js';
import { isLockedAssetId, isUnlockedAsset } from 'src/utils/locked-state.js';

export interface UserListFilter {
  id?: string;
  withDeleted?: boolean;
}
export interface UserStatsQueryResponse {
  userId: string;
  userName: string;
  photos: number;
  videos: number;
  usage: number;
  usagePhotos: number;
  usageVideos: number;
  /** The part of the counts above that is partner copies of photos still in their source library. */
  copyPhotos: number;
  copyVideos: number;
  copyUsage: number;
  copyUsagePhotos: number;
  copyUsageVideos: number;
  quotaSizeInBytes: number | null;
  /** When one of the account's sessions was last used, or null when it has none. */
  lastActiveAt: Date | null;
}
/** FL-71: the account that owns a queue job's subject (an asset, person, library or the account itself). */
export interface JobSubjectOwner {
  subjectId: string;
  ownerId: string;
  ownerName: string;
}
/** FL-71 (CC-10): one saved change of an account's own preferences. */
export interface UserPreferenceHistoryRow {
  id: string;
  createdAt: Date;
  deviceLabel: string | null;
  changes: Array<{
    path: string;
    before: string | null;
    after: string | null;
    protected?: boolean;
  }>;
  omittedChanges: number;
}
/** How many preference history entries an account keeps. */
export const USER_PREFERENCE_HISTORY_LIMIT = 50;
export interface UserFindOptions {
  withDeleted?: boolean;
}
const withMetadata = (eb: ExpressionBuilder<DB, 'user'>) => {
  return jsonArrayFrom(
    eb
      .selectFrom('user_metadata')
      .select(['user_metadata.key', 'user_metadata.value'])
      .whereRef('user.id', '=', 'user_metadata.userId'),
  ).as('metadata');
};
// Aggregate attachments per asset so file variants never multiply logical photo counts.
const originalBytes = sql<number>`COALESCE(asset_exif."fileSizeInByte", 0) + COALESCE((
  SELECT sum(file."sizeInBytes") FROM public.asset_original original
  JOIN public.physical_file file ON file.id = original."physicalFileId"
  WHERE original."assetId" = asset.id
), 0) + COALESCE((
  SELECT sum(companion.size) FROM public.asset_companion_file companion
  WHERE companion."assetId" = asset.id AND companion.kind = 'ios-unadjusted'
), 0)`;
const joinedOriginalBytes = sql<number>`COALESCE(asset_exif."fileSizeInByte", 0) + COALESCE(original.bytes, 0)`;
@Injectable()
export class UserRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BOOLEAN] })
  get(userId: string, options: UserFindOptions) {
    options ||= {};
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .where('user.id', '=', userId)
      .$if(!options.withDeleted, (eb) => eb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }
  /** `db` is a transaction when the read must be consistent with a write that follows (FL-67). */
  getMetadata(userId: string, db: Kysely<DB> = this.db) {
    return db
      .selectFrom('user_metadata')
      .select(['key', 'value'])
      .where('user_metadata.userId', '=', userId)
      .execute() as Promise<UserMetadataItem[]>;
  }
  /**
   * FL-1484: of `userIds`, the people who keep AI work on their photos at home (Your preferences › Where
   * your photos are processed). Their photos are never sent to Frameleaf Cloud for AI work.
   */
  getCloudProcessingOptOuts(userIds?: readonly string[], db: Kysely<DB> = this.db): Promise<Set<string>> {
    return cloudProcessingOptOuts(db, userIds);
  }
  /** FL-232: private, revisioned pin references; hydration always rechecks current access. */
  getPinnedCollections(userId: string) {
    return this.db
      .selectFrom('user_metadata')
      .select(['value', 'updateId'])
      .where('userId', '=', userId)
      .where('key', '=', UserMetadataKey.PinnedCollections)
      .executeTakeFirst() as Promise<
      | {
          value: {
            pins: StoredPinnedCollection[];
          };
          updateId: string;
        }
      | undefined
    >;
  }
  setPinnedCollections(userId: string, pins: StoredPinnedCollection[], expectedRevision: string | null) {
    if (expectedRevision !== null) {
      return this.db
        .updateTable('user_metadata')
        .set({ value: { pins } })
        .where('userId', '=', userId)
        .where('key', '=', UserMetadataKey.PinnedCollections)
        .where('updateId', '=', expectedRevision)
        .returning('updateId')
        .executeTakeFirst();
    }
    return this.db
      .insertInto('user_metadata')
      .values({ userId, key: UserMetadataKey.PinnedCollections, value: { pins } })
      .onConflict((oc) => oc.columns(['userId', 'key']).doNothing())
      .returning('updateId')
      .executeTakeFirst();
  }
  @GenerateSql()
  getAdmin() {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .where('user.isAdmin', '=', true)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirst();
  }
  /** FL-155: every administrator that is not deleted, oldest first. */
  @GenerateSql()
  getAdmins() {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .where('user.isAdmin', '=', true)
      .where('user.deletedAt', 'is', null)
      .orderBy('user.createdAt', 'asc')
      .execute();
  }
  @GenerateSql()
  getFileSamples() {
    return this.db
      .selectFrom('user')
      .select(['id', 'profileImagePath'])
      .where('profileImagePath', '!=', sql.lit(''))
      .limit(sql.lit(3))
      .execute();
  }
  @GenerateSql()
  async hasAdmin(): Promise<boolean> {
    const admin = await this.db
      .selectFrom('user')
      .select('user.id')
      .where('user.isAdmin', '=', true)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirst();
    return !!admin;
  }
  /**
   * FL-76: whether an account has a Locked PIN, for the administrator's account detail. Only the
   * presence is read, never the hash; deleted accounts are included so their detail still says it.
   */
  async hasPinCode(id: string): Promise<boolean | undefined> {
    const row = await this.db
      .selectFrom('user')
      .select((eb) => eb('user.pinCode', 'is not', null).as('hasPinCode'))
      .where('user.id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : Boolean(row.hasPinCode);
  }
  /**
   * FL-71: the owning account of each id that names an asset, person (its group), library or account,
   * for the Job manager's Account column. Ids naming nothing, or a person several accounts share, are
   * left out.
   */
  async getJobSubjectOwners(ids: string[]): Promise<JobSubjectOwner[]> {
    if (ids.length === 0) {
      return [];
    }
    // One array parameter for every table, so a long job list never approaches the protocol's
    // 65,535-parameter limit.
    const { rows } = await sql<
      JobSubjectOwner & {
        owners: number;
      }
    >`
      WITH "ids" AS (SELECT unnest(${ids}::uuid[]) AS "id"),
      "subject" AS (
        SELECT "asset"."id" AS "subjectId", "asset"."ownerId" FROM "asset" JOIN "ids" ON "ids"."id" = "asset"."id"
        UNION ALL
        SELECT "person"."personGroupId", "person"."ownerId" FROM "person" JOIN "ids" ON "ids"."id" = "person"."personGroupId"
        UNION ALL
        SELECT "library"."id", "library"."ownerId" FROM "library" JOIN "ids" ON "ids"."id" = "library"."id"
        UNION ALL
        SELECT "user"."id", "user"."id" FROM "user" JOIN "ids" ON "ids"."id" = "user"."id"
      )
      SELECT DISTINCT "subject"."subjectId", "subject"."ownerId", "user"."name" AS "ownerName",
        count(*) OVER (PARTITION BY "subject"."subjectId") AS "owners"
      FROM (SELECT DISTINCT "subjectId", "ownerId" FROM "subject") AS "subject"
      JOIN "user" ON "user"."id" = "subject"."ownerId"
    `.execute(this.db);
    // A person shared through a cluster group belongs to each of its members: no one account.
    return rows
      .filter(({ owners }) => Number(owners) === 1)
      .map(({ subjectId, ownerId, ownerName }) => ({ subjectId, ownerId, ownerName }));
  }
  /**
   * FL-71 (CC-10): adds one preferences change to the account's own history and keeps only its
   * newest USER_PREFERENCE_HISTORY_LIMIT entries.
   */
  async addPreferenceHistory(entry: {
    userId: string;
    deviceLabel: string | null;
    changes: UserPreferenceHistoryRow['changes'];
    omittedChanges: number;
  }): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`
        INSERT INTO public.user_preference_history ("userId", "deviceLabel", changes, "omittedChanges")
        VALUES (${entry.userId}::uuid, ${entry.deviceLabel}, ${JSON.stringify(entry.changes)}::text::jsonb, ${entry.omittedChanges})
      `.execute(trx);
      await sql`
        DELETE FROM public.user_preference_history
        WHERE "userId" = ${entry.userId}::uuid
          AND id NOT IN (
            SELECT id FROM public.user_preference_history
            WHERE "userId" = ${entry.userId}::uuid
            ORDER BY "createdAt" DESC, id DESC
            LIMIT ${USER_PREFERENCE_HISTORY_LIMIT}
          )
      `.execute(trx);
      return true;
    });
  }
  /**
   * FL-71 (CC-10): a deleted account leaves no preference history behind, nor (FL-47) its utility
   * activity. Skipped (never blocking the delete) while the fork schema is not writable, like
   * `forgetRecipient`.
   */
  async deletePreferenceHistory(userId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await sql`DELETE FROM public.user_preference_history WHERE "userId" = ${userId}::uuid`.execute(trx);
      await sql`DELETE FROM public.utility_activity WHERE "userId" = ${userId}::uuid`.execute(trx);
      return true;
    });
  }
  /**
   * FL-71 (CC-10), FL-55: fork rows of accounts that no longer exist, left behind when an account
   * was removed while the fork schema was not writable. Preference history of a removed account
   * goes; recipient groups it owned go, and it leaves everyone else's. FL-57/FL-58: its face
   * correction history, merge-suggestion answers and pet recognition run go too. Returns what was
   * removed, or undefined while the fork schema is still not writable.
   */
  async sweepRemovedAccountForkRows(): Promise<
    | {
        preferenceHistory: number;
        recipientGroups: number;
        memoryShowLess: number;
        memoryCurations: number;
        peopleAndPets: number;
        workspaceLayouts: number;
        utilityActivity: number;
      }
    | undefined
  > {
    return this.db.transaction().execute(async (trx) => {
      const history = await sql`
        DELETE FROM public.user_preference_history AS history
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = history."userId")
      `.execute(trx);
      const groups = await sql`
        DELETE FROM public.recipient_group AS recipient_group
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = recipient_group."ownerId")
      `.execute(trx);
      // FL-91: a Studio workspace layout left by an account removed during a handoff.
      const layouts = await sql`
        DELETE FROM public.studio_workspace_layout AS layout
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = layout."userId")
      `.execute(trx);
      await sql`
        UPDATE public.recipient_group
        SET "userIds" = ARRAY(
              SELECT member FROM unnest("userIds") AS member
              WHERE EXISTS (SELECT 1 FROM "user" WHERE "user".id = member)
            ),
            "updatedAt" = clock_timestamp()
        WHERE EXISTS (
          SELECT 1 FROM unnest("userIds") AS member
          WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = member)
        )
      `.execute(trx);
      // FL-47: utility activity of a removed account, and any past its retention window.
      const activity = await sql`
        DELETE FROM public.utility_activity AS activity
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = activity."userId")
           OR activity."createdAt" < clock_timestamp() - make_interval(days => ${UTILITY_ACTIVITY_RETENTION_DAYS})
      `.execute(trx);
      // FL-62: the removed account's memory show-less rules and memory curation.
      const showLess = await sql`
        DELETE FROM public.memory_show_less AS rule
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = rule."userId")
      `.execute(trx);
      const curations = await sql`
        DELETE FROM public.memory_curation AS curation
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = curation."ownerId")
      `.execute(trx);
      let peopleAndPets = 0;
      for (const table of [
        sql`public.face_correction`,
        sql`public.person_merge_verdict`,
        sql`public.pet_recognition_run`,
      ]) {
        const removed = await sql`
          DELETE FROM ${table} AS owned
          WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = owned."ownerId")
        `.execute(trx);
        peopleAndPets += Number(removed.numAffectedRows ?? 0);
      }
      return {
        preferenceHistory: Number(history.numAffectedRows ?? 0),
        recipientGroups: Number(groups.numAffectedRows ?? 0),
        workspaceLayouts: Number(layouts.numAffectedRows ?? 0),
        utilityActivity: Number(activity.numAffectedRows ?? 0),
        memoryShowLess: Number(showLess.numAffectedRows ?? 0),
        memoryCurations: Number(curations.numAffectedRows ?? 0),
        peopleAndPets,
      };
    });
  }
  /** FL-71 (CC-10): the account's own preference history, newest first. */
  async getPreferenceHistory(userId: string): Promise<UserPreferenceHistoryRow[]> {
    const { rows } = await sql<UserPreferenceHistoryRow>`
      SELECT id, "createdAt", "deviceLabel", changes, "omittedChanges"
      FROM public.user_preference_history
      WHERE "userId" = ${userId}::uuid
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${USER_PREFERENCE_HISTORY_LIMIT}
    `.execute(this.db);
    return rows;
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  getForPinCode(id: string) {
    return this.db
      .selectFrom('user')
      .select(['user.pinCode', 'user.password'])
      .where('user.id', '=', id)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  getForChangePassword(id: string) {
    return this.db
      .selectFrom('user')
      .select(['user.id', 'user.password'])
      .where('user.id', '=', id)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
  }

  /** A retried setup must never replace a password already chosen, even from another valid session. */
  setInitialLocalPassword(
    userId: string,
    password: string,
    owner: { sessionId: string; subject: string; notBefore: Date },
  ) {
    return this.db
      .updateTable('user')
      .set({ password, shouldChangePassword: false, passwordLinkHash: null, passwordLinkExpiresAt: null })
      .where('id', '=', userId)
      .where('isAdmin', '=', true)
      .where('deletedAt', 'is', null)
      .where((eb) => eb.or([eb('password', 'is', null), eb('password', '=', '')]))
      .where(
        sql<boolean>`exists (
        select 1 from public.frameleaf_session as tag
        join public.session as session on session.id = tag."sessionId"
        where tag."userId" = ${userId}::uuid and tag."sessionId" = ${owner.sessionId}::uuid
          and tag.sub = ${owner.subject} and tag."createdAt" >= ${owner.notBefore}
          and session."userId" = tag."userId" and (session."expiresAt" is null or session."expiresAt" > now())
      )`,
      )
      .returning(columns.userAdmin)
      .returning(withMetadata)
      .executeTakeFirst();
  }

  /** FL-793: the account's authenticator row (set up or on), if any. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getTwoFactor(userId: string) {
    return this.db
      .selectFrom('user_two_factor')
      .select(['userId', 'secret', 'enabledAt', 'pendingSecret'])
      .where('userId', '=', userId)
      .executeTakeFirst();
  }

  /** FL-793: a new, not yet confirmed, authenticator secret; refused (undefined) while one is on. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  setPendingTwoFactor(userId: string, secret: string) {
    return this.db
      .insertInto('user_two_factor')
      .values({ userId, secret })
      .onConflict((oc) =>
        oc
          .column('userId')
          .doUpdateSet({ secret, pendingSecret: null, lastUsedStep: null, createdAt: sql`now()` })
          .where('user_two_factor.enabledAt', 'is', null),
      )
      .returning('userId')
      .executeTakeFirst();
  }

  /**
   * FL-793: record `step` as used, only when it is newer than the last one, so a code works once even
   * when two sign-ins race. False: the step was already used.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER] })
  async useTwoFactorStep(userId: string, step: number): Promise<boolean> {
    const row = await this.db
      .updateTable('user_two_factor')
      .set({ lastUsedStep: String(step) })
      .where('userId', '=', userId)
      .where((eb) => eb.or([eb('lastUsedStep', 'is', null), eb('lastUsedStep', '<', String(step))]))
      .returning('userId')
      .executeTakeFirst();
    return !!row;
  }

  /** FL-793: a new phone's key while the account moves to it; only while two-step sign-in is on. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async setPendingTwoFactorMove(userId: string, pendingSecret: string): Promise<boolean> {
    const row = await this.db
      .updateTable('user_two_factor')
      .set({ pendingSecret })
      .where('userId', '=', userId)
      .where('enabledAt', 'is not', null)
      .returning('userId')
      .executeTakeFirst();
    return !!row;
  }

  /**
   * FL-793: switch to the new phone's key, confirmed by its code's `step`. Only the pending key that was
   * checked (`expected`) is swapped in, so a move started again meanwhile is not confirmed by an older code.
   * `enabledAt` stays, so recovery codes and trusted browsers keep working.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER, DummyValue.STRING] })
  async confirmTwoFactorMove(userId: string, step: number, expected: string): Promise<boolean> {
    const row = await this.db
      .updateTable('user_two_factor')
      .set({ secret: expected, pendingSecret: null, lastUsedStep: String(step) })
      .where('userId', '=', userId)
      .where('enabledAt', 'is not', null)
      .where('pendingSecret', '=', expected)
      .returning('userId')
      .executeTakeFirst();
    return !!row;
  }

  /** FL-793: turn on two-step sign-in with its first code's step and fresh recovery codes. */
  async enableTwoFactor(userId: string, step: number, codeHashes: Buffer[]): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('user_two_factor')
        .set({ enabledAt: sql`now()`, lastUsedStep: String(step) })
        .where('userId', '=', userId)
        .where('enabledAt', 'is', null)
        .returning('userId')
        .executeTakeFirst();
      if (!row) {
        return false;
      }
      await this.replaceRecoveryCodes(userId, codeHashes, trx);
      return true;
    });
  }

  /** FL-793: turn two-step sign-in off (or drop an unfinished setup) and its recovery codes. */
  async deleteTwoFactor(userId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('user_recovery_code').where('userId', '=', userId).execute();
      const row = await trx
        .deleteFrom('user_two_factor')
        .where('userId', '=', userId)
        .returning('enabledAt')
        .executeTakeFirst();
      return !!row?.enabledAt;
    });
  }

  async replaceRecoveryCodes(userId: string, codeHashes: Buffer[], db: Kysely<DB> = this.db) {
    await db.deleteFrom('user_recovery_code').where('userId', '=', userId).execute();
    if (codeHashes.length === 0) {
      return;
    }
    await db
      .insertInto('user_recovery_code')
      .values(codeHashes.map((codeHash) => ({ userId, codeHash })))
      .execute();
  }

  /** FL-793: spend a recovery code; false when it is wrong or already used. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BUFFER] })
  async useRecoveryCode(userId: string, codeHash: Buffer): Promise<boolean> {
    const row = await this.db
      .updateTable('user_recovery_code')
      .set({ usedAt: sql`now()` })
      .where('userId', '=', userId)
      .where('codeHash', '=', codeHash)
      .where('usedAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return !!row;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async countRecoveryCodes(userId: string): Promise<number> {
    const row = await this.db
      .selectFrom('user_recovery_code')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('userId', '=', userId)
      .where('usedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /** FL-538: who a still-usable "choose a password" link belongs to, by the link's SHA-256. */
  @GenerateSql({ params: [DummyValue.BUFFER] })
  async getByPasswordLink(hash: Buffer) {
    const user = await this.db
      .selectFrom('user')
      .select(['id', 'name', sql<string>`coalesce(email, '')`.as('email'), 'importClaimPending'])
      .where('passwordLinkHash', '=', hash)
      .where('passwordLinkExpiresAt', '>', sql<Date>`now()`)
      .where('deletedAt', 'is', null)
      .where('status', '=', UserStatus.Active)
      .executeTakeFirst();
    if (user?.importClaimPending && !(await canRedeemImportedAccountClaim(this.db, user.id))) return;
    return user;
  }

  /**
   * FL-538: use a "choose a password" link once. The link is cleared in the same statement that sets
   * the password, so a second use (or a race) finds nothing.
   */
  @GenerateSql({ params: [DummyValue.BUFFER, DummyValue.STRING] })
  redeemPasswordLink(hash: Buffer, hashedPassword: string) {
    return this.db
      .updateTable('user')
      .set({
        password: hashedPassword,
        shouldChangePassword: false,
        passwordLinkHash: null,
        passwordLinkExpiresAt: null,
        updatedAt: new Date(),
      })
      .where('importClaimPending', '=', false)
      .where('passwordLinkHash', '=', hash)
      .where('passwordLinkExpiresAt', '>', sql<Date>`now()`)
      .where('deletedAt', 'is', null)
      .where('status', '=', UserStatus.Active)
      .returning(['id', sql<string>`coalesce(email, '')`.as('email')])
      .executeTakeFirst();
  }

  /** The account lock binds the claim, activation and removal of any stale authentication material. */
  redeemImportedAccountClaim(hash: Buffer, hashedPassword: string) {
    return this.db.transaction().execute(async (tx) => {
      const candidate = await tx
        .selectFrom('user')
        .select('id')
        .where('passwordLinkHash', '=', hash)
        .where('importClaimPending', '=', true)
        .where('deletedAt', 'is', null)
        .where('status', '=', UserStatus.Active)
        .forUpdate()
        .executeTakeFirst();
      if (!candidate || !(await canRedeemImportedAccountClaim(tx, candidate.id))) return;
      const user = await tx
        .updateTable('user')
        .set({
          password: hashedPassword,
          shouldChangePassword: false,
          importClaimPending: false,
          passwordLinkHash: null,
          passwordLinkExpiresAt: null,
          oauthId: null,
          pinCode: null,
          updatedAt: new Date(),
        })
        .where('id', '=', candidate.id)
        .where('passwordLinkHash', '=', hash)
        .where('passwordLinkExpiresAt', '>', sql<Date>`clock_timestamp()`)
        .where('importClaimPending', '=', true)
        .where('deletedAt', 'is', null)
        .where('status', '=', UserStatus.Active)
        .returning(['id', sql<string>`coalesce(email, '')`.as('email')])
        .executeTakeFirst();
      if (!user) return;
      await tx.deleteFrom('session').where('userId', '=', user.id).execute();
      await tx.deleteFrom('api_key').where('userId', '=', user.id).execute();
      await tx.deleteFrom('shared_link').where('userId', '=', user.id).execute();
      await sql`DELETE FROM public.frameleaf_account_link WHERE "userId"=${user.id}`.execute(tx);
      return user;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.EMAIL, DummyValue.BUFFER, new Date('2027-01-01')] })
  setPasswordLink(id: string, email: string, hash: Buffer, expiresAt: Date) {
    return this.db
      .updateTable('user')
      .set({ passwordLinkHash: hash, passwordLinkExpiresAt: expiresAt })
      .where('id', '=', asUuid(id))
      .where('email', '=', email)
      .where('deletedAt', 'is', null)
      .where('status', '=', UserStatus.Active)
      .returning('id')
      .executeTakeFirst();
  }

  /**
   * `withDeleted` (FL-76): the email is unique across soft-deleted accounts too, so a duplicate check
   * before an insert or update must see them. Sign-in never passes it.
   */
  @GenerateSql({ params: [DummyValue.EMAIL] })
  getByEmail(
    email: string,
    options?: {
      withPassword?: boolean;
      withDeleted?: boolean;
    },
  ) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .$if(!!options?.withPassword, (eb) => eb.select('password'))
      .where('email', '=', email)
      .$if(!options?.withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  /**
   * FL-790: the account with this username, ignoring case (the `user_username_uq` index). `withDeleted`:
   * usernames stay unique across soft-deleted accounts too, as email does.
   */
  @GenerateSql({ params: [DummyValue.STRING] })
  getByUsername(
    username: string,
    options?: {
      withPassword?: boolean;
      withDeleted?: boolean;
    },
  ) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .$if(!!options?.withPassword, (eb) => eb.select('password'))
      .where(sql<string>`lower("user"."username")`, '=', sql<string>`lower(${username})`)
      .$if(!options?.withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  /**
   * `withDeleted` (FL-76): the unique constraint on `storageLabel` covers soft-deleted accounts too, so
   * a duplicate check before an insert or update must see them.
   */
  getByStorageLabel(storageLabel: string, withDeleted = false) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .where('user.storageLabel', '=', storageLabel)
      .$if(!withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.STRING] })
  getByOAuthId(oauthId: string) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .where('user.oauthId', '=', oauthId)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirst();
  }
  /** FL-814: the guardian table, kept out of the shared `DB` type (TS2590). */
  private guardianDb() {
    return this.db.withTables<UserGuardianTables>();
  }

  /** FL-814: a child's guardians, oldest first. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getGuardianIds(childId: string): Promise<string[]> {
    const rows = await this.guardianDb()
      .selectFrom('user_guardian')
      .select('guardianId')
      .where('childId', '=', childId)
      .orderBy('createdAt')
      .orderBy('guardianId')
      .execute();
    return rows.map(({ guardianId }) => guardianId);
  }

  /** FL-814: the guardians of several children at once, for a list of accounts. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getGuardianIdsByChild(childIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (childIds.length === 0) {
      return map;
    }
    const rows = await this.guardianDb()
      .selectFrom('user_guardian')
      .select(['childId', 'guardianId'])
      .where('childId', 'in', childIds)
      .orderBy('createdAt')
      .orderBy('guardianId')
      .execute();
    for (const { childId, guardianId } of rows) {
      map.set(childId, [...(map.get(childId) ?? []), guardianId]);
    }
    return map;
  }

  /** FL-814: whether `guardianId` is one of the child's guardians. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async isGuardian(guardianId: string, childId: string): Promise<boolean> {
    const row = await this.guardianDb()
      .selectFrom('user_guardian')
      .select('childId')
      .where('childId', '=', childId)
      .where('guardianId', '=', guardianId)
      .executeTakeFirst();
    return !!row;
  }

  /** FL-814: make these the child's guardians; returns who was added and who was removed. */
  async setGuardians(childId: string, guardianIds: string[]): Promise<{ added: string[]; removed: string[] }> {
    const wanted = [...new Set(guardianIds)];
    return this.db.transaction().execute(async (trx) => {
      const db = trx.withTables<UserGuardianTables>();
      const current = (
        await db.selectFrom('user_guardian').select('guardianId').where('childId', '=', childId).forUpdate().execute()
      ).map(({ guardianId }) => guardianId);
      const added = wanted.filter((id) => !current.includes(id));
      const removed = current.filter((id) => !wanted.includes(id));
      if (removed.length > 0) {
        await db
          .deleteFrom('user_guardian')
          .where('childId', '=', childId)
          .where('guardianId', 'in', removed)
          .execute();
      }
      if (added.length > 0) {
        await db
          .insertInto('user_guardian')
          .values(added.map((guardianId) => ({ childId, guardianId })))
          .execute();
      }
      return { added, removed };
    });
  }

  /** FL-814: accounts whose access ended by `now`, not removed. */
  @GenerateSql({ params: [new Date('2027-01-01')] })
  getAccessEnded(now: Date) {
    return this.db
      .selectFrom('user')
      .select(['id', 'name'])
      .where('accessEndsAt', '<=', now)
      .where('deletedAt', 'is', null)
      .execute();
  }

  @GenerateSql({ params: [DateTime.now().minus({ years: 1 })] })
  getDeletedAfter(target: DateTime) {
    return this.db.selectFrom('user').select(['id']).where('user.deletedAt', '<', target.toJSDate()).execute();
  }
  @GenerateSql(
    { name: 'with deleted', params: [{ withDeleted: true }] },
    { name: 'without deleted', params: [{ withDeleted: false }] },
  )
  getList({ id, withDeleted }: UserListFilter = {}) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(withMetadata)
      .$if(!withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .$if(!!id, (eb) => eb.where('user.id', '=', id!))
      .orderBy('createdAt', 'desc')
      .execute();
  }

  /**
   * FL-865: the people one person already shares with, and themselves: partners either way, everyone
   * in an album or space they are in (owners included, invitations not), and their household (the
   * same cluster group). Deleted accounts and deleted albums count for nothing.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  getVisibleUsers(userId: string) {
    return this.db
      .selectFrom('user')
      .select(columns.user)
      .where('user.deletedAt', 'is', null)
      .where((eb) =>
        eb.or([
          eb('user.id', '=', userId),
          eb(
            'user.id',
            'in',
            eb.selectFrom('partner').select('partner.sharedWithId').where('partner.sharedById', '=', userId),
          ),
          eb(
            'user.id',
            'in',
            eb.selectFrom('partner').select('partner.sharedById').where('partner.sharedWithId', '=', userId),
          ),
          eb(
            'user.id',
            'in',
            eb
              .selectFrom('album_user as mine')
              .innerJoin('album', (join) =>
                join.onRef('album.id', '=', 'mine.albumId').on('album.deletedAt', 'is', null),
              )
              .innerJoin('album_user as theirs', 'theirs.albumId', 'mine.albumId')
              .select('theirs.userId')
              .where('mine.userId', '=', userId),
          ),
          eb(
            'user.clusterGroupId',
            '=',
            eb.selectFrom('user as me').select('me.clusterGroupId').where('me.id', '=', userId),
          ),
        ]),
      )
      .orderBy('user.name')
      .execute();
  }
  async create(dto: Insertable<UserTable>) {
    return this.db
      .insertInto('user')
      .values(dto)
      .returning(columns.userAdmin)
      .returning(withMetadata)
      .executeTakeFirstOrThrow();
  }
  async setPinCodeAndLockSessions(
    id: string,
    verified: {
      pinCode: string | null;
      password: string | null;
    },
    pinCode: string | null,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (db) => {
      const user = await db
        .selectFrom('user')
        .select('user.id')
        .where('user.id', '=', asUuid(id))
        .where('user.deletedAt', 'is', null)
        .where(sql<boolean>`"user"."pinCode" is not distinct from ${verified.pinCode}`)
        .where(sql<boolean>`"user"."password" is not distinct from ${verified.password}`)
        .forUpdate()
        .executeTakeFirst();
      if (!user) {
        return false;
      }
      // Match elevation/grant admission's owner-before-session order. New sessions' owner FK
      // also waits for this owner lock; no old elevation can survive the committed mutation.
      await db.selectFrom('session').select('id').where('userId', '=', asUuid(id)).orderBy('id').forUpdate().execute();
      await db.updateTable('user').set({ pinCode }).where('id', '=', asUuid(id)).execute();
      // Only sessions elevated right now change, as in SessionRepository.lockAll: rewriting the others
      // would move their updatedAt, which Signed-in devices shows as their last activity (FL-2103).
      await db
        .updateTable('session')
        .set({ pinExpiresAt: null })
        .where('userId', '=', asUuid(id))
        .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
        .execute();
      return true;
    });
  }
  update(id: string, dto: Updateable<UserTable>) {
    const authorityChange =
      Object.hasOwn(dto, 'pinCode') ||
      Object.hasOwn(dto, 'deletedAt') ||
      Object.hasOwn(dto, 'isAdmin') ||
      Object.hasOwn(dto, 'status') ||
      Object.hasOwn(dto, 'password') ||
      Object.hasOwn(dto, 'clusterGroupId') ||
      Object.hasOwn(dto, 'importClaimPending') ||
      Object.hasOwn(dto, 'uploadsPaused');
    const write = async (db: Kysely<DB>) => {
      if (authorityChange) {
        await db.selectFrom('user').select('id').where('id', '=', asUuid(id)).forUpdate().execute();
      }
      return db
        .updateTable('user')
        .set({
          ...dto,
          ...(dto.email !== undefined && dto.passwordLinkHash === undefined
            ? {
                passwordLinkHash: sql<Buffer | null>`CASE WHEN email IS DISTINCT FROM ${dto.email} THEN NULL ELSE "passwordLinkHash" END`,
                passwordLinkExpiresAt: sql<Date | null>`CASE WHEN email IS DISTINCT FROM ${dto.email} THEN NULL ELSE "passwordLinkExpiresAt" END`,
              }
            : {}),
        })
        .where('user.id', '=', asUuid(id))
        .where('user.deletedAt', 'is', null)
        .returning(columns.userAdmin)
        .returning(withMetadata)
        .executeTakeFirstOrThrow();
    };
    return authorityChange ? this.db.transaction().execute(write) : write(this.db);
  }
  /**
   * Whether the user's profile picture was copied from a photo that is Locked now (FL-53). Such a
   * picture is never served; `replaceLockedProfileImages` gives the user another one.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async hasLockedProfileImageSource(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('user')
      .select('user.id')
      .where('user.id', '=', asUuid(id))
      .where(isLockedAssetId(sql.ref('user.profileImageAssetId')))
      .executeTakeFirst();
    return !!row;
  }
  /** Users whose profile picture was copied from a photo that is Locked now (FL-53). */
  @GenerateSql()
  getLockedProfileImageSources() {
    return this.db
      .selectFrom('user')
      .select(['user.id', 'user.profileImagePath', 'user.profileImageAssetId'])
      .where('user.profileImageAssetId', 'is not', null)
      .where(isLockedAssetId(sql.ref('user.profileImageAssetId')))
      .where('user.deletedAt', 'is', null)
      .execute();
  }
  /**
   * The photo a profile picture is copied from in place of one that became Locked (owner decisions 2
   * and 4, FL-53). A profile picture is seen by everyone on the server, so only a photo of the user's
   * own that anyone may see: an image on the Timeline, not Locked, trashed or sensitive. Photos marked
   * as Best Photos first, the highest score first, then the newest. Undefined when there is none.
   *
   * The owner's first choice, a face crop of the person the user is, does not apply yet: no account is
   * linked to a person.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getProfileImageReplacement(userId: string): Promise<
    | {
        id: string;
        path: string;
      }
    | undefined
  > {
    const scores = await getBestPhotoScoreTable(this.db);
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_file', (join) =>
        join.onRef('asset_file.assetId', '=', 'asset.id').on('asset_file.type', '=', sql.lit(AssetFileType.Preview)),
      )
      .select(['asset.id', 'asset_file.path'])
      .where('asset.ownerId', '=', asUuid(userId))
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.status', '=', sql.lit(AssetStatus.Active))
      .where('asset.visibility', '=', sql.lit(AssetVisibility.Timeline))
      .where(isUnlockedAsset())
      .where('asset.deletedAt', 'is', null)
      .where(sql<boolean>`not ${nsfwAssetIdExists(sql.ref('asset.id'))}`)
      .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset_file.isEdited', 'desc')
      .limit(1)
      .executeTakeFirst();
  }
  /**
   * Replaces a profile picture copied from the Locked photo `lockedAssetId`, unless the user set
   * another picture in the meantime. Whether it replaced it.
   */
  @GenerateSql({
    params: [DummyValue.UUID, DummyValue.UUID, { profileImagePath: DummyValue.STRING, profileImageAssetId: null }],
  })
  async replaceLockedProfileImage(
    id: string,
    lockedAssetId: string,
    value: {
      profileImagePath: string;
      profileImageAssetId: string | null;
    },
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('user')
      .set({ ...value, profileChangedAt: new Date() })
      .where('user.id', '=', asUuid(id))
      .where('user.profileImageAssetId', '=', asUuid(lockedAssetId))
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }
  async updateAll(dto: Updateable<UserTable>) {
    const write = async (db: Kysely<DB>) => {
      await db.updateTable('user').set(dto).execute();
    };
    if (Object.hasOwn(dto, 'pinCode') || Object.hasOwn(dto, 'deletedAt')) {
      await this.db.transaction().execute(write);
    } else {
      await write(this.db);
    }
  }
  restore(id: string) {
    return this.db.transaction().execute(async (db) => {
      await db.selectFrom('user').select('id').where('id', '=', asUuid(id)).forUpdate().execute();
      return db
        .updateTable('user')
        .set({ status: UserStatus.Active, deletedAt: null })
        .where('user.id', '=', asUuid(id))
        .returning(columns.userAdmin)
        .returning(withMetadata)
        .executeTakeFirstOrThrow();
    });
  }
  insertPartnerLockedNotice(userId: string): Promise<boolean> {
    return this.insertMetadataIfAbsent(userId, UserMetadataKey.PartnerLockedNotice, {
      flaggedAt: new Date().toISOString(),
      dismissedAt: null,
    });
  }

  async insertMetadataIfAbsent<T extends keyof UserMetadata>(
    userId: string,
    key: T,
    value: UserMetadata[T],
  ): Promise<boolean> {
    const inserted = await this.db
      .insertInto('user_metadata')
      .values({ userId, key, value })
      .onConflict((oc) => oc.columns(['userId', 'key']).doNothing())
      .returning('key')
      .executeTakeFirst();
    return inserted !== undefined;
  }

  async upsertMetadata<T extends keyof UserMetadata>(
    id: string,
    {
      key,
      value,
    }: {
      key: T;
      value: UserMetadata[T];
    },
    transaction?: Transaction<DB>,
  ) {
    const write = async (db: Kysely<DB>) => {
      await db
        .insertInto('user_metadata')
        .values({ userId: id, key, value })
        .onConflict((oc) =>
          oc.columns(['userId', 'key']).doUpdateSet({
            key,
            value,
          }),
        )
        .execute();
    };
    if (transaction) {
      await write(transaction);
    } else if (key === UserMetadataKey.Preferences) {
      await this.db.transaction().execute(write);
    } else {
      await write(this.db);
    }
  }
  async deleteMetadata<T extends keyof UserMetadata>(id: string, key: T) {
    const write = async (db: Kysely<DB>) => {
      await db.deleteFrom('user_metadata').where('userId', '=', id).where('key', '=', key).execute();
    };
    if (key === UserMetadataKey.Preferences) {
      await this.db.transaction().execute(write);
    } else {
      await write(this.db);
    }
  }
  delete(user: { id: string }, hard?: boolean) {
    return this.db.transaction().execute(async (db) => {
      if (!hard) {
        await db.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().execute();
        return db.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', user.id).execute();
      }
      // Journal writers lock project before owner. Match that order rather than taking the
      // account row first and deadlocking a publication that is waiting for quota admission.
      const projects = await db
        .selectFrom('studio_project')
        .select('id')
        .where('ownerId', '=', user.id)
        .orderBy('id')
        .execute();
      for (const project of projects) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`buddy-studio:${project.id}`},0))`.execute(db);
        await db.selectFrom('studio_project').select('id').where('id', '=', project.id).forUpdate().execute();
      }
      await db.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().execute();
      const current = await db
        .selectFrom('studio_project')
        .select('id')
        .where('ownerId', '=', user.id)
        .orderBy('id')
        .execute();
      if (current.map((row) => row.id).join(',') !== projects.map((row) => row.id).join(','))
        throw new ConflictException('Studio projects changed; retry account deletion');
      // The current project locks and owner lock fence new intents. Orphan handles are
      // independent of account/project cascades and also require acknowledged cleanup.
      const { rows: pending } = await sql`SELECT id FROM public.studio_import_publication
        WHERE "ownerId"=${user.id}::uuid AND ("stagedPath" IS NOT NULL OR "targetPath" IS NOT NULL) LIMIT 1`.execute(
        db,
      );
      if (pending.length > 0)
        throw new ConflictException('Studio import cleanup is pending; retry account deletion after cleanup');
      const result = await db.deleteFrom('user').where('id', '=', user.id).execute();
      await sql`DELETE FROM public.studio_import_publication WHERE "ownerId"=${user.id}::uuid
        AND "stagedPath" IS NULL AND "targetPath" IS NULL`.execute(db);
      return result;
    });
  }

  async hasPendingImportCleanup(ownerId: string): Promise<boolean> {
    const { rows } = await sql`SELECT id FROM public.studio_import_publication
      WHERE "ownerId"=${ownerId}::uuid AND ("stagedPath" IS NOT NULL OR "targetPath" IS NOT NULL)
      UNION ALL SELECT id FROM public.studio_bundle_upload WHERE "ownerId"=${ownerId}::uuid AND digest=''
      LIMIT 1`.execute(this.db);
    return rows.length > 0;
  }

  @GenerateSql()
  getUserStats() {
    return (
      this.db
        .selectFrom('user')
        .leftJoin('asset', (join) => join.onRef('asset.ownerId', '=', 'user.id').on('asset.deletedAt', 'is', null))
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        // FL-1213: attachment bytes summed once per asset in a join, not three correlated lookups per asset
        .leftJoin(
          (eb) =>
            eb
              .selectFrom('asset_original as original')
              .innerJoin('physical_file as file', 'file.id', 'original.physicalFileId')
              // only uploads count toward usage; an external library's attachments never do
              .innerJoin('asset as uploaded', (join) =>
                join.onRef('uploaded.id', '=', 'original.assetId').on('uploaded.libraryId', 'is', null),
              )
              .select((eb) => ['original.assetId', eb.fn.sum<number>('file.sizeInBytes').as('bytes')])
              .groupBy('original.assetId')
              .as('original'),
          (join) => join.onRef('original.assetId', '=', 'asset.id'),
        )
        // A partner copy whose source is still live is the same photo again; it counts in its account,
        // and the server totals subtract it (`copy*`) so a shared photo is counted once.
        // ponytail: a copy whose visibility was overridden away from its source's still counts as a copy
        .leftJoin(
          sql<{ assetId: string }>`(SELECT origin."assetId" FROM public.asset_origin origin
            JOIN public.asset source ON source.id = origin."sourceAssetId" AND source."deletedAt" IS NULL)`.as('copy'),
          (join) => join.onRef('copy.assetId', '=', 'asset.id'),
        )
        .select(['user.id as userId', 'user.name as userName', 'user.quotaSizeInBytes'])
        .select((eb) => {
          const onlyCopies = (copies: boolean) => (copies ? [eb('copy.assetId', 'is not', null)] : []);
          const count = (type: AssetType, copies = false) =>
            eb.fn.countAll<number>().filterWhere(
              eb.and([
                // first, so the Locked lookup below only runs for copies
                ...onlyCopies(copies),
                eb('asset.type', '=', sql.lit(type)),
                eb('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden)),
                // an administrator's per-user counts never include Locked media (FL-34)
                isNotLockedAsset(eb),
              ]),
            );
          const usage = (type?: AssetType, copies = false) =>
            eb.fn.coalesce(
              eb.fn
                .sum<number>(joinedOriginalBytes)
                .filterWhere(
                  eb.and([
                    eb('asset.libraryId', 'is', null),
                    ...(type ? [eb('asset.type', '=', sql.lit(type))] : []),
                    ...onlyCopies(copies),
                  ]),
                ),
              eb.lit(0),
            );
          return [
            count(AssetType.Image).as('photos'),
            count(AssetType.Video).as('videos'),
            usage().as('usage'),
            usage(AssetType.Image).as('usagePhotos'),
            usage(AssetType.Video).as('usageVideos'),
            count(AssetType.Image, true).as('copyPhotos'),
            count(AssetType.Video, true).as('copyVideos'),
            usage(undefined, true).as('copyUsage'),
            usage(AssetType.Image, true).as('copyUsagePhotos'),
            usage(AssetType.Video, true).as('copyUsageVideos'),
            // When a signed-in device of the account was last used, for "Last active …" on Users
            eb
              .selectFrom('session')
              .select((eb) => eb.fn.max('session.updatedAt').as('lastActiveAt'))
              .whereRef('session.userId', '=', 'user.id')
              .as('lastActiveAt'),
          ];
        })
        .groupBy('user.id')
        .orderBy('user.createdAt', 'asc')
        .execute()
    );
  }
  @GenerateSql()
  async getCount(): Promise<number> {
    const result = await this.db
      .selectFrom('user')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('user.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(result.count);
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER] })
  async updateUsage(id: string, delta: number): Promise<void> {
    await this.db
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${delta}`, updatedAt: new Date() })
      .where('id', '=', asUuid(id))
      .where('user.deletedAt', 'is', null)
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async syncUsage(id?: string) {
    const query = this.db
      .updateTable('user')
      .set({
        quotaUsageInBytes: (eb) =>
          eb
            .selectFrom('asset')
            .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
            .select((eb) => eb.fn.coalesce(eb.fn.sum<number>(originalBytes), eb.lit(0)).as('usage'))
            .where('asset.libraryId', 'is', null)
            .where('asset.ownerId', '=', eb.ref('user.id')),
        updatedAt: new Date(),
      })
      .where('user.deletedAt', 'is', null)
      .$if(id !== undefined, (eb) => eb.where('user.id', '=', asUuid(id!)));
    await query.execute();
  }
}
