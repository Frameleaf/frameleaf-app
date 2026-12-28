import type { Selectable } from 'kysely';
import type { ActivityTable } from 'src/schema/tables/activity.table.js';
import type { ActivityLike, FactoryBuilder, UserLike } from 'test/factories/types.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createActivityRow(overrides: ActivityLike, resolvedUserId: string): Selectable<ActivityTable> {
  return {
    id: newUuid(),
    albumId: newUuid(),
    assetId: null,
    userId: resolvedUserId,
    remoteAuthorId: null,
    comment: null,
    isLiked: false,
    editedAt: null,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class ActivityFactory {
  readonly #row: Selectable<ActivityTable>;
  #author!: UserFactory;

  private constructor(row: Selectable<ActivityTable>) {
    this.#row = row;
  }

  static from(overrides: ActivityLike = {}): ActivityFactory {
    const resolvedUserId = overrides.userId ?? newUuid();
    return new ActivityFactory(createActivityRow(overrides, resolvedUserId)).user({ id: resolvedUserId });
  }

  static create(overrides: ActivityLike = {}) {
    return ActivityFactory.from(overrides).build();
  }

  user(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const authorFactory = build(UserFactory.from(overrides), configure);
    this.#author = authorFactory;
    this.#row.userId = authorFactory.build().id;
    return this;
  }

  build() {
    return {
      ...this.#row,
      user: this.#author.build(),
    };
  }
}
