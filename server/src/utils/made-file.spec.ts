import { StorageCore } from 'src/cores/storage.core.js';
import { isMotionVideo, madeFile } from 'src/utils/made-file.js';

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
    expect(isMotionVideo(`/data/encoded-video/u/a1/b2/${ID}-MP.mp4`)).toBe(true);
    expect(isMotionVideo(`/data/encoded-video/u/a1/b2/${ID}.mp4`)).toBe(false);
    expect(isMotionVideo(`/data/upload/u/a1/b2/${ID}-MP.mp4`)).toBe(false);
  });

  it('takes anything else for something a person made', () => {
    expect(madeFile('/data/thumbs/u/IMG_7731.JPG')).toBeNull();
    expect(madeFile(`/data/upload/u/a1/b2/${ID}.jpg`)).toBeNull();
    expect(madeFile(`/data/thumbs-old/${ID}.jpeg`)).toBeNull();
  });
});
