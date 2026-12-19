import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaults } from 'src/dtos/config.dto.js';
import { CQMode, TranscodeHardwareAcceleration, TranscodeTarget, VideoCodec } from 'src/enum.js';
import { desktopHardwareCommands } from 'src/utils/desktop-hardware-encode.js';
import { desktopTranscodeCommandAllowed } from 'src/utils/desktop-transcode.js';
import { BaseConfig } from 'src/utils/media.js';
import { probeStub } from 'test/fixtures/media.stub.js';

/**
 * FL-1761: the commands a desktop is sent, built the way MediaService builds them.
 * With FRAMELEAF_PINNED_MEDIA set, this also writes them to `commands.json` (software) and
 * `hardware-commands.json` (FL-2196, at two qualities for each encoder) in that folder, for the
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
      expect(desktopTranscodeCommandAllowed({ inputOptions: [], outputOptions })).toBe(true);
    }
  });

  it('writes commands.json for the desktop qualification when asked', () => {
    const folder = process.env.FRAMELEAF_PINNED_MEDIA;
    if (folder) {
      writeFileSync(join(folder, 'commands.json'), JSON.stringify(commands, null, 2));
    }
  });

  const hardware = (ffmpeg: Partial<typeof defaults.ffmpeg>, video = sdr, target = TranscodeTarget.All) =>
    desktopHardwareCommands(
      { ...defaults.ffmpeg, targetVideoCodec: VideoCodec.H264, targetResolution: '720', ...ffmpeg },
      target,
      video,
      audio,
    );
  const value = (command: { outputOptions: string[] }, flag: string) =>
    command.outputOptions.includes(flag) ? command.outputOptions[command.outputOptions.indexOf(flag) + 1] : undefined;
  const families = ['videotoolbox', 'videotoolbox:intel', 'nvenc', 'qsv', 'vaapi', 'amf'];
  const keys = (codec: string) => families.map((family) => `${codec}_${family}`);

  it.each([
    [VideoCodec.H264, keys('h264')],
    [VideoCodec.Hevc, keys('hevc')],
    [VideoCodec.Av1, keys('av1').slice(2)],
    [VideoCodec.Vp9, []],
  ])('has an allowed hardware command for every %s encoder, whatever the settings (FL-2196)', (codec, expected) => {
    for (const settings of [
      {},
      { crf: 0 },
      { crf: 51, preset: 'veryslow' },
      { maxBitrate: '2M', twoPass: true },
      { maxBitrate: '4500k', cqMode: CQMode.Cqp },
      { cqMode: CQMode.Cqp, bframes: 3, refs: 3, gopSize: 60, threads: 2, temporalAQ: true },
    ]) {
      for (const video of [sdr, hdr, { ...sdr, pixelFormat: 'yuv422p10le' }]) {
        const planned = hardware({ targetVideoCodec: codec, ...settings }, video);
        expect(Object.keys(planned)).toEqual(expected);
        for (const command of Object.values(planned)) {
          expect(command.twoPass).toBe(false);
        }
      }
    }
  });

  it('never replaces a video that is copied as it is (FL-2196)', () => {
    expect(hardware({}, sdr, TranscodeTarget.Audio)).toEqual({});
    expect(hardware({}, sdr, TranscodeTarget.None)).toEqual({});
  });

  it('gives every encoder the chosen quality, with and without a bitrate limit (FL-2196)', () => {
    const numbers = (command: { outputOptions: string[] }) =>
      ['-cq', '-global_quality', '-q:v', '-qp', '-qp_i', '-b:v'].map((flag) => value(command, flag));
    for (const codec of [VideoCodec.H264, VideoCodec.Hevc, VideoCodec.Av1]) {
      for (const maxBitrate of ['0', '20M']) {
        const better = hardware({ targetVideoCodec: codec, crf: 24, maxBitrate });
        const smaller = hardware({ targetVideoCodec: codec, crf: 36, maxBitrate });
        for (const [key, command] of Object.entries(better)) {
          expect(numbers(command), `${key} at most ${maxBitrate}`).not.toEqual(numbers(smaller[key]));
          expect(value(command, '-maxrate')).toBe(maxBitrate === '0' ? undefined : '20000k');
          // VideoToolbox ignores its quality when it is given a limit
          expect(key.includes('videotoolbox') && maxBitrate !== '0' && !!value(command, '-q:v')).toBe(false);
        }
      }
    }
  });

  it('uses each encoder’s own presets, quality, pixel format and upload (FL-2196)', () => {
    const planned = hardware({ crf: 23, preset: 'ultrafast' });
    const base = ['-c:a', 'aac', '-map', '0:0', '-map_metadata', '-1', '-map', '0:1', '-ac', '2'];
    const end = ['-movflags', 'faststart', '-fps_mode', 'passthrough', '-v', 'verbose', '-vf'];
    const scale = 'scale=-2:720';
    expect(planned.h264_videotoolbox.outputOptions).toEqual([
      '-c:v',
      'h264_videotoolbox',
      ...base,
      '-g',
      '256',
      '-q:v',
      '65',
      ...end,
      scale,
    ]);
    expect(planned['h264_videotoolbox:intel'].outputOptions).toEqual([
      '-c:v',
      'h264_videotoolbox',
      ...base,
      '-g',
      '256',
      '-b:v',
      expect.stringMatching(/^\d+k$/),
      ...end,
      scale,
    ]);
    expect(planned.h264_nvenc.outputOptions).toEqual([
      '-c:v',
      'h264_nvenc',
      ...base,
      '-g',
      '256',
      '-preset',
      'p1',
      '-rc',
      'vbr',
      '-cq',
      '23',
      '-b:v',
      '0',
      '-tune',
      'hq',
      ...end,
      scale,
    ]);
    expect(planned.h264_qsv.outputOptions).toEqual([
      '-c:v',
      'h264_qsv',
      ...base,
      '-bf',
      '7',
      '-refs',
      '5',
      '-g',
      '256',
      '-preset',
      'veryfast',
      '-global_quality',
      '23',
      '-pix_fmt',
      'nv12',
      ...end,
      scale,
    ]);
    expect(planned.h264_vaapi.inputOptions).toEqual(['-vaapi_device', '/dev/dri/renderD128']);
    expect(planned.h264_vaapi.outputOptions).toEqual([
      '-c:v',
      'h264_vaapi',
      ...base,
      '-g',
      '256',
      '-rc_mode',
      'CQP',
      '-qp',
      '23',
      ...end,
      `${scale},format=nv12,hwupload`,
    ]);
    expect(planned.h264_amf.outputOptions).toEqual([
      '-c:v',
      'h264_amf',
      ...base,
      '-g',
      '256',
      '-quality',
      'speed',
      '-rc',
      'cqp',
      '-qp_i',
      '23',
      '-qp_p',
      '23',
      '-pix_fmt',
      'nv12',
      ...end,
      scale,
    ]);
  });

  it('writes hardware-commands.json for the desktop qualification when asked', () => {
    const folder = process.env.FRAMELEAF_PINNED_MEDIA;
    if (folder) {
      const at = (settings: Partial<typeof defaults.ffmpeg>, video = sdr) => ({
        ...hardware(settings, video),
        ...hardware({ ...settings, targetVideoCodec: VideoCodec.Hevc }, video),
        ...hardware({ ...settings, targetVideoCodec: VideoCodec.Av1 }, video),
      });
      const commands = {
        better: at({ crf: 20 }),
        smaller: at({ crf: 34 }),
        betterCapped: at({ crf: 20, maxBitrate: '20M' }),
        smallerCapped: at({ crf: 34, maxBitrate: '20M' }),
        tonemap: at({}, hdr),
      };
      writeFileSync(join(folder, 'hardware-commands.json'), JSON.stringify(commands, null, 2));
    }
  });
});
