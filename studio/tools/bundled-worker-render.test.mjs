// FL-1557: a project with a title, a composition and a Lottie clip, rendered for real on the bundled
// Studio worker (the recipe, the executor against a fake server, and the engine's headless render core
// in Chromium) and compared frame by frame with the goldens of bundled-worker-goldens.mjs.
//
// The real render needs the built engine (`npm --prefix studio/engine run build`), a browser with
// H.264 WebCodecs (FRAMELEAF_STUDIO_CHROMIUM, as in the machine-learning image) and ffmpeg. Without the engine it is skipped, unless STUDIO_BUNDLED_RENDER=1 (CI) makes a
// missing engine a failure.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { createWorkerClient } from './bundled-worker-client.mjs';
import { executeBundledClaim } from './bundled-worker-executor.mjs';
import { probeMedia } from './bundled-worker-formats.mjs';
import {
  FPS,
  FRAMES,
  HEIGHT,
  LOTTIE_MEDIA_ID,
  SEGMENT,
  SEGMENTS,
  WIDTH,
  compareFrame,
  goldenFrame,
  goldenProject,
  lottieAnimation,
  lottieBytes,
  segmentOf,
} from './bundled-worker-goldens.mjs';
import { bundledRecipe } from './bundled-worker-recipe.mjs';
import { createEngineRenderer } from './bundled-worker-renderer.mjs';

const execFileAsync = promisify(execFile);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const tools = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.resolve(tools, '../engine');
const fontDir = path.resolve(tools, '../../server/resources/studio-fonts');
const engineBuilt = existsSync(path.join(engineDir, 'dist/headless.html'));
const required = process.env.STUDIO_BUNDLED_RENDER === '1';

const INTER_FILES = [
  ['inter-latin-400-normal.ttf', 'latin'],
  ['inter-latin-ext-400-normal.ttf', 'latin-ext'],
];

/** A claim for the golden project, as the server would send it: the Lottie file and Inter's files as grants. */
function goldenClaim() {
  const operationId = randomUUID();
  const grant = (token) => `/api/render-workers/operations/${operationId}/inputs/${token}`;
  const fonts = INTER_FILES.map(([file, subset]) => {
    const bytes = readFileSync(path.join(fontDir, file));
    return { file, subset, bytes, checksum: sha256(bytes) };
  });
  const lottie = lottieBytes();
  const served = new Map([[grant('lottie.token'), lottie]]);
  for (const [index, font] of fonts.entries()) served.set(grant(`font-${index}.token`), font.bytes);
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const claim = {
    operationId,
    kind: 'studio_export',
    claimToken: randomUUID(),
    leaseMs: 90_000,
    projectId: 'project',
    revisionId: 'revision',
    attempt: 1,
    artifactInputDigest: 'f'.repeat(64),
    snapshot: {
      engineDigest: 'engine',
      timing: { cadence: `${FPS}/1`, timeBase: '1/30000', sources: [] },
      contract: { video: { minBitDepth: 8, transfer: null }, audio: null },
      studio: {
        revision: 1,
        graph: goldenProject(),
        resources: [
          {
            key: 'font:Inter',
            kind: 'font',
            id: 'Inter',
            grant: 'render',
            checksum: fonts[0].checksum,
            files: fonts.map((font) => ({
              inputId: `font:Inter#${font.file}`,
              file: font.file,
              weight: 400,
              style: 'normal',
              subset: font.subset,
              format: 'ttf',
              checksum: font.checksum,
            })),
          },
        ],
      },
    },
    settings: {
      format: 'mp4-h264',
      color: 'preserve',
      resolution: 'original',
      quality: 'ultra',
      audio: 'preserve',
      subtitleMode: 'off',
    },
    checkpoints: [],
    inputs: [
      {
        inputId: `project-import:${LOTTIE_MEDIA_ID}`,
        kind: 'project-import',
        resourceId: LOTTIE_MEDIA_ID,
        checksum: sha256(lottie),
        url: grant('lottie.token'),
        expiresAt,
      },
      ...fonts.map((font, index) => ({
        inputId: `font:Inter#${font.file}`,
        kind: 'font',
        resourceId: 'Inter',
        checksum: font.checksum,
        url: grant(`font-${index}.token`),
        expiresAt,
      })),
    ],
    limits: { maxWallClockMs: null, maxOutputBytes: null },
  };
  return { claim, served };
}

