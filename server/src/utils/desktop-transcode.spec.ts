import { describe, expect, it } from 'vitest';
import {
  DESKTOP_TRANSCODE_HARDWARE_ENCODERS,
  DESKTOP_TRANSCODE_HW_FAILURE_CODE,
  DESKTOP_TRANSCODE_MIN_OUTPUT_BYTES,
  DESKTOP_TRANSCODE_PRESENCE_MS,
  desktopMayTranscode,
  desktopTranscodeMaxOutputBytes,
  desktopTranscodeOutputProblem,
  desktopTranscodeRefusal,
  hasDesktopForTranscode,
  selectDesktopHardwareVideoEncoder,
  stripDesktopHardwareTranscodeArgsToSoftware,
  validateDesktopHardwareTranscodeArgs,
} from 'src/utils/desktop-transcode.js';

const ownerId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const deviceId = '33333333-3333-4333-8333-333333333333';
const revisionId = '44444444-4444-4444-8444-444444444444';
const plain = {
  locked: false,
  spherical: false,
  cinemaRaw: false,
  dolbyVision: false,
  logConversion: false,
};
const policy = (household: { devices: string[]; transcodeDevices?: string[] }, enabled = [deviceId]) => ({
  version: 1 as const,
  accounts: {},
  household: { revisionId, ...household },
  transcodeEnabledDevices: enabled,
});

describe('desktopTranscodeRefusal', () => {
  it('allows an ordinary video', () => {
    expect(desktopTranscodeRefusal(plain)).toBeUndefined();
  });

  it.each([
    ['locked', 'locked'],
    ['spherical', 'spherical'],
    ['cinemaRaw', 'cinema-raw'],
    ['dolbyVision', 'dolby-vision'],
    ['logConversion', 'log-conversion'],
  ])('keeps %s on the server', (field, reason) => {
    expect(desktopTranscodeRefusal({ ...plain, [field]: true })).toBe(reason);
  });
});

describe('desktopMayTranscode', () => {
  const device = { id: deviceId, ownerId };

  it("takes its own account's video", () => {
    expect(desktopMayTranscode(policy({ devices: [] }), device, ownerId)).toBe(true);
  });

  it('takes nothing while the computer is off, even its own account or an old household entry', () => {
    const off = policy({ devices: [deviceId], transcodeDevices: [deviceId] }, []);
    expect(desktopMayTranscode(null, device, ownerId)).toBe(false);
    expect(desktopMayTranscode(off, device, ownerId)).toBe(false);
    expect(desktopMayTranscode(off, device, otherId)).toBe(false);
  });

  it("does not take another account's video as a household AI computer alone", () => {
    expect(desktopMayTranscode(policy({ devices: [deviceId] }), device, otherId)).toBe(false);
  });

  it("takes another account's video only on the household video list", () => {
    expect(desktopMayTranscode(policy({ devices: [deviceId], transcodeDevices: [deviceId] }), device, otherId)).toBe(
      true,
    );
  });

  it('ignores a video list entry that left the household', () => {
    expect(desktopMayTranscode(policy({ devices: [], transcodeDevices: [deviceId] }), device, otherId)).toBe(false);
  });
});

describe('hasDesktopForTranscode', () => {
  const now = Date.parse('2026-11-22T12:00:00.000Z');
  const seen = (age: number) => ({ devices: { [deviceId]: { ownerId, at: new Date(now - age).toISOString() } } });

  it('finds a desktop that asked recently', () => {
    expect(hasDesktopForTranscode(seen(1000), policy({ devices: [] }), ownerId, now)).toBe(true);
  });

  it('does not count a computer that is off', () => {
    expect(hasDesktopForTranscode(seen(1000), null, ownerId, now)).toBe(false);
    expect(hasDesktopForTranscode(seen(1000), policy({ devices: [] }, []), ownerId, now)).toBe(false);
  });

  it('does not wait for a desktop that went away', () => {
    expect(hasDesktopForTranscode(seen(DESKTOP_TRANSCODE_PRESENCE_MS), policy({ devices: [] }), ownerId, now)).toBe(
      false,
    );
  });

  it("does not count a desktop that may not take this owner's video", () => {
    expect(hasDesktopForTranscode(seen(1000), policy({ devices: [] }), otherId, now)).toBe(false);
  });
});

describe('desktopTranscodeMaxOutputBytes', () => {
  it('allows twice the source, with a floor for short clips', () => {
    expect(desktopTranscodeMaxOutputBytes(10)).toBe(DESKTOP_TRANSCODE_MIN_OUTPUT_BYTES);
    expect(desktopTranscodeMaxOutputBytes(4 * 1024 ** 3)).toBe(8 * 1024 ** 3);
  });
});

