import type { Selectable } from 'kysely';
import type { SessionTable } from 'src/schema/tables/session.table.js';
import type { SessionLike } from 'test/factories/types.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createSessionRow(overrides: SessionLike): Selectable<SessionTable> {
  return {
    id: newUuid(),
    userId: newUuid(),
    parentId: null,
    token: Buffer.from('abc123'),
    oauthSid: newUuid(),
    oauthBearerToken: 'oauth-bearer-token',
    deviceOS: 'android',
    deviceType: 'mobile',
    appVersion: null,
    isPendingSyncReset: false,
    expiresAt: null,
    pinExpiresAt: null,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class SessionFactory {
  readonly #row: Selectable<SessionTable>;

  private constructor(row: Selectable<SessionTable>) {
    this.#row = row;
  }

  static from(overrides: SessionLike = {}): SessionFactory {
    return new SessionFactory(createSessionRow(overrides));
  }

  static create(overrides: SessionLike = {}) {
    return SessionFactory.from(overrides).build();
  }

  build(): Selectable<SessionTable> {
    return { ...this.#row };
  }
}
