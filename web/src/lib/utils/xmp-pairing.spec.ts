import { pairAdjustmentData, pairXmpSidecars, rememberDroppedPath } from '$lib/utils/xmp-pairing';

const file = (name: string, folder = '') => {
  const asset = new File([], name);
  if (folder) {
    Object.defineProperty(asset, 'webkitRelativePath', { value: `${folder}/${name}` });
  }
  return asset;
};

describe('XMP upload pairing', () => {
  it('prefers full filenames and preserves folder boundaries', () => {
    const raw = file('IMG.CR3', 'photos');
    const rawOther = file('IMG.CR3', 'other');
    const exact = file('IMG.CR3.XMP', 'photos');
    const stem = file('img.xmp', 'other');
    const extra = file('IMG.xmp', 'photos');
    const result = pairXmpSidecars([extra, raw, rawOther, exact, stem], () => true);

    expect(result.pairs).toEqual(
      new Map([
        [raw, exact],
        [rawOther, stem],
      ]),
    );
    expect([...result.unmatched]).toEqual([extra]);
    expect(result.originals).toEqual([raw, rawOther]);
  });

  it('uses a dropped folder path when File.webkitRelativePath is empty', () => {
    const raw = file('IMG.CR3');
    const wrongFolder = file('IMG.xmp');
    const correctFolder = file('IMG.xmp');
    rememberDroppedPath(raw, '/trip/south/IMG.CR3');
    rememberDroppedPath(wrongFolder, '/trip/north/IMG.xmp');
    rememberDroppedPath(correctFolder, '/trip/south/IMG.xmp');

    const result = pairXmpSidecars([raw, wrongFolder, correctFolder], () => true);
    expect(result.pairs.get(raw)).toBe(correctFolder);
    expect([...result.unmatched]).toEqual([wrongFolder]);
  });

  it('reports ambiguous same-stem files without uploading them as originals', () => {
    const raw = file('IMG.CR3');
    const jpeg = file('IMG.jpg');
    const sidecar = file('IMG.xmp');
    const result = pairXmpSidecars([raw, jpeg, sidecar], () => true);

    expect(result.pairs.size).toBe(0);
    expect([...result.unmatched]).toEqual([sidecar]);
  });
});

describe('AAE upload pairing (FL-2188)', () => {
  it("goes with Apple's edit when the folder has it, else with the photo of its name", () => {
    const original = file('IMG_1234.HEIC', 'iphone');
    const edit = file('IMG_E1234.HEIC', 'iphone');
    const editAae = file('IMG_1234.AAE', 'iphone');
    const plain = file('IMG_5678.JPG', 'iphone');
    const plainAae = file('IMG_5678.aae', 'iphone');
    const pairs = pairAdjustmentData([original, edit, editAae, plain, plainAae], () => true);

    expect(pairs).toEqual(
      new Map([
        [edit, editAae],
        [plain, plainAae],
      ]),
    );
  });

  it("puts a Live Photo's AAE on the still and leaves a stray one out", () => {
    const still = file('IMG_1.HEIC', 'live');
    const motion = file('IMG_1.MOV', 'live');
    const aae = file('IMG_1.AAE', 'live');
    const stray = file('IMG_9.AAE', 'live');
    const elsewhere = file('IMG_1.AAE', 'other');
    const pairs = pairAdjustmentData([still, motion, aae, stray, elsewhere], () => true);

    expect(pairs).toEqual(new Map([[still, aae]]));
  });

  it('pairs an edited video with its AAE', () => {
    const video = file('IMG_2.MOV', 'clips');
    const edit = file('IMG_E2.MOV', 'clips');
    const aae = file('IMG_2.AAE', 'clips');

    expect(pairAdjustmentData([video, edit, aae], () => true)).toEqual(new Map([[edit, aae]]));
  });
});
