// FL-408: the bundled Studio worker's recipe, protocol client and executor, against a fake server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { checksumOf, createWorkerClient, holdLease, serverOrigin } from './bundled-worker-client.mjs';
import { executeBundledClaim } from './bundled-worker-executor.mjs';
import {
  BundledRefusal,
  GPU_TRANSITIONS,
  avDrift,
  bundledRecipe,
  frameTicks,
  outputDimensions,
  outputMismatch,
} from './bundled-worker-recipe.mjs';
import { stalledError } from './bundled-worker-hdr.mjs';
import {
  NO_TRUST_VOLUME,
  admit,
  bindOwnerPipe,
  claimDeadline,
  clearStaleClaims,
  main,
  readTrust,
  sessionReady,
  trustVolumeMounted,
  workerConfig,
  workingMemoryBytes,
} from './bundled-worker.mjs';
import { createEngineRenderer, isSoftwareAdapter, softwareLaunchArgs, toneWav } from './bundled-worker-renderer.mjs';
import { execFileClosed, probeExportMatrix } from './bundled-worker-formats.mjs';

const GIB = 1024 ** 3;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ASSET = '11111111-1111-4111-8111-111111111111';
const MEDIA = Buffer.from('not really a video, but the bytes the grant serves');

const graph = (items) => ({
  metadata: {
    width: 1920,
    height: 1080,
    fps: 30,
    frameRate: { num: 30, den: 1 },
  },
  duration: 4,
  timeline: {
    tracks: [{ id: 'v1' }, { id: 'a1' }],
    items: items ?? [
      {
        id: 'v',
        trackId: 'v1',
        type: 'video',
        mediaId: ASSET,
        from: 0,
        durationInFrames: 120,
      },
      {
        id: 'a',
        trackId: 'a1',
        type: 'audio',
        mediaId: ASSET,
        from: 0,
        durationInFrames: 120,
      },
      {
        id: 't',
        trackId: 'v1',
        type: 'text',
        text: 'Title',
        from: 10,
        durationInFrames: 60,
      },
    ],
    transitions: [],
  },
});

// FL-1557: a project like an imported one: a title, a nest that became a compound clip with its sound
// clip (protocol 14.2.1), and a Lottie animation imported into the project.
const NEST = 'nest-1';
const NESTED = '22222222-2222-4222-8222-222222222222';
const LOTTIE = '44444444-4444-4444-8444-444444444444';
const LOTTIE_BYTES = Buffer.from(JSON.stringify({ v: '5.7.0', fr: 30, ip: 0, op: 60, w: 512, h: 512, layers: [] }));
const compositeGraph = ({ compositionId = NEST } = {}) => {
  const project = graph([
    {
      id: 'v',
      trackId: 'v2',
      type: 'video',
      mediaId: ASSET,
      from: 0,
      durationInFrames: 120,
      sourceWidth: 1920,
      sourceHeight: 1080,
    },
    {
      id: 'c',
      trackId: 'v1',
      type: 'composition',
      compositionId,
      compositionWidth: 1920,
      compositionHeight: 1080,
      linkedGroupId: 'g',
      from: 0,
      durationInFrames: 60,
      sourceStart: 0,
      sourceEnd: 60,
      sourceDuration: 60,
      sourceFps: 30,
    },
    {
      id: 'cs',
      trackId: 'a1',
      type: 'audio',
      compositionId,
      linkedGroupId: 'g',
      src: '',
      from: 0,
      durationInFrames: 60,
      sourceStart: 0,
      sourceEnd: 60,
      sourceDuration: 60,
      sourceFps: 30,
    },
    {
      id: 'l',
      trackId: 'v1',
      type: 'lottie',
      mediaId: LOTTIE,
      from: 60,
      durationInFrames: 60,
      sourceWidth: 512,
      sourceHeight: 512,
      frameRate: 30,
      totalFrames: 60,
    },
    {
      id: 't',
      trackId: 'v1',
      type: 'text',
      text: 'Title',
      from: 10,
      durationInFrames: 60,
    },
  ]);
  project.timeline.tracks = [
    { id: 'v1', order: 0 },
    { id: 'v2', order: 1 },
    { id: 'a1', order: 2 },
  ];
  project.timeline.compositions = [
    {
      id: NEST,
      name: 'Nest',
      editorKind: 'sequence',
      fps: 30,
      width: 1920,
      height: 1080,
      durationInFrames: 60,
      tracks: [
        { id: 'n1', order: 0 },
        { id: 'n2', order: 1 },
      ],
      items: [
        { id: 'nv', trackId: 'n1', type: 'video', mediaId: NESTED, from: 0, durationInFrames: 60 },
        { id: 'na', trackId: 'n2', type: 'audio', mediaId: NESTED, from: 0, durationInFrames: 60 },
      ],
    },
  ];
  return project;
};

