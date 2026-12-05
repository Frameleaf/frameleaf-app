import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaults } from 'src/dtos/config.dto.js';
import { TranscodeHardwareAcceleration, TranscodeTarget, VideoCodec } from 'src/enum.js';
import { BaseConfig } from 'src/utils/media.js';
import { probeStub } from 'test/fixtures/media.stub.js';

/**
 * FL-1761: the commands a desktop is sent, built the way MediaService builds them (software only).
 * With FRAMELEAF_PINNED_MEDIA set, this also writes them to `commands.json` in that folder, for the
 * desktop's pinned FFmpeg qualification test (frameleaf-desktop `docs/video-conversion-qualification.md`).
 */
const sizes = { width: 1920, height: 1080 };
const sdr = { ...probeStub.videoStreamH264.videoStream!, ...sizes };
const hdr = { ...probeStub.videoStreamHDR10.videoStream!, ...sizes };
// The qualification sample has its audio as the second stream.
const audio = { ...probeStub.videoStreamH264.audioStream!, index: 1 };

const command = (ffmpeg: Partial<typeof defaults.ffmpeg>, video: typeof sdr) =>
  BaseConfig.create(
    {
      ...defaults.ffmpeg,
      targetVideoCodec: VideoCodec.H264,
      targetResolution: '720',
      ...ffmpeg,
      accel: TranscodeHardwareAcceleration.Disabled,
      accelDecode: false,
    },
    { dri: [], mali: false },
  ).getCommand(TranscodeTarget.All, video, audio);

describe('desktop conversion commands', () => {
  const commands = {
    onePass: command({}, sdr),
    onePassCapped: command({ maxBitrate: '2M' }, sdr),
    twoPass: command({ maxBitrate: '2M', twoPass: true }, sdr),
    tonemap: command({}, hdr),
  };

  it('are software encodes, two-pass only where asked', () => {
    for (const [name, { outputOptions, twoPass }] of Object.entries(commands)) {
      expect(outputOptions[outputOptions.indexOf('-c:v') + 1]).toBe('libx264');
      expect(twoPass).toBe(name === 'twoPass');
    }
  });

  it('writes commands.json for the desktop qualification when asked', () => {
    const folder = process.env.FRAMELEAF_PINNED_MEDIA;
    if (folder) {
      writeFileSync(join(folder, 'commands.json'), JSON.stringify(commands, null, 2));
    }
  });
});
