import { Injectable } from '@nestjs/common';
import { Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DB } from 'src/schema/index.js';
import { AccountRequestTable, AccountRequestTables } from 'src/schema/tables/account-request.table.js';

/**
 * FL-876: the account request table, typed on its own. ponytail: kept out of `DB`, because one more table there
 * takes the server over TypeScript's union limit (TS2590); move it into `DB` once that ceiling is dealt with.
 */
type AccountRequestDB = Pick<DB, 'user'> & AccountRequestTables;

export type AccountRequest = Selectable<AccountRequestTable>;

export enum AccountRequestOutcome {
  Approved = 'approved',
  Declined = 'declined',
}

/** The most waiting requests the administrators' list shows at once. */
export const ACCOUNT_REQUEST_LIST_LIMIT = 200;

@Injectable()
export class AccountRequestRepository {
  private db: Kysely<AccountRequestDB>;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db as unknown as Kysely<AccountRequestDB>;
  }

  /**
   * Saves a request in one statement, whatever the address: nothing is saved when an account already has this
   * email or a request for it is already waiting. The caller cannot tell which happened from how long it took,
   * and neither can the person asking. Returns the new request, or undefined when nothing was saved.
   */
  async create({
    name,
    email,
    message,
  }: {
    name: string;
    email: string;
    message: string | null;
  }): Promise<AccountRequest | undefined> {
    // removed accounts count too: their address stays taken until they are gone for good
    const { rows } = await sql<AccountRequest>`
      INSERT INTO account_request (name, email, message)
      SELECT ${name}, ${email}, ${message}
      WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE lower("user".email) = ${email.toLowerCase()})
      ON CONFLICT (email) WHERE ("decidedAt" IS NULL) DO NOTHING
      RETURNING *`.execute(this.db);
    return rows[0];
  }

  /** Requests nobody has approved or declined yet, newest first. */
  getWaiting(): Promise<AccountRequest[]> {
    return this.db
      .selectFrom('account_request')
      .selectAll()
      .where('decidedAt', 'is', null)
      .orderBy('createdAt', 'desc')
      .limit(ACCOUNT_REQUEST_LIST_LIMIT)
      .execute();
  }

  /**
   * Approves a waiting request: the request stays locked while `work` makes the account, and is then marked
   * approved. A second approval of the same request waits for the lock and then finds it decided, so it gets
   * undefined and nothing is made twice. When `work` throws, the request keeps waiting. `work` saves on its own
   * connection, so it must not throw once the account is saved.
   */
  approve<T>(id: string, decidedById: string, work: (request: AccountRequest) => Promise<T>): Promise<T | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const request = await trx
        .selectFrom('account_request')
        .selectAll()
        .where('id', '=', id)
        .where('decidedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!request) {
        return;
      }
      const result = await work(request);
      await trx
        .updateTable('account_request')
        .set({ decidedAt: sql`now()`, decidedById, outcome: AccountRequestOutcome.Approved })
        .where('id', '=', id)
        .execute();
      return result;
    });
  }

  /** Declines a waiting request; undefined when it was already decided or is not there. */
  decline(id: string, decidedById: string): Promise<AccountRequest | undefined> {
    return this.db
      .updateTable('account_request')
      .set({ decidedAt: sql`now()`, decidedById, outcome: AccountRequestOutcome.Declined })
      .where('id', '=', id)
      .where('decidedAt', 'is', null)
      .returningAll()
      .executeTakeFirst();
  }
}