const claimOf = (overrides = {}) => {
  const operationId = randomUUID();
  return {
    operationId,
    kind: 'studio_export',
    claimToken: randomUUID(),
    leaseMs: 90_000,
    projectId: 'project',
    revisionId: 'revision',
    attempt: 1,
    artifactInputDigest: 'a'.repeat(64),
    snapshot: {
      engineDigest: 'engine',
      timing: { cadence: '30/1', timeBase: '1/30000', sources: [] },
      contract: {
        video: { minBitDepth: 8, transfer: null },
        audio: {
          policy: 'preserve',
          channels: 2,
          channelLayout: 'stereo',
          sampleRate: 48_000,
        },
      },
      studio: { revision: 1, graph: graph(), resources: [] },
    },
    settings: {
      format: 'mp4-h264',
      color: 'preserve',
      resolution: '720p',
      quality: 'high',
      audio: 'preserve',
      subtitleMode: 'off',
    },
    checkpoints: [],
    inputs: [
      {
        inputId: `library-asset:${ASSET}`,
        kind: 'library-asset',
        resourceId: ASSET,
        checksum: sha256(MEDIA),
        url: `/api/render-workers/operations/${operationId}/inputs/grant.token-1`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ],
    limits: { maxWallClockMs: null, maxOutputBytes: null },
    ...overrides,
  };
};

describe('bundled worker recipe', () => {
  it('renders the whole timeline at the requested resolution with exact checkpoint timing', () => {
    const recipe = bundledRecipe(claimOf(), { drawsEffects: true });
    assert.deepEqual(recipe.settings.resolution, { width: 1280, height: 720 });
    assert.equal(recipe.settings.codec, 'avc');
    assert.equal(recipe.settings.videoBitrate, 10_000_000);
    assert.equal(recipe.settings.subtitleMode, 'off');
    assert.deepEqual(recipe.bounds, { inPoint: 0, outPoint: 120 });
    assert.equal(recipe.frames, 120);
    assert.equal(recipe.endTicks, '120000');
    assert.equal(recipe.timebase, '1/30000');
    assert.deepEqual([...recipe.mediaIds], [ASSET]);
    // the same claim always plans the same checkpoint, so a restarted attempt can reuse it
    assert.equal(bundledRecipe(claimOf(), { drawsEffects: true }).chunkKey, recipe.chunkKey);
  });

  it('honours a declared range', () => {
    const claim = claimOf();
    claim.settings.range = { inPoint: 30, outPoint: 90 };
    const recipe = bundledRecipe(claim, { drawsEffects: true });
    assert.deepEqual(recipe.bounds, { inPoint: 30, outPoint: 90 });
    assert.equal(recipe.endTicks, '60000');
  });

  const refusals = [
    ['a format it does not write', (claim) => (claim.settings.format = 'avi-mpeg4'), 'unsupported_format'],
    ['a 10-bit format', (claim) => (claim.settings.format = 'webm-av1'), 'needs_10bit'],
    ['HDR colour', (claim) => (claim.settings.color = 'hdr10'), 'unsupported_color'],
    [
      'an HDR source picture',
      (claim) =>
        (claim.snapshot.contract.video = {
          minBitDepth: 10,
          transfer: 'arib-std-b67',
        }),
      'hdr_unsupported',
    ],
    ['a still image', (claim) => (claim.snapshot.contract.image = { format: 'sdr-jpeg' }), 'unsupported_format'],
    ['a subtitle file without its seal', (claim) => (claim.settings.subtitleMode = 'sidecar'), 'subtitles_unsupported'],
    [
      'captions on sound alone',
      (claim) =>
        Object.assign(claim.settings, {
          format: 'audio-mp3',
          subtitleMode: 'burn',
        }),
      'subtitles_unsupported',
    ],
    [
      'an item type the engine has no renderer for',
      (claim) =>
        claim.snapshot.studio.graph.timeline.items.push({
          id: 'm',
          type: 'model3d',
          from: 0,
          durationInFrames: 10,
        }),
      'unsupported_item',
    ],
    [
      'a compound clip with no sequence',
      (claim) =>
        claim.snapshot.studio.graph.timeline.items.push({
          id: 'c',
          type: 'composition',
          from: 0,
          durationInFrames: 10,
        }),
      'invalid_graph',
    ],
    [
      'a compound clip naming a sequence the project lacks',
      (claim) => (claim.snapshot.studio.graph = compositeGraph({ compositionId: 'gone' })),
      'invalid_graph',
    ],
    [
      'a composition sound clip naming a sequence the project lacks',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        claim.snapshot.studio.graph.timeline.items.find((item) => item.id === 'cs').compositionId = 'gone';
      },
      'invalid_graph',
    ],
    [
      'a compound clip that contains itself',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        claim.snapshot.studio.graph.timeline.compositions[0].items.push({
          id: 'self',
          trackId: 'n1',
          type: 'composition',
          compositionId: NEST,
          from: 0,
          durationInFrames: 10,
        });
      },
      'invalid_graph',
    ],
    [
      'compound clips nested past the server limit',
      (claim) => {
        const graph = compositeGraph();
        const place = (id, compositionId) => ({
          id,
          trackId: 'v1',
          type: 'composition',
          compositionId,
          from: 0,
          durationInFrames: 10,
        });
        // 17 levels: one more than the server's resolver allows.
        for (let index = 0; index < 17; index++) {
          graph.timeline.compositions.push({
            id: `deep-${index}`,
            tracks: [{ id: 'v1' }],
            items: index < 16 ? [place(`p-${index}`, `deep-${index + 1}`)] : [],
          });
        }
        graph.timeline.items.push(place('deep', 'deep-0'));
        claim.snapshot.studio.graph = graph;
      },
      'invalid_graph',
    ],
    [
      'a Lottie clip with no media',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        delete claim.snapshot.studio.graph.timeline.items.find((item) => item.type === 'lottie').mediaId;
      },
      'missing_media',
    ],
    [
      'a Lottie clip read from a URL',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        claim.snapshot.studio.graph.timeline.items.find((item) => item.type === 'lottie').src = 'https://example.com/a.json';
      },
      'unsupported_source',
    ],
    [
      'a Lottie whose images live outside its file',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        claim.snapshot.studio.graph.studioVectorDependencies = {
          version: 1,
          bindings: [
            {
              parent: { kind: 'project-import', id: LOTTIE, checksum: 'b'.repeat(64) },
              location: { format: 'lottie-json', entry: null, pointer: '/assets/0/p', role: 'image' },
              child: { kind: 'project-import', id: '33333333-3333-4333-8333-333333333333', checksum: 'c'.repeat(64) },
            },
          ],
        };
      },
      'lottie_dependencies',
    ],
    [
      'library media generated outside the library inside a compound clip',
      (claim) => {
        claim.snapshot.studio.graph = compositeGraph();
        claim.snapshot.studio.graph.timeline.compositions[0].items[0].generatedId = 'g';
      },
      'unsupported_source',
    ],
    [
      'generated media',
      (claim) => (claim.snapshot.studio.graph.timeline.items[0].generatedId = 'g'),
      'unsupported_source',
    ],
    [
      'a range outside the timeline',
      (claim) => (claim.settings.range = { inPoint: 100, outPoint: 500 }),
      'invalid_range',
    ],
    ['a time base the range does not divide', (claim) => (claim.snapshot.timing.timeBase = '7/1'), 'invalid_timing'],
    ['no exact cadence', (claim) => delete claim.snapshot.timing.cadence, 'invalid_timing'],
    ['an unknown quality', (claim) => (claim.settings.quality = 'lossless'), 'unsupported_quality'],
  ];
  for (const [name, change, code] of refusals) {
    it(`refuses ${name} with a reason`, () => {
      const claim = claimOf();
      change(claim);
      assert.throws(
        () => bundledRecipe(claim, { drawsEffects: true }),
        (error) => error instanceof BundledRefusal && error.code === code && error.message.length > 10,
      );
    });
  }

  // FL-1557: titles, compound clips (with their sound clips) and Lottie render on the bundled worker.
  it('renders a project with a title, a compound clip and a Lottie clip', () => {
    const claim = claimOf();
    claim.snapshot.studio.graph = compositeGraph();
    const recipe = bundledRecipe(claim, { drawsEffects: true });
    // The media inside the compound clip and the Lottie file are read; the sound clip reads nothing.
    assert.deepEqual([...recipe.mediaIds].sort(), [ASSET, LOTTIE, NESTED].sort());
    assert.deepEqual(recipe.bounds, { inPoint: 0, outPoint: 120 });
    assert.equal(recipe.endTicks, '120000');
    // The graph reaches the engine unchanged, nested timeline included.
    assert.deepEqual(recipe.graph, compositeGraph());
    assert.equal(recipe.pass, 'engine');
  });

  it('renders compound clips nested as deep as the server allows, and one shared by several clips', () => {
    const claim = claimOf();
    const project = compositeGraph();
    for (let index = 0; index < 16; index++) {
      project.timeline.compositions.push({
        id: `deep-${index}`,
        tracks: [{ id: 'd1' }],
        items: index < 15 ? [{ id: `p-${index}`, trackId: 'd1', type: 'composition', compositionId: `deep-${index + 1}`, from: 0, durationInFrames: 10 }] : [],
      });
    }
    project.timeline.items.push({ id: 'deep', trackId: 'v1', type: 'composition', compositionId: 'deep-0', from: 0, durationInFrames: 10 });
    project.timeline.items.push({ id: 'again', trackId: 'v1', type: 'composition', compositionId: NEST, from: 90, durationInFrames: 30 });
    claim.snapshot.studio.graph = project;
    assert.deepEqual([...bundledRecipe(claim, { drawsEffects: true }).mediaIds].sort(), [ASSET, LOTTIE, NESTED].sort());
  });

  it('refuses effects inside a compound clip when it cannot draw them, and renders them when it can', () => {
    const claim = claimOf();
    claim.snapshot.studio.graph = compositeGraph();
    claim.snapshot.studio.graph.timeline.compositions[0].items[0].effects = [{ id: 'e', type: 'gpu-blur', enabled: true }];
    assert.throws(
      () => bundledRecipe(claim, { drawsEffects: false }),
      (error) => error instanceof BundledRefusal && error.code === 'effects_need_gpu',
    );
    assert.ok(bundledRecipe(claim, { drawsEffects: true }).mediaIds.has(NESTED));
  });

  it('frames a vertical export of a compound clip and a Lottie clip by their own picture size', () => {
    const claim = claimOf();
    const project = compositeGraph();
    claim.snapshot.studio.graph = project;
    Object.assign(claim.settings, {
      resolution: '1080p',
      shape: 'vertical',
      reframe: {
        version: 1,
        shape: 'vertical',
        output: { width: 1080, height: 1920 },
        shots: { v: [{ t: 0, x: 0.5 }] },
      },
    });
    const recipe = bundledRecipe(claim, { drawsEffects: true });
    const item = (id) => recipe.graph.timeline.items.find((entry) => entry.id === id);
    assert.deepEqual([item('c').transform.width, item('c').transform.height], [1920, 1080]);
    assert.deepEqual([item('l').transform.width, item('l').transform.height], [1080, 1080]);
    // The compound clip's own timeline is drawn on its own canvas and is left as it was.
    assert.deepEqual(recipe.graph.timeline.compositions, project.timeline.compositions);
  });

  // FL-563: vertical and square exports render a graph derived from the project's.
  const shaped = (shape = 'vertical', resolution = '1080p') => {
    const claim = claimOf();
    const video = claim.snapshot.studio.graph.timeline.items[0];
    Object.assign(video, { sourceWidth: 1920, sourceHeight: 1080 });
    const output = shape === 'vertical' ? { width: 1080, height: 1920 } : { width: 1080, height: 1080 };
    Object.assign(claim.settings, {
      resolution,
      shape,
      reframe: {
        version: 1,
        shape,
        output,
        shots: {
          v: [
            { t: 0, x: 0.4 },
            { t: 1, x: 0.6 },
          ],
        },
      },
    });
    return claim;
  };

  it('renders a vertical export at its shaped size from a derived graph', () => {
    const claim = shaped();
    const project = structuredClone(claim.snapshot.studio.graph);
    const recipe = bundledRecipe(claim, { drawsEffects: true });
    assert.deepEqual(recipe.dimensions, { width: 1080, height: 1920 });
    assert.deepEqual(recipe.settings.resolution, { width: 1080, height: 1920 });
    assert.equal(recipe.shape, 'vertical');
    assert.deepEqual(recipe.graph.metadata, {
      ...project.metadata,
      width: 608,
      height: 1080,
    });
    assert.equal(recipe.graph.timeline.keyframes[0].itemId, 'v');
    // the claim's project graph is left exactly as it came
    assert.deepEqual(claim.snapshot.studio.graph, project);
    // the probe holds the file to the shaped size
    const video = {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1080,
      height: 1920,
      duration: '4',
      pix_fmt: 'yuv420p',
    };
    const audio = {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      sample_rate: '48000',
      duration: '4',
    };
    assert.equal(
      outputMismatch(recipe, {
        streams: [video, audio],
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      }),
      null,
    );
    assert.match(
      outputMismatch(recipe, {
        streams: [{ ...video, width: 1920, height: 1080 }, audio],
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      }),
      /1080/,
    );
    // another framing is another render
    const moved = shaped();
    moved.settings.reframe.shots.v = [{ t: 0.5, x: 0.3 }];
    assert.notEqual(bundledRecipe(moved, { drawsEffects: true }).chunkKey, recipe.chunkKey);
    assert.notEqual(bundledRecipe(claimOf(), { drawsEffects: true }).chunkKey, recipe.chunkKey);
  });

  it('renders a square export at the square size', () => {
    const recipe = bundledRecipe(shaped('square'), { drawsEffects: true });
    assert.deepEqual(recipe.dimensions, { width: 1080, height: 1080 });
    assert.deepEqual(recipe.graph.metadata.width, 1080);
  });

  const shapeRefusals = [
    ['a shape without its framing', (claim) => delete claim.settings.reframe, 'reframe_invalid'],
    ['a framing sealed for another resolution', (claim) => (claim.settings.resolution = '720p'), 'reframe_invalid'],
    ['a shape on sound alone', (claim) => (claim.settings.format = 'audio-mp3'), 'reframe_invalid'],
    [
      'a clip that follows another',
      (claim) =>
        (claim.snapshot.studio.graph.timeline.items[0].transformParent = {
          parentItemId: 't',
        }),
      'reframe_unsupported',
    ],
  ];
  for (const [name, change, code] of shapeRefusals) {
    it(`refuses ${name} with a reason`, () => {
      const claim = shaped();
      change(claim);
      assert.throws(
        () => bundledRecipe(claim, { drawsEffects: true }),
        (error) => error instanceof BundledRefusal && error.code === code && error.message.length > 10,
      );
    });
  }

  it('FL-2511 refuses what needs WebGPU before rendering, only when its pictures do not arrive', () => {
    const graphs = {
      effect: (timeline) => (timeline.items[0].effects = [{ type: 'blur', enabled: true }]),
      'blend mode': (timeline) => (timeline.items[0].blendMode = 'multiply'),
      transition: (timeline) => (timeline.transitions = [{ id: 'x', presentation: 'dissolve' }]),
    };
    for (const [name, change] of Object.entries(graphs)) {
      const claim = claimOf();
      change(claim.snapshot.studio.graph.timeline);
      assert.throws(() => bundledRecipe(claim, { drawsEffects: false }), { code: 'effects_need_gpu' }, name);
      assert.ok(bundledRecipe(claim, { drawsEffects: true }), name);
    }
    const plain = claimOf();
    const { timeline } = plain.snapshot.studio.graph;
    timeline.items[0].effects = [{ type: 'blur', enabled: false }];
    timeline.transitions = [{ id: 'x', presentation: 'barnDoor' }];
    assert.ok(bundledRecipe(plain, { drawsEffects: false }));
  });

  it('FL-2511 the transitions that need WebGPU are the ones the render spec draws with it', () => {
    const { transitions } = JSON.parse(readFileSync(new URL('../spec/index.json', import.meta.url), 'utf8'));
    const drawn = transitions.filter((transition) => transition.route === 'gpu').map((transition) => transition.id);
    assert.deepEqual([...GPU_TRANSITIONS].sort(), drawn.sort());
  });

  it('FL-2511 tells the server which patched engine source it runs', async () => {
    const posts = [];
    const client = { post: async (...call) => posts.push(call) };
    await admit({
      client,
      trust: { workerId: 'worker', enrolmentSecret: 'secret' },
      conformance: { reportedAt: new Date(0), softwareRenderer: true, codecs: [], formats: [] },
      engineDigest: 'commit',
      engineSource: 'source',
      memoryBytes: 1n,
    });
    assert.deepEqual([posts[0][1].engineDigest, posts[0][1].engineSource], ['commit', 'source']);
  });

  it('FL-2511 swaps the graphics backend for the processor and keeps every other browser flag', () => {
    assert.deepEqual(
      softwareLaunchArgs(['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--no-sandbox']),
      ['--enable-unsafe-webgpu', '--no-sandbox', '--use-angle=swiftshader', '--use-vulkan=swiftshader', '--disable-accelerated-2d-canvas'],
    );
  });

  it('scales from the canvas without upscaling, keeping even dimensions', () => {
    assert.deepEqual(outputDimensions({ width: 1080, height: 1920 }, '720p'), {
      width: 720,
      height: 1280,
    });
    assert.deepEqual(outputDimensions({ width: 1280, height: 720 }, '2160p'), {
      width: 1280,
      height: 720,
    });
    assert.deepEqual(outputDimensions({ width: 1001, height: 701 }, 'original'), { width: 1002, height: 702 });
    assert.throws(() => outputDimensions({ width: 1, height: 1 }, '8k'), {
      code: 'unsupported_resolution',
    });
  });

  it('computes ticks only when they are whole', () => {
    assert.equal(frameTicks(120, { num: 30000, den: 1001 }, { num: 1, den: 30000 }), 120_120);
    assert.equal(frameTicks(1, { num: 30, den: 1 }, { num: 1, den: 7 }), null);
  });

  it('checks the encoded streams against what the export promised', () => {
    const recipe = bundledRecipe(claimOf(), { drawsEffects: true });
    const video = {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1280,
      height: 720,
      duration: '4.000000',
    };
    const audio = {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      sample_rate: '48000',
      duration: '4.021333',
    };
    const of = (...streams) => ({
      streams,
      format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
    });
    assert.equal(outputMismatch(recipe, of(video, audio)), null);
    assert.match(outputMismatch(recipe, of({ ...video, codec_name: 'vp9' }, audio)), /h264/);
    assert.match(
      outputMismatch(recipe, {
        ...of(video, audio),
        format: { format_name: 'matroska,webm' },
      }),
      /not mp4/,
    );
    assert.match(outputMismatch(recipe, of({ ...video, width: 640 }, audio)), /640/);
    assert.match(outputMismatch(recipe, of(video)), /no audio/);
    assert.match(outputMismatch(recipe, of(video, { ...audio, channels: 1 })), /2-channel/);
    assert.match(outputMismatch(recipe, of(video, { ...audio, duration: '4.075000' })), /end more than a frame apart/);
    assert.ok(avDrift([video, { ...audio, duration: '4.075000' }], 30).excess > 0);
    assert.equal(avDrift([video], 30), null);
  });
});

