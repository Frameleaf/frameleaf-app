// FL-105 / FL-408: the bundled worker's container × codec matrix, encoded for real with this
// machine's ffmpeg from a tiny synthetic master and read back with ffprobe.
import assert from 'node:assert/strict';
import { REFRAME_PROFILE } from './bundled-worker-reframe.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createWorkerClient } from './bundled-worker-client.mjs';
import { executeBundledClaim } from './bundled-worker-executor.mjs';
import {
  BUNDLED_FORMATS,
  EMBEDDED_PROFILE,
  SIDECAR_PROFILE,
  audioPlan,
  encodeArgs,
  formatMismatch,
  listedNames,
  probeExportMatrix,
  probeMedia,
  readableVideo,
  runFfmpeg,
  streamSeconds,
} from './bundled-worker-formats.mjs';
import { BundledRefusal, bundledRecipe, sealedCaptions } from './bundled-worker-recipe.mjs';
import { prepareSidecarPlan } from '../runtime/subtitle-sidecar.mjs';

const execFileAsync = promisify(execFile);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ASSET = '22222222-2222-4222-8222-222222222222';
const SRT = '1\n00:00:00,100 --> 00:00:00,600\nHello\n';
const MEDIA = Buffer.from('the granted source bytes');

const encoders = listedNames((await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'])).stdout);
const muxers = listedNames((await execFileAsync('ffmpeg', ['-hide_banner', '-muxers'])).stdout);
const filters = listedNames((await execFileAsync('ffmpeg', ['-hide_banner', '-filters'])).stdout);
const writable = (format) =>
  muxers.has(format.muxer) && format.encoders.some((name) => name === 'copy' || encoders.has(name));

let folder;
let master;
let srt;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'fl105-matrix-'));
  master = path.join(folder, 'master.mp4');
  srt = path.join(folder, 'captions.srt');
  await writeFile(srt, SRT);
  // The engine's master: 1 s of 320×180 H.264 at 30 fps with stereo 48 kHz AAC.
  await execFileAsync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
    '-ac', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', master,
  ]);
});
after(async () => {
  await rm(folder, { recursive: true, force: true });
});

