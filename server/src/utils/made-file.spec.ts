import { StorageCore } from 'src/cores/storage.core.js';
import { AssetFileType, ImageFormat, RawExtractedFormat, StorageFolder } from 'src/enum.js';
import { isAmongCopies, madeFile, mayBeOriginalAmongCopies } from 'src/utils/made-file.js';
import { restorationWorkDir } from 'src/utils/restoration.js';

const ID = 'a1b2c3d4-0000-4000-8000-000000000009';
const OTHER = 'b1b2c3d4-0000-4000-8000-000000000009';
const asset = { id: ID, ownerId: 'u' };

describe(madeFile.name, () => {
  beforeAll(() => StorageCore.setMediaLocation('/data'));

  it('knows every picture the storage layout names, and the photo each was made from', () => {
    for (const fileType of [
      AssetFileType.FullSize,
      AssetFileType.Preview,
      AssetFileType.HdrPreview,
      AssetFileType.HdrFullSize,
      AssetFileType.Thumbnail,
    ]) {
      for (const format of [...Object.values(ImageFormat), ...Object.values(RawExtractedFormat)]) {
        for (const isEdited of [false, true]) {
          const path = StorageCore.getImagePath(asset, { fileType, format, isEdited });
          expect(madeFile(path), path).toEqual({ kind: 'photo', id: ID });
        }
      }
    }
    expect(madeFile(StorageCore.getPersonThumbnailPath({ personGroupId: ID, ownerId: 'u' }))).toEqual({ kind: 'face' });
  });

  it.each([
    ['the preview of a video', `_preview_${'0a'.repeat(32)}.jpeg`],
    ['the thumbnail of a video', `_thumbnail_${'0a'.repeat(32)}.webp`],
    ['a picture of a video version', `_preview_edited_${OTHER}_${OTHER}.jpeg`],
    ['a frame of a video', '_moment_mf0k3x1a_12.jpeg'],
    ['a frame older versions compared videos by', '_video_duplicate_7.jpeg'],
    ['the frames a video is described from', '_description_grid.jpeg'],
    ['a developed version', `_develop_${OTHER}_${OTHER}_master.webp`],
    ['a developed version of before', `_develop_${OTHER}_preview.jpeg`],
    ['the HDR picture of a developed version', `_develop_${OTHER}_${OTHER}_master_hdr.jpg`],
    ['a generated picture', `_develop_generative_${OTHER}.png`],
    ['a restoration', `_restore_${OTHER}_after.png`],
    ['the preview of a restoration', `_restore_${OTHER}_result_preview.jpg`],
    ['a preview that was cut short', `_preview.jpeg.${OTHER}.part`],
    ['a developed version that was cut short', `_develop_${OTHER}_${OTHER}_master.jpeg.tmp`],
  ])('knows %s', (_, rest) => {
    expect(madeFile(`/data/thumbs/u/a1/b2/${ID}${rest}`)).toEqual({ kind: 'photo', id: ID });
  });

  it('knows the playback copies', () => {
    for (const path of [
      StorageCore.getEncodedVideoPath(asset),
      StorageCore.getStudioHdrProxyPath(asset, OTHER),
      `/data/encoded-video/u/a1/b2/${ID}_edited.mp4`,
      `/data/encoded-video/u/a1/b2/${ID}_edited.${OTHER}_${OTHER}.master.mp4`,
      `/data/encoded-video/u/a1/b2/${ID}_edited.${OTHER}_${OTHER}.proxy.mp4`,
    ]) {
      expect(madeFile(path), path).toEqual({ kind: 'photo', id: ID });
    }
  });

  it.each([
    `/data/thumbs/u/a1/b2/${ID}_backup.jpg`,
    `/data/thumbs/u/a1/b2/${ID}_preview.jpg`,
    `/data/thumbs/u/a1/b2/${ID}_preview copy.jpeg`,
    `/data/thumbs/u/a1/b2/${ID}_preview_0a0a.jpeg`,
    `/data/thumbs/u/a1/b2/${ID}_preview.jpeg.bak`,
    `/data/thumbs/u/a1/b2/${ID}_edited.jpeg`,
    `/data/thumbs/u/a1/b2/${ID}_moment.jpeg`,
    `/data/encoded-video/u/a1/b2/${ID}.mov`,
    `/data/encoded-video/u/a1/b2/${ID}.mp4.mov`,
    `/data/encoded-video/u/a1/b2/${ID}-studio-hdr-original.mov`,
    `/data/encoded-video/u/a1/b2/${ID}-studio-hdr-1.mp4`,
  ])('takes a file that is only named much like one for something a person made: %s', (path) => {
    expect(madeFile(path)).toBeNull();
    expect(mayBeOriginalAmongCopies(path)).toBe(true);
  });

  it.each([`_develop_import_${OTHER}.tif`, `_develop_artifact_${'a'.repeat(64)}.png`])(
    'never clears what a person sent for a version, nor takes it for an original: %s',
    (rest) => {
      const path = `/data/thumbs/u/a1/b2/${ID}${rest}`;
      expect(madeFile(path)).toBeNull();
      expect(mayBeOriginalAmongCopies(path)).toBe(false);
    },
  );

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
