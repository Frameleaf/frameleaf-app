import type { Selectable } from 'kysely';
import type { StackTable } from 'src/schema/tables/stack.table.js';
import type { AssetLike, FactoryBuilder, StackLike } from 'test/factories/types.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createStackRow(overrides: StackLike): Selectable<StackTable> {
  return {
    id: newUuid(),
    ownerId: newUuid(),
    primaryAssetId: newUuid(),
    isAutomatic: false,
    autoVersion: null,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class StackFactory {
  readonly #row: Selectable<StackTable>;
  #memberAssets: AssetFactory[] = [];
  #primary: AssetFactory;

  private constructor(row: Selectable<StackTable>) {
    this.#row = row;
    this.#primary = AssetFactory.from({ id: row.primaryAssetId });
    this.#row.primaryAssetId = this.#primary.build().id;
  }

  static from(overrides: StackLike = {}): StackFactory {
    return new StackFactory(createStackRow(overrides));
  }

  static create(overrides: StackLike = {}) {
    return StackFactory.from(overrides).build();
  }

  asset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    this.#memberAssets.push(build(AssetFactory.from(overrides), configure));
    return this;
  }

  primaryAsset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    const primaryFactory = build(AssetFactory.from(overrides), configure);
    this.#primary = primaryFactory;
    this.#row.primaryAssetId = primaryFactory.build().id;
    this.#memberAssets.push(primaryFactory);
    return this;
  }

  build() {
    return {
      ...this.#row,
      assets: this.#memberAssets.map((entry) => entry.build()),
      primaryAsset: this.#primary.build(),
    };
  }
}
