import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  GENERATOR_KINDS,
  GENERATOR_SAMPLE_RATE,
  GENERATOR_TONE_AMPLITUDE,
  SMPTE_BOTTOM_LEFT_BARS,
  SMPTE_BOTTOM_RIGHT_BAR,
  SMPTE_CASTELLATION_BARS,
  SMPTE_PLUGE_BARS,
  SMPTE_TOP_BARS,
  countdownStateAt,
  generatorAudioSampleAt,
  measureRms,
  smpteBarColorAt,
} from './generator-goldens.mjs';
import { validate } from './graph-protocol.mjs';
import { applyBatch } from './graph-reference.mjs';
import { graphMedia } from './bundled-worker-recipe.mjs';

const schema = JSON.parse(readFileSync(new URL('../graph-schema-v1.json', import.meta.url), 'utf8'));

const makeBaseGraph = (items) => ({
  id: 'proj-generators',
  name: 'Generators',
  description: '',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  duration: 10,
  schemaVersion: 15,
  metadata: {
    width: 1920,
    height: 1080,
    fps: 30,
    frameRate: { num: 30, den: 1 },
  },
  timeline: {
    tracks: [
      {
        id: 'track-v1',
        name: 'V1',
        kind: 'video',
        height: 80,
        locked: false,
        syncLock: true,
        visible: true,
        muted: false,
        solo: false,
        volume: 0,
        order: 0,
        items: [],
      },
    ],
    items,
    masterBusDb: 0,
    masterBusMuted: false,
    currentFrame: 0,
    zoomLevel: 1,
    scrollPosition: 0,
  },
});

test('FL-1621: SMPTE bars reference geometry covers all 3 bands and PLUGE strips', () => {
  for (let i = 0; i < 7; i++) {
    assert.equal(smpteBarColorAt((i + 0.5) / 7, 0.3), SMPTE_TOP_BARS[i]);
    assert.equal(smpteBarColorAt((i + 0.5) / 7, 0.71), SMPTE_CASTELLATION_BARS[i]);
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(smpteBarColorAt(((i + 0.5) * 5) / 28, 0.88), SMPTE_BOTTOM_LEFT_BARS[i]);
  }
  for (let i = 0; i < 3; i++) {
    assert.equal(smpteBarColorAt(5 / 7 + (i + 0.5) / 21, 0.88), SMPTE_PLUGE_BARS[i]);
  }
  assert.equal(smpteBarColorAt(13 / 14, 0.88), SMPTE_BOTTOM_RIGHT_BAR);
});

test('FL-1621: countdown leader reference ticks once per second and sweeps [0, 1)', () => {
  // 5-second countdown at 30 fps (150 frames)
  assert.deepEqual(countdownStateAt(0, 150, 30), {
    displayNumber: 5,
    sweepProgress: 0,
    totalSeconds: 5,
    elapsedSeconds: 0,
  });
  const halfSec = countdownStateAt(15, 150, 30);
  assert.equal(halfSec.displayNumber, 5);
  assert.equal(halfSec.sweepProgress, 0.5);

  const secTwo = countdownStateAt(30, 150, 30);
  assert.equal(secTwo.displayNumber, 4);
  assert.equal(secTwo.sweepProgress, 0);

  const finalFrame = countdownStateAt(149, 150, 30);
  assert.equal(finalFrame.displayNumber, 1);
  assert.ok(finalFrame.sweepProgress > 0.95 && finalFrame.sweepProgress < 1);
});

