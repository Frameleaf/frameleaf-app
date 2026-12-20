import { HlsPlaylistHeaderDto, HlsSegmentHeaderDto } from 'src/dtos/streaming.dto.js';

describe('Frameleaf HLS headers', () => {
  it('reads playback hints using the Frameleaf names', () => {
    expect(HlsPlaylistHeaderDto.schema.parse({ 'x-frameleaf-hls-pos': '12.5' })).toEqual({
      'x-frameleaf-hls-pos': 12.5,
    });
    expect(HlsSegmentHeaderDto.schema.parse({ 'x-frameleaf-hls-msn': '3' })).toEqual({
      'x-frameleaf-hls-msn': 3,
    });
  });

  it('retains numeric validation and optional hints', () => {
    expect(HlsPlaylistHeaderDto.schema.safeParse({ 'x-frameleaf-hls-pos': '-1' }).success).toBe(false);
    expect(HlsSegmentHeaderDto.schema.safeParse({ 'x-frameleaf-hls-msn': '1.5' }).success).toBe(false);
    expect(HlsPlaylistHeaderDto.schema.parse({})).toEqual({});
    expect(HlsSegmentHeaderDto.schema.parse({})).toEqual({});
  });

  it('ignores non-canonical HLS hint headers', () => {
    expect(HlsPlaylistHeaderDto.schema.parse({ 'x-other-hls-pos': '8.5' })).toEqual({});
    expect(HlsSegmentHeaderDto.schema.parse({ 'x-other-hls-msn': '7' })).toEqual({});
  });
});