const near = (actual, expected, tolerance) =>
  assert.ok(Math.abs(Number(actual) - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

describe('bundled worker formats: every combination, encoded and probed', () => {
  for (const [id, format] of Object.entries(BUNDLED_FORMATS)) {
    for (const captions of format.kind === 'video' ? [false, true] : [false]) {
      it(`${id}${captions ? ' with a caption track' : ''}`, { skip: !writable(format) && `this ffmpeg cannot write ${id}` }, async () => {
        const output = path.join(folder, `${id}${captions ? '-captions' : ''}${format.extension}`);
        const encoder = format.encoders.find((name) => name === 'copy' || encoders.has(name));
        const masterAudio = (await probeMedia(master)).streams.find((stream) => stream.codec_type === 'audio');
        const audio = audioPlan(format, masterAudio, encoders);
        await runFfmpeg(encodeArgs({ input: master, output, format, encoder, quality: 'low', audio, ...(captions && { subtitles: srt }) }));
        const probed = await probeMedia(output);
        const width = format.kind === 'video' ? 320 : undefined;
        assert.equal(formatMismatch(format, probed, { width, height: width && 180, audio: true, textTrack: captions }), null);

        const video = probed.streams.find((stream) => stream.codec_type === 'video');
        const sound = probed.streams.find((stream) => stream.codec_type === 'audio');
        const text = probed.streams.find((stream) => stream.codec_type === 'subtitle');
        if (format.kind === 'video') {
          assert.equal(video.codec_name, format.codec);
          near(video.duration, 1, 0.05);
          if (format.codec === 'prores') {
            assert.equal(video.pix_fmt, 'yuv422p10le');
            assert.equal(video.profile, 'Standard');
          } else {
            assert.equal(video.pix_fmt, 'yuv420p');
          }
        } else {
          assert.equal(video, undefined);
        }
        assert.equal(sound.channels, 2);
        assert.equal(Number(sound.sample_rate), 48_000);
        near(sound.duration, 1, 0.1);
        if (captions) {
          assert.equal(text.codec_name, format.textTrack);
          assert.equal(text.tags?.language ?? 'und', 'und'); // Matroska and MOV omit an undetermined language
          assert.equal(text.disposition.default, 1);
          // The track decodes back to the same cue the server sealed, timed against the picture: Matroska
          // shifts every stream by a copied AAC track's priming (21 ms), so the cue's absolute time moves
          // with the video and only its offset from the first frame is meaningful.
          const { stdout } = await execFileAsync('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:s:0', '-c:s', 'srt', '-f', 'srt', 'pipe:1']);
          const cue = /(\d\d):(\d\d):(\d\d),(\d{3}) --> (\d\d):(\d\d):(\d\d),(\d{3})\r?\nHello/.exec(stdout);
          assert.ok(cue, `no "Hello" cue in ${JSON.stringify(stdout)}`);
          const seconds = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
          const { stdout: startTime } = await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', output]);
          const pictureStart = Number(startTime.trim()) || 0;
          near(seconds(...cue.slice(1, 5)) - pictureStart, 0.1, 0.002);
          near(seconds(...cue.slice(5, 9)) - pictureStart, 0.6, 0.002);
        } else {
          assert.equal(text, undefined);
        }
      });
    }
  }

  it('picks Opus for 48 kHz WebM sound and refuses a rate neither Opus nor Vorbis can keep', () => {
    const webm = BUNDLED_FORMATS['webm-vp9'];
    assert.equal(audioPlan(webm, { sample_rate: '48000' }, new Set(['libopus'])).encoder, 'libopus');
    assert.equal(audioPlan(webm, { sample_rate: '44100' }, new Set(['libopus', 'libvorbis'])).encoder, 'libvorbis');
    assert.match(audioPlan(webm, { sample_rate: '44100' }, new Set(['libopus'])).refusal, /44100 Hz.*MKV or MP4/);
    assert.deepEqual(audioPlan(BUNDLED_FORMATS['mkv-vp9'], { sample_rate: '44100' }, new Set()).args, ['-c:a', 'copy']);
    assert.deepEqual(audioPlan(BUNDLED_FORMATS['mov-prores-422'], { sample_rate: '48000' }, new Set()).args, ['-c:a', 'pcm_s16le']);
    assert.deepEqual(audioPlan(webm, null, new Set()).args, []);
    // The engine copies an untouched WAV's PCM into its master: MP4 and M4A get AAC, MOV/MKV keep it.
    const pcm = { codec_name: 'pcm_s16le', sample_rate: '48000' };
    assert.deepEqual(audioPlan(BUNDLED_FORMATS['mp4-hevc'], pcm, new Set()).args, ['-c:a', 'aac', '-b:a', '320k']);
    assert.equal(audioPlan(BUNDLED_FORMATS['audio-aac'], pcm, new Set()).encoder, 'aac');
    assert.deepEqual(audioPlan(BUNDLED_FORMATS['audio-aac'], { ...pcm, codec_name: 'aac' }, new Set()).args, ['-c:a', 'copy']);
    assert.deepEqual(audioPlan(BUNDLED_FORMATS['mkv-vp9'], pcm, new Set()).args, ['-c:a', 'copy']);
  });

  it('reads Matroska durations from their tag', () => {
    assert.equal(streamSeconds({ tags: { DURATION: '00:00:04.021000000' } }), 4.021);
    assert.equal(streamSeconds({ duration: '2.5' }), 2.5);
    assert.equal(streamSeconds({}), null);
  });

  it('FL-2511 converts what the engine cannot open, whatever its sound', { skip: !encoders.has('libx265') && 'this ffmpeg has no HEVC' }, async () => {
    const make = async (name, ...codecs) => {
      const file = path.join(folder, name);
      await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30:d=0.5', '-f', 'lavfi', '-i', 'sine=d=0.5:r=48000', ...codecs, file]);
      const read = await readableVideo(file);
      const times = async (of) =>
        (await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', of])).stdout
          .split('\n').map(Number).sort((a, b) => a - b).map((time) => time.toFixed(3));
      // Opus sound starts before zero; that must not move the pictures.
      if (!name.endsWith('.avi')) assert.deepEqual(await times(read), await times(file));
      const { streams, format } = await probeMedia(read);
      return [read === file, format.format_name.split(',')[0], ...streams.map((stream) => stream.codec_name)];
    };
    const h265 = ['-c:v', 'libx265', '-x265-params', 'log-level=error'];
    assert.deepEqual(await make('opus.mkv', ...h265, '-c:a', 'libopus'), [false, 'mov', 'h264', 'pcm_s24le']);
    assert.deepEqual(await make('flac.mkv', ...h265, '-c:a', 'flac'), [false, 'mov', 'h264', 'pcm_s24le']);
    assert.deepEqual(await make('aac.mp4', ...h265, '-c:a', 'aac'), [false, 'mov', 'h264', 'aac']);
    assert.deepEqual(await make('old.avi', '-c:v', 'libx264', '-c:a', 'mp3'), [false, 'mov', 'h264', 'mp3']);
    assert.deepEqual(await make('plain.mkv', '-c:v', 'libx264', '-c:a', 'libopus'), [true, 'matroska', 'h264', 'opus']);
  });

  it('FL-2511 takes the main sound of a disc, as the playback copy on the server does', { skip: !encoders.has('dca') && 'this ffmpeg writes no DTS' }, async () => {
    const file = path.join(folder, 'dts.ts');
    // prettier-ignore
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30:d=1', '-f', 'lavfi', '-i', 'sine=d=1:r=48000',
      '-map', '0', '-map', '1', '-map', '1', '-c:v', 'libx264', '-c:a:0', 'ac3', '-b:a:0', '192k', '-c:a:1', 'dca', '-strict', '-2', '-b:a:1', '768k', '-ac', '2',
      '-disposition:a', '0', file,
    ]);
    const main = (await probeMedia(file)).streams.filter((stream) => stream.codec_type === 'audio');
    assert.deepEqual(main.map((stream) => [stream.codec_name, stream.disposition.default, Number(stream.bit_rate) > 500_000]), [['ac3', 0, false], ['dts', 0, true]]);
    // The commentary could be copied into the MOV as it is; the DTS sound becomes PCM there.
    assert.deepEqual((await probeMedia(await readableVideo(file))).streams.map((stream) => stream.codec_name), ['h264', 'pcm_s24le']);
  });

  it('FL-2511 ends an ffmpeg whose file stops growing, not one that takes long', { skip: process.platform === 'win32' }, async () => {
    const script = async (name, body) => {
      const file = path.join(folder, name);
      await writeFile(file, `#!/bin/sh\n${body}\n`);
      await chmod(file, 0o755);
      return file;
    };
    const out = path.join(folder, 'grows');
    const stuck = await script('stuck', 'echo x > "$1"; exec sleep 30');
    await assert.rejects(runFfmpeg([out], { ffmpeg: stuck, stallMs: 300 }), /stopped making progress/);
    await runFfmpeg([out], { ffmpeg: await script('slow', 'for i in 1 2 3 4 5 6 7 8; do echo x >> "$1"; sleep 0.1; done'), stallMs: 400 });
  });

  it('FL-2511 gives up on a clip whose copy got stuck, instead of encoding it for another hour', { skip: process.platform === 'win32' }, async () => {
    const ffmpeg = path.join(folder, 'stuck-copy');
    await writeFile(ffmpeg, '#!/bin/sh\necho call >> "$0.calls"\nexec sleep 30\n');
    await chmod(ffmpeg, 0o755);
    const probe = async () => ({ streams: [{ codec_type: 'video', codec_name: 'h264', index: 0 }], format: { format_name: 'mpegts', start_time: '1.4' } });
    await assert.rejects(readableVideo(path.join(folder, 'camcorder'), { probe, ffmpeg, stallMs: 300 }), { code: 'STALLED' });
    assert.equal(await readFile(`${ffmpeg}.calls`, 'utf8'), 'call\n');
  });

  it('FL-2511 starts a clip at its first picture, as the editor does', { skip: !encoders.has('libx265') && 'this ffmpeg has no HEVC' }, async () => {
    const h265 = ['-c:v', 'libx265', '-x265-params', 'log-level=error', '-c:a', 'aac'];
    const h264 = ['-c:v', 'libx264', '-c:a', 'aac'];
    const packets = async (file, kind) => {
      // prettier-ignore
      const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', kind, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
      return stdout.split('\n').map(Number.parseFloat).filter(Number.isFinite).sort((a, b) => a - b);
    };
    for (const [name, picture, ...args] of [
      ['phone.ts', 'encoded', ...h265],
      ['hour.ts', 'encoded', ...h265, '-output_ts_offset', '3600'],
      ['disc.mpg', 'encoded', '-c:v', 'mpeg2video', '-c:a', 'mp2'],
      ['disc.vob', 'encoded', '-c:v', 'mpeg2video', '-c:a', 'pcm_dvd'],
      ['camcorder.ts', 'copied', ...h264],
      ['camcorder.mts', 'copied', ...h264, '-f', 'mpegts', '-mpegts_m2ts_mode', '1'],
      ['late.mkv', 'copied', ...h264, '-output_ts_offset', '1.5'],
      ['late.mov', 'encoded', ...h265, '-output_ts_offset', '1.5'],
    ]) {
      const file = path.join(folder, name);
      // prettier-ignore
      await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30:d=1', '-f', 'lavfi', '-i', 'sine=d=1:r=48000', ...args, file]);
      const read = await readableVideo(file);
      const [before, after, sound, soundAfter] = [await packets(file, 'v'), await packets(read, 'v'), await packets(file, 'a'), await packets(read, 'a')];
      assert.ok(before[0] > 0.4, `${name} starts late`);
      assert.ok(after[0] >= 0 && after[0] < 0.04, `${name} starts at ${after[0]}`);
      // The picture and the sound move together.
      assert.ok(Math.abs(after[0] - soundAfter[0] - (before[0] - sound[0])) < 0.002, `${name} keeps its sound in time`);
      assert.equal(after.length, 30, name);
      const size = async (of) => (await execFileAsync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=has_b_frames', '-of', 'csv=p=0', of])).stdout.trim();
      if (picture === 'copied') assert.notEqual(Number.parseInt(await size(read)), 0, `${name} is not encoded again`);
    }
  });

  it('FL-2511 keeps the sound the film uses, whatever other sound track is in the file', { skip: !encoders.has('libx265') && 'this ffmpeg has no HEVC' }, async () => {
    // The second track as an iPhone 16 writes its spatial sound: a sample entry ffmpeg has no decoder for.
    const make = async (name, unknown, ...dispositions) => {
      const file = path.join(folder, name);
      // prettier-ignore
      await execFileAsync('ffmpeg', [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=64x64:r=30:d=0.5', '-f', 'lavfi', '-i', 'sine=d=0.5:r=48000', '-f', 'lavfi', '-i', 'anoisesrc=d=0.5:r=48000',
        '-map', '0', '-map', '1', '-map', '2', '-c:v', 'libx265', '-x265-params', 'log-level=error', '-c:a', 'aac', '-b:a:0', '64k', '-b:a:1', '256k', '-ac:a:1', '2',
        ...dispositions.flatMap((value, index) => [`-disposition:a:${index}`, value]), file,
      ]);
      const bytes = await readFile(file);
      let at = 0;
      for (let track = 0; track <= 2; track++) {
        at = bytes.indexOf('stsd', at + 1);
        if (!unknown.includes(track)) continue;
        bytes.write('apac', at + 16, 'latin1');
        bytes.write('dapa', bytes.indexOf('esds', at), 'latin1');
      }
      await writeFile(file, bytes);
      const read = await readableVideo(file);
      assert.notEqual(read, file);
      return (await probeMedia(read)).streams.map((stream) => `${stream.codec_name} ${stream.channels ?? ''}`.trim());
    };
    assert.deepEqual(await make('spatial.mp4', [2], 'default', '0'), ['h264', 'aac 1']);
    // Marked as a default too, and with the higher bitrate.
    assert.deepEqual(await make('both.mp4', [2], 'default', 'default'), ['h264', 'aac 1']);
    assert.deepEqual(await make('first.mp4', [1], 'default', '0'), ['h264', 'aac 2']);
    // Two ordinary tracks: the one the engine takes from the original.
    assert.deepEqual(await make('two.mp4', [], '0', 'default'), ['h264', 'aac 2']);
    // Nothing ffmpeg can decode: the engine judges the sound, the pictures are still readable.
    assert.equal((await make('only.mp4', [1, 2], 'default', '0'))[0], 'h264');
  });

  it('names the container a file really is', () => {
    const mp4 = BUNDLED_FORMATS['mp4-h264'];
    const streams = [{ codec_type: 'video', codec_name: 'h264', width: 2, height: 2 }];
    assert.match(formatMismatch(mp4, { streams, format: { format_name: 'matroska,webm' } }), /not mp4/);
    assert.equal(formatMismatch(mp4, { streams, format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' } }), null);
    assert.match(formatMismatch(BUNDLED_FORMATS['mkv-vp9'], { streams, format: { format_name: 'matroska,webm' } }), /vp9/);
  });
});

describe('bundled worker admission evidence', () => {
  it('advertises exactly the combinations it wrote and read back, with caption profiles', async () => {
    const evidence = await probeExportMatrix({ master });
    for (const [id, format] of Object.entries(BUNDLED_FORMATS)) {
      if (writable(format)) {
        assert.ok(evidence.formats.includes(id), `${id} is advertised (${evidence.refused[id] ?? ''})`);
        assert.ok(evidence.formats.includes(format.container));
      } else {
        assert.ok(!evidence.formats.includes(id), `${id} is not advertised`);
        assert.ok(evidence.refused[id], `${id} says why not`);
      }
    }
    assert.ok(evidence.codecs.includes('webcodecs-avc') && evidence.codecs.includes('aac'));
    if (encoders.has('libx265')) assert.equal(evidence.writers['mp4-hevc'], 'libx265');
    if (encoders.has('prores_ks')) assert.equal(evidence.writers['mov-prores-422'], 'prores_ks');
    assert.equal(evidence.writers['mkv-h264'], 'copy');
    for (const track of ['mov_text', 'subrip', 'webvtt']) assert.ok(evidence.codecs.includes(track), track);
    assert.ok(evidence.formats.includes(SIDECAR_PROFILE) && evidence.formats.includes(EMBEDDED_PROFILE));
    // FL-563: vertical and square exports are offered with its video writers.
    assert.ok(evidence.formats.includes(REFRAME_PROFILE));
    // Never 10-bit AV1 or ProRes 422 HQ: the bundled worker writes 10-bit only as an HDR master (FL-107).
    for (const id of ['webm-av1', 'prores-422-hq']) assert.ok(!evidence.formats.includes(id));
    if (encoders.has('libx265') && filters.has('zscale')) {
      assert.ok(evidence.formats.includes('mp4-hevc-main10'));
      for (const transfer of ['pq', 'hlg']) {
        assert.ok(evidence.formats.includes(`mp4-hevc-main10+${transfer}`), evidence.refused[`mp4-hevc-main10+${transfer}`]);
        assert.equal(evidence.writers[`mp4-hevc-main10+${transfer}`], 'libx265');
      }
      assert.deepEqual(evidence.colorPrecision, { maxBitDepth: 10, hdr10: true, dolbyVision: false });
    } else {
      assert.ok(!evidence.formats.includes('mp4-hevc-main10'));
      assert.equal(evidence.colorPrecision, null);
    }
    // The server accepts at most 32 format tokens per session.
    assert.ok(evidence.formats.length <= 32, `${evidence.formats.length} format tokens`);
  });

  it('does not advertise a format whose encoder this ffmpeg lacks, and says why', async () => {
    // An ffmpeg that lists no libx265 and no ProRes encoder.
    const wrapper = path.join(folder, 'ffmpeg-without-x265');
    await writeFile(
      wrapper,
      `#!/bin/sh\nif [ "$2" = "-encoders" ]; then ffmpeg "$@" | grep -v -e libx265 -e prores_ks; exit 0; fi\nexec ffmpeg "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    const evidence = await probeExportMatrix({ master, ffmpeg: wrapper });
    for (const id of ['mp4-hevc', 'mov-hevc', 'mkv-hevc', 'mov-prores-422']) {
      assert.ok(!evidence.formats.includes(id), id);
      assert.match(evidence.refused[id], /no (libx265|prores_ks) encoder/);
    }
    assert.ok(!evidence.codecs.includes('libx265'));
    assert.ok(evidence.formats.includes('mkv-h264'));
    // No HDR master without the HEVC Main10 encoder (FL-107).
    assert.ok(!evidence.formats.some((id) => id.startsWith('mp4-hevc-main10')));
    assert.equal(evidence.colorPrecision, null);
    assert.match(evidence.refused['mp4-hevc-main10+pq'], /no libx265 encoder/);
  });

  it('offers no HDR master when this ffmpeg cannot convert to BT.2020 (no zscale)', async () => {
    const wrapper = path.join(folder, 'ffmpeg-without-zscale');
    await writeFile(
      wrapper,
      `#!/bin/sh\nif [ "$2" = "-filters" ]; then ffmpeg "$@" | grep -v zscale; exit 0; fi\nexec ffmpeg "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    const evidence = await probeExportMatrix({ master, ffmpeg: wrapper });
    assert.ok(!evidence.formats.some((id) => id.startsWith('mp4-hevc-main10')));
    assert.equal(evidence.colorPrecision, null);
    assert.match(evidence.refused['mp4-hevc-main10+hlg'], /zscale/);
    if (encoders.has('libx265')) assert.ok(evidence.formats.includes('mp4-hevc'), 'SDR HEVC is unaffected');
  });
});

/* ------------------------------------------------------------------ */
/* Executor, end to end through ffmpeg                                  */
/* ------------------------------------------------------------------ */

const captionGraph = () => ({
  metadata: { width: 320, height: 180, fps: 30, frameRate: { num: 30, den: 1 } },
  duration: 1,
  timeline: {
    tracks: [{ id: 'v1' }, { id: 'a1' }, { id: 's1' }],
    items: [
      { id: 'v', trackId: 'v1', type: 'video', mediaId: ASSET, from: 0, durationInFrames: 30 },
      { id: 'a', trackId: 'a1', type: 'audio', mediaId: ASSET, from: 0, durationInFrames: 30 },
      {
        id: 'c',
        trackId: 's1',
        type: 'subtitle',
        from: 0,
        durationInFrames: 30,
        source: { type: 'subtitle-import' },
        cues: [{ id: 'q', startSeconds: 0.1, endSeconds: 0.6, text: 'Hello' }],
      },
    ],
    transitions: [],
  },
});

const sealOf = (graph) => {
  const plan = prepareSidecarPlan({ tracks: graph.timeline.tracks, items: graph.timeline.items, fps: 30, frameRate: { num: 30, den: 1 } });
  return { plan, seal: { expectedSrtSha256: sha256(plan.content), sizeInBytes: String(Buffer.byteLength(plan.content)), cueCount: plan.cueCount } };
};

const claimFor = (format, extra = {}) => {
  const operationId = randomUUID();
  const graph = captionGraph();
  return {
    operationId,
    kind: 'studio_export',
    claimToken: randomUUID(),
    leaseMs: 90_000,
    attempt: 1,
    artifactInputDigest: 'b'.repeat(64),
    snapshot: {
      timing: { cadence: '30/1', timeBase: '1/30000', sources: [] },
      contract: { video: { minBitDepth: 8, transfer: null }, audio: { policy: 'preserve', channels: 2, channelLayout: 'stereo', sampleRate: 48_000 } },
      studio: { graph, resources: [] },
    },
    settings: { format, color: 'preserve', resolution: '720p', quality: 'low', audio: 'preserve', subtitleMode: 'burn', ...extra },
    checkpoints: [],
    inputs: [
      {
        inputId: `library-asset:${ASSET}`,
        kind: 'library-asset',
        resourceId: ASSET,
        checksum: sha256(MEDIA),
        url: `/api/render-workers/operations/${operationId}/inputs/grant.token`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ],
    limits: { maxWallClockMs: null, maxOutputBytes: null },
  };
};

const fakeServer = async (claim) => {
  const calls = [];
  const uploads = [];
  const root = `/api/render-workers/operations/${claim.operationId}`;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const route = request.url.split('?')[0];
    const body = Buffer.concat(chunks);
    calls.push({ route, body: request.method === 'POST' && body.length > 0 ? JSON.parse(body) : null });
    response.setHeader('Content-Type', 'application/json');
    if (route === `${root}/heartbeat`) return response.end(JSON.stringify({ leaseExtended: true, leaseMs: 90_000 }));
    if (route.startsWith(`${root}/inputs/`)) return response.end(MEDIA);
    if (route === `${root}/artifacts/0`) uploads.push({ query: new URL(request.url, 'http://x').searchParams, body });
    response.end(JSON.stringify({ accepted: true, refusal: null }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, uploads, close: () => new Promise((resolve) => server.close(resolve)) };
};

/** A renderer that "renders" the synthetic master, at whatever size the recipe asked for. */
const masterRenderer = (renders = [], audioCodec = 'copy') => ({
  softwareRenderer: true,
  writers: undefined,
  encoders: [...encoders],
  async render(job) {
    renders.push(job);
    const { width, height } = job.settings.resolution;
    await runFfmpeg(['-v', 'error', '-y', '-i', master, '-vf', `scale=${width}:${height}`, '-c:v', 'libx264', '-c:a', audioCodec, '-f', 'mp4', job.outputPath]);
  },
});

const execute = async (claim, renderer = masterRenderer()) => {
  const server = await fakeServer(claim);
  const workRoot = await mkdtemp(path.join(folder, 'work-'));
  try {
    const client = createWorkerClient({ serverUrl: server.url, sessionToken: 'session-token' });
    const result = await executeBundledClaim(claim, { client, renderer, probe: (file) => probeMedia(file), workRoot, maxInputBytes: 1024 ** 3 });
    return { result, server };
  } finally {
    await server.close();
    await rm(workRoot, { recursive: true, force: true });
  }
};

const uploadedProbe = async (upload, extension) => {
  const file = path.join(folder, `${randomUUID()}${extension}`);
  await writeFile(file, upload.body);
  return probeMedia(file);
};

describe('bundled worker executor: formats, sound and captions', () => {
  for (const format of ['mkv-vp9', 'mov-prores-422', 'webm-av1-sdr', 'mp4-hevc', 'mov-h264']) {
    it(`renders ${format} through its second pass and uploads what it promised`, { skip: !writable(BUNDLED_FORMATS[format]) }, async () => {
      const claim = claimFor(format);
      const renders = [];
      const { result, server } = await execute(claim, masterRenderer(renders));
      assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
      assert.equal(server.uploads.length, 1);
      const probed = await uploadedProbe(server.uploads[0], BUNDLED_FORMATS[format].extension);
      assert.equal(probed.streams.find((stream) => stream.codec_type === 'video').codec_name, BUNDLED_FORMATS[format].codec);
      assert.equal(server.uploads[0].query.get('checksum'), sha256(server.uploads[0].body));
      // A re-encoded format starts from a high-bitrate master; a stream copy from the requested quality.
      const expectedBitrate = BUNDLED_FORMATS[format].encoders[0] === 'copy' ? 2_500_000 : 20_000_000;
      assert.equal(renders[0].settings.videoBitrate, expectedBitrate);
    });
  }

  for (const format of ['audio-mp3', 'audio-aac', 'audio-wav']) {
    it(`exports ${format} as one sound stream with no picture`, { skip: !writable(BUNDLED_FORMATS[format]) }, async () => {
      const claim = claimFor(format, { subtitleMode: undefined });
      delete claim.settings.subtitleMode;
      const renders = [];
      const { result, server } = await execute(claim, masterRenderer(renders));
      assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
      assert.deepEqual(renders[0].settings.resolution, { width: 256, height: 144 });
      const probed = await uploadedProbe(server.uploads[0], BUNDLED_FORMATS[format].extension);
      assert.deepEqual(probed.streams.map((stream) => stream.codec_type), ['audio']);
      assert.equal(probed.streams[0].codec_name, BUNDLED_FORMATS[format].codec);
      assert.equal(probed.streams[0].channels, 2);
      near(probed.streams[0].duration, 1, 0.1);
    });
  }

  it('encodes AAC when the engine copied a source PCM track into its master', async () => {
    for (const format of ['audio-aac', 'mp4-hevc']) {
      if (!writable(BUNDLED_FORMATS[format])) continue;
      const claim = claimFor(format);
      if (format === 'audio-aac') delete claim.settings.subtitleMode;
      const { result, server } = await execute(claim, masterRenderer([], 'pcm_s16le'));
      assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
      const probed = await uploadedProbe(server.uploads[0], BUNDLED_FORMATS[format].extension);
      assert.equal(probed.streams.find((stream) => stream.codec_type === 'audio').codec_name, 'aac');
    }
  });

  it('refuses a sound-only export of a silent project', async () => {
    const claim = claimFor('audio-wav');
    delete claim.settings.subtitleMode;
    claim.snapshot.contract.audio = null;
    const { result, server } = await execute(claim);
    assert.equal(result.code, 'no_audio');
    assert.match(server.calls.find((call) => call.route.endsWith('/fail')).body.error, /no sound/);
  });

  it('uploads the sealed SRT as the sidecar sibling and keeps captions out of the picture', async () => {
    const claim = claimFor('mkv-h264', { subtitleMode: 'sidecar' });
    const { plan, seal } = sealOf(claim.snapshot.studio.graph);
    claim.settings.subtitleSeal = seal;
    claim.snapshot.contract.subtitles = seal;
    const renders = [];
    const { result, server } = await execute(claim, masterRenderer(renders));
    assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
    assert.equal(renders[0].settings.subtitleMode, 'off');
    assert.deepEqual(server.uploads.map((upload) => upload.query.get('role')), [null, 'subtitle']);
    const [, sibling] = server.uploads;
    assert.equal(sibling.body.toString('utf8'), plan.content);
    assert.equal(sibling.query.get('checksum'), seal.expectedSrtSha256);
    assert.equal(sibling.query.get('sizeInBytes'), seal.sizeInBytes);
  });

  for (const format of ['mp4-h264', 'mov-h264', 'mkv-vp9', 'webm-vp9']) {
    it(`embeds the sealed captions as ${format}'s own text track`, { skip: !writable(BUNDLED_FORMATS[format]) }, async () => {
      const claim = claimFor(format, { subtitleMode: 'embedded' });
      const target = BUNDLED_FORMATS[format];
      const { seal } = sealOf(claim.snapshot.studio.graph);
      claim.settings.embeddedSubtitleSeal = { container: target.container, codec: target.textTrack, source: seal };
      claim.snapshot.contract.embeddedSubtitles = claim.settings.embeddedSubtitleSeal;
      const renders = [];
      const { result, server } = await execute(claim, masterRenderer(renders));
      assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
      assert.equal(renders[0].settings.subtitleMode, 'off');
      assert.equal(server.uploads.length, 1);
      const probed = await uploadedProbe(server.uploads[0], target.extension);
      const text = probed.streams.filter((stream) => stream.codec_type === 'subtitle');
      assert.equal(text.length, 1);
      assert.equal(text[0].codec_name, target.textTrack);
    });
  }

  it('refuses captions that no longer match their seal, and a track the container cannot carry', () => {
    const claim = claimFor('mkv-h264', { subtitleMode: 'sidecar' });
    claim.settings.subtitleSeal = { expectedSrtSha256: 'f'.repeat(64), sizeInBytes: '1' };
    assert.throws(() => bundledRecipe(claim, { drawsEffects: true }), { code: 'captions_changed' });
    const embedded = claimFor('webm-vp9', { subtitleMode: 'embedded' });
    embedded.settings.embeddedSubtitleSeal = { container: 'mp4', codec: 'mov_text', source: sealOf(embedded.snapshot.studio.graph).seal };
    assert.throws(() => bundledRecipe(embedded, { drawsEffects: true }), (error) => error instanceof BundledRefusal && error.code === 'subtitles_unsupported' && /WEBM/.test(error.message));
    const sound = claimFor('audio-mp3', { subtitleMode: 'burn' });
    assert.throws(() => bundledRecipe(sound, { drawsEffects: true }), { code: 'subtitles_unsupported' });
  });

  it('refuses a format its admission check did not verify', () => {
    const claim = claimFor('mp4-hevc');
    assert.throws(() => bundledRecipe(claim, { drawsEffects: true, writers: { 'mp4-h264': 'copy' } }), {
      code: 'unsupported_format',
    });
  });

  it('produces the same captions the server seals', async (t) => {
    let server;
    try {
      server = await import('../../server/dist/utils/studio-subtitle-sidecar.js');
    } catch {
      t.skip('build the server for the cross-check');
      return;
    }
    const graph = captionGraph();
    const seal = server.sealStudioSidecar(graph, { revisionDigest: 'a'.repeat(64), manifestDigest: 'b'.repeat(64), engineDigest: 'c'.repeat(40) });
    assert.equal(sealedCaptions(graph, undefined, { num: 30, den: 1 }, seal), server.buildStudioSidecarSemanticPlan(graph).content);
    const range = { inPoint: 6, outPoint: 30 };
    const ranged = server.sealStudioSidecar(graph, { revisionDigest: 'a'.repeat(64), manifestDigest: 'b'.repeat(64), engineDigest: 'c'.repeat(40) }, range);
    assert.equal(sealedCaptions(graph, range, { num: 30, den: 1 }, ranged), server.buildStudioSidecarSemanticPlan(graph, range).content);
  });
});