describe('desktopTranscodeOutputProblem', () => {
  const expected = {
    durationSeconds: 100,
    videoCodec: 'h264',
    shortSide: 720,
    aspect: 16 / 9,
    hasAudio: true,
    audioCodec: 'aac',
  };
  const info = (video: object = {}, duration = 100, audio: object[] = [{ codecName: 'aac' }]) =>
    ({
      format: { duration, bitrate: 1 },
      videoStreams: [{ width: 1280, height: 720, codecName: 'h264', ...video }],
      audioStreams: audio,
    }) as never;

  it('accepts the planned file, also when rotated', () => {
    expect(desktopTranscodeOutputProblem(info(), expected)).toBeUndefined();
    expect(desktopTranscodeOutputProblem(info({ width: 720, height: 1280 }), expected)).toBeUndefined();
  });

  it.each([
    ['video-codec', info({ codecName: 'hevc' })],
    ['dimensions', info({ width: 1920, height: 1080 })],
    ['aspect', info({ width: 960, height: 720 })],
    ['duration', info({}, 90)],
    ['audio-missing', info({}, 100, [])],
    ['audio-codec', info({}, 100, [{ codecName: 'mp3' }])],
  ])('refuses %s', (problem, output) => {
    expect(desktopTranscodeOutputProblem(output, expected)).toBe(problem);
  });

  it('refuses audio the plan does not include, and accepts a matching silent file', () => {
    const silent = { ...expected, hasAudio: false, audioCodec: null };
    expect(desktopTranscodeOutputProblem(info(), silent)).toBe('audio-unexpected');
    expect(desktopTranscodeOutputProblem(info({}, 100, []), silent)).toBeUndefined();
  });

  it('refuses a file with no picture', () => {
    expect(
      desktopTranscodeOutputProblem(
        { format: { duration: 100, bitrate: 1 }, videoStreams: [], audioStreams: [] },
        expected,
      ),
    ).toBe('no-video');
  });
});

