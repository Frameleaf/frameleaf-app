import { StorageCore } from 'src/cores/storage.core.js';
import { StorageFolder } from 'src/enum.js';
import { isAmongCopies, madeFile, mayBeOriginalAmongCopies } from 'src/utils/made-file.js';
import { restorationWorkDir } from 'src/utils/restoration.js';

const ID = 'a1b2c3d4-0000-4000-8000-000000000009';

describe(madeFile.name, () => {
  beforeAll(() => StorageCore.setMediaLocation('/data'));

  it('knows the previews and playback copies Frameleaf makes, and the photo each was made from', () => {
    expect(madeFile(`/data/thumbs/u/a1/b2/${ID}_preview.jpeg`)).toEqual({ kind: 'photo', id: ID });
    expect(madeFile(`/data/thumbs/u/a1/b2/${ID}.jpeg`)).toEqual({ kind: 'face' });
    expect(madeFile(`/data/encoded-video/u/a1/b2/${ID}.mp4`)).toEqual({ kind: 'photo', id: ID });
    expect(madeFile(`/data/encoded-video/u/a1/b2/${ID}-studio-hdr-1.mp4`)).toEqual({ kind: 'photo', id: ID });
  });

  it('takes a motion video for an original, not for a copy', () => {
    expect(madeFile(`/data/encoded-video/u/a1/b2/${ID}-MP.mp4`)).toBeNull();
    expect(mayBeOriginalAmongCopies(`/data/encoded-video/u/a1/b2/${ID}-MP.mp4`)).toBe(true);
    expect(mayBeOriginalAmongCopies(`/data/encoded-video/u/a1/b2/${ID}.mp4`)).toBe(false);
  });

  it('takes anything else for something a person made', () => {
    expect(madeFile('/data/thumbs/u/IMG_7731.JPG')).toBeNull();
    expect(madeFile(`/data/upload/u/a1/b2/${ID}.jpg`)).toBeNull();
    expect(madeFile(`/data/thumbs-old/${ID}.jpeg`)).toBeNull();
  });

  it('takes a file a person put among the previews and playback copies for a possible original', () => {
    for (const path of ['/data/thumbs/u/IMG_7731.JPG', `/data/encoded-video/u/a1/b2/holiday/${ID} copy.mov`]) {
      expect(isAmongCopies(path)).toBe(true);
      expect(mayBeOriginalAmongCopies(path)).toBe(true);
    }
    expect(isAmongCopies('/data/upload/u/IMG_7731.JPG')).toBe(false);
    expect(mayBeOriginalAmongCopies('/data/upload/u/IMG_7731.JPG')).toBe(false);
  });

  // each holds files Frameleaf is working on or streaming, some of them made from Locked photos
  it.each([
    [
      'a streaming session',
      () => `${StorageCore.getHlsVariantFolder({ ownerId: 'u', sessionId: ID, variantIndex: 0 })}/init.mp4`,
    ],
    ['a cloud job', () => `${StorageCore.getNestedFolder(StorageFolder.Thumbnails, 'u', ID)}/cloud_ml_${ID}/photo.jpg`],
    ['a whole video prepared for the cloud', () => `/data/thumbs/u/a1/b2/cloud_ml_input_9f/video.mp4`],
    ['a restoration', () => `${restorationWorkDir('/data/thumbs/u/a1/b2', ID)}/chunk_1.mp4`],
    ['a restoration, named after its photo', () => `${restorationWorkDir('/data/thumbs/u/a1/b2', ID)}/${ID}_chunk.png`],
    ['a streaming session, named after its video', () => `/data/encoded-video/u/a1/b2/${ID}/0/${ID}.mp4`],
  ])('leaves the work folder of %s alone: not a copy to clear, nor an original', (_, path) => {
    expect(madeFile(path())).toBeNull();
    expect(isAmongCopies(path())).toBe(true);
    expect(mayBeOriginalAmongCopies(path())).toBe(false);
  });

  it('never takes a picture kept for an import for an original: a new one replaces it without asking', () => {
    expect(mayBeOriginalAmongCopies(`/data/thumbs/u/media-creators/${ID}/avatar.jpg`)).toBe(false);
    expect(mayBeOriginalAmongCopies(`/data/thumbs/u/media-creators/posters/${ID}.png`)).toBe(false);
  });
});
