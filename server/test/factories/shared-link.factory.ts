import type { Selectable } from 'kysely';
import type { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import type { AlbumLike, AssetLike, FactoryBuilder, SharedLinkLike, UserLike } from 'test/factories/types.js';
import { SharedLinkType } from 'src/enum.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { factory, newDate, newUuid } from 'test/small.factory.js';

function createSharedLinkRow(overrides: SharedLinkLike): Selectable<SharedLinkTable> {
  const linkType = overrides.type ?? SharedLinkType.Individual;
  const defaultAlbumId = (overrides.albumId ?? linkType === SharedLinkType.Album) ? newUuid() : null;

  return {
    id: factory.uuid(),
    userId: newUuid(),
    albumId: defaultAlbumId,
    type: linkType,
    key: factory.buffer(),
    slug: null,
    description: 'Shared link description',
    password: null,
    allowUpload: true,
    allowDownload: true,
    showExif: true,
    uploadOnly: false,
    askUploaderName: false,
    uploadLimit: null,
    createdAt: newDate(),
    expiresAt: null,
    ...overrides,
  };
}

export class SharedLinkFactory {
  readonly #row: Selectable<SharedLinkTable>;
  #ownerFactory: UserFactory;
  #albumFactory?: AlbumFactory;
  #assetFactories: AssetFactory[] = [];

  private constructor(row: Selectable<SharedLinkTable>) {
    row.userId ??= newUuid();
    this.#row = row;
    this.#ownerFactory = UserFactory.from({ id: row.userId });
  }

  static from(overrides: SharedLinkLike = {}): SharedLinkFactory {
    return new SharedLinkFactory(createSharedLinkRow(overrides));
  }

  static create(overrides: SharedLinkLike = {}) {
    return SharedLinkFactory.from(overrides).build();
  }

  owner(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): SharedLinkFactory {
    const ownerFactory = build(UserFactory.from(overrides), configure);
    this.#ownerFactory = ownerFactory;
    this.#row.userId = ownerFactory.build().id;
    return this;
  }

  album(overrides: AlbumLike = {}, configure?: FactoryBuilder<AlbumFactory>): this {
    const albumFactory = build(AlbumFactory.from(overrides), configure);
    this.#albumFactory = albumFactory;
    this.#row.albumId = albumFactory.build().id;
    this.#row.type = SharedLinkType.Album;
    return this;
  }

  asset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    const assetFactory = build(AssetFactory.from(overrides), configure);
    this.#assetFactories.push(assetFactory);
    this.#row.type = SharedLinkType.Individual;
    return this;
  }

  build() {
    return {
      ...this.#row,
      webSizeOnly: false,
      includeSubAlbums: false,
      uploadCount: 0,
      owner: this.#ownerFactory.build(),
      album: this.#albumFactory?.build() ?? null,
      assets: this.#assetFactories.map((entry) => entry.build()),
    };
  }
}
