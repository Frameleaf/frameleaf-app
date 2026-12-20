import type { Selectable } from 'kysely';
import type { AssetFaceTable } from 'src/schema/tables/asset-face.table.js';
import type { AssetFaceLike, FactoryBuilder, PersonLike } from 'test/factories/types.js';
import { SourceType } from 'src/enum.js';
import { build } from 'test/factories/builder.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createAssetFaceRow(overrides: AssetFaceLike): Selectable<AssetFaceTable> {
  return {
    id: newUuid(),
    assetId: newUuid(),
    personGroupId: null,
    boundingBoxX1: 100,
    boundingBoxY1: 100,
    boundingBoxX2: 200,
    boundingBoxY2: 200,
    imageWidth: 400,
    imageHeight: 500,
    eyeScoreVersion: null,
    eyeSharpness: null,
    eyesOpen: null,
    isVisible: true,
    sourceType: SourceType.MachineLearning,
    correctedAt: null,
    deletedAt: null,
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class AssetFaceFactory {
  readonly #row: Selectable<AssetFaceTable>;
  #personFactory: PersonFactory | null = null;

  private constructor(row: Selectable<AssetFaceTable>) {
    this.#row = row;
  }

  static from(overrides: AssetFaceLike = {}): AssetFaceFactory {
    return new AssetFaceFactory(createAssetFaceRow(overrides));
  }

  static create(overrides: AssetFaceLike = {}) {
    return AssetFaceFactory.from(overrides).build();
  }

  person(overrides: PersonLike = {}, configure?: FactoryBuilder<PersonFactory>): this {
    const personFactory = build(PersonFactory.from(overrides), configure);
    this.#personFactory = personFactory;
    this.#row.personGroupId = personFactory.build().personGroupId;
    return this;
  }

  build() {
    return {
      ...this.#row,
      person: this.#personFactory?.build() ?? null,
    };
  }
}
