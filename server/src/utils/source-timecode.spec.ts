import { describe, expect, it } from 'vitest';
import { parseSourceTimecode, sourceTimecodeOf, sourceTimecodeSeconds } from 'src/utils/source-timecode.js';

describe('source timecode (FL-1930)', () => {
  it('keeps a non-drop-frame and a drop-frame label', () => {
    expect(parseSourceTimecode('01:00:00:00')).toBe('01:00:00:00');
    expect(parseSourceTimecode(' 10:23:45;12 ')).toBe('10:23:45;12');
    expect(parseSourceTimecode('00:59:59:119')).toBe('00:59:59:119');
  });

  it('stores a drop-frame label written with a dot as a semicolon', () => {
    expect(parseSourceTimecode('01:00:00.02')).toBe('01:00:00;02');
  });

  it('leaves out anything that is not a timecode', () => {
    for (const value of [undefined, null, 7, '', '1:00:00:00', '01:60:00:00', '01:00:61:00', '01:00:00', 'N/A']) {
      expect(parseSourceTimecode(value)).toBeNull();
    }
  });

  it('prefers the container, then the picture stream, then a timecode track', () => {
    const video = { codec_type: 'video', tags: { timecode: '02:00:00:00' } };
    const tmcd = { codec_type: 'data', codec_tag_string: 'tmcd', tags: { timecode: '03:00:00:00' } };
    const audio = { codec_type: 'audio', tags: { timecode: '04:00:00:00' } };
    expect(sourceTimecodeOf({ format: { tags: { timecode: '01:00:00:00' } }, streams: [audio, tmcd, video] })).toBe(
      '01:00:00:00',
    );
    expect(sourceTimecodeOf({ format: { tags: {} }, streams: [audio, tmcd, video] })).toBe('02:00:00:00');
    expect(sourceTimecodeOf({ streams: [audio, tmcd] })).toBe('03:00:00:00');
    expect(sourceTimecodeOf({ streams: [audio] })).toBe('04:00:00:00');
  });

  it('skips an unusable label and says null when the file has none', () => {
    const video = { codec_type: 'video', tags: { timecode: '02:00:00:00' } };
    expect(sourceTimecodeOf({ format: { tags: { timecode: 'none' } }, streams: [video] })).toBe('02:00:00:00');
    expect(sourceTimecodeOf({ format: {}, streams: [{ codec_type: 'video' }] })).toBeNull();
    expect(sourceTimecodeOf({})).toBeNull();
  });

  it('places a label in real seconds at the frame rate', () => {
    expect(sourceTimecodeSeconds('01:00:00:00', 25)).toBe(3600);
    expect(sourceTimecodeSeconds('00:00:01:12', 24)).toBe(1.5);
    // non-drop 23.976: 86400 frames of 1001/24000 s
    expect(sourceTimecodeSeconds('01:00:00:00', 23.976)).toBeCloseTo(3603.6, 6);
    // drop-frame 29.97 keeps the label on the clock: 107892 frames of 1001/30000 s
    expect(sourceTimecodeSeconds('01:00:00;00', 29.97)).toBeCloseTo(3599.9964, 4);
    expect(sourceTimecodeSeconds('00:01:00;02', 29.97)).toBeCloseTo((1800 * 1001) / 30_000, 6);
    expect(sourceTimecodeSeconds('01:00:00:00', null)).toBeNull();
    // a variable-rate clip's average rate counts at the nearest standard rate
    expect(sourceTimecodeSeconds('01:00:00:00', 29.92)).toBeCloseTo(3603.6, 6);
    expect(sourceTimecodeSeconds('01:00:00:00', 50.02)).toBe(3600);
    expect(sourceTimecodeSeconds('01:00:00:00', 10)).toBeNull();
    expect(sourceTimecodeSeconds(null, 25)).toBeNull();
  });
});
