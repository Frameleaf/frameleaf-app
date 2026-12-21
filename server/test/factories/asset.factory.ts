import type { Selectable } from 'kysely';
import type { AssetTable } from 'src/schema/tables/asset.table.js';
import type { StackTable } from 'src/schema/tables/stack.table.js';
import type {
  AssetEditLike,
  AssetExifLike,
  AssetFaceLike,
  AssetFileLike,
  AssetLike,
  FactoryBuilder,
  StackLike,
  UserLike,
} from 'test/factories/types.js';
import { AssetFileType, AssetStatus, AssetType, AssetVisibility, ChecksumAlgorithm, LibraryScope } from 'src/enum.js';
import { AssetEditFactory } from 'test/factories/asset-edit.factory.js';
import { AssetExifFactory } from 'test/factories/asset-exif.factory.js';
import { AssetFaceFactory } from 'test/factories/asset-face.factory.js';
import { AssetFileFactory } from 'test/factories/asset-file.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { StackFactory } from 'test/factories/stack.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newSha1, newUuid, newUuidV7 } from 'test/small.factory.js';

type BuiltAssetStack = Selectable<StackTable> & {
  assets: Selectable<AssetTable>[];
  primaryAsset: Selectable<AssetTable>;
};

function deriveOriginalFileName(id: string, type?: AssetType): string {
  return type === AssetType.Video ? `MOV_${id}.mp4` : `IMG_${id}.jpg`;
}

function createAssetRow(overrides: AssetLike): Selectable<AssetTable> {
  const id = overrides.id ?? newUuid();
  const originalFileName = overrides.originalFileName ?? deriveOriginalFileName(id, overrides.type);
  let timestamp = Date.now();

  return {
    id,
    ownerId: newUuid(),
    libraryId: null,
    libraryScope: LibraryScope.Personal,
    stackId: null,
    duplicateId: null,
    livePhotoVideoId: null,
    physicalOriginalFileId: null,
    type: AssetType.Image,
    status: AssetStatus.Active,
    visibility: AssetVisibility.Timeline,
    checksum: newSha1(),
    checksumAlgorithm: ChecksumAlgorithm.sha1File,
    originalFileName,
    originalPath: `/data/library/${originalFileName}`,
    libraryPath: null,
    thumbhash: null,
    duration: null,
    width: null,
    height: null,
    dateAccuracy: null,
    dateDetail: null,
    isExternal: false,
    isFavorite: false,
    isOffline: false,
    isEdited: false,
    is_nsfw: false,
    createdAt: new Date(timestamp++),
    updatedAt: new Date(timestamp++),
    deletedAt: null,
    updateId: newUuidV7(),
    fileCreatedAt: new Date(timestamp++),
    fileModifiedAt: new Date(timestamp++),
    localDateTime: new Date(timestamp),
    ...overrides,
  };
}

function expandFileEntries(spec?: 'edits' | AssetFileLike[] | AssetFileType[]): AssetFileLike[] {
  if (spec === undefined || spec === 'edits') {
    const allTypes = Object.values(AssetFileType);
    const baseEntries: AssetFileLike[] = allTypes.map((type) => ({ type }));
    if (spec === 'edits') {
      baseEntries.push(...allTypes.map((type) => ({ type, isEdited: true })));
    }
    return baseEntries;
  }

  return spec.map((entry) => (typeof entry === 'string' ? { type: entry as AssetFileType } : entry));
}

export class AssetFactory {
  readonly #row: Selectable<AssetTable>;
  #ownerFactory: UserFactory;
  #exifFactory?: AssetExifFactory;
  #fileFactories: AssetFileFactory[] = [];
  #editFactories: AssetEditFactory[] = [];
  #faceFactories: AssetFaceFactory[] = [];
  #builtStack?: BuiltAssetStack;
  #lockedFlag = false;

  private constructor(row: Selectable<AssetTable>) {
    row.ownerId ??= newUuid();
    this.#row = row;
    this.#ownerFactory = UserFactory.from({ id: row.ownerId });
  }

  static from(overrides: AssetLike = {}): AssetFactory {
    return new AssetFactory(createAssetRow(overrides));
  }

  static create(overrides: AssetLike = {}) {
    return AssetFactory.from(overrides).build();
  }

  owner(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const ownerFactory = build(UserFactory.from(overrides), configure);
    this.#ownerFactory = ownerFactory;
    this.#row.ownerId = ownerFactory.build().id;
    return this;
  }

  exif(overrides: AssetExifLike = {}, configure?: FactoryBuilder<AssetExifFactory>): this {
    this.#exifFactory = build(AssetExifFactory.from(overrides), configure);
    return this;
  }

  edit(overrides: AssetEditLike = {}, configure?: FactoryBuilder<AssetEditFactory>): this {
    this.#editFactories.push(build(AssetEditFactory.from(overrides).asset(this.#row), configure));
    this.#row.isEdited = true;
    return this;
  }

  face(overrides: AssetFaceLike = {}, configure?: FactoryBuilder<AssetFaceFactory>): this {
    this.#faceFactories.push(build(AssetFaceFactory.from({ assetId: this.#row?.id, ...overrides }), configure));
    return this;
  }

  file(overrides: AssetFileLike = {}, configure?: FactoryBuilder<AssetFileFactory>): this {
    this.#fileFactories.push(build(AssetFileFactory.from(overrides).asset(this.#row), configure));
    return this;
  }

  files(mode?: 'edits'): AssetFactory;
  files(entries: AssetFileLike[], configure?: FactoryBuilder<AssetFileFactory>): AssetFactory;
  files(entries: AssetFileType[], configure?: FactoryBuilder<AssetFileFactory>): AssetFactory;
  files(
    spec?: 'edits' | AssetFileLike[] | AssetFileType[],
    configure?: FactoryBuilder<AssetFileFactory>,
  ): AssetFactory {
    for (const entry of expandFileEntries(spec)) {
      this.file(entry, configure);
    }
    return this;
  }

  stack(overrides: StackLike = {}, configure?: FactoryBuilder<StackFactory>): this {
    this.#builtStack = build(StackFactory.from(overrides).primaryAsset(this.#row), configure).build();
    this.#row.stackId = this.#builtStack.id;
    return this;
  }

  /** Marks the built asset as held in the Locked folder (`isLocked`). */
  locked(isLocked = true): this {
    this.#lockedFlag = isLocked;
    return this;
  }

  build() {
    const exif = this.#exifFactory?.build();

    return {
      ...this.#row,
      owner: this.#ownerFactory.build(),
      exifInfo: exif as NonNullable<typeof exif>,
      files: this.#fileFactories.map((item) => item.build()),
      edits: this.#editFactories.map((item) => item.build()),
      faces: this.#faceFactories.map((item) => item.build()),
      stack: this.#builtStack ?? null,
      tags: [],
      isLocked: this.#lockedFlag,
    };
  }
}