describe('bundled worker client', () => {
  it('accepts only a bare server origin', () => {
    assert.equal(serverOrigin('http://frameleaf-server:2283').href, 'http://frameleaf-server:2283/');
    assert.throws(() => serverOrigin('http://user:pass@server:2283'));
    assert.throws(() => serverOrigin('http://server:2283/?x=1'));
    assert.throws(() => serverOrigin('file:///etc/passwd'));
  });

  it('reports an answer the server gives before it has read the whole upload', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'fl408-upload-'));
    const file = path.join(folder, 'artifact');
    await writeFile(file, Buffer.alloc(32 * 1024 * 1024));
    const server = createServer((_request, response) => {
      response.statusCode = 403;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = createWorkerClient({ serverUrl: `http://127.0.0.1:${server.address().port}` });
      for (let attempt = 0; attempt < 5; attempt++)
        await assert.rejects(client.uploadArtifact(randomUUID(), 'claim', file, {}, {}), { status: 403 });
      // Nothing of the call is left open.
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reads declared SHA-1 and SHA-256 checksums in hex or base64', () => {
    const digest = createHash('sha256').update('x').digest();
    assert.equal(checksumOf(digest.toString('hex')).algorithm, 'sha256');
    assert.equal(checksumOf(digest.toString('base64')).algorithm, 'sha256');
    assert.equal(checksumOf(createHash('sha1').update('x').digest('hex')).algorithm, 'sha1');
    assert.equal(checksumOf(null), null);
    assert.throws(() => checksumOf('not a digest'));
  });
});

describe('bundled worker configuration', () => {
  it('is on by default and can be turned off', () => {
    assert.equal(workerConfig({}).enabled, true);
    assert.equal(workerConfig({}).serverUrl, 'http://frameleaf-server:2283');
    assert.equal(workerConfig({}).trustFile, '/run/frameleaf/studio-worker/enrolment.json');
    for (const value of ['false', 'FALSE', '0', 'off', 'no'])
      assert.equal(workerConfig({ FRAMELEAF_STUDIO_WORKER: value }).enabled, false);
  });

  it('declares half the memory, at most 8 GiB, in whole GiB', () => {
    assert.equal(workingMemoryBytes(null, 32 * GIB), 8n * BigInt(GIB));
    assert.equal(workingMemoryBytes(null, 7.5 * GIB), 3n * BigInt(GIB));
    assert.equal(workingMemoryBytes(null, 3 * GIB), 1n * BigInt(GIB));
    assert.equal(workingMemoryBytes(6n * BigInt(GIB), 64 * GIB), 6n * BigInt(GIB));
  });

  it('keeps a default for a mistyped limit', () => {
    const config = workerConfig({
      FRAMELEAF_STUDIO_WORKER_MAX_INPUT_BYTES: '8GB',
      FRAMELEAF_STUDIO_WORKER_POLL_MS: 'soon',
    });
    assert.equal(config.maxInputBytes, 8 * GIB);
    assert.equal(config.pollMs, 5000);
  });

  it('stops claiming with half the session left, so a long export keeps its lease', () => {
    const now = Date.parse('2026-11-22T00:00:00.000Z');
    const hour = 60 * 60_000;
    assert.equal(claimDeadline(new Date(now + 12 * hour).toISOString(), now), now + 6 * hour);
  });

  it('removes only the scratch a killed worker left', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'fl408-stale-'));
    try {
      await mkdir(path.join(folder, 'claim-old'));
      await writeFile(path.join(folder, 'claim-old', 'input'), 'bytes');
      await writeFile(path.join(folder, 'keep'), 'bytes');
      await clearStaleClaims(folder);
      assert.deepEqual(await readdir(folder), ['keep']);
      await clearStaleClaims(path.join(folder, 'missing'));
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reads only a complete enrolment', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'fl408-trust-'));
    try {
      const file = path.join(folder, 'enrolment.json');
      assert.equal(await readTrust(file), null);
      await writeFile(file, '{"version":1,"workerId":"w"');
      assert.equal(await readTrust(file), null);
      await writeFile(file, JSON.stringify({ version: 1, workerId: 'w', enrolmentSecret: 's' }));
      assert.deepEqual(await readTrust(file), {
        version: 1,
        workerId: 'w',
        enrolmentSecret: 's',
      });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('reports plainly that it cannot enrol without the shared volume (ML on another host)', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'fl408-trust-'));
    try {
      assert.equal(await trustVolumeMounted(path.join(folder, 'enrolment.json')), true);
      assert.equal(await trustVolumeMounted(path.join(folder, 'missing', 'enrolment.json')), false);
      await writeFile(path.join(folder, 'file'), '');
      assert.equal(await trustVolumeMounted(path.join(folder, 'file', 'enrolment.json')), false);
      assert.match(NO_TRUST_VOLUME, /^Cannot enrol: .*another host cannot enrol, so Studio stays unavailable/);
      assert.match(NO_TRUST_VOLUME, /FRAMELEAF_STUDIO_WORKER=false/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('treats an unknown or fallback adapter as software', () => {
    assert.equal(isSoftwareAdapter(null), true);
    assert.equal(isSoftwareAdapter({ isFallbackAdapter: true, vendor: 'nvidia' }), true);
    assert.equal(
      isSoftwareAdapter({
        isFallbackAdapter: false,
        vendor: 'mesa',
        architecture: 'llvmpipe',
      }),
      true,
    );
    assert.equal(isSoftwareAdapter({ isFallbackAdapter: null, vendor: 'nvidia' }), true);
    assert.equal(
      isSoftwareAdapter({
        isFallbackAdapter: false,
        vendor: 'nvidia',
        architecture: 'ampere',
      }),
      false,
    );
    assert.equal(toneWav({ seconds: 0.5 }).length, 44 + 24_000 * 4);
  });
});

/** A fake render-worker API that records every call and answers like the server. */
const fakeServer = async (claim, { media = MEDIA, inputBytes = new Map(), heartbeat = () => ({}), verifyMs = 0, inputStatus = () => 200 } = {}) => {
  const calls = [];
  const uploads = [];
  const root = `/api/render-workers/operations/${claim.operationId}`;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const route = request.url.split('?')[0];
    calls.push({
      method: request.method,
      route,
      session: request.headers['x-frameleaf-worker-session'],
      body: body.length && request.method === 'POST' ? JSON.parse(body) : null,
    });
    const json = (value) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(value));
    };
    if (request.headers['x-frameleaf-worker-session'] !== 'session-token') {
      response.statusCode = 401;
      return response.end();
    }
    if (route === `${root}/heartbeat`)
      return json({
        leaseExtended: true,
        leaseMs: 90_000,
        cancelRequested: false,
        pauseRequested: false,
        refusal: null,
        ...heartbeat(calls),
      });
    if (route.startsWith(`${root}/inputs/`)) {
      response.statusCode = inputStatus(calls);
      return response.end(response.statusCode === 200 ? (inputBytes.get(route) ?? media) : undefined);
    }
    if (route === `${root}/artifacts/0` && request.method === 'PUT') {
      uploads.push({
        query: new URL(request.url, 'http://x').searchParams,
        body,
        claimToken: request.headers['x-render-claim-token'],
      });
      await sleep(verifyMs);
      return json({ accepted: true, refusal: null });
    }
    if (['/checkpoints', '/validate', '/complete'].some((name) => route === root + name)) await sleep(verifyMs);
    if (route.startsWith(root)) return json({ accepted: true, refusal: null });
    response.statusCode = 404;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    uploads,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const fakeRenderer = ({ softwareRenderer = true, fail, onRender } = {}) => {
  const renders = [];
  return {
    softwareRenderer,
    drawsEffects: true,
    renders,
    async render(job) {
      renders.push(job);
      await onRender?.(job);
      if (fail) throw fail;
      const bytes = await readFile(job.files.get(ASSET));
      assert.deepEqual(bytes, MEDIA, 'the renderer reads the verified grant bytes');
      await writeFile(job.outputPath, 'encoded export');
      job.onProgress(0.5, {
        phase: 'rendering',
        currentFrame: Math.floor((job.bounds.outPoint - job.bounds.inPoint) / 2),
        totalFrames: job.bounds.outPoint - job.bounds.inPoint,
      });
    },
  };
};

const streams = async () => ({
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1280,
      height: 720,
      duration: '4.000000',
    },
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      sample_rate: '48000',
      duration: '4.010000',
    },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
});

