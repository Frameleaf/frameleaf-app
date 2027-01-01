// Engine-free checks of FL-1620 grade nodes: golden coverage, prose reference, blend modes,
// HDR refusal, and clean-room lint on studio/spec/grade-nodes.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUFFER_ENCODING,
  GRADE_BLEND_MODES,
  GRADE_NODE_SIZE,
  blendChannel,
  buildGradeNodesGoldens,
  checkGradeNodesGoldens,
  evaluateGradeNodesReference,
  gradeNodesSdrInput,
} from './grade-nodes-goldens.mjs';
import { decodeBuffer } from './render-goldens.mjs';

const studio = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const goldens = JSON.parse(await readFile(path.join(studio, 'spec/goldens/grade-nodes.json'), 'utf8'));
const spec = await readFile(path.join(studio, 'spec/grade-nodes.md'), 'utf8');

test('grade-nodes goldens are current, deterministic and match the prose reference', () => {
  // Compare the exact values, not their compressed text: deflate output differs between Node builds.
  const decoded = ({ inputs, cases, ...rest }) => ({
    ...rest,
    inputs: Object.fromEntries(Object.entries(inputs).map(([name, data]) => [name, decodeBuffer(data, rest.encoding)])),
    cases: cases.map((c) => (c.output === undefined ? c : { ...c, output: decodeBuffer(c.output, rest.encoding) })),
  });
  assert.deepEqual(decoded(goldens), decoded(buildGradeNodesGoldens()));
  assert.deepEqual(goldens.size, GRADE_NODE_SIZE);
  checkGradeNodesGoldens(goldens);
});

test('grade-nodes goldens cover serial, parallel, all 10 layer blend modes, nesting and HDR', () => {
  const names = new Set(goldens.cases.map((c) => c.name));
  assert.ok(names.has('serial/full-key'));
  assert.ok(names.has('serial/half-key'));
  assert.ok(names.has('serial/zero-key'));
  assert.ok(names.has('serial/disabled'));
  assert.ok(names.has('parallel/two-equal'));
  assert.ok(names.has('parallel/asymmetric-keys'));
  assert.ok(names.has('parallel/three-branches-one-disabled'));
  for (const mode of GRADE_BLEND_MODES) {
    assert.ok(names.has(`layer/${mode}`), `missing layer/${mode}`);
  }
  assert.ok(names.has('nested/parallel-in-layer'));
  assert.ok(names.has('nested/layer-in-parallel'));
  assert.ok(names.has('hdr/parallel-two-equal'));
  assert.ok(names.has('hdr/layer-multiply'));
  const refused = goldens.cases.find((c) => c.name === 'hdr/refused-in-branch');
  assert.equal(refused?.outcome, 'refused');
});

test('parallel mixer gives equal weight regardless of branch order; layer mixer gives priority to later branch', () => {
  const input = gradeNodesSdrInput();
  const bWarm = { id: 'b1', enabled: true, nodes: [{ id: 'n1', kind: 'serial', enabled: true, effects: [{ id: 'e1', enabled: true, effect: { type: 'gpu-effect', gpuEffectType: 'gpu-brightness', params: { amount: 0.2 } } }] }] };
  const bCool = { id: 'b2', enabled: true, nodes: [{ id: 'n2', kind: 'serial', enabled: true, effects: [{ id: 'e2', enabled: true, effect: { type: 'gpu-effect', gpuEffectType: 'gpu-saturation', params: { amount: 0.1 } } }] }] };
  const parAB = evaluateGradeNodesReference(input, [{ id: 'p', kind: 'parallel', enabled: true, branches: [bWarm, bCool] }]);
  const parBA = evaluateGradeNodesReference(input, [{ id: 'p', kind: 'parallel', enabled: true, branches: [bCool, bWarm] }]);
  for (let i = 0; i < parAB.length; i++) assert.ok(Math.abs(parAB[i] - parBA[i]) < 1e-6);

  const layAB = evaluateGradeNodesReference(input, [{ id: 'l', kind: 'layer', enabled: true, branches: [bWarm, bCool] }]);
  const onlyCool = evaluateGradeNodesReference(input, bCool.nodes);
  for (let i = 0; i < layAB.length; i++) assert.ok(Math.abs(layAB[i] - onlyCool[i]) < 1e-6);
});

test('blend channel fixed points match G5', () => {
  assert.equal(blendChannel(0.3, 0.7, 'normal'), 0.7);
  assert.equal(blendChannel(0.5, 0.5, 'multiply'), 0.25);
  assert.equal(blendChannel(0.5, 0.5, 'screen'), 0.75);
  assert.equal(blendChannel(0.2, 0.8, 'darken'), 0.2);
  assert.equal(blendChannel(0.2, 0.8, 'lighten'), 0.8);
  assert.ok(Math.abs(blendChannel(0.2, 0.8, 'difference') - 0.6) < 1e-12);
  assert.ok(Math.abs(blendChannel(0.3, 0.4, 'add') - 0.7) < 1e-12);
});

test('grade-nodes.md is clean-room prose and cites rules G1 to G10', () => {
  for (let n = 1; n <= 10; n++) {
    assert.ok(spec.includes(`[G${n}]`), `grade-nodes.md missing [G${n}]`);
  }
  for (const forbidden of ['vec3f', 'vec4f', 'textureLoad', 'fl_range3', 'fl_srgb_encode', 'interface ', 'export function']) {
    assert.ok(!spec.includes(forbidden), `grade-nodes.md must not contain engine token ${forbidden}`);
  }
  const sdr = decodeBuffer(goldens.inputs.sdr, BUFFER_ENCODING);
  assert.equal(sdr.length, GRADE_NODE_SIZE.width * GRADE_NODE_SIZE.height * 4);
});
