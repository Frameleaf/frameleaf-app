import type { Selectable } from 'kysely';
import type { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import type { AssetFileLike, AssetLike, FactoryBuilder } from 'test/factories/types.js';
import { AssetFileType } from 'src/enum.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function defaultThumbnailPath(fileId: string, edited: boolean): string {
  const suffix = edited ? '_edited' : '';
  return `/data/12/34/thumbs/${fileId.slice(0, 2)}/${fileId.slice(2, 4)}/${fileId}${suffix}.jpg`;
}

function createAssetFileRow(overrides: AssetFileLike): Selectable<AssetFileTable> {
  const id = overrides.id ?? newUuid();
  const isEdited = overrides.isEdited ?? false;

  return {
    id,
    assetId: newUuid(),
    type: AssetFileType.Thumbnail,
    path: defaultThumbnailPath(id, isEdited),
    physicalFileId: null,
    renditionIdentity: null,
    isProgressive: false,
    isTransparent: false,
    isEdited,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class AssetFileFactory {
  readonly #row: Selectable<AssetFileTable>;

  private constructor(row: Selectable<AssetFileTable>) {
    this.#row = row;
  }

  static from(overrides: AssetFileLike = {}): AssetFileFactory {
    return new AssetFileFactory(createAssetFileRow(overrides));
  }

  static create(overrides: AssetFileLike = {}) {
    return AssetFileFactory.from(overrides).build();
  }

  asset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    const assetFactory = build(AssetFactory.from(overrides), configure);
    this.#row.assetId = assetFactory.build().id;
    return this;
  }

  build(): Selectable<AssetFileTable> {
    return { ...this.#row };
  }
}