/** A render-worker server that grants `served` and keeps the uploaded artifact and any failure. */
const fakeServer = async (claim, served) => {
  const uploads = [];
  const failures = [];
  const root = `/api/render-workers/operations/${claim.operationId}`;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const route = request.url.split('?')[0];
    const json = (value) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(value));
    };
    if (request.headers['x-frameleaf-worker-session'] !== 'session-token') {
      response.statusCode = 401;
      return response.end();
    }
    if (route === `${root}/heartbeat`) {
      return json({ leaseExtended: true, leaseMs: 90_000, cancelRequested: false, pauseRequested: false, refusal: null });
    }
    if (route.startsWith(`${root}/inputs/`)) {
      if (!served.has(route)) {
        response.statusCode = 404;
        return response.end();
      }
      return response.end(served.get(route));
    }
    if (route === `${root}/artifacts/0` && request.method === 'PUT') {
      uploads.push(body);
      return json({ accepted: true, refusal: null });
    }
    if (route === `${root}/fail`) failures.push(JSON.parse(body));
    if (route.startsWith(root)) return json({ accepted: true, refusal: null });
    response.statusCode = 404;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    uploads,
    failures,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

/** Every frame of an H.264 file as rgb24, converted with the matrix and range the stream declares. */
async function decodeFrames(file) {
  const { streams } = await probeMedia(file);
  const video = streams.find((stream) => stream.codec_type === 'video');
  assert.ok(video, 'the export has a picture');
  // probeMedia does not ask for the colour fields; read them, and refuse a stream that does not
  // declare them rather than guess (the engine tags its H.264 as BT.709, full range).
  const { stdout: colour } = await execFileAsync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_space,color_range', '-of', 'json', file,
  ]);
  const declared = JSON.parse(colour).streams?.[0] ?? {};
  const matrices = { bt709: 'bt709', bt470bg: 'bt601', smpte170m: 'bt601' };
  const matrix = matrices[declared.color_space];
  assert.ok(matrix, `the export declares no supported colour matrix: ${JSON.stringify(declared)}`);
  const range = declared.color_range;
  assert.ok(range === 'pc' || range === 'tv', `the export declares no colour range: ${JSON.stringify(declared)}`);
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v', 'error', '-i', file,
      '-vf', `scale=in_color_matrix=${matrix}:in_range=${range}:flags=accurate_rnd+full_chroma_int+bitexact,format=rgb24`,
      '-fps_mode', 'passthrough', '-f', 'rawvideo', '-',
    ],
    { encoding: 'buffer', maxBuffer: 1 << 26 },
  );
  const size = WIDTH * HEIGHT * 3;
  assert.equal(stdout.length % size, 0, 'whole frames');
  return { video, frames: Array.from({ length: stdout.length / size }, (_, index) => stdout.subarray(index * size, (index + 1) * size)) };
}

describe('bundled worker goldens (engine-free)', () => {
  it('the bundled worker plans the golden project without refusing it', () => {
    const { claim } = goldenClaim();
    const recipe = bundledRecipe(claim, { softwareRenderer: true, writers: { 'mp4-h264': 'engine' } });
    assert.deepEqual(recipe.bounds, { inPoint: 0, outPoint: FRAMES });
    assert.deepEqual(recipe.settings.resolution, { width: WIDTH, height: HEIGHT });
    assert.equal(recipe.pass, 'engine');
    assert.deepEqual([...recipe.mediaIds], [LOTTIE_MEDIA_ID]);
  });

  it('places one segment per ten frames, with every rectangle edge on an even pixel', () => {
    assert.equal(segmentOf(0).name, 'title');
    assert.equal(segmentOf(SEGMENT - 1).name, 'title');
    assert.equal(segmentOf(SEGMENT).name, 'composition');
    assert.equal(segmentOf(FRAMES - 1).name, 'lottie');
    for (const { rects } of SEGMENTS) {
      for (const rect of rects) for (const edge of [rect.left, rect.right, rect.top, rect.bottom]) assert.equal(edge % 2, 0);
    }
  });

  it('derives each golden from the spec: X10 title box, L14 stretched composition, the Lottie solid', () => {
    const project = goldenProject();
    const at = (frame, x, y) => [...goldenFrame(frame).subarray((y * WIDTH + x) * 3, (y * WIDTH + x) * 3 + 3)];
    // The title's box: 48 x 32 centred (L6), its background the full box (X10, one overlong line).
    const title = project.timeline.items.find((item) => item.id === 'title');
    assert.equal(title.fontSize * title.lineHeight + 2 * title.textPadding, title.transform.height);
    assert.deepEqual(at(0, 24, 16), [0x33, 0x66, 0xcc]);
    assert.deepEqual(at(0, 23, 16), [0, 0, 0]);
    assert.deepEqual(at(0, 71, 47), [0x33, 0x66, 0xcc]);
    assert.deepEqual(at(0, 72, 47), [0, 0, 0]);
    // The composition: its top half filled, its background ignored, stretched to 96 x 32 (not contained).
    const nested = project.timeline.compositions[0].items[0];
    assert.equal(nested.fontSize * nested.lineHeight + 2 * nested.textPadding, nested.transform.height);
    assert.deepEqual(at(SEGMENT, 0, 16), [0xcc, 0x66, 0x33]);
    assert.deepEqual(at(SEGMENT, 95, 31), [0xcc, 0x66, 0x33]);
    assert.deepEqual(at(SEGMENT, 48, 32), [0, 0, 0], 'the empty half of the composition shows the frame, not its background');
    // The Lottie: its solid layer at its own position in a source drawn at its own size.
    const solid = lottieAnimation().layers[0];
    assert.deepEqual(solid.ks.p.k.slice(0, 2), [56, 8]);
    assert.deepEqual(at(SEGMENT * 2, 56, 8), [0x33, 0xcc, 0x66]);
    assert.deepEqual(at(SEGMENT * 2, 87, 55), [0x33, 0xcc, 0x66]);
    assert.deepEqual(at(SEGMENT * 2, 88, 55), [0, 0, 0]);
  });

  it('accepts its own golden and refuses a frame from another segment', () => {
    // The glyph band of the title segment must hold ink: paint a white mark there.
    const title = Buffer.from(goldenFrame(0));
    title.fill(255, (55 * WIDTH + 40) * 3, (55 * WIDTH + 44) * 3);
    assert.ok(compareFrame(0, title).pass);
    assert.match(compareFrame(0, goldenFrame(0)).reasons.join(), /no glyph ink/);
    assert.ok(compareFrame(SEGMENT, goldenFrame(SEGMENT)).pass);
    assert.equal(compareFrame(SEGMENT * 2, goldenFrame(SEGMENT)).pass, false);
    // A composition drawn contained (48 x 32 in the middle) instead of stretched fails.
    const contained = Buffer.alloc(WIDTH * HEIGHT * 3);
    for (let y = 16; y < 32; y++) for (let x = 24; x < 72; x++) contained.set([0xcc, 0x66, 0x33], (y * WIDTH + x) * 3);
    assert.equal(compareFrame(SEGMENT, contained).pass, false);
  });
});

