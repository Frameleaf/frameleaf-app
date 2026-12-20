import type { Selectable } from 'kysely';
import type { AlbumTable } from 'src/schema/tables/album.table.js';
import type { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import type { AlbumLike, AlbumUserLike, AssetLike, FactoryBuilder, UserLike } from 'test/factories/types.js';
import { AlbumKind, AlbumUserRole, AssetOrder, LibraryScope } from 'src/enum.js';
import { AlbumUserFactory } from 'test/factories/album-user.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createAlbumRow(overrides: AlbumLike): Selectable<AlbumTable> {
  return {
    id: newUuid(),
    parentId: null,
    albumThumbnailAssetId: null,
    albumName: 'My Album',
    description: 'Album description',
    kind: AlbumKind.Album,
    libraryScope: LibraryScope.Personal,
    order: AssetOrder.Desc,
    sortOrder: null,
    icon: null,
    color: null,
    isActivityEnabled: false,
    isLocked: false,
    isCustomOrder: false,
    holdsScans: false,
    editorsCanEditDetails: true,
    createdAt: newDate(),
    updatedAt: newDate(),
    deletedAt: null,
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class AlbumFactory {
  readonly #row: Selectable<AlbumTable>;
  #ownerFactory!: UserFactory;
  #links: Selectable<SharedLinkTable>[] = [];
  #members: AlbumUserFactory[] = [];
  #items: AssetFactory[] = [];

  private constructor(row: Selectable<AlbumTable>) {
    this.#row = row;
  }

  static from(overrides: AlbumLike = {}): AlbumFactory {
    return new AlbumFactory(createAlbumRow(overrides)).owner();
  }

  static create(overrides: AlbumLike = {}) {
    return AlbumFactory.from(overrides).build();
  }

  owner(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    this.#ownerFactory = build(UserFactory.from(overrides), configure);
    const ownerId = this.#ownerFactory.build().id;

    this.#members = this.#members.filter((entry) => {
      const built = entry.build();
      return built.role !== AlbumUserRole.Owner && built.userId !== ownerId;
    });

    this.albumUser({ userId: ownerId, role: AlbumUserRole.Owner });
    return this;
  }

  sharedLinks(): this {
    this.#links = [];
    return this;
  }

  albumUser(overrides: AlbumUserLike = {}, configure?: FactoryBuilder<AlbumUserFactory>): this {
    const member = build(AlbumUserFactory.from({ albumId: this.#row.id, ...overrides }), configure);
    this.#members.push(member);
    return this;
  }

  asset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    const assetFactory = build(AssetFactory.from(overrides), configure);
    if (!overrides.ownerId) {
      assetFactory.owner(this.#ownerFactory.build());
    }
    this.#items.push(assetFactory);
    return this;
  }

  build() {
    return {
      ...this.#row,
      assets: this.#items.map((item) => item.build()),
      albumUsers: this.#members.map((member) => member.build()),
      sharedLinks: this.#links,
    };
  }
}
