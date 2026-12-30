import { Injectable, UnauthorizedException } from '@nestjs/common';
import { sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { ExpressionBuilder, Insertable, Kysely, Transaction, Updateable } from 'kysely';
import { type AuthSession, columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { SessionSignInTable } from 'src/schema/tables/session-sign-in.table.js';
import { SessionTable } from 'src/schema/tables/session.table.js';
import { OIDC_METHOD } from 'src/utils/confirmed-recently.js';
import { asUuid } from 'src/utils/database.js';

const SIGN_IN_COLUMNS = ['methods', 'level', 'authTime', 'source', 'legacy'] as const;

const hasActiveAccountAccess = (eb: ExpressionBuilder<DB, 'user'>) =>
  eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]);

const isSessionUnexpiredAt = (eb: ExpressionBuilder<DB, 'session'>, cutoff: Date) =>
  eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', cutoff)]);

const isSessionUnexpiredNow = (eb: ExpressionBuilder<DB, 'session'>) =>
  eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', sql<Date>`clock_timestamp()`)]);

@Injectable()
export class SessionRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Records a device fingerprint, establishing a baseline first and committing new-device alerts atomically. */
  async observeKnownDevice(
    userId: string,
    fingerprintHash: Buffer,
    prepare: () => Promise<((tx: Transaction<DB>) => Promise<void>) | undefined>,
  ): Promise<boolean> {
    const isUnseenAfterBaseline = await this.recordDeviceObservation(userId, fingerprintHash);
    if (!isUnseenAfterBaseline) {
      return false;
    }

    const publish = await prepare();
    return this.recordDeviceObservation(userId, fingerprintHash, publish ?? (() => Promise.resolve()));
  }

  cleanup() {
    const inactiveCutoff = DateTime.now().minus({ days: 90 }).toJSDate();
    const now = DateTime.now().toJSDate();

    return this.db
      .deleteFrom('session')
      .where((eb) =>
        eb.or([
          eb('updatedAt', '<=', inactiveCutoff),
          eb.and([eb('expiresAt', 'is not', null), eb('expiresAt', '<=', now)]),
        ]),
      )
      .returning(['id', 'deviceOS', 'deviceType'])
      .execute();
  }

  /**
   * Elevates a session's sign-in record to verified after second-factor confirmation. An OIDC sign-in keeps the
   * provider's time: a code typed here does not make a silent single sign-on a recent one.
   */
  async raiseSignIn(sessionId: string, method: 'totp' | 'recovery_code') {
    await this.db
      .updateTable('session_sign_in')
      .set({
        methods: sql`array_append(array_remove("methods", ${method}), ${method}::character varying)`,
        level: 'verified',
        authTime: sql`CASE WHEN ${OIDC_METHOD} = ANY("methods") THEN "authTime" ELSE now() END`,
      })
      .where('sessionId', '=', sessionId)
      .execute();
  }

  /** Returns the authentication provenance for a session, or undefined for sessions predating the table. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getSignIn(sessionId: string) {
    return this.db
      .selectFrom('session_sign_in')
      .select(SIGN_IN_COLUMNS)
      .where('sessionId', '=', sessionId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.db
      .selectFrom('session')
      .select(['id', 'expiresAt', 'pinExpiresAt', 'oauthBearerToken', 'oauthSid'])
      .where('id', '=', id)
      .executeTakeFirst();
  }

  async isActiveForOwner(id: string, userId: string) {
    const now = DateTime.now().toJSDate();
    const row = await this.db
      .selectFrom('session')
      .innerJoin('user', 'user.id', 'session.userId')
      .select('session.id')
      .where('session.id', '=', id)
      .where('session.userId', '=', userId)
      .where('user.deletedAt', 'is', null)
      .where('user.importClaimPending', '=', false)
      .where((eb) => hasActiveAccountAccess(eb))
      .where((eb) => isSessionUnexpiredAt(eb, now))
      .executeTakeFirst();
    return Boolean(row);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async isPendingSyncReset(id: string) {
    const row = await this.db
      .selectFrom('session')
      .select(['isPendingSyncReset'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row?.isPendingSyncReset ?? false;
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async getByToken(token: Buffer) {
    const now = DateTime.now().toJSDate();
    const session = await this.db
      .selectFrom('session')
      .select((eb) => [
        ...columns.authSession,
        jsonObjectFrom(
          eb
            .selectFrom('user')
            .select([...columns.authUser, 'user.shouldChangePassword'])
            .whereRef('user.id', '=', 'session.userId')
            .where('user.deletedAt', 'is', null)
            .where('user.importClaimPending', '=', false)
            .where((userEb) => hasActiveAccountAccess(userEb)),
        ).as('user'),
        jsonObjectFrom(
          eb
            .selectFrom('session_sign_in')
            .select([
              'session_sign_in.methods',
              'session_sign_in.level',
              'session_sign_in.source',
              'session_sign_in.legacy',
              'session_sign_in.authTime',
            ])
            .whereRef('session_sign_in.sessionId', '=', 'session.id'),
        ).as('signIn'),
      ])
      .where('session.token', '=', token)
      .where((eb) => isSessionUnexpiredAt(eb, now))
      .executeTakeFirst();

    return session as (Omit<NonNullable<typeof session>, 'signIn'> & { signIn?: AuthSession['signIn'] }) | undefined;
  }

  /** Resolves an active offline album owner directly from session and user ownership without reading token material. */
  getOfflineAlbumOwner(sessionId: string, ownerId: string) {
    return this.db
      .selectFrom('session')
      .innerJoin('user', 'user.id', 'session.userId')
      .select(columns.authUser)
      .where('session.id', '=', sessionId)
      .where('session.userId', '=', ownerId)
      .where('user.deletedAt', 'is', null)
      .where('user.importClaimPending', '=', false)
      .where((eb) => hasActiveAccountAccess(eb))
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
      )
      .executeTakeFirst();
  }

  /**
   * FL-2038: Resolves an active session owner and sign-in metadata for a non-elevatable desktop
   * offline grant without reading token material or PIN elevation expiry.
   */
  async getOfflineGrantSession(sessionId: string, ownerId: string) {
    const row = await this.db
      .selectFrom('session')
      .select((eb) => [
        jsonObjectFrom(
          eb
            .selectFrom('user')
            .select([...columns.authUser, 'user.shouldChangePassword'])
            .whereRef('user.id', '=', 'session.userId')
            .where('user.deletedAt', 'is', null)
            .where('user.importClaimPending', '=', false)
            .where((userEb) => hasActiveAccountAccess(userEb)),
        ).as('user'),
        jsonObjectFrom(
          eb
            .selectFrom('session_sign_in')
            .select([
              'session_sign_in.methods',
              'session_sign_in.level',
              'session_sign_in.source',
              'session_sign_in.legacy',
              'session_sign_in.authTime',
            ])
            .whereRef('session_sign_in.sessionId', '=', 'session.id'),
        ).as('signIn'),
      ])
      .where('session.id', '=', sessionId)
      .where('session.userId', '=', ownerId)
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
      )
      .executeTakeFirst();

    if (!row?.user) {
      return;
    }

    return {
      user: row.user,
      signIn: (row.signIn ?? undefined) as AuthSession['signIn'],
    };
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getByUserId(userId: string) {
    const now = DateTime.now().toJSDate();
    return this.db
      .selectFrom('session')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'session.userId').on('user.deletedAt', 'is', null))
      .selectAll('session')
      .where('session.userId', '=', userId)
      .where((eb) => isSessionUnexpiredAt(eb, now))
      .orderBy('session.updatedAt', 'desc')
      .orderBy('session.createdAt', 'desc')
      .execute();
  }

  /** Creates a session, optionally verifying the current password hash and writing `session_sign_in` atomically. */
  async create(
    dto: Insertable<SessionTable>,
    expectedPassword?: string,
    signIn?: Omit<Insertable<SessionSignInTable>, 'sessionId'>,
  ) {
    if (expectedPassword === undefined && !signIn) {
      return this.db.insertInto('session').values(dto).returningAll().executeTakeFirstOrThrow();
    }

    return this.db.transaction().execute(async (tx) => {
      if (expectedPassword !== undefined) {
        const verifiedOwner = await tx
          .selectFrom('user')
          .select('user.id')
          .where('user.id', '=', dto.userId)
          .where('user.password', '=', expectedPassword)
          .where('user.deletedAt', 'is', null)
          .where('user.importClaimPending', '=', false)
          .where((eb) => hasActiveAccountAccess(eb))
          .forShare()
          .executeTakeFirst();
        if (!verifiedOwner) {
          throw new UnauthorizedException('Incorrect email or password');
        }
      }

      const created = await tx.insertInto('session').values(dto).returningAll().executeTakeFirstOrThrow();
      if (signIn) {
        await tx
          .insertInto('session_sign_in')
          .values({ ...signIn, sessionId: created.id })
          .execute();
      }
      return created;
    });
  }

  update(id: string, dto: Updateable<SessionTable>) {
    return this.db
      .updateTable('session')
      .set(dto)
      .where('session.id', '=', asUuid(id))
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Extends PIN elevation only while the session remains both elevated and unexpired at write time. */
  async refreshPinExpiry(id: string, pinExpiresAt: Date): Promise<boolean> {
    const updated = await this.db
      .updateTable('session')
      .set({ pinExpiresAt })
      .where('id', '=', asUuid(id))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => isSessionUnexpiredNow(eb))
      .returning('id')
      .executeTakeFirst();
    return Boolean(updated);
  }

  /** Returns the furthest active PIN elevation expiry across an account's unexpired sessions, or null. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getPinUnlockedUntil(userId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom('session')
      .select((eb) => eb.fn.max('pinExpiresAt').as('until'))
      .where('userId', '=', asUuid(userId))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => isSessionUnexpiredNow(eb))
      .executeTakeFirst();
    return row?.until ? new Date(row.until) : null;
  }

  /** Lists active, PIN-elevated session ids for an account. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getElevatedIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('session')
      .select('id')
      .where('userId', '=', asUuid(userId))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => isSessionUnexpiredNow(eb))
      .execute();
    return rows.map(({ id }) => id);
  }

  /** Elevates a session under a shared user lock while verifying PIN and password remain unchanged. */
  async elevate(
    id: string,
    userId: string,
    verified: { pinCode: string | null; password: string | null },
    pinExpiresAt: Date,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const owner = await tx
        .selectFrom('user')
        .select('user.id')
        .where('user.id', '=', asUuid(userId))
        .where('user.deletedAt', 'is', null)
        .where(sql<boolean>`"user"."pinCode" is not distinct from ${verified.pinCode}`)
        .where(sql<boolean>`"user"."password" is not distinct from ${verified.password}`)
        .forShare()
        .executeTakeFirst();
      if (!owner) {
        return false;
      }

      const updated = await tx
        .updateTable('session')
        .set({ pinExpiresAt })
        .where('session.id', '=', asUuid(id))
        .where('session.userId', '=', asUuid(userId))
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('user')
              .select('user.id')
              .whereRef('user.id', '=', 'session.userId')
              .where('user.deletedAt', 'is', null)
              .where(sql<boolean>`"user"."pinCode" is not distinct from ${verified.pinCode}`)
              .where(sql<boolean>`"user"."password" is not distinct from ${verified.password}`)
              .forShare(),
          ),
        )
        .returning('session.id')
        .executeTakeFirst();
      return Boolean(updated);
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('session').where('id', '=', asUuid(id)).execute();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, excludeId: DummyValue.UUID }] })
  async invalidateAll({ userId, excludeId }: { userId: string; excludeId?: string }): Promise<string[]> {
    const removed = await this.db
      .deleteFrom('session')
      .where('userId', '=', userId)
      .$if(Boolean(excludeId), (qb) => qb.where('id', '!=', excludeId!))
      .returning('id')
      .execute();
    return removed.map(({ id }) => id);
  }

  @GenerateSql({ params: [DummyValue.STRING, DummyValue.STRING] })
  async invalidateOAuth({ oauthSid, oauthId }: { oauthSid?: string; oauthId?: string }): Promise<string[]> {
    if (!oauthSid && !oauthId) {
      throw new Error('Invalid arguments: at least one of oauthSid or oauthId must be present');
    }

    let query = this.db.deleteFrom('session').returning('session.id');

    if (oauthSid && oauthId) {
      query = query
        .using('user')
        .whereRef('user.id', '=', 'session.userId')
        .where('session.oauthSid', '=', oauthSid)
        .where('user.oauthId', '=', oauthId);
    } else if (oauthId) {
      query = query.using('user').whereRef('user.id', '=', 'session.userId').where('user.oauthId', '=', oauthId);
    } else if (oauthSid) {
      query = query.where('session.oauthSid', '=', oauthSid);
    }

    const removed = await query.execute();
    return removed.map(({ id }) => id);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async lockAll(userId: string) {
    await this.db
      .updateTable('session')
      .set({ pinExpiresAt: null })
      .where('userId', '=', userId)
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async requestSyncResetForUser(userId: string) {
    await this.db
      .updateTable('session')
      .set({ isPendingSyncReset: true })
      .where('userId', '=', userId)
      .where('isPendingSyncReset', '=', false)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async resetSyncProgress(sessionId: string) {
    await this.db
      .transaction()
      .execute((tx) =>
        Promise.all([
          tx.updateTable('session').set({ isPendingSyncReset: false }).where('id', '=', sessionId).execute(),
          tx.deleteFrom('session_sync_checkpoint').where('sessionId', '=', sessionId).execute(),
        ]),
      );
  }

  private recordDeviceObservation(
    userId: string,
    fingerprintHash: Buffer,
    publish?: (tx: Transaction<DB>) => Promise<void>,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const owner = await tx
        .selectFrom('user')
        .select('id')
        .where('id', '=', userId)
        .where('deletedAt', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!owner) {
        return false;
      }

      const existing = await tx
        .updateTable('user_known_device')
        .set({ lastSeenAt: sql`now()` })
        .where('userId', '=', userId)
        .where('fingerprintHash', '=', fingerprintHash)
        .returning('userId')
        .executeTakeFirst();
      if (existing) {
        return false;
      }

      const hasBaselineDevice = Boolean(
        await tx
          .selectFrom('user_known_device')
          .select('userId')
          .where('userId', '=', userId)
          .limit(1)
          .executeTakeFirst(),
      );
      if (hasBaselineDevice && !publish) {
        return true;
      }

      await tx.insertInto('user_known_device').values({ userId, fingerprintHash }).execute();
      if (hasBaselineDevice) {
        await publish?.(tx);
      }
      return hasBaselineDevice;
    });
  }
}
