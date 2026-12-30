// FL-107: HDR10 and HLG masters on the bundled Studio worker: the recipe, the streaming encoder, the
// decode-back check, the admission probe and an edited export end to end through the executor and
// the container's ffmpeg (skipped only when this ffmpeg has no libx265 or no zscale).
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createWorkerClient } from './bundled-worker-client.mjs';
import { executeBundledClaim } from './bundled-worker-executor.mjs';
import { listedNames, probeMedia } from './bundled-worker-formats.mjs';
import {
  LUMA_MEAN_TOLERANCE,
  createLightMeter,
  hdrEvidenceToken,
  lumaGrid,
  probeHdrMasters,
  stalledError,
  sampledFrames,
  verifyHdrMaster,
  streamHdrMaster,
  writeHdrMaster,
  writeLight,
} from './bundled-worker-hdr.mjs';
import { BundledRefusal, bundledRecipe, hdrMasterOf } from './bundled-worker-recipe.mjs';
import { createEngineRenderer, signalRenderPlan } from './bundled-worker-renderer.mjs';
import { decodeMaster, measureContentLight, probeMaster, toRgb48 } from './hdr-master.mjs';

const execFileAsync = promisify(execFile);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ASSET = '33333333-3333-4333-8333-333333333333';
const MEDIA = Buffer.from('the granted source bytes');

const listed = async (kind) => {
  try {
    return listedNames((await execFileAsync('ffmpeg', ['-hide_banner', kind])).stdout);
  } catch {
    return new Set();
  }
};
const encoders = await listed('-encoders');
const filters = await listed('-filters');
const canMaster = encoders.has('libx265') && filters.has('zscale');
const skip = !canMaster && 'FFmpeg with libx265 and zscale unavailable';

const pqEncode = (nits) => {
  const m1 = 2610 / 16_384;
  const m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096;
  const c2 = (2413 / 4096) * 32;
  const c3 = (2392 / 4096) * 32;
  const y = Math.min(Math.max(nits / 10_000, 0), 1) ** m1;
  return ((c1 + c2 * y) / (1 + c3 * y)) ** m2;
};

const W = 64;
const H = 36;
const FPS = 30;
const FRAMES = 60;

/**
 * The "edit" the fake engine renders: a cut at frame 30 between two graded clips on the left, a
 * title whose highlight brightens frame by frame on the right, and a dissolve band in the middle.
 * Straight RGBA signal in the target transfer, as `window.freecut.renderFrameSignal` returns it.
 */
const editedFrame = (frame, transfer) => {
  const rgba = new Float32Array(W * H * 4);
  const signal = (nits) => (transfer === 'pq' ? pqEncode(nits) : Math.min(1, 0.5 * Math.sqrt(nits / 203) + 0.25));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let rgb;
      if (x < 24) rgb = frame < 30 ? [signal(400), signal(300), signal(120)] : [signal(80), signal(140), signal(260)];
      else if (x < 40) {
        const t = frame / (FRAMES - 1);
        rgb = [signal(100 * (1 - t) + 600 * t), signal(100), signal(100 * t)];
      } else rgb = y < H / 2 ? [signal(200 + 10 * frame), signal(200 + 10 * frame), signal(203)] : [signal(5), signal(5), signal(5)];
      rgba.set([...rgb, x >= 60 ? 0.5 : 1], (y * W + x) * 4);
    }
  }
  return { width: W, height: H, rgba };
};

const signalRenderer = ({ renders = [], signals = [], deterministic = true } = {}) => ({
  softwareRenderer: false,
  writers: { [hdrEvidenceToken('pq')]: 'libx265', [hdrEvidenceToken('hlg')]: 'libx265' },
  encoders: [...encoders],
  // The engine's ordinary render: only its sound is used for an HDR master.
  async render(job) {
    renders.push(job);
    const { width, height } = job.settings.resolution;
    const seconds = (job.bounds.outPoint - job.bounds.inPoint) / FPS;
    const result = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${FPS}:d=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
      '-ac', '2', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', '-f', 'mp4', job.outputPath,
    ]);
    assert.equal(result.status, 0, String(result.stderr));
  },
  async *renderSignalFrames({ bounds, target, files }) {
    signals.push({ bounds, target });
    assert.ok(files.has(ASSET), 'the signal render reads the granted media');
    for (let frame = bounds.inPoint; frame < bounds.outPoint; frame++) {
      const rendered = editedFrame(frame, target);
      if (!deterministic && signals.length > 1 && frame === bounds.inPoint) rendered.rgba[0] = 1;
      yield { width: rendered.width, height: rendered.height, rgb48: toRgb48(rendered) };
    }
  },
});

const hdrClaim = (transfer, overrides = {}) => {
  const operationId = randomUUID();
  const mastering = { maxNits: 1000, minNits: 0.005 };
  return {
    operationId,
    kind: 'studio_export',
    claimToken: randomUUID(),
    leaseMs: 90_000,
    attempt: 1,
    artifactInputDigest: 'c'.repeat(64),
    snapshot: {
      timing: { cadence: `${FPS}/1`, timeBase: '1/30000', sources: [] },
      contract: {
        video: {
          minBitDepth: 10,
          transfer: transfer === 'pq' ? 'smpte2084' : 'arib-std-b67',
          ...(transfer === 'pq' && { mastering }),
        },
        audio: { policy: 'preserve', channels: 2, channelLayout: 'stereo', sampleRate: 48_000 },
      },
      studio: {
        graph: {
          metadata: { width: W, height: H, fps: FPS, frameRate: { num: FPS, den: 1 }, colorManagement: { workingRange: 'hdr' } },
          timeline: {
            tracks: [{ id: 'v1' }, { id: 'a1' }],
            items: [
              { id: 'v', trackId: 'v1', type: 'video', mediaId: ASSET, from: 0, durationInFrames: FRAMES },
              { id: 'a', trackId: 'a1', type: 'audio', mediaId: ASSET, from: 0, durationInFrames: FRAMES },
              { id: 't', trackId: 'v1', type: 'text', text: 'Title', from: 10, durationInFrames: 30 },
            ],
            transitions: [],
          },
        },
        resources: [],
      },
    },
    settings: {
      format: 'mp4-hevc-main10',
      color: transfer === 'pq' ? 'hdr10' : 'preserve',
      resolution: '1080p',
      quality: 'high',
      audio: 'preserve',
      subtitleMode: 'burn',
      ...(transfer === 'pq' && { mastering }),
    },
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
    ...overrides,
  };
};