describe('bundled worker executor', () => {
  let workRoot;
  beforeEach(async () => {
    workRoot = await mkdtemp(path.join(os.tmpdir(), 'fl408-work-'));
  });
  afterEach(async () => {
    await rm(workRoot, { recursive: true, force: true });
  });

  const run = async (claim, server, renderer, extra = {}) => {
    const client = createWorkerClient({
      serverUrl: server.url,
      sessionToken: 'session-token',
    });
    return executeBundledClaim(claim, {
      client,
      renderer,
      probe: streams,
      workRoot,
      maxInputBytes: GIB,
      ...extra,
    });
  };
  const routes = (server, claim) =>
    server.calls.map(
      ({ method, route }) => `${method} ${route.replace(`/api/render-workers/operations/${claim.operationId}`, '')}`,
    );

  it('waits for a slow read-back of the artifact at every step that verifies it', async (t) => {
    const claim = claimOf();
    // Time runs a hundred times faster here: an ordinary request may take 150 ms, and the platform's
    // own fetch gives up on an answer after about a second.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms) => timeout(ms / 100));
    const dispatcher = Symbol.for('undici.globalDispatcher.1');
    const server = await fakeServer(claim, { verifyMs: 2000 });
    await fetch(server.url).then((response) => response.arrayBuffer());
    const original = globalThis[dispatcher];
    globalThis[dispatcher] = new original.constructor({ headersTimeout: 300 });
    try {
      await assert.rejects(
        fetch(`${server.url}/api/render-workers/operations/${claim.operationId}/validate`, {
          method: 'POST',
          headers: { 'x-frameleaf-worker-session': 'session-token' },
        }),
      );
      const result = await run(claim, server, fakeRenderer());
      assert.equal(result.status, 'completed');
      assert.equal(server.uploads.length, 1);
    } finally {
      globalThis[dispatcher] = original;
      await server.close();
    }
  });

  it('stops waiting for the read-back when the lease is lost', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim, {
      verifyMs: 3000,
      heartbeat: (calls) => (calls.some((call) => call.route.endsWith('/checkpoints')) ? { leaseExtended: false } : {}),
    });
    try {
      const started = Date.now();
      const result = await run(claim, server, fakeRenderer(), { heartbeatIntervalMs: 100 });
      assert.equal(result.status, 'lease_lost');
      assert.ok(Date.now() - started < 2500);
      assert.equal(server.uploads.length, 0);
    } finally {
      await server.close();
    }
  });

  it('joins a stopped render before removing scratch and reports worker stop without owner cancellation', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim);
    const shutdown = new AbortController();
    let entered, finishCleanup;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const cleanup = new Promise((resolve) => {
      finishCleanup = resolve;
    });
    let closed = false;
    const renderer = fakeRenderer({
      onRender: async ({ signal }) => {
        entered();
        try {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
            if (signal.aborted) reject(signal.reason);
          });
        } finally {
          await cleanup;
          closed = true;
        }
      },
    });
    const result = run(claim, server, renderer, { signal: shutdown.signal });
    try {
      await started;
      shutdown.abort(new Error('WORKER_STOPPED'));
      assert.ok((await readdir(workRoot)).some((name) => name.startsWith('claim-')));
      assert.equal(closed, false);
      finishCleanup();
      assert.equal((await result).status, 'failed');
      assert.equal(closed, true);
      assert.deepEqual(await readdir(workRoot), []);
      assert.equal(server.calls.find((call) => call.route.endsWith('/fail')).body.errorCode, 'bundled_worker_stopped');
      assert.ok(!server.calls.some((call) => call.route.endsWith('/complete') || call.route.endsWith('/cancel-ack')));
      assert.equal(server.uploads.length, 0);
    } finally {
      shutdown.abort();
      finishCleanup();
      await result;
      await server.close();
    }
  });

  it('reports advancing slow frames every ten seconds without refreshing unchanged progress', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const claim = claimOf();
    const server = await fakeServer(claim);
    const renderer = fakeRenderer({
      onRender: async (job) => {
        const report = (frame) => job.onProgress(frame / 120, {
          phase: 'rendering', currentFrame: frame, totalFrames: 120,
        });
        report(0);
        now += 9999;
        report(1);
        now += 1;
        report(2);
        now += 10000;
        report(2);
        now += 10000;
        report(3);
      },
    });
    try {
      assert.equal((await run(claim, server, renderer)).status, 'completed');
      const reports = server.calls.filter((call) => call.route.endsWith('/progress') && call.body.stage === 'rendering');
      assert.deepEqual(reports.map((call) => call.body.processedUnits), [0, 2, 3, 60]);
      assert.ok(reports.every((call) => call.body.unit === 'frames'));
    } finally {
      await server.close();
    }
  });

  it('plans, reads its grants, renders, uploads, validates and completes', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim);
    const renderer = fakeRenderer();
    try {
      const result = await run(claim, server, renderer);
      assert.equal(result.status, 'completed');
      const order = routes(server, claim).filter((route) => !route.endsWith('/heartbeat'));
      assert.deepEqual(order, [
        'POST /checkpoints',
        'GET /inputs/grant.token-1',
        'POST /progress',
        'POST /progress',
        'POST /progress',
        'PUT /artifacts/0',
        'POST /validate',
        'POST /complete',
      ]);
      const reports = server.calls.filter((call) => call.route.endsWith('/progress')).map((call) => call.body);
      assert.deepEqual(
        reports.map((report) => report.stage),
        ['preparing', 'rendering', 'finalising'],
      );
      assert.equal(reports[1].unit, 'frames');
      assert.equal(reports[2].processedUnits, reports[2].totalUnits);
      const plan = server.calls.find((call) => call.route.endsWith('/checkpoints')).body;
      const recipe = bundledRecipe(claim, { drawsEffects: true });
      assert.deepEqual(
        {
          sequence: plan.sequence,
          chunkKey: plan.chunkKey,
          inputDigest: plan.inputDigest,
          timebase: plan.timebase,
          endTicks: plan.endTicks,
        },
        {
          sequence: 0,
          chunkKey: recipe.chunkKey,
          inputDigest: claim.artifactInputDigest,
          timebase: '1/30000',
          endTicks: '120000',
        },
      );
      const [upload] = server.uploads;
      assert.equal(upload.claimToken, claim.claimToken);
      assert.equal(upload.query.get('checksum'), sha256('encoded export'));
      assert.equal(upload.query.get('sizeInBytes'), String('encoded export'.length));
      assert.deepEqual(server.calls.find((call) => call.route.endsWith('/complete')).body, {
        claimToken: claim.claimToken,
        artifactSequence: 0,
        resultAssetId: null,
      });
      assert.ok(server.calls.every((call) => call.session === 'session-token'));
      assert.deepEqual(renderer.renders[0].bounds, {
        inPoint: 0,
        outPoint: 120,
      });
    } finally {
      await server.close();
    }
  });

  it('FL-2511 hands the engine a readable copy of a video Chromium cannot decode, and leaves a broken one for it to name', { skip: process.platform === 'win32' }, async () => {
    for (const kind of ['renders', 'reads', 'broken']) {
      const claim = claimOf();
      const server = await fakeServer(claim);
      const renderer = { ...fakeRenderer(), decodesHevc: kind === 'reads' };
      // The stand-in for ffmpeg writes the file it is told to, as the last argument, or fails.
      const ffmpeg = path.join(workRoot, `ffmpeg-${kind}`);
      await writeFile(ffmpeg, kind === 'broken' ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\nfor last; do :; done\nprintf %s '${MEDIA}' > "$last"\n`, { mode: 0o755 });
      const probe = async (file) => {
        const result = await streams();
        if (file.includes('inputs')) result.streams[0].codec_name = 'hevc';
        return result;
      };
      try {
        const result = await run(claim, server, renderer, { probe, ffmpeg });
        // The film may not show the broken one; the engine refuses it by name if it does.
        assert.equal(result.status, 'completed');
        assert.equal([...renderer.renders[0].files.values()][0].endsWith('-h264.mov'), kind === 'renders');
      } finally {
        await server.close();
      }
    }
  });

  it('passes distinct verified font grants to the renderer without overwriting scratch inputs', async () => {
    const claim = claimOf();
    const first = Buffer.from('\x00\x01\x00\x00first font fixture');
    const second = Buffer.from('\x00\x01\x00\x00second font fixture');
    const inputBytes = new Map();
    for (const [family, bytes] of [
      ['Inter', first],
      ['Other', second],
    ]) {
      const inputId = `font:${family}`;
      const url = `/api/render-workers/operations/${claim.operationId}/inputs/${family}`;
      claim.inputs.push({
        inputId,
        kind: 'font',
        resourceId: family,
        checksum: sha256(bytes),
        url,
      });
      claim.snapshot.studio.resources.push({
        kind: 'font',
        key: inputId,
        id: family,
        grant: 'render',
        checksum: sha256(bytes),
      });
      inputBytes.set(url, bytes);
    }
    const server = await fakeServer(claim, { inputBytes });
    const renderer = fakeRenderer();
    try {
      assert.equal((await run(claim, server, renderer)).status, 'completed');
      assert.deepEqual(
        renderer.renders[0].fonts.map((face) => Buffer.from(face.base64, 'base64')),
        [first, second],
      );
      assert.equal(renderer.renders[0].files.size, 1, 'font bytes are not timeline media');
    } finally {
      await server.close();
    }
  });

  // FL-1557: the compound clip's media and the Lottie file are granted inputs like any other media.
  const compositeClaim = () => {
    const claim = claimOf();
    claim.snapshot.studio.graph = compositeGraph();
    const inputBytes = new Map();
    for (const [kind, id, bytes] of [
      ['library-asset', NESTED, MEDIA],
      ['project-import', LOTTIE, LOTTIE_BYTES],
    ]) {
      const url = `/api/render-workers/operations/${claim.operationId}/inputs/${id}`;
      claim.inputs.push({ inputId: `${kind}:${id}`, kind, resourceId: id, checksum: sha256(bytes), url });
      inputBytes.set(url, bytes);
    }
    return { claim, inputBytes };
  };

  it('renders a title, a compound clip and a Lottie clip from their verified grants', async () => {
    const { claim, inputBytes } = compositeClaim();
    const server = await fakeServer(claim, { inputBytes });
    const read = {};
    const renderer = fakeRenderer({
      // Scratch inputs are removed once the claim ends; read them while the engine would.
      onRender: async (job) => {
        read.lottie = await readFile(job.files.get(LOTTIE));
        read.nested = await readFile(job.files.get(NESTED));
      },
    });
    try {
      assert.equal((await run(claim, server, renderer)).status, 'completed');
      const [job] = renderer.renders;
      assert.deepEqual([...job.files.keys()].sort(), [ASSET, LOTTIE, NESTED].sort());
      assert.deepEqual(read, { lottie: LOTTIE_BYTES, nested: MEDIA });
      assert.deepEqual(job.project, compositeGraph());
      assert.deepEqual(job.bounds, { inPoint: 0, outPoint: 120 });
    } finally {
      await server.close();
    }
  });

  it('refuses a Lottie clip whose file was not granted', async () => {
    const { claim, inputBytes } = compositeClaim();
    claim.inputs = claim.inputs.filter((input) => input.resourceId !== LOTTIE);
    const server = await fakeServer(claim, { inputBytes });
    const renderer = fakeRenderer();
    try {
      assert.equal((await run(claim, server, renderer)).code, 'missing_media');
      assert.equal(renderer.renders.length, 0);
    } finally {
      await server.close();
    }
  });

  it('reports a claim it cannot render with a stable code and reason, without planning it', async () => {
    const claim = claimOf();
    claim.settings.format = 'prores-422-hq';
    const server = await fakeServer(claim);
    try {
      const result = await run(claim, server, fakeRenderer());
      assert.deepEqual(result, {
        status: 'refused',
        operationId: claim.operationId,
        code: 'needs_10bit',
      });
      const fail = server.calls.find((call) => call.route.endsWith('/fail'));
      assert.equal(fail.body.errorCode, 'bundled_needs_10bit');
      assert.match(fail.body.error, /10-bit picture.*Choose ProRes 422/);
      assert.ok(!server.calls.some((call) => call.route.endsWith('/checkpoints')));
    } finally {
      await server.close();
    }
  });

  it('says the disk is full rather than blaming the render (FL-2117)', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim);
    const renderer = fakeRenderer({
      onRender: async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      },
    });
    try {
      await run(claim, server, renderer);
      const fail = server.calls.find((call) => call.route.endsWith('/fail'));
      assert.equal(fail.body.errorCode, 'bundled_storage_full');
      assert.match(fail.body.error, /disk space/);
    } finally {
      await server.close();
    }
  });

  it('says the disk is full when it fills up while the chosen format is written (FL-2117)', async () => {
    const claim = claimOf();
    claim.settings = { ...claim.settings, format: 'webm-vp9' };
    const ffmpeg = path.join(workRoot, 'full-disk.sh');
    const report = 'echo "frame= 12" >&2\necho "av_interleaved_write_frame(): No space left on device" >&2';
    await writeFile(ffmpeg, `#!/bin/sh\n${report}\nexit 1\n`, { mode: 0o700 });
    const server = await fakeServer(claim);
    const renderer = Object.assign(fakeRenderer(), { encoders: ['libvpx-vp9', 'libopus'] });
    try {
      assert.equal((await run(claim, server, renderer, { ffmpeg })).code, 'storage_full');
      const fail = server.calls.find((call) => call.route.endsWith('/fail'));
      assert.equal(fail.body.errorCode, 'bundled_storage_full');
    } finally {
      await server.close();
    }
  });

  it('says that an export got stuck, in the engine and while a video is converted (FL-2511)', async () => {
    const stuck = () => {
      throw stalledError('ffmpeg');
    };
    // The conversion reads `pix_fmt` for its ffmpeg command, so this stands where that ffmpeg would.
    const hevc = {
      codec_type: 'video',
      codec_name: 'hevc',
      get pix_fmt() {
        return stuck();
      },
    };
    for (const [renderer, extra] of [
      [fakeRenderer({ onRender: stuck }), {}],
      [fakeRenderer(), { probe: async () => ({ streams: [hevc], format: { format_name: 'mov' } }) }],
    ]) {
      const claim = claimOf();
      const server = await fakeServer(claim);
      try {
        assert.equal((await run(claim, server, renderer, extra)).code, 'stalled');
        const fail = server.calls.find((call) => call.route.endsWith('/fail'));
        assert.equal(fail.body.errorCode, 'bundled_stalled');
        assert.match(fail.body.error, /got stuck/);
      } finally {
        await server.close();
      }
    }
  });

  it('reuses the artifact a lost attempt finished instead of rendering it again', async () => {
    const claim = claimOf();
    const { chunkKey } = bundledRecipe(claim, { drawsEffects: true });
    claim.checkpoints = [{ id: 'c', sequence: 0, state: 'complete', chunkKey }];
    claim.attempt = 2;
    const server = await fakeServer(claim);
    const renderer = fakeRenderer();
    try {
      assert.equal((await run(claim, server, renderer)).status, 'completed');
      assert.equal(renderer.renders.length, 0);
      assert.equal(server.uploads.length, 0);
      const order = routes(server, claim).filter((route) => !route.endsWith('/heartbeat'));
      assert.deepEqual(order, ['POST /checkpoints', 'POST /validate', 'POST /complete']);
    } finally {
      await server.close();
    }
  });

  it('refuses media whose bytes do not match the granted checksum', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim, {
      media: Buffer.from('changed bytes'),
    });
    const renderer = fakeRenderer();
    try {
      const result = await run(claim, server, renderer);
      assert.equal(result.code, 'input_changed');
      assert.equal(server.calls.find((call) => call.route.endsWith('/fail')).body.errorCode, 'bundled_input_changed');
      assert.equal(renderer.renders.length, 0);
    } finally {
      await server.close();
    }
  });

  it('refuses inputs over its byte budget', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim);
    try {
      const result = await run(claim, server, fakeRenderer(), {
        maxInputBytes: 4,
      });
      assert.equal(result.code, 'inputs_too_large');
    } finally {
      await server.close();
    }
  });

  it('refuses a resource kind it cannot render', async () => {
    const claim = claimOf();
    claim.inputs.push({
      ...claim.inputs[0],
      inputId: 'model:x',
      kind: 'model',
      resourceId: 'x',
    });
    const server = await fakeServer(claim);
    try {
      assert.equal((await run(claim, server, fakeRenderer())).code, 'unsupported_resource');
    } finally {
      await server.close();
    }
  });

  it('serves a LUT kept with the project to the engine by its id (FL-1558)', async () => {
    const claim = claimOf();
    claim.inputs.push({
      ...claim.inputs[0],
      inputId: 'lut:x',
      kind: 'lut',
      resourceId: 'x',
    });
    const server = await fakeServer(claim);
    let served;
    const renderer = fakeRenderer({
      onRender: async (job) => {
        served = await readFile(job.files.get('x'));
      },
    });
    try {
      const result = await run(claim, server, renderer);
      assert.notEqual(result.code, 'unsupported_resource');
      assert.equal(renderer.renders.length, 1);
      assert.deepEqual(served, MEDIA, 'the engine reads the LUT by its import id');
    } finally {
      await server.close();
    }
  });

  it('reports an engine refusal with its reason', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim);
    try {
      const failure = new BundledRefusal(
        'effects_need_gpu',
        'This project uses effects, and the bundled Studio worker has no GPU.',
      );
      const result = await run(claim, server, fakeRenderer({ fail: failure }));
      assert.equal(result.code, 'effects_need_gpu');
      assert.match(server.calls.find((call) => call.route.endsWith('/fail')).body.error, /no GPU/);
    } finally {
      await server.close();
    }
  });

  const reads = (server) => server.calls.filter((call) => call.route.includes('/inputs/')).length;
  const beats = (server) => server.calls.filter((call) => call.route.endsWith('/heartbeat')).length;
  const patient = (server, inputRetryMs, inputWaitMs) => ({
    heartbeatIntervalMs: 250,
    client: createWorkerClient({ serverUrl: server.url, sessionToken: 'session-token', inputRetryMs, inputWaitMs }),
  });

  it('asks again for an original the server is still reading, and keeps its lease meanwhile (FL-2511)', async () => {
    const claim = claimOf();
    const server = await fakeServer(claim, { inputStatus: (calls) => (reads({ calls }) <= 2 ? 503 : 200) });
    try {
      const result = await run(claim, server, fakeRenderer(), patient(server, 600));
      assert.equal(result.status, 'completed');
      assert.equal(reads(server), 3);
      const last = server.calls.findLastIndex((call) => call.route.includes('/inputs/'));
      assert.ok(beats({ calls: server.calls.slice(0, last) }) >= 3, 'the lease was renewed while it waited');
    } finally {
      await server.close();
    }
  });

  for (const [answer, status] of [
    [{ cancelRequested: true }, 'cancelled'],
    [{ pauseRequested: true }, 'paused'],
    [{ leaseExtended: false }, 'lease_lost'],
  ])
    it(`stops waiting for an original at once: ${status} (FL-2511)`, async () => {
      const claim = claimOf();
      const server = await fakeServer(claim, {
        inputStatus: () => 503,
        heartbeat: (calls) => (reads({ calls }) ? answer : {}),
      });
      try {
        const started = Date.now();
        const result = await run(claim, server, fakeRenderer(), patient(server, 60_000));
        assert.equal(result.status, status);
        assert.ok(Date.now() - started < 10_000);
        assert.equal(reads(server), 1);
        assert.ok(!server.calls.some((call) => call.route.endsWith('/fail')));
      } finally {
        await server.close();
      }
    });

  it('does not ask again after any other answer, nor for ever (FL-2511)', async () => {
    for (const [status, waitMs, asked] of [
      [404, 60_000, 1],
      [409, 60_000, 1],
      [500, 60_000, 1],
      [503, 0, 1],
    ]) {
      const claim = claimOf();
      const server = await fakeServer(claim, { inputStatus: () => status });
      try {
        const result = await run(claim, server, fakeRenderer(), patient(server, 10, waitMs));
        assert.notEqual(result?.status, 'completed');
        assert.equal(reads(server), asked, `${status}`);
      } finally {
        await server.close();
      }
    }
  });

  it('acknowledges a cancel and stops rendering instead of reporting a failure', async () => {
    const claim = claimOf();
    let cancelled = false;
    const server = await fakeServer(claim, {
      heartbeat: () => (cancelled ? { cancelRequested: true } : {}),
    });
    const renderer = fakeRenderer({
      onRender: async (job) => {
        cancelled = true;
        await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
        throw job.signal.reason;
      },
    });
    try {
      const result = await run(claim, server, renderer, {
        heartbeatIntervalMs: 250,
      });
      assert.equal(result.status, 'cancelled');
      const ack = server.calls.find((call) => call.route.endsWith('/cancel-ack'));
      assert.deepEqual(ack.body, {
        claimToken: claim.claimToken,
        released: true,
      });
      assert.ok(!server.calls.some((call) => call.route.endsWith('/fail')));
      assert.equal(server.uploads.length, 0);
    } finally {
      await server.close();
    }
  });

  it('stops quietly when the server takes the claim back (pause or lost lease)', async () => {
    const claim = claimOf();
    let paused = false;
    const server = await fakeServer(claim, {
      heartbeat: () => (paused ? { pauseRequested: true } : {}),
    });
    const renderer = fakeRenderer({
      onRender: async (job) => {
        paused = true;
        await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
        throw job.signal.reason;
      },
    });
    try {
      const result = await run(claim, server, renderer, {
        heartbeatIntervalMs: 250,
      });
      assert.equal(result.status, 'paused');
      assert.ok(!server.calls.some((call) => call.route.endsWith('/fail') || call.route.endsWith('/complete')));
    } finally {
      await server.close();
    }
  });
});