describe('desktop-transcode hardware encoder whitelist & selection', () => {
  it('lists all 14 supported hardware encoders across VideoToolbox, NVENC, QSV, VA-API, and AMF', () => {
    expect([...DESKTOP_TRANSCODE_HARDWARE_ENCODERS]).toEqual([
      'h264_videotoolbox',
      'hevc_videotoolbox',
      'h264_nvenc',
      'hevc_nvenc',
      'av1_nvenc',
      'h264_qsv',
      'hevc_qsv',
      'av1_qsv',
      'h264_vaapi',
      'hevc_vaapi',
      'av1_vaapi',
      'h264_amf',
      'hevc_amf',
      'av1_amf',
    ]);
    expect(DESKTOP_TRANSCODE_HW_FAILURE_CODE).toBe('hardware_encode_failed');
  });

  it('selects the best matching hardware encoder reported by the desktop for H.264, HEVC, and AV1', () => {
    expect(selectDesktopHardwareVideoEncoder('h264', ['h264_videotoolbox', 'hevc_videotoolbox'])).toBe(
      'h264_videotoolbox',
    );
    expect(selectDesktopHardwareVideoEncoder('h265', ['h264_nvenc', 'hevc_nvenc'])).toBe('hevc_nvenc');
    expect(selectDesktopHardwareVideoEncoder('av1', ['h264_qsv', 'av1_qsv'])).toBe('av1_qsv');
    expect(selectDesktopHardwareVideoEncoder('av1', ['h264_videotoolbox', 'hevc_videotoolbox'])).toBeNull();
    expect(selectDesktopHardwareVideoEncoder('h264', [])).toBeNull();
  });

  it('accepts valid hardware transcode args matching reported desktop encoders', () => {
    expect(
      validateDesktopHardwareTranscodeArgs(['-c:v', 'hevc_videotoolbox', '-q:v', '65'], ['hevc_videotoolbox']),
    ).toEqual({ ok: true, encoder: 'hevc_videotoolbox' });

    expect(
      validateDesktopHardwareTranscodeArgs(
        [
          '-vaapi_device',
          '/dev/dri/renderD128',
          '-c:v',
          'h264_vaapi',
          '-vf',
          'format=nv12,hwupload,scale_vaapi=w=1280:h=-2',
        ],
        ['h264_vaapi'],
      ),
    ).toEqual({ ok: true, encoder: 'h264_vaapi' });
  });

  it('rejects unreported hardware encoders, arbitrary filters, network protocols, and unsafe container formats', () => {
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'h264_nvenc'], ['h264_videotoolbox'])).toEqual({
      ok: false,
      reason: 'encoder_not_available_on_desktop',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'libx264_custom'])).toEqual({
      ok: false,
      reason: 'unsupported_video_encoder',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'libx264', '-vf', 'movie=/etc/passwd'])).toEqual({
      ok: false,
      reason: 'disallowed_video_filter',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'libx264', '-vf', 'subtitles=/tmp/evil.srt'])).toEqual({
      ok: false,
      reason: 'disallowed_video_filter',
    });
    expect(
      validateDesktopHardwareTranscodeArgs(['-c:v', 'h264_vaapi', '-vf', 'scale=1280:-2'], ['h264_vaapi']),
    ).toEqual({
      ok: false,
      reason: 'unsafe_vaapi_filter',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-vaapi_device', '/etc/passwd'])).toEqual({
      ok: false,
      reason: 'invalid_vaapi_device',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'libx264', '-f', 'hls'])).toEqual({
      ok: false,
      reason: 'disallowed_container_format',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-i', 'https://evil.invalid/video.mp4'])).toEqual({
      ok: false,
      reason: 'disallowed_network_protocol',
    });
  });

  it('blocks all 6 security bypasses: reordered VAAPI filters, inline = flags, -lavfi/-filter:v:0, non-whitelisted filters, file:/lavfi: protocols, and non-whitelisted containers', () => {
    // 1. Filter flag BEFORE -c:v h264_vaapi cannot bypass VAAPI filter check
    expect(
      validateDesktopHardwareTranscodeArgs(['-vf', 'scale=1280:-2', '-c:v', 'h264_vaapi'], ['h264_vaapi']),
    ).toEqual({ ok: false, reason: 'unsafe_vaapi_filter' });

    // 2. Inline `=` form & codec/filter aliases (-c:v:0=, -codec:v, -filter:v:0, -lavfi, -filter_complex)
    expect(validateDesktopHardwareTranscodeArgs(['-c:v:0=libx264_custom'])).toEqual({
      ok: false,
      reason: 'unsupported_video_encoder',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-codec:v', 'h264_nvenc'], ['h264_videotoolbox'])).toEqual({
      ok: false,
      reason: 'encoder_not_available_on_desktop',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-filter:v:0', 'movie=/etc/passwd'])).toEqual({
      ok: false,
      reason: 'disallowed_video_filter',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-lavfi', 'drawtext=textfile=/etc/passwd'])).toEqual({
      ok: false,
      reason: 'disallowed_video_filter',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-filter_complex', '"[0:v]geq=lum=0[out]"'])).toEqual({
      ok: false,
      reason: 'disallowed_video_filter',
    });

    // 3. Disallowed protocols (file:, lavfi:, data:, pipe:, ftp:, gopher:)
    for (const proto of ['file:/etc/passwd', 'lavfi:testsrc', 'data:text/plain,abc', 'pipe:0']) {
      expect(validateDesktopHardwareTranscodeArgs(['-i', proto])).toEqual({
        ok: false,
        reason: 'disallowed_network_protocol',
      });
    }

    // 4. Container whitelist rejects tee / nut / avi / arbitrary muxers as well as hls / concat
    expect(validateDesktopHardwareTranscodeArgs(['-f', 'tee'])).toEqual({
      ok: false,
      reason: 'disallowed_container_format',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-f=nut'])).toEqual({
      ok: false,
      reason: 'disallowed_container_format',
    });
    expect(validateDesktopHardwareTranscodeArgs(['-c:v', 'libx264', '-f', 'mp4'])).toEqual({
      ok: true,
      encoder: 'libx264',
    });

    // 5. VAAPI device inline = validation
    expect(validateDesktopHardwareTranscodeArgs(['-vaapi_device=/dev/sda1'])).toEqual({
      ok: false,
      reason: 'invalid_vaapi_device',
    });
  });

  it('strips hardware encoder, hwaccel, and VAAPI filter flags down to safe software fallback', () => {
    const stripped = stripDesktopHardwareTranscodeArgsToSoftware(
      {
        inputOptions: ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-vaapi_device', '/dev/dri/renderD128'],
        outputOptions: ['-c:v', 'h264_vaapi', '-vf', 'format=nv12,hwupload,scale_vaapi=w=1280:h=-2', '-c:a', 'aac'],
        twoPass: false,
        frameCount: 120,
      },
      'hevc',
    );
    expect(stripped.inputOptions).toEqual([]);
    expect(stripped.outputOptions).toEqual(['-c:v', 'libx265', '-c:a', 'aac']);

    const withSwScale = stripDesktopHardwareTranscodeArgsToSoftware(
      {
        inputOptions: [],
        outputOptions: ['-c:v', 'h264_nvenc', '-vf', 'scale=w=1280:h=-2', '-c:a', 'aac'],
        twoPass: false,
        frameCount: 120,
      },
      'av1',
    );
    expect(withSwScale.outputOptions).toEqual(['-c:v', 'libsvtav1', '-vf', 'scale=w=1280:h=-2', '-c:a', 'aac']);

    const withNvencAndVideotoolboxFlags = stripDesktopHardwareTranscodeArgsToSoftware(
      {
        inputOptions: ['-hwaccel', 'cuda'],
        outputOptions: [
          '-c:v',
          'hevc_nvenc',
          '-rc_mode',
          'vbr',
          '-preset',
          'p4',
          '-tune',
          'hq',
          '-cq',
          '21',
          '-spatial-aq',
          '1',
          '-temporal-aq',
          '1',
          '-allow_sw',
          '1',
          '-realtime',
          '0',
          '-c:a',
          'aac',
        ],
        twoPass: false,
        frameCount: 120,
      },
      'hevc',
    );
    expect(withNvencAndVideotoolboxFlags.inputOptions).toEqual([]);
    expect(withNvencAndVideotoolboxFlags.outputOptions).toEqual(['-c:v', 'libx265', '-c:a', 'aac']);
  });
});