let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'fl107-hdr-worker-'));
});
after(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('HDR master recipe', () => {
  const writers = signalRenderer().writers;

  it('turns HDR10 and HLG claims into an HDR pass at the project size, with sound from the engine', () => {
    const pq = bundledRecipe(hdrClaim('pq'), { drawsEffects: true, writers });
    assert.equal(pq.pass, 'hdr');
    assert.deepEqual(pq.hdr, { transfer: 'pq', mastering: { maxNits: 1000, minNits: 0.005 }, cadence: '30/1' });
    assert.deepEqual(pq.dimensions, { width: W, height: H });
    assert.equal(pq.encoder, 'libx265');
    assert.equal(pq.target.codec, 'hevc');
    const hlg = bundledRecipe(hdrClaim('hlg'), { drawsEffects: true, writers });
    assert.deepEqual(hlg.hdr, { transfer: 'hlg', mastering: null, cadence: '30/1' });
    assert.notEqual(pq.configDigest, hlg.configDigest);
  });

  it('reads the transfer only from the sealed contract', () => {
    assert.equal(hdrMasterOf('mp4-hevc-main10', 'preserve', { video: { transfer: null } }), null);
    assert.equal(hdrMasterOf('mp4-hevc', 'hdr10', { video: { transfer: 'smpte2084' } }), null);
    assert.equal(hdrMasterOf('mp4-hevc-main10', 'hdr10', { video: { transfer: 'arib-std-b67' } }), null);
    assert.equal(hdrMasterOf('mp4-hevc-main10', 'preserve', { video: { transfer: 'smpte2084', mastering: { maxNits: 1, minNits: 0 } } }).transfer, 'pq');
  });

  const refusals = [
    ['a transfer its admission did not prove', 'hlg', (claim) => claim, { [hdrEvidenceToken('pq')]: 'libx265' }, 'unsupported_format', /HLG masters/],
    ['HDR10 without a mastering display', 'pq', (claim) => delete claim.snapshot.contract.video.mastering, writers, 'invalid_mastering', /mastering display/],
    ['a downscaled HDR master', 'pq', (claim) => (claim.snapshot.studio.graph.metadata = { ...claim.snapshot.studio.graph.metadata, width: 3840, height: 2160 }), writers, 'hdr_resolution', /project size/],
    ['HDR10 in an 8-bit format', 'pq', (claim) => (claim.settings.format = 'mp4-hevc'), writers, 'unsupported_color', /MP4 · HEVC Main10/],
    ['HLG sources in an 8-bit format', 'hlg', (claim) => (claim.settings.format = 'mkv-hevc'), writers, 'hdr_unsupported', /MP4 · HEVC Main10/],
    ['Main10 of an SDR project', 'hlg', (claim) => (claim.snapshot.contract.video = { minBitDepth: 10, transfer: null }), writers, 'needs_10bit', /HDR10 or HLG master/],
    ['Dolby Vision', 'pq', (claim) => (claim.settings.color = 'dolby-vision'), writers, 'unsupported_color', /Dolby Vision/],
    [
      'captions turned off on an HDR master',
      'hlg',
      (claim) => {
        claim.settings.subtitleMode = 'off';
        claim.snapshot.studio.graph.timeline.items.push({ id: 's', trackId: 'v1', type: 'subtitle', from: 0, durationInFrames: 10, cues: [] });
      },
      writers,
      'subtitles_unsupported',
      /draws the project captions/,
    ],
  ];
  for (const [name, transfer, change, writerMap, code, message] of refusals) {
    it(`refuses ${name}`, () => {
      const claim = hdrClaim(transfer);
      change(claim);
      assert.throws(
        () => bundledRecipe(claim, { drawsEffects: true, writers: writerMap }),
        (error) => error instanceof BundledRefusal && error.code === code && message.test(error.message),
      );
    });
  }
});

describe('HDR master measurements', () => {
  it('measures CTA-861.3 light on the encoded 16-bit samples like the float measurement', () => {
    const frames = [0, 29, 59].map((frame) => editedFrame(frame, 'pq'));
    const meter = createLightMeter();
    for (const frame of frames) meter.add(toRgb48(frame), W, H);
    const fromSamples = meter.result();
    const fromFloat = measureContentLight(frames);
    assert.ok(Math.abs(fromSamples.maxCll - fromFloat.maxCll) <= 1, JSON.stringify({ fromSamples, fromFloat }));
    assert.ok(Math.abs(fromSamples.maxFall - fromFloat.maxFall) <= 1);
    assert.ok(fromSamples.maxCll > 203, 'the edit carries light above reference white');
  });

  it('reads luma codes from an aligned or unaligned rgb48 frame', () => {
    const white = toRgb48({ width: 2, height: 2, rgba: new Float32Array(16).fill(1) });
    assert.deepEqual([...lumaGrid(white, 2, 2, 1)], [940, 940, 940, 940]);
    const shifted = Buffer.concat([Buffer.alloc(1), white]).subarray(1);
    assert.deepEqual([...lumaGrid(shifted, 2, 2, 1)], [940, 940, 940, 940]);
    assert.deepEqual(sampledFrames(1), [0]);
    assert.deepEqual(sampledFrames(60), [0, 29, 59]);
  });
});

describe('HDR master encode and decode-back', { skip }, () => {
  const framesOf = (transfer, count = 12) => () =>
    (async function* () {
      for (let frame = 0; frame < count; frame++) yield { width: W, height: H, rgb48: toRgb48(editedFrame(frame, transfer)) };
    })();

  it('writes a verified PQ master whose static metadata is the measured light', async () => {
    const output = path.join(folder, 'pq.mp4');
    const { light, verified } = await writeHdrMaster({
      renderFrames: framesOf('pq'),
      frameCount: 12,
      width: W,
      height: H,
      fps: '30000/1001',
      transfer: 'pq',
      mastering: { maxNits: 1000, minNits: 0.005 },
      output,
    });
    const probe = probeMaster('ffprobe', output);
    assert.equal(Number(probe.contentLight.max_content), light.maxCll);
    assert.equal(probe.rFrameRate, '30000/1001');
    assert.equal(verified.frames, 12);
    for (const error of Object.values(verified.lumaMeanError)) assert.ok(error <= LUMA_MEAN_TOLERANCE);
  });

  it('refuses a master whose signalling or picture is not what was rendered', async () => {
    const output = path.join(folder, 'hlg.mp4');
    const written = await writeHdrMaster({
      renderFrames: framesOf('hlg'),
      frameCount: 12,
      width: W,
      height: H,
      fps: '30/1',
      transfer: 'hlg',
      output,
    });
    const references = new Map([[0, lumaGrid(toRgb48(editedFrame(0, 'hlg')), W, H)]]);
    const base = { file: output, width: W, height: H, frameCount: 12, references };
    // The HLG file is not a PQ master.
    await assert.rejects(
      verifyHdrMaster({ ...base, transfer: 'pq', light: written.light ?? { maxCll: 1, maxFall: 1 }, mastering: { maxNits: 1000, minNits: 0.005 } }),
      /signalling mismatch/,
    );
    // Its picture is not a different render (a transfer applied twice would look like this).
    const wrong = new Map([[0, lumaGrid(toRgb48(editedFrame(0, 'pq')), W, H)]]);
    await assert.rejects(verifyHdrMaster({ ...base, transfer: 'hlg', references: wrong }), /luma codes on average/);
    // Nor a different length.
    await assert.rejects(verifyHdrMaster({ ...base, transfer: 'hlg', frameCount: 13 }), /count\/size mismatch/);
    const ok = await verifyHdrMaster({ ...base, transfer: 'hlg' });
    assert.equal(ok.frames, 12);
  });

  /** A PQ film of `count` pictures at `nits`, one point of it at `peak`, long enough for a second key frame. */
  const film = (count, nits, peak) => {
    const rgba = new Float32Array(W * H * 4).fill(pqEncode(nits));
    rgba.fill(pqEncode(peak), 0, 3);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 1;
    const rgb48 = toRgb48({ width: W, height: H, rgba });
    const state = { rendered: 0 };
    const renderFrames = async function* () {
      for (let frame = 0; frame < count; frame++) {
        state.rendered++;
        yield { width: W, height: H, rgb48 };
      }
    };
    return { state, renderFrames };
  };
  const pq = { width: W, height: H, fps: '30/1', transfer: 'pq', mastering: { maxNits: 1000, minNits: 0.005 } };
  /** The master as it was made before: the light is known before the first picture is encoded. */
  const inTwoPasses = async ({ renderFrames }, frameCount, light, output) => {
    await streamHdrMaster({ ...pq, frames: renderFrames(), frameCount, light, output });
    return readFile(output);
  };

  it('writes the same PQ master in one pass as when the light is measured first', async () => {
    const count = 270;
    const source = film(count, 120, 640);
    const output = path.join(folder, 'one-pass.mp4');
    const { light } = await writeHdrMaster({ ...pq, renderFrames: source.renderFrames, frameCount: count, output });
    assert.equal(source.state.rendered, count, 'every picture is rendered once');
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=flags', '-of', 'csv=p=0', output,
    ]);
    assert.ok(stdout.split('\n').filter((flags) => flags.startsWith('K')).length > 1, 'more than one key frame says it');
    const before = await inTwoPasses(source, count, light, path.join(folder, 'two-pass.mp4'));
    assert.ok((await readFile(output)).equals(before), 'the file is the same to the byte');
  });

  it('keeps two passes when the light cannot be written in place', async () => {
    // 512 and 2 cd/m² are the bytes 02 00 00 02, which HEVC may not hold without one more byte.
    const source = film(4, 1, 511.6);
    const output = path.join(folder, 'escaped.mp4');
    const seen = [];
    const { light } = await writeHdrMaster({
      ...pq, renderFrames: source.renderFrames, frameCount: 4, output, onProgress: (_, evidence) => seen.push(evidence),
    });
    assert.deepEqual(light, { maxCll: 512, maxFall: 2 });
    assert.equal(source.state.rendered, 8);
    assert.deepEqual([seen.at(-1).currentFrame, seen.at(-1).totalFrames], [8, 8]);
    assert.ok((await readFile(output)).equals(await inTwoPasses(source, 4, light, path.join(folder, 'escaped-before.mp4'))));
  });

  it('writes the light nowhere when a key frame does not hold it', async () => {
    const file = path.join(folder, 'pending.mp4');
    const source = film(4, 120, 640);
    await streamHdrMaster({ ...pq, frames: source.renderFrames(), frameCount: 4, output: file });
    const before = await readFile(file);
    assert.equal(await writeLight(file, { maxCll: 640, maxFall: 121 }, { keyFrames: 2 }), false);
    assert.ok((await readFile(file)).equals(before));
    assert.equal(await writeLight(file, { maxCll: 640, maxFall: 121 }, { keyFrames: 1 }), true);
  });

  it('refuses a two-pass PQ master when the engine renders different light on its encoding pass', async () => {
    let pass = 0;
    await assert.rejects(
      writeHdrMaster({
        renderFrames: () => {
          pass++;
          return (async function* () {
            for (let frame = 0; frame < 4; frame++) {
              // The first pass measures 512 and 2 cd/m², which need the second one.
              const rgba = new Float32Array(W * H * 4).fill(1).map((_, i) => (i % 4 === 3 ? 1 : pqEncode(1)));
              rgba.fill(pqEncode(pass === 2 ? 900 : 511.6), 0, 3);
              yield { width: W, height: H, rgb48: toRgb48({ width: W, height: H, rgba }) };
            }
          })();
        },
        frameCount: 4,
        width: W,
        height: H,
        fps: '30/1',
        transfer: 'pq',
        mastering: { maxNits: 1000, minNits: 0.005 },
        output: path.join(folder, 'unstable.mp4'),
      }),
      /different light/,
    );
  });

  it('admission proves both transfers on this ffmpeg and reports ten-bit HDR10 precision', async () => {
    const masters = await probeHdrMasters({ encoders, filters });
    assert.deepEqual(masters.transfers, ['pq', 'hlg'], JSON.stringify(masters.refused));
    assert.deepEqual(masters.formats, ['mp4-hevc-main10', 'mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg']);
    assert.deepEqual(masters.colorPrecision, { maxBitDepth: 10, hdr10: true, dolbyVision: false });
    for (const transfer of ['pq', 'hlg']) {
      assert.ok(masters.proven[transfer].worstInverseRgbCodes <= 1.66, `${transfer} precision`);
      assert.ok(masters.proven[transfer].rampLumaCodes >= 512, `${transfer} ten-bit ramp`);
    }
  });

  it('admission refuses a transfer whose decode-back fails, and keeps the other', async () => {
    // An ffprobe that reports every stream as BT.709: no master can pass its signalling check.
    const wrapper = path.join(folder, 'ffprobe-bt709');
    await writeFile(wrapper, '#!/bin/sh\nexec ffprobe "$@" | sed -e s/bt2020/bt709/g\n');
    spawnSync('chmod', ['755', wrapper]);
    const masters = await probeHdrMasters({ ffprobe: wrapper, encoders, filters });
    assert.deepEqual(masters.transfers, []);
    assert.equal(masters.colorPrecision, null);
    assert.match(masters.refused.pq, /signalling mismatch/);
  });
});