describe('lease', () => {
  it('reports lease loss when heartbeats stop being acknowledged past the deadline', async () => {
    let now = 0;
    const client = {
      post: async () => ({ leaseExtended: false, leaseMs: 90_000 }),
    };
    const lease = holdLease({
      client,
      operationId: 'o',
      claimToken: 't',
      leaseMs: 1000,
      intervalMs: 60_000,
      now: () => now,
    });
    await assert.rejects(lease.beat(), /LEASE_LOST/);
    assert.equal(lease.state.reason, 'LEASE_LOST');
    await lease.release();
    now = 5000;
  });
});

describe('renderer', () => {
  /** A stand-in prepared engine: a browser whose render runs until the browser is closed. */
  const fakeEngine = async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frameleaf-fake-engine-'));
    const write = async (file, text) => {
      await import('node:fs/promises').then(({ mkdir }) =>
        mkdir(path.dirname(path.join(dir, file)), { recursive: true }),
      );
      await writeFile(path.join(dir, file), text);
    };
    await write('package.json', '{"name":"engine","type":"module"}');
    await write('dist/headless.html', '<html></html>');
    await write(
      'node_modules/playwright/index.js',
      `module.exports.chromium = { launch: async () => {
        let closed; const gone = new Promise((_, reject) => { closed = reject; }); gone.catch(() => {});
        const page = { route: async () => {}, goto: async () => {}, waitForFunction: async () => {}, evaluate: async () => null,
          exposeBinding: async () => {}, gone };
        return { newPage: async () => page, close: async () => closed(new Error('browser closed')) };
      } };`,
    );
    await write(
      'headless/server.mjs',
      "export const createHarnessServer = async () => ({ harnessUrl: 'http://127.0.0.1:1/', mediaUrl: () => '', close: async () => {} });",
    );
    await write('headless/lib/cli.mjs', 'export const chromeLaunchArgs = () => [];');
    await write('headless/lib/render-core.mjs', 'export const renderJob = (page) => page.gone;');
    const font = Buffer.from('\x00\x01\x00\x00font fixture');
    await write('runtime/admission-font.ttf', font);
    await write(
      'runtime/admission-font.json',
      JSON.stringify({
        schemaVersion: 1,
        sourceFile: 'inter-latin-400-normal.ttf',
        sha256: sha256(font),
      }),
    );
    return dir;
  };

  it('FL-2511 asks for the graphics card again at every check', async () => {
    const engineDir = await fakeEngine();
    const key = `frameleaf-browser-${randomUUID()}`;
    const launches = (globalThis[key] = []);
    try {
      await writeFile(
        path.join(engineDir, 'node_modules/playwright/index.js'),
        `module.exports.chromium = { launch: async ({ args }) => {
          globalThis[${JSON.stringify(key)}].push(args.includes('--use-angle=swiftshader') ? 'processor' : 'card');
          const page = { route: async () => {}, goto: async () => {}, waitForFunction: async () => {}, evaluate: async () => false };
          return { newPage: async () => page, close: async () => {} };
        } };`,
      );
      await writeFile(
        path.join(engineDir, 'headless/lib/render-core.mjs'),
        "export const renderJob = async () => { throw new Error('enough'); };",
      );
      const renderer = await createEngineRenderer({ engineDir, chromiumPath: '/bin/true', ffmpeg: '/usr/bin/true' });
      await renderer.conformance().catch(() => {});
      await renderer.conformance().catch(() => {});
      assert.deepEqual(launches, ['card', 'processor', 'card', 'processor']);
    } finally {
      delete globalThis[key];
      await rm(engineDir, { recursive: true, force: true });
    }
  });

  it('FL-2511 gives a film as long as it moves, and ends one that stands still', async () => {
    const engineDir = await fakeEngine();
    const key = `frameleaf-browser-${randomUUID()}`;
    const seen = (globalThis[key] = {});
    try {
      await writeFile(
        path.join(engineDir, 'node_modules/playwright/index.js'),
        `module.exports.chromium = { launch: async () => {
          let end; const gone = new Promise((_, reject) => { end = reject; }); gone.catch(() => {});
          const page = { route: async () => {}, goto: async () => {}, waitForFunction: async () => {}, evaluate: async () => true,
            exposeBinding: async (_name, moved) => { page.moved = () => moved({}, { progress: 1 }); }, gone,
            close: async () => end(new Error('page closed')) };
          return { newPage: async () => page, close: async () => {} };
        } };`,
      );
      await writeFile(
        path.join(engineDir, 'headless/lib/render-core.mjs'),
        `export const renderJob = async (page, _job, options) => {
          const seen = globalThis[${JSON.stringify(key)}];
          seen.limit = options.downloadTimeoutMs;
          for (seen.moves = 0; seen.moves < 10; seen.moves++) {
            page.moved();
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return page.gone;
        };`,
      );
      const renderer = await createEngineRenderer({ engineDir, chromiumPath: '/bin/true', stallMs: 400 });
      const job = { project: {}, files: new Map(), settings: {}, bounds: {}, outputPath: '/tmp/never' };
      await assert.rejects(renderer.render(job), /stopped making progress/);
      assert.deepEqual(seen, { limit: 0, moves: 10 });
    } finally {
      delete globalThis[key];
      await rm(engineDir, { recursive: true, force: true });
    }
  });

  it('joins one browser close before ending stopped conformance', { skip: process.platform === 'win32' }, async () => {
    const engineDir = await fakeEngine();
    const key = `frameleaf-browser-${randomUUID()}`;
    const shutdown = new AbortController();
    const reason = new Error('WORKER_STOPPED');
    let rendering, closeStarted, finishClose;
    const entered = new Promise((resolve) => {
      rendering = resolve;
    });
    const closing = new Promise((resolve) => {
      closeStarted = resolve;
    });
    const closed = new Promise((resolve) => {
      finishClose = resolve;
    });
    let closeCalls = 0,
      harnessCloses = 0,
      settled = false;
    globalThis[key] = {
      rendering,
      close: () => {
        closeCalls++;
        closeStarted();
        return closed;
      },
      harnessClose: () => {
        harnessCloses++;
      },
    };
    let result;
    try {
      await writeFile(
        path.join(engineDir, 'node_modules/playwright/index.js'),
        `
        const state = globalThis[${JSON.stringify(key)}];
        module.exports.chromium = { launch: async () => {
          let end; const gone = new Promise((_, reject) => { end = reject; }); gone.catch(() => {});
          const page = { route: async () => {}, goto: async () => {}, waitForFunction: async () => {}, evaluate: async () => true, gone };
          return { newPage: async () => page, close: async () => { end(new Error('browser closed')); await state.close(); } };
        } };
      `,
      );
      await writeFile(
        path.join(engineDir, 'headless/lib/render-core.mjs'),
        `export const renderJob = (page) => { globalThis[${JSON.stringify(key)}].rendering(); return page.gone; };`,
      );
      await writeFile(
        path.join(engineDir, 'headless/server.mjs'),
        `export const createHarnessServer = async () => ({ harnessUrl: 'http://127.0.0.1:1/', mediaUrl: () => '', close: async () => globalThis[${JSON.stringify(key)}].harnessClose() });`,
      );
      const renderer = await createEngineRenderer({
        engineDir,
        chromiumPath: '/bin/true',
        ffmpeg: '/usr/bin/true',
      });
      result = renderer.conformance({ signal: shutdown.signal }).then(
        (value) => {
          settled = true;
          return { value };
        },
        (error) => {
          settled = true;
          return { error };
        },
      );
      await Promise.race([
        entered,
        result.then(({ error }) => {
          throw error ?? new Error('conformance ended before rendering');
        }),
      ]);
      shutdown.abort(reason);
      await closing;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(closeCalls, 1);
      assert.equal(harnessCloses, 0);
      finishClose();
      assert.equal((await result).error, reason);
      assert.equal(closeCalls, 1);
      assert.equal(harnessCloses, 1);
    } finally {
      shutdown.abort(reason);
      finishClose();
      await result;
      delete globalThis[key];
      await rm(engineDir, { recursive: true, force: true });
    }
  });

  it(
    'refuses native admission without its private font before launching a browser',
    { skip: process.platform === 'win32' },
    async () => {
      const engineDir = await fakeEngine();
      try {
        const renderer = await createEngineRenderer({
          engineDir,
          chromiumPath: '/private/chrome',
          browserGuard: '/private/guard',
          admissionFontDir: path.join(engineDir, 'missing-font'),
          ffmpeg: '/usr/bin/true',
        });
        await assert.rejects(renderer.conformance({ signal: AbortSignal.timeout(1000) }), { code: 'font_refused' });
      } finally {
        await rm(engineDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'passes container browser ownership without enabling native sandbox restrictions',
    { skip: process.platform === 'win32' },
    async () => {
      const engineDir = await fakeEngine();
      const key = `frameleaf-container-guard-${randomUUID()}`;
      const sentinel = new Error('launch captured');
      let launch;
      globalThis[key] = (options) => {
        launch = options;
        throw sentinel;
      };
      try {
        await writeFile(
          path.join(engineDir, 'node_modules/playwright/index.js'),
          `module.exports.chromium = { launch: async options => globalThis[${JSON.stringify(key)}](options) };`,
        );
        await writeFile(
          path.join(engineDir, 'headless/lib/cli.mjs'),
          'export const chromeLaunchArgs = () => ["--no-sandbox"];',
        );
        const renderer = await createEngineRenderer({
          engineDir,
          chromiumPath: '/usr/local/bin/frameleaf-studio-browser',
        });
        await assert.rejects(renderer.conformance(), (error) => error === sentinel);
        assert.equal(launch.executablePath, '/usr/local/bin/frameleaf-studio-browser');
        assert.equal(launch.env?.FRAMELEAF_STUDIO_OWNER_PID, String(process.pid));
        assert.equal(launch.chromiumSandbox, undefined);
        assert(launch.args.includes('--no-sandbox'));
      } finally {
        delete globalThis[key];
        await rm(engineDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'uses the private guardian, real browser path and sandbox for native launches',
    { skip: process.platform === 'win32' },
    async () => {
      const engineDir = await fakeEngine();
      const key = `frameleaf-guard-${randomUUID()}`;
      const sentinel = new Error('launch captured');
      let launch;
      globalThis[key] = (options) => {
        launch = options;
        throw sentinel;
      };
      try {
        await writeFile(
          path.join(engineDir, 'node_modules/playwright/index.js'),
          `module.exports.chromium = { launch: async options => globalThis[${JSON.stringify(key)}](options) };`,
        );
        const renderer = await createEngineRenderer({
          engineDir,
          chromiumPath: '/private/chrome',
          browserGuard: '/private/guard',
          admissionFontDir: path.join(engineDir, 'runtime'),
          ffmpeg: '/usr/bin/true',
        });
        await assert.rejects(renderer.conformance(), (error) => error === sentinel);
        assert.equal(launch.executablePath, '/private/guard');
        assert.equal(launch.env.FRAMELEAF_STUDIO_CHROMIUM, '/private/chrome');
        assert.equal(launch.env.FRAMELEAF_STUDIO_OWNER_PID, String(process.pid));
        assert.equal(launch.chromiumSandbox, true);
      } finally {
        delete globalThis[key];
        await rm(engineDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'joins a browser returned after startup cancellation without opening a page',
    { skip: process.platform === 'win32' },
    async () => {
      const engineDir = await fakeEngine();
      const key = `frameleaf-late-browser-${randomUUID()}`;
      const shutdown = new AbortController();
      const reason = new Error('WORKER_STOPPED');
      let enterLaunch, returnBrowser, enterClose, finishClose;
      const launching = new Promise((resolve) => {
        enterLaunch = resolve;
      });
      const launched = new Promise((resolve) => {
        returnBrowser = resolve;
      });
      const closing = new Promise((resolve) => {
        enterClose = resolve;
      });
      const closed = new Promise((resolve) => {
        finishClose = resolve;
      });
      let pageCalls = 0,
        closeCalls = 0,
        harnessCloses = 0,
        settled = false;
      const browser = {
        newPage: async () => {
          pageCalls++;
          throw new Error('page opened after stop');
        },
        close: async () => {
          closeCalls++;
          enterClose();
          await closed;
        },
      };
      globalThis[key] = {
        launch: () => {
          enterLaunch();
          return launched;
        },
        harnessClose: () => {
          harnessCloses++;
        },
      };
      let result;
      try {
        await writeFile(
          path.join(engineDir, 'node_modules/playwright/index.js'),
          `module.exports.chromium = { launch: async () => globalThis[${JSON.stringify(key)}].launch() };`,
        );
        await writeFile(
          path.join(engineDir, 'headless/server.mjs'),
          `export const createHarnessServer = async () => ({ harnessUrl: 'http://127.0.0.1:1/', close: async () => globalThis[${JSON.stringify(key)}].harnessClose() });`,
        );
        const renderer = await createEngineRenderer({
          engineDir,
          chromiumPath: '/bin/true',
          ffmpeg: '/usr/bin/true',
        });
        result = renderer.conformance({ signal: shutdown.signal }).then(
          (value) => {
            settled = true;
            return { value };
          },
          (error) => {
            settled = true;
            return { error };
          },
        );
        await Promise.race([
          launching,
          result.then(({ error }) => {
            throw error ?? new Error('startup ended before browser launch');
          }),
        ]);
        shutdown.abort(reason);
        returnBrowser(browser);
        await closing;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(pageCalls, 0);
        assert.equal(closeCalls, 1);
        assert.equal(harnessCloses, 0);
        assert.equal(settled, false);
        finishClose();
        assert.equal((await result).error, reason);
        assert.equal(harnessCloses, 1);
      } finally {
        shutdown.abort(reason);
        returnBrowser(browser);
        finishClose();
        await result;
        delete globalThis[key];
        await rm(engineDir, { recursive: true, force: true });
      }
    },
  );

  it('refuses native browser fallbacks and sandbox disable flags', { skip: process.platform === 'win32' }, async () => {
    await assert.rejects(
      createEngineRenderer({
        chromiumPath: 'relative',
        browserGuard: '/private/guard',
      }),
      /private browser/,
    );
    await assert.rejects(
      createEngineRenderer({
        chromiumPath: '/private/chrome',
        browserGuard: 'relative',
      }),
      /private browser/,
    );
    for (const flag of [
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--disable-setuid-sandbox',
      '--disable-seccomp-filter-sandbox',
    ]) {
      const engineDir = await fakeEngine();
      try {
        await writeFile(
          path.join(engineDir, 'headless/lib/cli.mjs'),
          `export const chromeLaunchArgs = () => [${JSON.stringify(flag)}];`,
        );
        await assert.rejects(
          createEngineRenderer({
            engineDir,
            chromiumPath: '/private/chrome',
            browserGuard: '/private/guard',
          }),
          /sandboxing/,
        );
      } finally {
        await rm(engineDir, { recursive: true, force: true });
      }
    }
  });

  it('stops a render whose lease was lost before the browser opened instead of rendering to the end', async () => {
    const engineDir = await fakeEngine();
    try {
      const renderer = await createEngineRenderer({
        engineDir,
        chromiumPath: '/bin/true',
        ffmpeg: '/usr/bin/true',
      });
      const reason = new Error('LEASE_LOST');
      const rendering = renderer.render({
        project: {},
        files: new Map(),
        settings: { fps: 30 },
        bounds: { inPoint: 0, outPoint: 30 },
        outputPath: path.join(engineDir, 'out.mp4'),
        signal: AbortSignal.abort(reason),
      });
      const stalled = new Promise((resolve) => setTimeout(() => resolve('still rendering'), 2000).unref());
      assert.equal(
        await Promise.race([
          rendering.then(
            () => 'finished',
            (error) => error,
          ),
          stalled,
        ]),
        reason,
      );
    } finally {
      await rm(engineDir, { recursive: true, force: true });
    }
  });
});

describe('worker shutdown', () => {
  it('refuses startup and conformance before opening resources when already stopped', async () => {
    const reason = new Error('WORKER_STOPPED');
    const signal = AbortSignal.abort(reason);
    await assert.rejects(main(signal), (error) => error === reason);
    await assert.rejects(createEngineRenderer({ engineDir: '/not-a-runtime', signal }), (error) => error === reason);
    await assert.rejects(probeExportMatrix({ master: '/not-an-input', signal }), (error) => error === reason);
  });

  it('stops and joins an in-flight heartbeat without claiming an owner cancel', async () => {
    const shutdown = new AbortController();
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const client = {
      post: (_path, _body, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
          entered();
        }),
    };
    const lease = holdLease({
      client,
      operationId: 'o',
      claimToken: 't',
      leaseMs: 60_000,
      intervalMs: 60_000,
      signal: shutdown.signal,
    });
    try {
      const beating = assert.rejects(lease.beat(), /WORKER_STOPPED/);
      await started;
      shutdown.abort();
      await beating;
      assert.equal(lease.state.reason, 'WORKER_STOPPED');
      assert.equal(lease.state.cancelled, false);
    } finally {
      shutdown.abort();
      await lease.release();
    }
  });

  it('ignores a heartbeat reply delivered after worker stop', async () => {
    const shutdown = new AbortController();
    let respond;
    const response = new Promise((resolve) => {
      respond = resolve;
    });
    const client = { post: () => response };
    const lease = holdLease({
      client,
      operationId: 'o',
      claimToken: 't',
      leaseMs: 60_000,
      intervalMs: 60_000,
      signal: shutdown.signal,
    });
    try {
      const beating = assert.rejects(lease.beat(), /WORKER_STOPPED/);
      shutdown.abort();
      respond({ cancelRequested: true, leaseExtended: true, leaseMs: 60_000 });
      await beating;
      assert.equal(lease.state.reason, 'WORKER_STOPPED');
      assert.equal(lease.state.cancelled, false);
    } finally {
      shutdown.abort();
      respond({});
      await lease.release();
    }
  });

  it('joins a killed media process before returning its abort error', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'frameleaf-worker-child-'));
    const pidFile = path.join(folder, 'pid');
    const shutdown = new AbortController();
    const result = execFileClosed(
      process.execPath,
      [
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)',
        pidFile,
      ],
      { signal: shutdown.signal, timeout: 5000 },
    ).then(
      (output) => ({ output }),
      (error) => ({ error }),
    );
    try {
      let pid;
      const deadline = Date.now() + 3000;
      while (!pid) {
        try {
          pid = Number(await readFile(pidFile, 'utf8'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        assert.ok(Date.now() < deadline, 'fixture child did not start');
        if (!pid) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      shutdown.abort();
      assert.equal((await result).error.code, 'ABORT_ERR');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      shutdown.abort();
      await result;
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe('native admission readiness', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const engine = 'a'.repeat(40);
  const session = () => ({
    workerId: ASSET,
    sessionToken: 'synthetic-session-token',
    expiresAt: new Date(now + 60 * 60_000).toISOString(),
    scopes: ['studio_export'],
    leaseMs: 90_000,
    heartbeatIntervalMs: 15_000,
  });

  it('reports only admitted engine identity and expiry, without credentials', () => {
    const message = sessionReady({ ...session(), enrolmentSecret: 'synthetic-enrolment-secret' }, ASSET, engine, now);
    assert.deepEqual(message, {
      protocolVersion: 1,
      state: 'ready',
      engineDigest: engine,
      expiresAt: session().expiresAt,
    });
    assert.equal(JSON.stringify(message).includes('synthetic-'), false);
  });

  it('refuses unusable sessions before readiness or claims', () => {
    for (const change of [
      { workerId: 'another-worker' },
      { sessionToken: '' },
      { sessionToken: 'bad\nheader' },
      { sessionToken: 'x'.repeat(1025) },
      { expiresAt: 'invalid' },
      { expiresAt: new Date(now - 1).toISOString() },
      { expiresAt: new Date(now + 10 * 60_000).toISOString() },
      { scopes: [] },
      { scopes: ['thumbnail'] },
      { leaseMs: 0 },
      { leaseMs: 2_147_483_648 },
      { heartbeatIntervalMs: 0 },
      { heartbeatIntervalMs: 90_000 },
      { heartbeatIntervalMs: 1.5 },
    ])
      assert.throws(() => sessionReady({ ...session(), ...change }, ASSET, engine, now), /WORKER_ADMISSION_INVALID/);
    assert.throws(() => sessionReady(null, ASSET, engine, now), /WORKER_ADMISSION_INVALID/);
    assert.throws(() => sessionReady(session(), ASSET, 'not-pinned', now), /WORKER_ADMISSION_INVALID/);
    assert.throws(() => sessionReady(session(), ASSET, { toString: () => engine }, now), /WORKER_ADMISSION_INVALID/);
  });

  it('requires owner IPC, and a disabled worker never announces readiness', async () => {
    const worker = fileURLToPath(new URL('./bundled-worker.mjs', import.meta.url));
    for (const ipc of [false, true]) {
      const child = spawn(process.execPath, [worker, '--owner-pipe'], {
        env: { ...process.env, FRAMELEAF_STUDIO_WORKER: 'false' },
        stdio: ipc ? ['pipe', 'ignore', 'ignore', 'ipc'] : ['pipe', 'ignore', 'ignore'],
      });
      const messages = [];
      child.on('message', (message) => messages.push(message));
      const exited = once(child, 'exit');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        assert.deepEqual(await exited, [ipc ? 0 : 1, null]);
        assert.deepEqual(messages, []);
      } finally {
        clearTimeout(timeout);
        child.stdin.destroy();
        child.kill('SIGKILL');
      }
    }
  });
});

describe('native owner pipe', () => {
  it('accepts a fragmented stop command and closes its owned input on cleanup', async () => {
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    const shutdown = new AbortController();
    const release = bindOwnerPipe(input, shutdown);
    try {
      input.write('st');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(shutdown.signal.aborted, false);
      input.write('op\n');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(shutdown.signal.reason.message, 'WORKER_STOPPED');
      assert.equal(input.isPaused(), true);
    } finally {
      release();
    }
    assert.equal(input.destroyed, true);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(input.listenerCount('end'), 0);
    assert.equal(input.listenerCount('error'), 0);
  });

  it('rejects unknown and oversized owner messages without retaining the input', async () => {
    const { PassThrough } = await import('node:stream');
    for (const message of ['launch\n', 'stop\nextra', 'stopp', '\0']) {
      const input = new PassThrough();
      const shutdown = new AbortController();
      const release = bindOwnerPipe(input, shutdown);
      try {
        input.write(message);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(shutdown.signal.reason.message, 'WORKER_OWNER_COMMAND_INVALID');
        assert.equal(input.isPaused(), true);
      } finally {
        release();
      }
    }
  });

  it('stops on owner loss instead of continuing to claim work', async () => {
    const { PassThrough } = await import('node:stream');
    const { once } = await import('node:events');
    const input = new PassThrough();
    const shutdown = new AbortController();
    const release = bindOwnerPipe(input, shutdown);
    try {
      const ended = once(input, 'end');
      input.end();
      await ended;
      assert.equal(shutdown.signal.reason.message, 'WORKER_STOPPED');
    } finally {
      release();
    }
  });
});
