import type { Selectable } from 'kysely';
import type { AlbumUserTable } from 'src/schema/tables/album-user.table.js';
import type { AlbumLike, AlbumUserLike, FactoryBuilder, UserLike } from 'test/factories/types.js';
import { AlbumUserRole } from 'src/enum.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createAlbumUserRow(overrides: AlbumUserLike): Selectable<AlbumUserTable> {
  return {
    albumId: newUuid(),
    userId: newUuid(),
    role: AlbumUserRole.Editor,
    includeInMemories: true,
    createId: newUuidV7(),
    createdAt: newDate(),
    updateId: newUuidV7(),
    updatedAt: newDate(),
    ...overrides,
  };
}

export class AlbumUserFactory {
  readonly #row: Selectable<AlbumUserTable>;
  #member: UserFactory;

  private constructor(row: Selectable<AlbumUserTable>) {
    row.userId ??= newUuid();
    this.#row = row;
    this.#member = UserFactory.from({ id: row.userId });
  }

  static from(overrides: AlbumUserLike = {}): AlbumUserFactory {
    return new AlbumUserFactory(createAlbumUserRow(overrides));
  }

  static create(overrides: AlbumUserLike = {}) {
    return AlbumUserFactory.from(overrides).build();
  }

  album(overrides: AlbumLike = {}, configure?: FactoryBuilder<AlbumFactory>): this {
    this.#row.albumId =
      overrides.id && !configure ? overrides.id : build(AlbumFactory.from(overrides), configure).build().id;
    return this;
  }

  user(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const memberFactory = build(UserFactory.from(overrides), configure);
    this.#member = memberFactory;
    this.#row.userId = memberFactory.build().id;
    return this;
  }

  build() {
    return {
      ...this.#row,
      user: this.#member.build(),
    };
  }
}
