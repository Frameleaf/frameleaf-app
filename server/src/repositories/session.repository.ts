import { Injectable, UnauthorizedException } from '@nestjs/common';
import { sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable, Kysely, Transaction, Updateable } from 'kysely';
import { type AuthSession, columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { DB } from 'src/schema/index.js';
import { SessionSignInTable } from 'src/schema/tables/session-sign-in.table.js';
import { SessionTable } from 'src/schema/tables/session.table.js';
import { asUuid } from 'src/utils/database.js';

@Injectable()
export class SessionRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** First observed device establishes the baseline. A later device and its alert commit together. */
  async observeKnownDevice(
    userId: string,
    fingerprintHash: Buffer,
    prepare: () => Promise<((tx: Transaction<DB>) => Promise<void>) | undefined>,
  ): Promise<boolean> {
    if (!(await this.observeDevice(userId, fingerprintHash))) return false;
    // Reading config and rendering mail must not hold the user row or require another pooled connection.
    const publish = await prepare();
    return this.observeDevice(userId, fingerprintHash, publish ?? (() => Promise.resolve()));
  }

  private async observeDevice(
    userId: string,
    fingerprintHash: Buffer,
    publish?: (tx: Transaction<DB>) => Promise<void>,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (db) => {
      const user = await db
        .selectFrom('user')
        .select('id')
        .where('id', '=', userId)
        .where('deletedAt', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!user) return false;
      const known = await db
        .updateTable('user_known_device')
        .set({ lastSeenAt: sql`now()` })
        .where('userId', '=', userId)
        .where('fingerprintHash', '=', fingerprintHash)
        .returning('userId')
        .executeTakeFirst();
      if (known) return false;
      const previous = await db
        .selectFrom('user_known_device')
        .select('userId')
        .where('userId', '=', userId)
        .limit(1)
        .executeTakeFirst();
      if (previous && !publish) return true;

      await db.insertInto('user_known_device').values({ userId, fingerprintHash }).execute();
      if (previous) await publish?.(db);
      return !!previous;
    });
  }

  cleanup() {
    return this.db
      .deleteFrom('session')
      .where((eb) =>
        eb.or([
          eb('updatedAt', '<=', DateTime.now().minus({ days: 90 }).toJSDate()),
          eb.and([eb('expiresAt', 'is not', null), eb('expiresAt', '<=', DateTime.now().toJSDate())]),
        ]),
      )
      .returning(['id', 'deviceOS', 'deviceType'])
      .execute();
  }

  /** The person answered a `verification_required` with their authenticator: the session is Verified now. */
  async raiseSignIn(sessionId: string, method: 'totp' | 'recovery_code') {
    await this.db
      .updateTable('session_sign_in')
      .set({
        methods: sql`array_append(array_remove("methods", ${method}), ${method}::character varying)`,
        level: 'verified',
        authTime: sql`now()`,
      })
      .where('sessionId', '=', sessionId)
      .execute();
  }

  /** How a session was made; undefined for a session older than the record. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getSignIn(sessionId: string) {
    return this.db
      .selectFrom('session_sign_in')
      .select(['methods', 'level', 'authTime', 'source', 'legacy'])
      .where('sessionId', '=', sessionId)
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string) {
    return this.db
      .selectFrom('session')
      .select(['id', 'expiresAt', 'pinExpiresAt', 'oauthBearerToken'])
      .where('id', '=', id)
      .executeTakeFirst();
  }

  async isActiveForOwner(id: string, userId: string) {
    return !!(await this.db
      .selectFrom('session')
      .innerJoin('user', 'user.id', 'session.userId')
      .select('session.id')
      .where('session.id', '=', id)
      .where('session.userId', '=', userId)
      .where('user.deletedAt', 'is', null)
      .where('user.importClaimPending', '=', false)
      // FL-814: an account whose access ended is signed out everywhere
      .where((eb) => eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]))
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', DateTime.now().toJSDate())]),
      )
      .executeTakeFirst());
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async isPendingSyncReset(id: string) {
    const result = await this.db
      .selectFrom('session')
      .select(['isPendingSyncReset'])
      .where('id', '=', id)
      .executeTakeFirst();
    return result?.isPendingSyncReset ?? false;
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  async getByToken(token: Buffer) {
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
            // FL-814: an account whose access ended is signed out everywhere
            .where((eb) =>
              eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]),
            ),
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
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', DateTime.now().toJSDate())]),
      )
      .executeTakeFirst();
    // `signIn` is absent for a caller that never reads how the session was made
    return session as (Omit<NonNullable<typeof session>, 'signIn'> & { signIn?: AuthSession['signIn'] }) | undefined;
  }

  /** Resolve a narrow native album grant without reading its browser session credential. */
  getOfflineAlbumOwner(sessionId: string, ownerId: string) {
    return (
      this.db
        .selectFrom('session')
        .innerJoin('user', 'user.id', 'session.userId')
        .select(columns.authUser)
        .where('session.id', '=', sessionId)
        .where('session.userId', '=', ownerId)
        .where('user.deletedAt', 'is', null)
        .where('user.importClaimPending', '=', false)
        // FL-814: an account whose access ended is signed out everywhere
        .where((eb) => eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]))
        .where((eb) =>
          eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
        )
        .executeTakeFirst()
    );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getByUserId(userId: string) {
    return this.db
      .selectFrom('session')
      .innerJoin('user', (join) => join.onRef('user.id', '=', 'session.userId').on('user.deletedAt', 'is', null))
      .selectAll('session')
      .where('session.userId', '=', userId)
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', DateTime.now().toJSDate())]),
      )
      .orderBy('session.updatedAt', 'desc')
      .orderBy('session.createdAt', 'desc')
      .execute();
  }

  /** The session and, in the same transaction, how it was made (`session_sign_in`). */
  async create(
    dto: Insertable<SessionTable>,
    expectedPassword?: string,
    signIn?: Omit<Insertable<SessionSignInTable>, 'sessionId'>,
  ) {
    if (expectedPassword === undefined && !signIn) {
      return this.db.insertInto('session').values(dto).returningAll().executeTakeFirstOrThrow();
    }
    return this.db.transaction().execute(async (trx) => {
      if (expectedPassword !== undefined) {
        const user = await trx
          .selectFrom('user')
          .select('user.id')
          .where('user.id', '=', dto.userId)
          .where('user.password', '=', expectedPassword)
          .where('user.deletedAt', 'is', null)
          .where('user.importClaimPending', '=', false)
          .where((eb) => eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)]))
          .forShare()
          .executeTakeFirst();
        if (!user) {
          throw new UnauthorizedException('Incorrect email or password');
        }
      }
      const session = await trx.insertInto('session').values(dto).returningAll().executeTakeFirstOrThrow();
      if (signIn) {
        await trx
          .insertInto('session_sign_in')
          .values({ ...signIn, sessionId: session.id })
          .execute();
      }
      return session;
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

  /**
   * Extends a still-elevated session's PIN expiry (FL-34). The update only applies while the session
   * is elevated and unexpired at write time: PostgreSQL rechecks this predicate after a concurrent
   * row update, so a lock (or `lockAll`) that cleared the expiry after the caller read the session
   * wins over the caller's stale snapshot. Returns whether the session is still elevated.
   */
  async refreshPinExpiry(id: string, pinExpiresAt: Date): Promise<boolean> {
    const result = await this.db
      .updateTable('session')
      .set({ pinExpiresAt })
      .where('id', '=', asUuid(id))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', sql<Date>`clock_timestamp()`)]))
      .returning('id')
      .executeTakeFirst();
    return !!result;
  }

  /**
   * FL-721: when the last PIN unlock of this account ends: the latest `pinExpiresAt` of its
   * unexpired sessions that are elevated now, or null when none is. A PIN-mode Locked key stays
   * loaded until then (spec §4.3).
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getPinUnlockedUntil(userId: string): Promise<Date | null> {
    const result = await this.db
      .selectFrom('session')
      .select((eb) => eb.fn.max('pinExpiresAt').as('until'))
      .where('userId', '=', asUuid(userId))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', sql<Date>`clock_timestamp()`)]))
      .executeTakeFirst();
    return result?.until ? new Date(result.until) : null;
  }

  /**
   * FL-1767: the ids of this account's unexpired sessions that are unlocked (elevated) right now. Only
   * their websocket rooms receive the details of a Locked item.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getElevatedIds(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('session')
      .select('id')
      .where('userId', '=', asUuid(userId))
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', sql<Date>`clock_timestamp()`)]))
      .execute();
    return rows.map(({ id }) => id);
  }

  /**
   * Elevates a session after its PIN was checked (FL-34), only while the account's PIN and password
   * are still the ones that check read. A PIN change or reset, or a password change, that commits
   * (with its `lockAll`) between the check and this write is never undone by it: PostgreSQL
   * re-evaluates the predicate against the committed user row. Returns whether it applied.
   */
  async elevate(
    id: string,
    userId: string,
    verified: { pinCode: string | null; password: string | null },
    pinExpiresAt: Date,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (db) => {
      // Acquire the verified credential lock before the session write, matching PIN mutation.
      const user = await db
        .selectFrom('user')
        .select('user.id')
        .where('user.id', '=', asUuid(userId))
        .where('user.deletedAt', 'is', null)
        .where(sql<boolean>`"user"."pinCode" is not distinct from ${verified.pinCode}`)
        .where(sql<boolean>`"user"."password" is not distinct from ${verified.password}`)
        .forShare()
        .executeTakeFirst();
      if (!user) {
        return false;
      }
      const result = await db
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
      return !!result;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string) {
    await this.db.deleteFrom('session').where('id', '=', asUuid(id)).execute();
  }

  @GenerateSql({ params: [{ userId: DummyValue.UUID, excludeId: DummyValue.UUID }] })
  async invalidateAll({ userId, excludeId }: { userId: string; excludeId?: string }): Promise<string[]> {
    // the deleted ids, so each revoked session's open tabs can be told (FL-34)
    const deleted = await this.db
      .deleteFrom('session')
      .where('userId', '=', userId)
      .$if(!!excludeId, (qb) => qb.where('id', '!=', excludeId!))
      .returning('id')
      .execute();
    return deleted.map(({ id }) => id);
  }

  @GenerateSql({ params: [DummyValue.STRING, DummyValue.STRING] })
  async invalidateOAuth({ oauthSid, oauthId }: { oauthSid?: string; oauthId?: string }): Promise<string[]> {
    let query = this.db.deleteFrom('session').returning('session.id');

    if (oauthSid && oauthId) {
      query = query
        .using('user')
        .whereRef('user.id', '=', 'session.userId')
        .where('session.oauthSid', '=', oauthSid)
        .where('user.oauthId', '=', oauthId);
    } else if (!oauthSid && oauthId) {
      query = query.using('user').whereRef('user.id', '=', 'session.userId').where('user.oauthId', '=', oauthId);
    } else if (oauthSid && !oauthId) {
      query = query.where('session.oauthSid', '=', oauthSid);
    } else {
      throw new Error('Invalid arguments: at least one of oauthSid or oauthId must be present');
    }

    const deletedRows = await query.execute();
    return deletedRows.map((row) => row.id);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async lockAll(userId: string) {
    // Only sessions elevated right now change (an expired pinExpiresAt is already locked): rewriting
    // the others would move their updatedAt, which Users reads as the account's last activity, to
    // every server start (SessionService.onBootstrap).
    await this.db
      .updateTable('session')
      .set({ pinExpiresAt: null })
      .where('userId', '=', userId)
      .where('pinExpiresAt', '>', sql<Date>`clock_timestamp()`)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async requestSyncResetForUser(userId: string) {
    // Sessions already waiting are left out: `session_updatedAt` ignores a change of this flag only,
    // and writing the same value again would count as activity on that device (FL-2103).
    await this.db
      .updateTable('session')
      .set({ isPendingSyncReset: true })
      .where('userId', '=', userId)
      .where('isPendingSyncReset', '=', false)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async resetSyncProgress(sessionId: string) {
    await this.db.transaction().execute((tx) => {
      return Promise.all([
        tx.updateTable('session').set({ isPendingSyncReset: false }).where('id', '=', sessionId).execute(),
        tx.deleteFrom('session_sync_checkpoint').where('sessionId', '=', sessionId).execute(),
      ]);
    });
  }
}
