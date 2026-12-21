import type { Selectable } from 'kysely';
import type { AssetEditTable } from 'src/schema/tables/asset-edit.table.js';
import type { AssetEditLike, AssetLike, FactoryBuilder } from 'test/factories/types.js';
import { AssetEditAction, type AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { newDate, newUuid } from 'test/small.factory.js';

type BuiltAssetEdit = Omit<Selectable<AssetEditTable>, 'action' | 'parameters'> & AssetEditActionItem;

function createAssetEditRow(overrides: AssetEditLike): Selectable<AssetEditTable> {
  return {
    id: overrides.id ?? newUuid(),
    assetId: newUuid(),
    action: AssetEditAction.Crop,
    parameters: { x: 5, y: 6, width: 200, height: 100 },
    sequence: 1,
    updateId: overrides.updateId ?? newUuid(),
    updatedAt: newDate(),
    ...overrides,
  };
}

export class AssetEditFactory {
  readonly #row: Selectable<AssetEditTable>;

  private constructor(row: Selectable<AssetEditTable>) {
    this.#row = row;
  }

  static from(overrides: AssetEditLike = {}): AssetEditFactory {
    return new AssetEditFactory(createAssetEditRow(overrides));
  }

  static create(overrides: AssetEditLike = {}) {
    return AssetEditFactory.from(overrides).build();
  }

  asset(overrides: AssetLike = {}, configure?: FactoryBuilder<AssetFactory>): this {
    this.#row.assetId =
      overrides.id && !configure ? overrides.id : build(AssetFactory.from(overrides), configure).build().id;
    return this;
  }

  build(): BuiltAssetEdit {
    return { ...this.#row } as BuiltAssetEdit;
  }
}