test('FL-1621: audio synthesis emits -20 dBFS 1 kHz tone for bars-and-tone, 1-frame pips for countdown, silence for gradient/slug', () => {
  const expectedRms = GENERATOR_TONE_AMPLITUDE / Math.SQRT2;
  const barsRms = measureRms('bars-and-tone', 0, GENERATOR_SAMPLE_RATE, 30);
  assert.ok(Math.abs(barsRms - expectedRms) < 1e-6, `bars-and-tone RMS ${barsRms} vs ${expectedRms}`);

  // 1 kHz at 48 kHz has 48 samples per cycle; sample 12 is +peak, sample 36 is -peak
  assert.ok(Math.abs(generatorAudioSampleAt('bars-and-tone', 12, 30) - GENERATOR_TONE_AMPLITUDE) < 1e-6);
  assert.ok(Math.abs(generatorAudioSampleAt('bars-and-tone', 36, 30) + GENERATOR_TONE_AMPLITUDE) < 1e-6);

  // Countdown: frame 0 (first 1600 samples at 30fps/48kHz; 1584 = 33 exact cycles) has 1 kHz pip; frame 1 (samples 1600..3200) is silent
  const pipRms = measureRms('countdown', 0, 1584, 30);
  const silentRms = measureRms('countdown', 1600, 3200, 30);
  const nextPipRms = measureRms('countdown', GENERATOR_SAMPLE_RATE, GENERATOR_SAMPLE_RATE + 1584, 30);
  assert.ok(Math.abs(pipRms - expectedRms) < 1e-6);
  assert.equal(silentRms, 0);
  assert.ok(Math.abs(nextPipRms - expectedRms) < 1e-6);

  // Gradient and slug are silent
  assert.equal(measureRms('gradient', 0, 4800, 30), 0);
  assert.equal(measureRms('slug', 0, 4800, 30), 0);
});

test('FL-1621: graph schema accepts all four generator kinds and rejects unknown values', () => {
  const validItems = GENERATOR_KINDS.map((kind, index) => ({
    id: `gen-${kind}`,
    trackId: 'track-v1',
    from: index * 60,
    durationInFrames: 60,
    label: kind,
    type: 'shape',
    shapeType: 'rectangle',
    generator: kind,
    fillColor: kind === 'gradient' ? '#3b82f6' : '#000000',
    ...(kind === 'gradient'
      ? { fillType: 'linear', gradientStartColor: '#3b82f6', gradientEndColor: '#8b5cf6', gradientAngle: 0 }
      : { fillType: 'solid' }),
  }));
  const validResult = validate(schema, makeBaseGraph(validItems));
  assert.deepEqual(validResult, []);

  const invalidGraph = makeBaseGraph([
    {
      id: 'gen-bad',
      trackId: 'track-v1',
      from: 0,
      durationInFrames: 60,
      label: 'Bad',
      type: 'shape',
      shapeType: 'rectangle',
      generator: 'rainbow-sparkles',
      fillColor: '#000000',
    },
  ]);
  const invalidResult = validate(schema, invalidGraph);
  assert.ok(invalidResult.length > 0, 'unknown generator kind must fail schema validation');
});

test('FL-1621: protocol shape.add and shape.setStyle support generator on rectangle shapes', () => {
  const base = makeBaseGraph([]);
  const added = applyBatch(base, [
    {
      id: 'shape.add',
      idempotencyKey: 'fl-1621-add',
      payload: {
        shapeType: 'rectangle',
        at: { num: 0, den: 1 },
        duration: { num: 5, den: 1 },
        trackId: 'track-v1',
        style: { generator: 'bars-and-tone', fillColor: '#000000' },
      },
    },
  ]);
  assert.equal(added.status, 'applied');
  assert.equal(added.graph.timeline.items.length, 1);
  assert.equal(added.graph.timeline.items[0].generator, 'bars-and-tone');

  const updated = applyBatch(added.graph, [
    {
      id: 'shape.setStyle',
      idempotencyKey: 'fl-1621-update',
      payload: {
        clipId: added.graph.timeline.items[0].id,
        style: { generator: 'countdown' },
      },
    },
  ]);
  assert.equal(updated.status, 'applied');
  assert.equal(updated.graph.timeline.items[0].generator, 'countdown');

  // Refuses generator on non-rectangle shape
  const refused = applyBatch(base, [
    {
      id: 'shape.add',
      idempotencyKey: 'fl-1621-bad',
      payload: {
        shapeType: 'circle',
        at: { num: 0, den: 1 },
        trackId: 'track-v1',
        style: { generator: 'countdown' },
      },
    },
  ]);
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, 'invalid');
});

test('FL-1621: bundled worker recipe accepts all four generator clips without media inputs', () => {
  const items = GENERATOR_KINDS.map((kind, index) => ({
    id: `gen-${kind}`,
    trackId: 'track-v1',
    from: index * 60,
    durationInFrames: 60,
    label: kind,
    type: 'shape',
    shapeType: 'rectangle',
    generator: kind,
    fillColor: '#000000',
  }));
  const mediaIds = graphMedia(makeBaseGraph(items), { drawsEffects: false });
  assert.equal(mediaIds.size, 0);
});
