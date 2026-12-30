import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';

export const PHONE_SIGN_IN_CODE_KEY_PREFIX = 'phone-sign-in-code:';

export type StoredPhoneSignInCode = {
  userId: string;
  sessionId: string;
  expiresAt: string;
};

/**
 * FL-2383: single-use 10-minute phone sign-in codes stored by their SHA-256 hex digest under
 * `system_metadata` (`phone-sign-in-code:<sha256-hex>`). Keeping only the hash avoids persisting
 * bearer codes at rest; `take` deletes and returns the row atomically so a code can never be used
 * twice.
 */
@Injectable()
export class PhoneSignInCodeRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  /** Store a new hashed code, clearing expired codes and any prior unused code from the same session. */
  async create(codeHashHex: string, record: StoredPhoneSignInCode): Promise<void> {
    const key = `${PHONE_SIGN_IN_CODE_KEY_PREFIX}${codeHashHex}`;
    const nowIso = new Date().toISOString();
    await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${PHONE_SIGN_IN_CODE_KEY_PREFIX + record.sessionId}, 0))`.execute(
        trx,
      );

      await sql`
        DELETE FROM system_metadata
        WHERE starts_with(key, ${PHONE_SIGN_IN_CODE_KEY_PREFIX})
          AND (
            (value ->> 'expiresAt') <= ${nowIso}
            OR (value ->> 'sessionId') = ${record.sessionId}
          )
      `.execute(trx);

      await sql`
        INSERT INTO system_metadata (key, value)
        VALUES (${key}, ${JSON.stringify(record)}::text::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      `.execute(trx);
    });
  }

  /** Atomically consume a code by its SHA-256 hex digest; returns null when unknown. */
  async take(codeHashHex: string): Promise<StoredPhoneSignInCode | null> {
    const key = `${PHONE_SIGN_IN_CODE_KEY_PREFIX}${codeHashHex}`;
    const result = await sql<{ value: StoredPhoneSignInCode }>`
      DELETE FROM system_metadata
      WHERE key = ${key}
      RETURNING value
    `.execute(this.db);

    return result.rows[0]?.value ?? null;
  }
}