/* ------------------------------------------------------------------ */
/* Edited HDR exports end to end through the executor                    */
/* ------------------------------------------------------------------ */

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

const execute = async (claim, renderer) => {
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

describe('bundled worker executor: edited HDR10 and HLG exports', { skip }, () => {
  for (const transfer of ['pq', 'hlg']) {
    it(`completes an edited ${transfer === 'pq' ? 'HDR10' : 'HLG'} export and uploads a decodable Main10 master`, async () => {
      const claim = hdrClaim(transfer);
      const renders = [];
      const signals = [];
      const { result, server } = await execute(claim, signalRenderer({ renders, signals }));
      assert.equal(result.status, 'completed', JSON.stringify(server.calls.find((call) => call.route.endsWith('/fail'))?.body));
      // Both transfers render every frame of the range, once.
      assert.deepEqual(signals.map((pass) => pass.target), [transfer]);
      assert.ok(signals.every((pass) => pass.bounds.inPoint === 0 && pass.bounds.outPoint === FRAMES));
      // The total is announced once and never changes; the server draws its percentage from it.
      const totals = server.calls.filter((call) => call.route.endsWith('/progress')).map((call) => call.body.totalUnits);
      assert.deepEqual([...new Set(totals)], [FRAMES]);
      // The engine's ordinary render only supplied the sound, at the smallest picture (never upscaled).
      assert.equal(renders.length, 1);
      assert.deepEqual(renders[0].settings.resolution, { width: W, height: H });
      assert.equal(server.uploads.length, 1);
      assert.equal(server.uploads[0].query.get('checksum'), sha256(server.uploads[0].body));
      assert.ok(server.calls.some((call) => call.route.endsWith('/complete')));

      // Independent decode-back of the uploaded bytes.
      const file = path.join(folder, `${transfer}-export.mp4`);
      await writeFile(file, server.uploads[0].body);
      const probe = probeMaster('ffprobe', file);
      assert.deepEqual(
        [probe.codec, probe.profile, probe.pixFmt, probe.primaries, probe.transfer, probe.matrix, probe.range, probe.frames],
        ['hevc', 'Main 10', 'yuv420p10le', 'bt2020', transfer === 'pq' ? 'smpte2084' : 'arib-std-b67', 'bt2020nc', 'tv', FRAMES],
      );
      const rendered = Array.from({ length: FRAMES }, (_, frame) => editedFrame(frame, transfer));
      if (transfer === 'pq') {
        const light = measureContentLight(rendered);
        assert.ok(Math.abs(Number(probe.contentLight.max_content) - light.maxCll) <= 1);
        assert.ok(Math.abs(Number(probe.contentLight.max_average) - light.maxFall) <= 1);
        assert.equal(probe.mastering.max_luminance, '10000000/10000');
      } else {
        assert.equal(probe.contentLight, undefined, 'HLG carries no static metadata');
      }
      const media = await probeMedia(file);
      const audio = media.streams.find((stream) => stream.codec_type === 'audio');
      assert.equal(audio.codec_name, 'aac');
      assert.equal(audio.channels, 2);
      // The cut lands where the edit put it: frame 29 and 30 differ on the left, by many codes.
      const planes = decodeMaster('ffmpeg', file, W, H, 'yuv420p10le');
      assert.equal(planes.length, FRAMES);
      const left = (frame) => planes[frame][(H / 2) * W + 8];
      assert.ok(Math.abs(left(29) - left(30)) > 40, `cut at frame 30 (${left(29)} → ${left(30)})`);
      assert.ok(Math.abs(left(0) - left(29)) <= 2, 'the clip before the cut is steady');
    });
  }

  it('refuses content brighter than the declared mastering display, with the reason', async () => {
    const claim = hdrClaim('pq');
    claim.snapshot.contract.video.mastering = { maxNits: 400, minNits: 0.005 };
    claim.settings.mastering = claim.snapshot.contract.video.mastering;
    const { result, server } = await execute(claim, signalRenderer());
    assert.equal(result.code, 'hdr_mastering_exceeded');
    assert.match(server.calls.find((call) => call.route.endsWith('/fail')).body.error, /above the 400 cd\/m² mastering display/);
    assert.equal(server.uploads.length, 0);
  });

  it('passes the engine’s HDR refusal through without uploading anything', async () => {
    const renderer = signalRenderer();
    renderer.renderSignalFrames = async function* () {
      yield* [];
      throw new BundledRefusal('hdr_unsupported', 'The Studio engine cannot render this project as HDR yet (Blend mode is not migrated).');
    };
    const { result, server } = await execute(hdrClaim('hlg'), renderer);
    assert.equal(result.code, 'hdr_unsupported');
    assert.equal(server.uploads.length, 0);
  });

  it('says that a stuck export got stuck, not that its check failed (FL-2511)', async () => {
    const renderer = signalRenderer();
    renderer.renderSignalFrames = async function* () {
      yield* [];
      throw stalledError('The Studio engine');
    };
    const { result, server } = await execute(hdrClaim('hlg'), renderer);
    assert.equal(result.code, 'stalled');
    assert.match(server.calls.find((call) => call.route.endsWith('/fail')).body.error, /got stuck/);
  });
});

/* ------------------------------------------------------------------ */
/* The renderer's float-route frames                                    */
/* ------------------------------------------------------------------ */

describe('renderer: float-route signal frames', () => {
  /**
   * A stand-in prepared engine whose page answers `renderFrameSignal` the way the pinned harness
   * route is driven: `{ width, height, base64 (rgb48le), warnings }` per absolute frame.
   */
  const fakeEngine = async (script) => {
    const dir = await mkdtemp(path.join(folder, 'engine-'));
    const write = async (file, text) => {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    };
    await write('package.json', '{"name":"engine","type":"module"}');
    await write('dist/headless.html', '<html></html>');
    await write(
      'node_modules/playwright/index.js',
      `const script = ${script};
      module.exports.chromium = { launch: async () => ({
        newPage: async () => ({
          route: async () => {}, goto: async () => {}, waitForFunction: async () => {}, exposeBinding: async () => {},
          evaluate: async (_fn, arg) => (arg && 'frame' in arg ? script(arg) : null),
        }),
        close: async () => {},
      }) };`,
    );
    await write(
      'headless/server.mjs',
      "export const createHarnessServer = async () => ({ harnessUrl: 'http://127.0.0.1:1/', mediaUrl: (id) => 'http://127.0.0.1:1/media/' + id, close: async () => {} });",
    );
    await write('headless/lib/cli.mjs', 'export const chromeLaunchArgs = () => [];');
    await write('headless/lib/render-core.mjs', 'export const renderJob = async () => ({});');
    return dir;
  };
  const project = { metadata: { width: 2, height: 2 }, timeline: { tracks: [], items: [] } };
  const drain = async (iterable) => {
    const frames = [];
    for await (const frame of iterable) frames.push(frame);
    return frames;
  };

  it('yields each frame of the range as rgb48 in order, asking the engine for the requested transfer', async () => {
    const engineDir = await fakeEngine(`({ frame, target, media }) => {
      if (target !== 'hlg' || media[0]?.mediaId !== 'm') throw new Error('wrong request');
      const samples = new Uint16Array(12).fill(frame * 1000);
      return { width: 2, height: 2, base64: Buffer.from(samples.buffer).toString('base64'), warnings: [] };
    }`);
    const renderer = await createEngineRenderer({ engineDir });
    const frames = await drain(
      renderer.renderSignalFrames({ project, files: new Map([['m', '/dev/null']]), bounds: { inPoint: 3, outPoint: 6 }, target: 'hlg' }),
    );
    assert.deepEqual(
      frames.map((frame) => frame.rgb48.readUInt16LE(0)),
      [3000, 4000, 5000],
    );
    assert.ok(frames.every((frame) => frame.width === 2 && frame.height === 2 && frame.rgb48.byteLength === 24));
  });

  it('names the whole range with every frame, so each clip is checked before the first is drawn (FL-2511)', async () => {
    const engineDir = await fakeEngine(`({ range }) => {
      const samples = new Uint16Array(12).fill(range.inPoint * 100 + range.outPoint);
      return { width: 2, height: 2, base64: Buffer.from(samples.buffer).toString('base64'), warnings: [] };
    }`);
    const renderer = await createEngineRenderer({ engineDir });
    const frames = await drain(
      renderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 3, outPoint: 5 }, target: 'hlg' }),
    );
    assert.deepEqual(frames.map((frame) => frame.rgb48.readUInt16LE(0)), [305, 305]);
  });

  it('ends a frame that never comes (FL-2511)', async () => {
    const renderer = await createEngineRenderer({ engineDir: await fakeEngine('() => new Promise(() => {})'), stallMs: 300 });
    await assert.rejects(
      drain(renderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 2 }, target: 'pq' })),
      /stopped making progress/,
    );
  });

  for (const [name, args] of [
    // Reads nothing: the frames fill the pipe and the write never drains.
    ['takes no more pictures', 'exec sleep 30'],
    ['never finishes the file', 'cat > /dev/null; exec sleep 30'],
  ])
    it(`ends an ffmpeg that ${name} (FL-2511)`, { skip: process.platform === 'win32' }, async () => {
      const ffmpeg = path.join(await mkdtemp(path.join(os.tmpdir(), 'fl2511-stuck-')), 'ffmpeg');
      await writeFile(ffmpeg, `#!/bin/sh\n${args}\n`);
      await chmod(ffmpeg, 0o755);
      const picture = { width: 256, height: 256, rgb48: Buffer.alloc(256 * 256 * 6) };
      try {
        await assert.rejects(
          streamHdrMaster({
            ffmpeg,
            frames: (async function* () {
              for (let index = 0; index < 3; index++) yield picture;
            })(),
            frameCount: 3,
            width: 256,
            height: 256,
            fps: 30,
            transfer: 'hlg',
            output: path.join(path.dirname(ffmpeg), 'never.mp4'),
            stallMs: 300,
          }),
          /stopped making progress/,
        );
      } finally {
        await rm(path.dirname(ffmpeg), { recursive: true, force: true });
      }
    });

  it('leaves an ffmpeg alone that still writes after the last picture (FL-2511)', { skip: process.platform === 'win32' }, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fl2511-finish-'));
    const ffmpeg = path.join(dir, 'ffmpeg');
    // Rewrites the file in place, as `+faststart` does: its size stays, its time moves.
    await writeFile(ffmpeg, '#!/bin/sh\nfor out; do :; done\ncat > /dev/null\nfor i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do echo x > "$out"; sleep 0.1; done\n');
    await chmod(ffmpeg, 0o755);
    try {
      const { args } = await streamHdrMaster({
        ffmpeg,
        frames: (async function* () {
          yield { width: 2, height: 2, rgb48: Buffer.alloc(2 * 2 * 6) };
        })(),
        frameCount: 1,
        width: 2,
        height: 2,
        fps: 30,
        transfer: 'hlg',
        output: path.join(dir, 'film.mp4'),
        stallMs: 600,
      });
      assert.equal(args.at(-1), path.join(dir, 'film.mp4'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const [name, script, code] of [
    ['an engine HDR refusal', "() => { throw new Error('HdrRenderUnavailableError: Blend mode is not migrated to linear HDR working colour'); }", 'hdr_unsupported'],
    ['a missing GPU float route', "() => { throw new Error('Signal rendering requires WebGPU'); }", 'hdr_needs_gpu'],
    ['an engine warning', "() => ({ width: 2, height: 2, base64: '', warnings: ['FONT_FALLBACK'] })", 'render_warning'],
  ]) {
    it(`turns ${name} into a refusal`, async () => {
      const renderer = await createEngineRenderer({ engineDir: await fakeEngine(script) });
      await assert.rejects(
        drain(renderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 2 }, target: 'pq' })),
        (error) => error instanceof BundledRefusal && error.code === code,
      );
    });
  }
});

