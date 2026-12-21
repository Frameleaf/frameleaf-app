import type { Selectable } from 'kysely';
import type { ApiKeyTable } from 'src/schema/tables/api-key.table.js';
import type { ApiKeyLike, FactoryBuilder, UserLike } from 'test/factories/types.js';
import { Permission } from 'src/enum.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createApiKeyRow(overrides: ApiKeyLike, resolvedUserId: string): Selectable<ApiKeyTable> {
  return {
    id: newUuid(),
    userId: resolvedUserId,
    name: 'API Key',
    key: Buffer.from('api-key-buffer'),
    permissions: [Permission.All],
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class ApiKeyFactory {
  readonly #row: Selectable<ApiKeyTable>;
  #owner!: UserFactory;

  private constructor(row: Selectable<ApiKeyTable>) {
    this.#row = row;
  }

  static from(overrides: ApiKeyLike = {}): ApiKeyFactory {
    const resolvedUserId = overrides.userId ?? newUuid();
    return new ApiKeyFactory(createApiKeyRow(overrides, resolvedUserId)).user({ id: resolvedUserId });
  }

  static create(overrides: ApiKeyLike = {}) {
    return ApiKeyFactory.from(overrides).build();
  }

  user(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const ownerFactory = build(UserFactory.from(overrides), configure);
    this.#owner = ownerFactory;
    this.#row.userId = ownerFactory.build().id;
    return this;
  }

  build() {
    return {
      ...this.#row,
      user: this.#owner.build(),
    };
  }
}
