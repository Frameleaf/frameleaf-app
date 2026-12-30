import { ConflictException, Injectable } from '@nestjs/common';
import { type ExpressionBuilder, type Insertable, type Kysely, type Transaction, type Updateable, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StoredPinnedCollection } from 'src/dtos/pinned-collection.dto.js';
import type { UserMetadata, UserMetadataItem } from 'src/types.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility, UserMetadataKey, UserStatus } from 'src/enum.js';
import { canRedeemImportedAccountClaim } from 'src/library-import/account-claim-policy.js';
import { retryLockContention } from 'src/queue/catalogue.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { deletePetChanges, sweepOrphanedPetChanges } from 'src/repositories/internal/pet-changes.js';
import { UTILITY_ACTIVITY_RETENTION_DAYS } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { UserGuardianTables } from 'src/schema/tables/user-guardian.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { AccountKind } from 'src/utils/account-kind.js';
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
  /** Portion of counts above originating from partner copies whose source asset is still live. */
  copyPhotos: number;
  copyVideos: number;
  copyUsage: number;
  copyUsagePhotos: number;
  copyUsageVideos: number;
  quotaSizeInBytes: number | null;
  /** Most recent session activity timestamp for the account, or null when none exists. */
  lastActiveAt: Date | null;
}

/** Owning account resolved for a queue job subject (asset, person group, library, or user). */
export interface JobSubjectOwner {
  subjectId: string;
  ownerId: string;
  ownerName: string;
}

/** Single recorded entry in an account's preference change history. */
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

export interface UserFindOptions {
  withDeleted?: boolean;
}

/** Maximum preference history entries retained per account. */
export const USER_PREFERENCE_HISTORY_LIMIT = 50;

const AUTHORITY_MUTATION_FIELDS = [
  'pinCode',
  'deletedAt',
  'isAdmin',
  'status',
  'password',
  'clusterGroupId',
  'importClaimPending',
  'uploadsPaused',
] as const;

const selectUserMetadata = (eb: ExpressionBuilder<DB, 'user'>) =>
  jsonArrayFrom(
    eb
      .selectFrom('user_metadata')
      .select(['user_metadata.key', 'user_metadata.value'])
      .whereRef('user.id', '=', 'user_metadata.userId'),
  ).as('metadata');

const totalAssetOriginalBytes = sql<number>`COALESCE(asset_exif."fileSizeInByte", 0) + COALESCE((
  SELECT sum(file."sizeInBytes") FROM public.asset_original original
  JOIN public.physical_file file ON file.id = original."physicalFileId"
  WHERE original."assetId" = asset.id
), 0) + COALESCE((
  SELECT sum(companion.size) FROM public.asset_companion_file companion
  WHERE companion."assetId" = asset.id AND companion.kind = 'ios-unadjusted'
), 0)`;

const joinedAssetOriginalBytes = sql<number>`COALESCE(asset_exif."fileSizeInByte", 0) + COALESCE(original.bytes, 0)`;

const hasAuthorityFieldChange = (dto: Updateable<UserTable>): boolean =>
  AUTHORITY_MUTATION_FIELDS.some((field) => Object.hasOwn(dto, field));