describe('FL-2521: CPU HDR export speed (single renderer + bounded parallel slices)', () => {
  const GIB = 1024 ** 3;
  const project = { metadata: { width: 4, height: 4 }, timeline: { tracks: [], items: [] } };
  const drain = async (iterable) => {
    const frames = [];
    for await (const frame of iterable) frames.push(frame);
    return frames;
  };

  /**
   * A stand-in engine whose `page.evaluate` executes the real page function with a per-browser
   * `window.freecut.openSignalSession` so session reuse, disposal, parallel browsers and abort
   * cleanup are all exercised directly.
   */
  const sessionFakeEngine = async ({ delayMs = 0, failAtFrame = null, stallAtFrame = null, onFrame = null } = {}) => {
    const dir = await mkdtemp(path.join(folder, 'fl2521-engine-'));
    const statsFile = path.join(dir, 'stats.json');
    const write = async (file, text) => {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    };
    await write('package.json', '{"name":"engine","type":"module"}');
    await write('dist/headless.html', '<html></html>');
    await write(
      'node_modules/playwright/index.js',
      `const fs = require('node:fs');
      const vm = require('node:vm');
      const stats = { launches: 0, closes: 0, opens: 0, disposes: 0, frames: 0, active: 0, peakActive: 0, rendered: [] };
      const save = () => fs.writeFileSync(${JSON.stringify(statsFile)}, JSON.stringify(stats));
      const delayMs = ${JSON.stringify(delayMs)};
      const failAtFrame = ${JSON.stringify(failAtFrame)};
      const stallAtFrame = ${JSON.stringify(stallAtFrame)};
      const onFrame = ${onFrame ? onFrame.toString() : 'null'};
      save();
      module.exports.chromium = {
        launch: async () => {
          stats.launches++;
          save();
          let closed = false;
          const pendingRejects = new Set();
          const win = {
            freecut: {
              ready: true,
              openSignalSession: async ({ range, target }) => {
                stats.opens++;
                save();
                return {
                  warnings: [],
                  renderFrame: async (frame) => {
                    if (closed) throw new Error('Target page, context or browser has been closed');
                    stats.active++;
                    stats.peakActive = Math.max(stats.peakActive, stats.active);
                    stats.frames++;
                    stats.rendered.push(frame);
                    save();
                    try {
                      if (onFrame) await onFrame(frame, stats);
                      if (stallAtFrame === frame) {
                        await new Promise((_resolve, reject) => pendingRejects.add(reject));
                      }
                      if (delayMs > 0) {
                        await new Promise((resolve, reject) => {
                          const timer = setTimeout(() => { pendingRejects.delete(reject); resolve(); }, delayMs);
                          const abort = (err) => { clearTimeout(timer); reject(err); };
                          pendingRejects.add(abort);
                        });
                      }
                      if (failAtFrame === frame) {
                        throw new Error('HdrRenderUnavailableError: Blend mode is not migrated to linear HDR working colour');
                      }
                      const rgba = new Float32Array(4 * 4 * 4);
                      for (let i = 0; i < 16; i++) {
                        const base = ((frame + 1) / 32) * (target === 'pq' ? 0.8 : 0.6);
                        rgba.set([base, ((i + 1) / 20) * 0.9, (frame % 5) / 10, 1], i * 4);
                      }
                      return { width: 4, height: 4, rgba, warnings: [] };
                    } finally {
                      stats.active--;
                      save();
                    }
                  },
                  dispose: () => {
                    stats.disposes++;
                    save();
                  },
                };
              },
            },
          };
          const ctx = vm.createContext({ window: win, btoa, navigator: {} });
          const page = {
            route: async () => {},
            goto: async () => {},
            waitForFunction: async () => {},
            exposeBinding: async () => {},
            evaluate: async (fn, arg) => {
              if (closed) throw new Error('Target page, context or browser has been closed');
              const compiled = vm.runInContext('(' + fn.toString() + ')', ctx);
              return await compiled(arg);
            },
          };
          return {
            newPage: async () => page,
            close: async () => {
              if (closed) return;
              closed = true;
              stats.closes++;
              save();
              for (const reject of pendingRejects) reject(new Error('Target page, context or browser has been closed'));
              pendingRejects.clear();
            },
          };
        },
      };`,
    );
    await write(
      'headless/server.mjs',
      "export const createHarnessServer = async () => ({ harnessUrl: 'http://127.0.0.1:1/', mediaUrl: (id) => 'http://127.0.0.1:1/media/' + id, close: async () => {} });",
    );
    await write('headless/lib/cli.mjs', 'export const chromeLaunchArgs = () => [];');
    await write('headless/lib/render-core.mjs', 'export const renderJob = async () => ({});');
    const readStats = async () => JSON.parse(await readFile(statsFile, 'utf8'));
    return { dir, readStats };
  };

  it('plans parallel CPU workers within the worker memory limit and keeps GPUs single-worker', () => {
    const gpu = signalRenderPlan({ softwareRenderer: false, cpuCount: 8, memoryBytes: 8n * BigInt(GIB), width: 1920, height: 1080, frameCount: 420 });
    assert.equal(gpu.workers, 1);

    const short = signalRenderPlan({ softwareRenderer: true, cpuCount: 4, memoryBytes: 4n * BigInt(GIB), width: 1920, height: 1080, frameCount: 3 });
    assert.equal(short.workers, 1);

    const oneCore = signalRenderPlan({ softwareRenderer: true, cpuCount: 1, memoryBytes: 4n * BigInt(GIB), width: 1920, height: 1080, frameCount: 420 });
    assert.equal(oneCore.workers, 1);

    const hd4g = signalRenderPlan({ softwareRenderer: true, cpuCount: 4, memoryBytes: 4n * BigInt(GIB), width: 1920, height: 1080, frameCount: 420 });
    assert.equal(hd4g.workers, 3);
    assert.ok(hd4g.estimatedMemoryBytes <= 4 * GIB);
    assert.ok(hd4g.maxBufferedFrames > 0);

    const hd2g = signalRenderPlan({ softwareRenderer: true, cpuCount: 4, memoryBytes: 2n * BigInt(GIB), width: 1920, height: 1080, frameCount: 420 });
    assert.equal(hd2g.workers, 2);
    assert.ok(hd2g.estimatedMemoryBytes <= 2 * GIB);

    const uhd2g = signalRenderPlan({ softwareRenderer: true, cpuCount: 4, memoryBytes: 2n * BigInt(GIB), width: 3840, height: 2160, frameCount: 420 });
    assert.equal(uhd2g.workers, 1);

    const uhd8g = signalRenderPlan({ softwareRenderer: true, cpuCount: 4, memoryBytes: 8n * BigInt(GIB), width: 3840, height: 2160, frameCount: 420 });
    assert.equal(uhd8g.workers, 3);
    assert.ok(uhd8g.estimatedMemoryBytes <= 8 * GIB);
  });

  it('reuses one signal renderer per browser and produces identical frames faster in parallel', async () => {
    const seqEngine = await sessionFakeEngine({ delayMs: 25 });
    const seqRenderer = await createEngineRenderer({ engineDir: seqEngine.dir, signalConcurrency: 1 });
    const seqStart = Date.now();
    const seqFrames = await drain(
      seqRenderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 12 }, target: 'pq' }),
    );
    const seqMs = Date.now() - seqStart;
    const seqStats = await seqEngine.readStats();
    assert.equal(seqStats.launches, 1);
    assert.equal(seqStats.closes, 1);
    assert.equal(seqStats.opens, 1, 'single worker opens one renderer for all 12 frames');
    assert.equal(seqStats.disposes, 1);
    assert.equal(seqStats.frames, 12);

    const parEngine = await sessionFakeEngine({ delayMs: 25 });
    const parRenderer = await createEngineRenderer({
      engineDir: parEngine.dir,
      memoryBytes: 8n * BigInt(GIB),
      signalConcurrency: 3,
    });
    const parStart = Date.now();
    const parFrames = await drain(
      parRenderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 12 }, target: 'pq' }),
    );
    const parMs = Date.now() - parStart;
    const parStats = await parEngine.readStats();
    assert.equal(parStats.launches, 3);
    assert.equal(parStats.closes, 3);
    assert.equal(parStats.opens, 3, 'each parallel browser opens one renderer for all its chunks');
    assert.equal(parStats.disposes, 3);
    assert.equal(parStats.frames, 12);
    assert.ok(parStats.peakActive >= 2, `expected parallel frame rendering, saw peakActive=${parStats.peakActive}`);
    assert.ok(parMs < seqMs, `expected parallel (${parMs}ms) to be faster than sequential (${seqMs}ms)`);

    assert.equal(parFrames.length, seqFrames.length);
    for (let i = 0; i < seqFrames.length; i++) {
      assert.ok(parFrames[i].rgb48.equals(seqFrames[i].rgb48), `frame ${i} must be byte-for-byte identical`);
    }
  });

  it('bounds buffered frames with backpressure when the consumer is slow', async () => {
    const engine = await sessionFakeEngine({ delayMs: 5 });
    const renderer = await createEngineRenderer({
      engineDir: engine.dir,
      memoryBytes: 8n * BigInt(GIB),
      signalConcurrency: 2,
    });
    const plan = signalRenderPlan({
      softwareRenderer: true,
      memoryBytes: 8n * BigInt(GIB),
      width: 4,
      height: 4,
      frameCount: 40,
      maxConcurrency: 2,
    });
    const iter = renderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 40 }, target: 'hlg' });
    const first = await iter.next();
    assert.equal(first.done, false);
    // Give both workers time to hit the backpressure ceiling while the consumer holds at frame 0.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const midStats = await engine.readStats();
    assert.ok(
      midStats.frames <= plan.workers * plan.chunkFrames,
      `expected bounded lookahead <= ${plan.workers * plan.chunkFrames} frames, saw ${midStats.frames}`,
    );
    await iter.return();
    const endStats = await engine.readStats();
    assert.equal(endStats.closes, endStats.launches, 'early consumer close shuts down every browser');
  });

  it('cancels, pauses, and resumes cleanly with parallel workers and closes every browser', async () => {
    const engine = await sessionFakeEngine({ delayMs: 40 });
    const renderer = await createEngineRenderer({
      engineDir: engine.dir,
      memoryBytes: 8n * BigInt(GIB),
      signalConcurrency: 3,
    });

    // Pause (abort with PAUSED) mid-render.
    const pauseController = new AbortController();
    const pauseReason = new Error('PAUSED');
    const pausedFrames = [];
    await assert.rejects(
      async () => {
        for await (const frame of renderer.renderSignalFrames({
          project,
          files: new Map(),
          bounds: { inPoint: 0, outPoint: 12 },
          target: 'pq',
          signal: pauseController.signal,
        })) {
          pausedFrames.push(frame);
          if (pausedFrames.length === 2) pauseController.abort(pauseReason);
        }
      },
      (error) => error === pauseReason,
    );
    const afterPause = await engine.readStats();
    assert.equal(afterPause.closes, afterPause.launches, 'pausing closes every parallel browser');

    // Resume on a fresh call and confirm all 12 frames complete cleanly.
    const resumed = await drain(
      renderer.renderSignalFrames({
        project,
        files: new Map(),
        bounds: { inPoint: 0, outPoint: 12 },
        target: 'pq',
      }),
    );
    assert.equal(resumed.length, 12);
    assert.ok(resumed[0].rgb48.equals(pausedFrames[0].rgb48));
    assert.ok(resumed[1].rgb48.equals(pausedFrames[1].rgb48));
    const afterResume = await engine.readStats();
    assert.equal(afterResume.closes, afterResume.launches);
  });

  it('propagates a refusal or stall from any parallel worker and closes all sibling browsers', async () => {
    const refusingEngine = await sessionFakeEngine({ delayMs: 10, failAtFrame: 7 });
    const refusingRenderer = await createEngineRenderer({
      engineDir: refusingEngine.dir,
      memoryBytes: 8n * BigInt(GIB),
      signalConcurrency: 3,
    });
    await assert.rejects(
      drain(refusingRenderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 12 }, target: 'pq' })),
      (error) => error instanceof BundledRefusal && error.code === 'hdr_unsupported',
    );
    const refuseStats = await refusingEngine.readStats();
    assert.equal(refuseStats.closes, refuseStats.launches);

    const stallingEngine = await sessionFakeEngine({ delayMs: 5, stallAtFrame: 5 });
    const stallingRenderer = await createEngineRenderer({
      engineDir: stallingEngine.dir,
      memoryBytes: 8n * BigInt(GIB),
      signalConcurrency: 3,
      stallMs: 250,
    });
    await assert.rejects(
      drain(stallingRenderer.renderSignalFrames({ project, files: new Map(), bounds: { inPoint: 0, outPoint: 12 }, target: 'pq' })),
      /stopped making progress/,
    );
    const stallStats = await stallingEngine.readStats();
    assert.equal(stallStats.closes, stallStats.launches);
  });
});
