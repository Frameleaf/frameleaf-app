interface BaseFileFixture {
  uuid: string;
  originalPath: string;
  originalName: string;
  checksum: Buffer;
  size: number;
}

interface TypedFileFixture extends BaseFileFixture {
  mimeType: string;
}

function buildFileFixture(spec: {
  uuid: string;
  name: string;
  hashText: string;
  size: number;
}): Readonly<BaseFileFixture>;
function buildFileFixture(spec: {
  uuid: string;
  name: string;
  hashText: string;
  size: number;
  mimeType: string;
}): Readonly<TypedFileFixture>;
function buildFileFixture(spec: {
  uuid: string;
  name: string;
  hashText: string;
  size: number;
  mimeType?: string;
}): Readonly<BaseFileFixture | TypedFileFixture> {
  const base: BaseFileFixture = {
    uuid: spec.uuid,
    originalPath: `fake_path/${spec.name}`,
    originalName: spec.name,
    checksum: Buffer.from(spec.hashText, 'utf8'),
    size: spec.size,
  };

  if (spec.mimeType !== undefined) {
    return Object.freeze<TypedFileFixture>({ ...base, mimeType: spec.mimeType });
  }

  return Object.freeze<BaseFileFixture>(base);
}

export const fileStub = {
  livePhotoStill: buildFileFixture({
    uuid: 'random-uuid',
    name: 'asset_1.jpeg',
    hashText: 'file hash',
    size: 42,
  }),
  photo: buildFileFixture({
    uuid: 'photo',
    name: 'photo1.jpeg',
    mimeType: 'image/jpeg',
    hashText: 'photo file hash',
    size: 24,
  }),
  photoSidecar: buildFileFixture({
    uuid: 'photo-sidecar',
    name: 'photo1.jpeg.xmp',
    hashText: 'photo-sidecar file hash',
    size: 96,
  }),
};