@Injectable()
export class UserRepository {
  private readonly waitingUsage = new Map<string, { delta: number; saved: Promise<void> }>();
  private readonly savingUsage = new Map<string, Promise<void>>();
  /** A shared write must not be cancelled with the one job that happened to start it. */
  private readonly outsideJobs = AsyncLocalStorage.snapshot();

  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BOOLEAN] })
  get(userId: string, options: UserFindOptions) {
    const resolvedOptions = options || {};
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(selectUserMetadata)
      .where('user.id', '=', userId)
      .$if(!resolvedOptions.withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  /** Reads all user metadata entries, optionally using a caller-supplied transaction. */
  getMetadata(userId: string, db: Kysely<DB> = this.db) {
    return db
      .selectFrom('user_metadata')
      .select(['key', 'value'])
      .where('user_metadata.userId', '=', userId)
      .execute() as Promise<UserMetadataItem[]>;
  }

  /** Identifies users who opted out of cloud AI processing. */
  getCloudProcessingOptOuts(userIds?: readonly string[], db: Kysely<DB> = this.db): Promise<Set<string>> {
    return cloudProcessingOptOuts(db, userIds);
  }

  /** Reads an account's revisioned pinned-collections metadata record. */
  getPinnedCollections(userId: string) {
    return this.db
      .selectFrom('user_metadata')
      .select(['value', 'updateId'])
      .where('userId', '=', userId)
      .where('key', '=', UserMetadataKey.PinnedCollections)
      .executeTakeFirst() as Promise<{ value: { pins: StoredPinnedCollection[] }; updateId: string } | undefined>;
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
      .onConflict((conflict) => conflict.columns(['userId', 'key']).doNothing())
      .returning('updateId')
      .executeTakeFirst();
  }

  @GenerateSql()
  getAdmin() {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(selectUserMetadata)
      .where('user.isAdmin', '=', true)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  /** Lists all non-deleted administrator accounts ordered oldest first. */
  @GenerateSql()
  getAdmins() {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(selectUserMetadata)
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
    return Boolean(admin);
  }

  /** Reports whether an account has a PIN configured without reading its hash, or undefined if missing. */
  async hasPinCode(id: string): Promise<boolean | undefined> {
    const row = await this.db
      .selectFrom('user')
      .select((eb) => eb('user.pinCode', 'is not', null).as('hasPinCode'))
      .where('user.id', '=', id)
      .executeTakeFirst();
    return row === undefined ? undefined : Boolean(row.hasPinCode);
  }

  /** Resolves unique owning accounts for queue job subject ids across assets, people, libraries, and users. */
  async getJobSubjectOwners(ids: string[]): Promise<JobSubjectOwner[]> {
    if (ids.length === 0) {
      return [];
    }

    const { rows } = await sql<JobSubjectOwner & { owners: number }>`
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

    return rows
      .filter(({ owners }) => Number(owners) === 1)
      .map(({ subjectId, ownerId, ownerName }) => ({ subjectId, ownerId, ownerName }));
  }

  /** Records a preference change entry and prunes older entries beyond `USER_PREFERENCE_HISTORY_LIMIT`. */
  async addPreferenceHistory(entry: {
    userId: string;
    deviceLabel: string | null;
    changes: UserPreferenceHistoryRow['changes'];
    omittedChanges: number;
  }): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      await sql`
        INSERT INTO public.user_preference_history ("userId", "deviceLabel", changes, "omittedChanges")
        VALUES (${entry.userId}::uuid, ${entry.deviceLabel}, ${JSON.stringify(entry.changes)}::text::jsonb, ${entry.omittedChanges})
      `.execute(tx);

      await sql`
        DELETE FROM public.user_preference_history
        WHERE "userId" = ${entry.userId}::uuid
          AND id NOT IN (
            SELECT id FROM public.user_preference_history
            WHERE "userId" = ${entry.userId}::uuid
            ORDER BY "createdAt" DESC, id DESC
            LIMIT ${USER_PREFERENCE_HISTORY_LIMIT}
          )
      `.execute(tx);
      return true;
    });
  }

  /** Deletes preference history, utility activity and pet changes (FL-2486) belonging to `userId`: none has a foreign key. */
  async deletePreferenceHistory(userId: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      await sql`DELETE FROM public.user_preference_history WHERE "userId" = ${userId}::uuid`.execute(tx);
      await sql`DELETE FROM public.utility_activity WHERE "userId" = ${userId}::uuid`.execute(tx);
      await deletePetChanges(tx, userId);
      return true;
    });
  }

  /** Cleans up orphaned auxiliary rows for removed accounts and expired utility activity entries. */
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
    return this.db.transaction().execute(async (tx) => {
      const history = await sql`
        DELETE FROM public.user_preference_history AS history
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = history."userId")
      `.execute(tx);

      const groups = await sql`
        DELETE FROM public.recipient_group AS recipient_group
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = recipient_group."ownerId")
      `.execute(tx);

      const layouts = await sql`
        DELETE FROM public.studio_workspace_layout AS layout
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = layout."userId")
      `.execute(tx);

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
      `.execute(tx);

      const activity = await sql`
        DELETE FROM public.utility_activity AS activity
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = activity."userId")
           OR activity."createdAt" < clock_timestamp() - make_interval(days => ${UTILITY_ACTIVITY_RETENTION_DAYS})
      `.execute(tx);

      const showLess = await sql`
        DELETE FROM public.memory_show_less AS rule
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = rule."userId")
      `.execute(tx);

      const curations = await sql`
        DELETE FROM public.memory_curation AS curation
        WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = curation."ownerId")
      `.execute(tx);

      let peopleAndPets = await sweepOrphanedPetChanges(tx);
      const ownedAuxiliaryTables = [
        sql`public.face_correction`,
        sql`public.person_merge_verdict`,
        sql`public.pet_recognition_run`,
      ];
      for (const table of ownedAuxiliaryTables) {
        const removed = await sql`
          DELETE FROM ${table} AS owned
          WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE "user".id = owned."ownerId")
        `.execute(tx);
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

  /** Lists an account's preference history newest first. */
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

  /** Sets the initial local password for an admin account only while no password exists and the setup session is live. */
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
      .returning(selectUserMetadata)
      .executeTakeFirst();
  }

  /** Fetches the account's two-factor authentication record, if present. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getTwoFactor(userId: string) {
    return this.db
      .selectFrom('user_two_factor')
      .select(['userId', 'secret', 'enabledAt', 'pendingSecret'])
      .where('userId', '=', userId)
      .executeTakeFirst();
  }

  /** Stores an unconfirmed authenticator secret while two-factor authentication is not yet enabled. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  setPendingTwoFactor(userId: string, secret: string) {
    return this.db
      .insertInto('user_two_factor')
      .values({ userId, secret })
      .onConflict((conflict) =>
        conflict
          .column('userId')
          .doUpdateSet({ secret, pendingSecret: null, lastUsedStep: null, createdAt: sql`now()` })
          .where('user_two_factor.enabledAt', 'is', null),
      )
      .returning('userId')
      .executeTakeFirst();
  }

  /** Atomically consumes a TOTP time step strictly greater than the previously accepted step. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER] })
  async useTwoFactorStep(userId: string, step: number): Promise<boolean> {
    const stepText = String(step);
    const updated = await this.db
      .updateTable('user_two_factor')
      .set({ lastUsedStep: stepText })
      .where('userId', '=', userId)
      .where((eb) => eb.or([eb('lastUsedStep', 'is', null), eb('lastUsedStep', '<', stepText)]))
      .returning('userId')
      .executeTakeFirst();
    return Boolean(updated);
  }

  /** Stages a replacement authenticator secret for an already-enabled two-factor account. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async setPendingTwoFactorMove(userId: string, pendingSecret: string): Promise<boolean> {
    const updated = await this.db
      .updateTable('user_two_factor')
      .set({ pendingSecret })
      .where('userId', '=', userId)
      .where('enabledAt', 'is not', null)
      .returning('userId')
      .executeTakeFirst();
    return Boolean(updated);
  }

  /** Promotes `expected` from `pendingSecret` to active `secret` when verified by `step`. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER, DummyValue.STRING] })
  async confirmTwoFactorMove(userId: string, step: number, expected: string): Promise<boolean> {
    const updated = await this.db
      .updateTable('user_two_factor')
      .set({ secret: expected, pendingSecret: null, lastUsedStep: String(step) })
      .where('userId', '=', userId)
      .where('enabledAt', 'is not', null)
      .where('pendingSecret', '=', expected)
      .returning('userId')
      .executeTakeFirst();
    return Boolean(updated);
  }

  /** Enables two-factor authentication and writes fresh recovery code hashes in one transaction. */
  async enableTwoFactor(userId: string, step: number, codeHashes: Buffer[]): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const enabled = await tx
        .updateTable('user_two_factor')
        .set({ enabledAt: sql`now()`, lastUsedStep: String(step) })
        .where('userId', '=', userId)
        .where('enabledAt', 'is', null)
        .returning('userId')
        .executeTakeFirst();
      if (!enabled) {
        return false;
      }
      await this.replaceRecoveryCodes(userId, codeHashes, tx);
      return true;
    });
  }

  /** Removes two-factor authentication configuration and recovery codes, returning whether it had been enabled. */
  async deleteTwoFactor(userId: string): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('user_recovery_code').where('userId', '=', userId).execute();
      const deleted = await tx
        .deleteFrom('user_two_factor')
        .where('userId', '=', userId)
        .returning('enabledAt')
        .executeTakeFirst();
      return Boolean(deleted?.enabledAt);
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

  /** Marks a matching unused recovery code hash as spent. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BUFFER] })
  async useRecoveryCode(userId: string, codeHash: Buffer): Promise<boolean> {
    const spent = await this.db
      .updateTable('user_recovery_code')
      .set({ usedAt: sql`now()` })
      .where('userId', '=', userId)
      .where('codeHash', '=', codeHash)
      .where('usedAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return Boolean(spent);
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

  /** Looks up an active user owning a non-expired password-setup link hash. */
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

    if (user?.importClaimPending && !(await canRedeemImportedAccountClaim(this.db, user.id))) {
      return;
    }
    return user;
  }

  /** Consumes a password-setup link once and updates the account's password hash. */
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

  /** Atomically activates an imported account claim and clears inherited sessions, API keys, links, and bindings. */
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

      if (!candidate || !(await canRedeemImportedAccountClaim(tx, candidate.id))) {
        return;
      }

      const claimed = await tx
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

      if (!claimed) {
        return;
      }

      await tx.deleteFrom('session').where('userId', '=', claimed.id).execute();
      await tx.deleteFrom('api_key').where('userId', '=', claimed.id).execute();
      await tx.deleteFrom('shared_link').where('userId', '=', claimed.id).execute();
      await sql`DELETE FROM public.frameleaf_account_link WHERE "userId"=${claimed.id}`.execute(tx);
      return claimed;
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

  @GenerateSql({ params: [DummyValue.EMAIL] })
  getByEmail(email: string, options?: { withPassword?: boolean; withDeleted?: boolean }) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(selectUserMetadata)
      .$if(Boolean(options?.withPassword), (qb) => qb.select('password'))
      .where('email', '=', email)
      .$if(!options?.withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  getByUsername(username: string, options?: { withPassword?: boolean; withDeleted?: boolean }) {
    return this.db
      .selectFrom('user')
      .select(columns.userAdmin)
      .select(selectUserMetadata)
      .$if(Boolean(options?.withPassword), (qb) => qb.select('password'))
      .where(sql<string>`lower("user"."username")`, '=', username.toLowerCase())
      .$if(!options?.withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.STRING] })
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
      .select(selectUserMetadata)
      .where('user.oauthId', '=', oauthId)
      .where('user.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  /** Lists guardian user ids for a child account, oldest first. */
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

  /** Groups guardian user ids by child account id. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getGuardianIdsByChild(childIds: string[]): Promise<Map<string, string[]>> {
    const grouped = new Map<string, string[]>();
    if (childIds.length === 0) {
      return grouped;
    }

    const rows = await this.guardianDb()
      .selectFrom('user_guardian')
      .select(['childId', 'guardianId'])
      .where('childId', 'in', childIds)
      .orderBy('createdAt')
      .orderBy('guardianId')
      .execute();

    for (const { childId, guardianId } of rows) {
      const list = grouped.get(childId);
      if (list) {
        list.push(guardianId);
      } else {
        grouped.set(childId, [guardianId]);
      }
    }
    return grouped;
  }

  /** Checks whether `guardianId` is assigned as a guardian for `childId`. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async isGuardian(guardianId: string, childId: string): Promise<boolean> {
    const row = await this.guardianDb()
      .selectFrom('user_guardian')
      .select('childId')
      .where('childId', '=', childId)
      .where('guardianId', '=', guardianId)
      .executeTakeFirst();
    return Boolean(row);
  }

  /** Lists non-deleted child accounts for which `guardianId` is a guardian, ordered by name. */
  getChildrenOfGuardian(guardianId: string) {
    return this.guardianDb()
      .selectFrom('user_guardian')
      .innerJoin('user', 'user.id', 'user_guardian.childId')
      .select(columns.user)
      .select('user.username')
      .where('user_guardian.guardianId', '=', guardianId)
      .where('user.accountKind', '=', AccountKind.Child)
      .where('user.deletedAt', 'is', null)
      .orderBy('user.name', 'asc')
      .orderBy('user.id', 'asc')
      .execute();
  }

  /** Replaces a child account's guardian list transactionally and returns added and removed ids. */
  async setGuardians(childId: string, guardianIds: string[]): Promise<{ added: string[]; removed: string[] }> {
    const desired = [...new Set(guardianIds)];
    return this.db.transaction().execute(async (tx) => {
      const guardianTx = tx.withTables<UserGuardianTables>();
      const existingRows = await guardianTx
        .selectFrom('user_guardian')
        .select('guardianId')
        .where('childId', '=', childId)
        .forUpdate()
        .execute();

      const current = existingRows.map(({ guardianId }) => guardianId);
      const added = desired.filter((id) => !current.includes(id));
      const removed = current.filter((id) => !desired.includes(id));

      if (removed.length > 0) {
        await guardianTx
          .deleteFrom('user_guardian')
          .where('childId', '=', childId)
          .where('guardianId', 'in', removed)
          .execute();
      }

      if (added.length > 0) {
        await guardianTx
          .insertInto('user_guardian')
          .values(added.map((guardianId) => ({ childId, guardianId })))
          .execute();
      }

      return { added, removed };
    });
  }

  /** Lists non-deleted accounts whose access window ended at or before `now`. */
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
      .select(selectUserMetadata)
      .$if(!withDeleted, (qb) => qb.where('user.deletedAt', 'is', null))
      .$if(Boolean(id), (qb) => qb.where('user.id', '=', id!))
      .orderBy('createdAt', 'desc')
      .execute();
  }

  /** Lists accounts visible to `userId` (self, partners, shared album members, and household cluster peers). */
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
      .returning(selectUserMetadata)
      .executeTakeFirstOrThrow();
  }

  async setPinCodeAndLockSessions(
    id: string,
    verified: { pinCode: string | null; password: string | null },
    pinCode: string | null,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const owner = await tx
        .selectFrom('user')
        .select('user.id')
        .where('user.id', '=', asUuid(id))
        .where('user.deletedAt', 'is', null)
        .where(sql<boolean>`"user"."pinCode" is not distinct from ${verified.pinCode}`)
        .where(sql<boolean>`"user"."password" is not distinct from ${verified.password}`)
        .forUpdate()
        .executeTakeFirst();

      if (!owner) {
        return false;
      }

      await tx.selectFrom('session').select('id').where('userId', '=', asUuid(id)).orderBy('id').forUpdate().execute();
      await tx.updateTable('user').set({ pinCode }).where('id', '=', asUuid(id)).execute();
      await tx
        .updateTable('session')
        .set({ pinExpiresAt: null })
        .where('userId', '=', asUuid(id))
        .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
        .execute();
      return true;
    });
  }

  update(id: string, dto: Updateable<UserTable>) {
    const needsAuthorityLock = hasAuthorityFieldChange(dto);
    const applyUpdate = async (executor: Kysely<DB>) => {
      if (needsAuthorityLock) {
        await executor.selectFrom('user').select('id').where('id', '=', asUuid(id)).forUpdate().execute();
      }

      return executor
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
        .returning(selectUserMetadata)
        .executeTakeFirstOrThrow();
    };

    return needsAuthorityLock ? this.db.transaction().execute(applyUpdate) : applyUpdate(this.db);
  }

  /** Reports whether the user's profile image originates from a currently locked asset. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async hasLockedProfileImageSource(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('user')
      .select('user.id')
      .where('user.id', '=', asUuid(id))
      .where(isLockedAssetId(sql.ref('user.profileImageAssetId')))
      .executeTakeFirst();
    return Boolean(row);
  }

  /** Lists non-deleted users whose profile image asset is currently locked. */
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

  /** Selects the highest-ranked public timeline photo to replace a locked profile image source. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getProfileImageReplacement(userId: string): Promise<{ id: string; path: string } | undefined> {
    const scoreTable = await getBestPhotoScoreTable(this.db);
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
      .orderBy(bestPhotoRank(scoreTable, sql.ref('asset.id')), 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset_file.isEdited', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /** Conditionally replaces a user's profile image only while it still points to `lockedAssetId`. */
  @GenerateSql({
    params: [DummyValue.UUID, DummyValue.UUID, { profileImagePath: DummyValue.STRING, profileImageAssetId: null }],
  })
  async replaceLockedProfileImage(
    id: string,
    lockedAssetId: string,
    value: { profileImagePath: string; profileImageAssetId: string | null },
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
    const apply = async (executor: Kysely<DB>) => {
      await executor.updateTable('user').set(dto).execute();
    };

    if (Object.hasOwn(dto, 'pinCode') || Object.hasOwn(dto, 'deletedAt')) {
      await this.db.transaction().execute(apply);
    } else {
      await apply(this.db);
    }
  }

  restore(id: string) {
    return this.db.transaction().execute(async (tx) => {
      await tx.selectFrom('user').select('id').where('id', '=', asUuid(id)).forUpdate().execute();
      return tx
        .updateTable('user')
        .set({ status: UserStatus.Active, deletedAt: null })
        .where('user.id', '=', asUuid(id))
        .returning(columns.userAdmin)
        .returning(selectUserMetadata)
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
      .onConflict((conflict) => conflict.columns(['userId', 'key']).doNothing())
      .returning('key')
      .executeTakeFirst();
    return inserted !== undefined;
  }

  async upsertMetadata<T extends keyof UserMetadata>(
    id: string,
    { key, value }: { key: T; value: UserMetadata[T] },
    transaction?: Transaction<DB>,
  ) {
    const write = async (executor: Kysely<DB>) => {
      await executor
        .insertInto('user_metadata')
        .values({ userId: id, key, value })
        .onConflict((conflict) => conflict.columns(['userId', 'key']).doUpdateSet({ key, value }))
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
    const remove = async (executor: Kysely<DB>) => {
      await executor.deleteFrom('user_metadata').where('userId', '=', id).where('key', '=', key).execute();
    };

    if (key === UserMetadataKey.Preferences) {
      await this.db.transaction().execute(remove);
    } else {
      await remove(this.db);
    }
  }

  delete(user: { id: string }, hard?: boolean) {
    return this.db.transaction().execute(async (tx) => {
      if (!hard) {
        await tx.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().execute();
        return tx.updateTable('user').set({ deletedAt: new Date() }).where('id', '=', user.id).execute();
      }

      const initialProjects = await tx
        .selectFrom('studio_project')
        .select('id')
        .where('ownerId', '=', user.id)
        .orderBy('id')
        .execute();

      for (const project of initialProjects) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`buddy-studio:${project.id}`},0))`.execute(tx);
        await tx.selectFrom('studio_project').select('id').where('id', '=', project.id).forUpdate().execute();
      }

      await tx.selectFrom('user').select('id').where('id', '=', user.id).forUpdate().execute();

      const verifiedProjects = await tx
        .selectFrom('studio_project')
        .select('id')
        .where('ownerId', '=', user.id)
        .orderBy('id')
        .execute();

      if (verifiedProjects.map(({ id }) => id).join(',') !== initialProjects.map(({ id }) => id).join(',')) {
        throw new ConflictException('Studio projects changed; retry account deletion');
      }

      const { rows: pendingImports } = await sql`SELECT id FROM public.studio_import_publication
        WHERE "ownerId"=${user.id}::uuid AND ("stagedPath" IS NOT NULL OR "targetPath" IS NOT NULL) LIMIT 1`.execute(
        tx,
      );
      if (pendingImports.length > 0) {
        throw new ConflictException('Studio import cleanup is pending; retry account deletion after cleanup');
      }

      const result = await tx.deleteFrom('user').where('id', '=', user.id).execute();
      await sql`DELETE FROM public.studio_import_publication WHERE "ownerId"=${user.id}::uuid
        AND "stagedPath" IS NULL AND "targetPath" IS NULL`.execute(tx);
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
    return this.db
      .selectFrom('user')
      .leftJoin('asset', (join) => join.onRef('asset.ownerId', '=', 'user.id').on('asset.deletedAt', 'is', null))
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('asset_original as original')
            .innerJoin('physical_file as file', 'file.id', 'original.physicalFileId')
            .innerJoin('asset as uploaded', (join) =>
              join.onRef('uploaded.id', '=', 'original.assetId').on('uploaded.libraryId', 'is', null),
            )
            .select((innerEb) => ['original.assetId', innerEb.fn.sum<number>('file.sizeInBytes').as('bytes')])
            .groupBy('original.assetId')
            .as('original'),
        (join) => join.onRef('original.assetId', '=', 'asset.id'),
      )
      .leftJoin(
        sql<{ assetId: string }>`(SELECT origin."assetId" FROM public.asset_origin origin
            JOIN public.asset source ON source.id = origin."sourceAssetId" AND source."deletedAt" IS NULL)`.as('copy'),
        (join) => join.onRef('copy.assetId', '=', 'asset.id'),
      )
      .select(['user.id as userId', 'user.name as userName', 'user.quotaSizeInBytes'])
      .select((eb) => {
        const copyFilter = (onlyCopies: boolean) => (onlyCopies ? [eb('copy.assetId', 'is not', null)] : []);
        const countByType = (type: AssetType, onlyCopies = false) =>
          eb.fn
            .countAll<number>()
            .filterWhere(
              eb.and([
                ...copyFilter(onlyCopies),
                eb('asset.type', '=', sql.lit(type)),
                eb('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden)),
                isNotLockedAsset(eb),
              ]),
            );
        const sumUsage = (type?: AssetType, onlyCopies = false) =>
          eb.fn.coalesce(
            eb.fn
              .sum<number>(joinedAssetOriginalBytes)
              .filterWhere(
                eb.and([
                  eb('asset.libraryId', 'is', null),
                  ...(type ? [eb('asset.type', '=', sql.lit(type))] : []),
                  ...copyFilter(onlyCopies),
                ]),
              ),
            eb.lit(0),
          );

        return [
          countByType(AssetType.Image).as('photos'),
          countByType(AssetType.Video).as('videos'),
          sumUsage().as('usage'),
          sumUsage(AssetType.Image).as('usagePhotos'),
          sumUsage(AssetType.Video).as('usageVideos'),
          countByType(AssetType.Image, true).as('copyPhotos'),
          countByType(AssetType.Video, true).as('copyVideos'),
          sumUsage(undefined, true).as('copyUsage'),
          sumUsage(AssetType.Image, true).as('copyUsagePhotos'),
          sumUsage(AssetType.Video, true).as('copyUsageVideos'),
          eb
            .selectFrom('session')
            .select((sessionEb) => sessionEb.fn.max('session.updatedAt').as('lastActiveAt'))
            .whereRef('session.userId', '=', 'user.id')
            .as('lastActiveAt'),
        ];
      })
      .groupBy('user.id')
      .orderBy('user.createdAt', 'asc')
      .execute();
  }

  @GenerateSql()
  async getCount(): Promise<number> {
    const row = await this.db
      .selectFrom('user')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('user.deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  /**
   * Add to an owner's storage total. One write per owner runs at a time and the changes that arrive meanwhile are
   * added together in the next one: deleting many photos otherwise queues every job on the same row until the lock
   * wait times out. It resolves once the change is saved.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.NUMBER] })
  async updateUsage(id: string, delta: number): Promise<void> {
    if (publicationTransaction.getStore()) {
      return this.addUsage(id, delta);
    }
    const waiting = this.waitingUsage.get(id);
    if (waiting) {
      waiting.delta += delta;
      return waiting.saved;
    }
    const batch = { delta, saved: Promise.resolve() };
    const previous = this.savingUsage.get(id) ?? Promise.resolve();
    this.waitingUsage.set(id, batch);
    batch.saved = this.outsideJobs(async () => {
      await previous.catch(() => {});
      this.waitingUsage.delete(id);
      try {
        await retryLockContention(undefined, () => this.addUsage(id, batch.delta));
      } finally {
        if (this.savingUsage.get(id) === batch.saved) {
          this.savingUsage.delete(id);
        }
      }
    });
    this.savingUsage.set(id, batch.saved);
    return batch.saved;
  }

  private async addUsage(id: string, delta: number): Promise<void> {
    await this.db
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${delta}`, updatedAt: new Date() })
      .where('id', '=', asUuid(id))
      .where('user.deletedAt', 'is', null)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async syncUsage(id?: string) {
    await this.db
      .updateTable('user')
      .set({
        quotaUsageInBytes: (eb) =>
          eb
            .selectFrom('asset')
            .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
            .select((innerEb) =>
              innerEb.fn.coalesce(innerEb.fn.sum<number>(totalAssetOriginalBytes), innerEb.lit(0)).as('usage'),
            )
            .where('asset.libraryId', 'is', null)
            .where('asset.ownerId', '=', eb.ref('user.id')),
        updatedAt: new Date(),
      })
      .where('user.deletedAt', 'is', null)
      .$if(id !== undefined, (qb) => qb.where('user.id', '=', asUuid(id!)))
      .execute();
  }

  private guardianDb() {
    return this.db.withTables<UserGuardianTables>();
  }
}