describe('bundled worker real render: title, composition and Lottie (FL-1557)', { skip: !engineBuilt && !required && 'the Studio engine is not built' }, () => {
  let folder;
  let renderer;
  before(async () => {
    assert.ok(engineBuilt, 'STUDIO_BUNDLED_RENDER=1 needs the built engine (npm --prefix studio/engine run build)');
    folder = await mkdtemp(path.join(os.tmpdir(), 'fl1557-render-'));
    renderer = await createEngineRenderer({ engineDir, log: (line) => console.log(line) });
    // The worker admits only the formats its own conformance render wrote and read back. That needs a
    // browser whose WebCodecs encode H.264 (the container's Chromium or Google Chrome,
    // FRAMELEAF_STUDIO_CHROMIUM); Playwright's own Chromium has no H.264 encoder.
    const admitted = await renderer.conformance();
    assert.ok(admitted.formats.includes('mp4-h264'), `this browser and ffmpeg cannot write MP4 · H.264: ${JSON.stringify(admitted)}`);
  });
  after(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  it('exports the project and every frame matches its golden', { timeout: 10 * 60_000 }, async () => {
    const { claim, served } = goldenClaim();
    const server = await fakeServer(claim, served);
    let result;
    try {
      const client = createWorkerClient({ serverUrl: server.url, sessionToken: 'session-token' });
      result = await executeBundledClaim(claim, {
        client,
        renderer,
        probe: (file, options) => probeMedia(file, 'ffprobe', options),
        workRoot: path.join(folder, 'work'),
        maxInputBytes: 64 * 1024 * 1024,
        log: (line) => console.log(line),
      });
    } finally {
      await server.close();
    }
    assert.equal(result.status, 'completed', JSON.stringify({ result, failures: server.failures }));
    assert.equal(server.uploads.length, 1);
    const output = path.join(folder, 'export.mp4');
    await writeFile(output, server.uploads[0]);
    if (process.env.STUDIO_BUNDLED_RENDER_EVIDENCE) await writeFile(process.env.STUDIO_BUNDLED_RENDER_EVIDENCE, server.uploads[0]);

    const { video, frames } = await decodeFrames(output);
    assert.equal(video.codec_name, 'h264');
    assert.deepEqual([video.width, video.height], [WIDTH, HEIGHT]);
    assert.equal(frames.length, FRAMES);
    const results = frames.map((decoded, frame) => ({ frame, ...compareFrame(frame, decoded) }));
    for (const { frame, worstInterior, worstEdge, mean, ink } of results) {
      console.log(`frame ${frame} (${segmentOf(frame).name}): interior ${worstInterior}, edge ${worstEdge}, mean ${mean.toFixed(3)}${segmentOf(frame).glyphs ? `, ink ${ink}` : ''}`);
    }
    const failed = results.filter((entry) => !entry.pass);
    assert.deepEqual(
      failed.map(({ frame, reasons }) => `frame ${frame} (${segmentOf(frame).name}): ${reasons.join('; ')}`),
      [],
    );
  });
});
