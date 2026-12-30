#!/usr/bin/env node
// FL-1620 grade-node goldens and clean-room prose reference, written solely from
// studio/spec/grade-nodes.md (rules G1-G10) and studio/spec/README.md [C4]/[C7].
// Usage: node studio/tools/grade-nodes-goldens.mjs --write
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareCase, decodeBuffer, encodeBuffer, LINEAR_HDR_EFFECTS } from './render-goldens.mjs';
import { srgbDecode, srgbEncode } from './grade-reference.mjs';

export const BUFFER_ENCODING = 'f16le-deflate-base64';
export const GRADE_NODE_SIZE = { width: 8, height: 6 };
export const MAX_GRADE_NODE_DEPTH = 4;
export const GRADE_BLEND_MODES = [
  'normal',
  'multiply',
  'screen',
  'overlay',
  'soft-light',
  'hard-light',
  'darken',
  'lighten',
  'difference',
  'add',
];

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const limitHdr = (v) => Math.max(-65504, Math.min(65504, v));
const range = (v, hdr) => (hdr ? limitHdr(v) : clamp01(v));
const mix = (a, b, t) => a + (b - a) * t;
const clampKey = (k) => (typeof k === 'number' && Number.isFinite(k) ? clamp01(k) : 1);

/** Deterministic 8x6 straight-alpha SDR input: ramps, primaries, greys, translucent and transparent pixels. */
export function gradeNodesSdrInput() {
  const { width: W, height: H } = GRADE_NODE_SIZE;
  const out = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      const u = (x + 0.5) / W;
      const v = (y + 0.5) / H;
      if (y === 0) {
        out[k] = u; out[k + 1] = v; out[k + 2] = 1 - u; out[k + 3] = 1;
      } else if (y === 1) {
        const colors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0, 1, 1], [1, 0, 1], [0.5, 0.25, 0.75], [0.85, 0.55, 0.25]];
        const c = colors[x];
        out[k] = c[0]; out[k + 1] = c[1]; out[k + 2] = c[2]; out[k + 3] = 1;
      } else if (y === 2) {
        const g = x / (W - 1);
        out[k] = g; out[k + 1] = g; out[k + 2] = g; out[k + 3] = 1;
      } else if (y === 3) {
        out[k] = 0.2 + 0.6 * u; out[k + 1] = 0.7 - 0.5 * u; out[k + 2] = 0.35; out[k + 3] = 0.5;
      } else if (y === 4) {
        out[k] = 0.9; out[k + 1] = 0.4; out[k + 2] = 0.1; out[k + 3] = x < 4 ? 0 : 0.75;
      } else {
        out[k] = 0.15 + 0.7 * u; out[k + 1] = 0.25 + 0.5 * u; out[k + 2] = 0.8 - 0.6 * u; out[k + 3] = 1;
      }
    }
  }
  return out;
}

/** Deterministic 8x6 linear HDR input: decoded SDR plus highlights up to 4.0 and a negative wide-gamut channel. */
export function gradeNodesHdrInput() {
  const sdr = gradeNodesSdrInput();
  const out = new Float32Array(sdr.length);
  for (let i = 0; i < sdr.length; i += 4) {
    out[i] = srgbDecode(sdr[i]);
    out[i + 1] = srgbDecode(sdr[i + 1]);
    out[i + 2] = srgbDecode(sdr[i + 2]);
    out[i + 3] = sdr[i + 3];
  }
  // Highlights above reference white (1.0) on row 0, wide-gamut negative blue on pixel (0, 1).
  out[0] = 3.5; out[1] = 2.0; out[2] = 0.8;
  out[4] = 4.0; out[5] = 4.0; out[6] = 4.0;
  const p = (1 * GRADE_NODE_SIZE.width + 0) * 4;
  out[p] = 1.5; out[p + 1] = 0.2; out[p + 2] = -0.15;
  return out;
}

/** Evaluate a single leaf effect from the spec (subset exercised by grade-node goldens). */
function evalLeafEffect(input, effectEntry, hdr) {
  if (!effectEntry.enabled || effectEntry.effect.type !== 'gpu-effect') return new Float32Array(input);
  const { gpuEffectType: id, params } = effectEntry.effect;
  if (hdr && !LINEAR_HDR_EFFECTS.includes(id)) {
    const err = new Error(`HDR refused for ${id}`);
    err.name = 'HdrRenderUnavailableError';
    throw err;
  }
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 4) {
    let r = input[i], g = input[i + 1], b = input[i + 2], a = input[i + 3];
    if (id === 'gpu-brightness') {
      const amt = params.amount ?? 0;
      r = range(r + amt, hdr); g = range(g + amt, hdr); b = range(b + amt, hdr);
    } else if (id === 'gpu-exposure') {
      const gain = 2 ** (params.exposure ?? 0);
      const offset = params.offset ?? 0;
      const gamma = Math.max(params.gamma ?? 1, 0.01);
      const apply = (c) => {
        const v = c * gain + offset;
        const p = hdr ? Math.sign(v) * Math.abs(v) ** (1 / gamma) : Math.max(v, 0) ** (1 / gamma);
        return range(p, hdr);
      };
      r = apply(r); g = apply(g); b = apply(b);
    } else if (id === 'gpu-saturation') {
      const amt = params.amount ?? 1;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = range(mix(luma, r, amt), hdr);
      g = range(mix(luma, g, amt), hdr);
      b = range(mix(luma, b, amt), hdr);
    } else if (id === 'gpu-invert') {
      r = range(1 - r, hdr); g = range(1 - g, hdr); b = range(1 - b, hdr);
    } else if (id === 'gpu-cdl') {
      const enc = (c) => (hdr ? srgbEncode(c) : c);
      const dec = (c) => (hdr ? srgbDecode(c) : c);
      const sop = (c, sl, off, pw) => {
        const v = enc(c) * sl + off;
        return hdr ? Math.sign(v) * Math.abs(v) ** pw : Math.max(v, 0) ** pw;
      };
      const sr = sop(r, params.slopeR ?? 1, params.offsetR ?? 0, params.powerR ?? 1);
      const sg = sop(g, params.slopeG ?? 1, params.offsetG ?? 0, params.powerG ?? 1);
      const sb = sop(b, params.slopeB ?? 1, params.offsetB ?? 0, params.powerB ?? 1);
      const sat = params.saturation ?? 1;
      const luma = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb;
      r = range(dec(luma + sat * (sr - luma)), hdr);
      g = range(dec(luma + sat * (sg - luma)), hdr);
      b = range(dec(luma + sat * (sb - luma)), hdr);
    }
    out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a;
  }
  return out;
}

/** G5: channel blend formula. */
export function blendChannel(d, s, mode) {
  switch (mode) {
    case 'normal': return s;
    case 'multiply': return d * s;
    case 'screen': return d + s - d * s;
    case 'overlay': return d <= 0.5 ? 2 * d * s : 1 - 2 * (1 - d) * (1 - s);
    case 'soft-light': return s <= 0.5 ? d - (1 - 2 * s) * d * (1 - d) : d + (2 * s - 1) * (Math.sqrt(Math.max(d, 0)) - d);
    case 'hard-light': return s <= 0.5 ? 2 * d * s : 1 - 2 * (1 - d) * (1 - s);
    case 'darken': return Math.min(d, s);
    case 'lighten': return Math.max(d, s);
    case 'difference': return Math.abs(d - s);
    case 'add': return d + s;
    default: return s;
  }
}

function blendRgb(dr, dg, db, sr, sg, sb, mode, hdr) {
  if (mode === 'normal') return [sr, sg, sb];
  if (mode === 'add') return [dr + sr, dg + sg, db + sb];
  if (!hdr) return [blendChannel(dr, sr, mode), blendChannel(dg, sg, mode), blendChannel(db, sb, mode)];
  return [
    srgbDecode(blendChannel(srgbEncode(dr), srgbEncode(sr), mode)),
    srgbDecode(blendChannel(srgbEncode(dg), srgbEncode(sg), mode)),
    srgbDecode(blendChannel(srgbEncode(db), srgbEncode(sb), mode)),
  ];
}

/** G1-G8: evaluate a gradeNodes array on a straight-alpha RGBA buffer. */
export function evaluateGradeNodesReference(input, nodes, domain = 'sdr', depth = 0) {
  const hdr = domain === 'hdr';
  let cur = new Float32Array(input);
  if (!nodes || nodes.length === 0 || depth > MAX_GRADE_NODE_DEPTH) return cur;

  for (const node of nodes) {
    if (!node.enabled) continue;
    const k = clampKey(node.key);
    if (k <= 0) continue;

    if (node.kind === 'serial') {
      const enabled = (node.effects ?? []).filter((e) => e.enabled && e.effect.type === 'gpu-effect');
      if (enabled.length === 0) continue;
      let graded = new Float32Array(cur);
      for (const fx of enabled) graded = evalLeafEffect(graded, fx, hdr);
      const next = new Float32Array(cur.length);
      for (let i = 0; i < cur.length; i += 4) {
        next[i] = range(mix(cur[i], graded[i], k), hdr);
        next[i + 1] = range(mix(cur[i + 1], graded[i + 1], k), hdr);
        next[i + 2] = range(mix(cur[i + 2], graded[i + 2], k), hdr);
        next[i + 3] = clamp01(mix(cur[i + 3], graded[i + 3], k));
      }
      cur = next;
      continue;
    }

    if (depth >= MAX_GRADE_NODE_DEPTH) continue;
    const enabledBranches = (node.branches ?? []).filter((b) => b.enabled);
    if (enabledBranches.length === 0) continue;

    let combined;
    if (node.kind === 'parallel') {
      const acc = new Float32Array(cur.length);
      const invN = 1 / enabledBranches.length;
      for (const branch of enabledBranches) {
        const bOut = evaluateGradeNodesReference(cur, branch.nodes, domain, depth + 1);
        const bk = clampKey(branch.key);
        for (let i = 0; i < cur.length; i += 4) {
          acc[i] += mix(cur[i], bOut[i], bk) * invN;
          acc[i + 1] += mix(cur[i + 1], bOut[i + 1], bk) * invN;
          acc[i + 2] += mix(cur[i + 2], bOut[i + 2], bk) * invN;
          acc[i + 3] += mix(cur[i + 3], bOut[i + 3], bk) * invN;
        }
      }
      combined = acc;
    } else {
      let comp = new Float32Array(cur);
      for (const branch of enabledBranches) {
        const bOut = evaluateGradeNodesReference(cur, branch.nodes, domain, depth + 1);
        const bk = clampKey(branch.key);
        const mode = GRADE_BLEND_MODES.includes(branch.blendMode) ? branch.blendMode : 'normal';
        const next = new Float32Array(cur.length);
        for (let i = 0; i < cur.length; i += 4) {
          const [br, bg, bb] = blendRgb(comp[i], comp[i + 1], comp[i + 2], bOut[i], bOut[i + 1], bOut[i + 2], mode, hdr);
          next[i] = range(mix(comp[i], br, bk), hdr);
          next[i + 1] = range(mix(comp[i + 1], bg, bk), hdr);
          next[i + 2] = range(mix(comp[i + 2], bb, bk), hdr);
          next[i + 3] = clamp01(mix(comp[i + 3], bOut[i + 3], bk));
        }
        comp = next;
      }
      combined = comp;
    }

    const next = new Float32Array(cur.length);
    for (let i = 0; i < cur.length; i += 4) {
      next[i] = range(mix(cur[i], combined[i], k), hdr);
      next[i + 1] = range(mix(cur[i + 1], combined[i + 1], k), hdr);
      next[i + 2] = range(mix(cur[i + 2], combined[i + 2], k), hdr);
      next[i + 3] = clamp01(mix(cur[i + 3], combined[i + 3], k));
    }
    cur = next;
  }

  return cur;
}

const fx = (id, gpuEffectType, params = {}) => ({
  id,
  enabled: true,
  effect: { type: 'gpu-effect', gpuEffectType, params },
});

const serial = (id, effects, opts = {}) => ({
  id,
  kind: 'serial',
  enabled: opts.enabled ?? true,
  ...(opts.key !== undefined && { key: opts.key }),
  effects,
});

const warm = () => fx('warm', 'gpu-cdl', { slopeR: 1.25, slopeG: 1.0, slopeB: 0.8, offsetR: 0.04, offsetG: 0, offsetB: -0.02, powerR: 1, powerG: 1, powerB: 1, saturation: 1.15 });
const cool = () => fx('cool', 'gpu-cdl', { slopeR: 0.8, slopeG: 1.0, slopeB: 1.25, offsetR: -0.02, offsetG: 0, offsetB: 0.05, powerR: 1, powerG: 1, powerB: 1, saturation: 0.9 });
const bright = () => fx('bright', 'gpu-brightness', { amount: 0.25 });
const desat = () => fx('desat', 'gpu-saturation', { amount: 0.2 });

/** Complete deterministic golden case list for FL-1620. */
export function gradeNodeCases() {
  const cases = [
    { name: 'serial/full-key', domain: 'sdr', nodes: [serial('s1', [warm()], { key: 1 })] },
    { name: 'serial/half-key', domain: 'sdr', nodes: [serial('s1', [warm()], { key: 0.5 })] },
    { name: 'serial/zero-key', domain: 'sdr', nodes: [serial('s1', [warm()], { key: 0 })] },
    { name: 'serial/disabled', domain: 'sdr', nodes: [serial('s1', [warm()], { enabled: false })] },
    {
      name: 'parallel/two-equal',
      domain: 'sdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true,
        branches: [
          { id: 'b1', enabled: true, key: 1, nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, key: 1, nodes: [serial('n2', [cool()])] },
        ],
      }],
    },
    {
      name: 'parallel/asymmetric-keys',
      domain: 'sdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true, key: 0.8,
        branches: [
          { id: 'b1', enabled: true, key: 0.6, nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, key: 0.25, nodes: [serial('n2', [bright()])] },
        ],
      }],
    },
    {
      name: 'parallel/three-branches-one-disabled',
      domain: 'sdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true,
        branches: [
          { id: 'b1', enabled: true, nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: false, nodes: [serial('n2', [fx('inv', 'gpu-invert')])] },
          { id: 'b3', enabled: true, nodes: [serial('n3', [desat()])] },
        ],
      }],
    },
    ...GRADE_BLEND_MODES.map((blendMode) => ({
      name: `layer/${blendMode}`,
      domain: 'sdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', key: 1, nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, blendMode, key: 0.75, nodes: [serial('n2', [cool()])] },
        ],
      }],
    })),
    {
      name: 'layer/priority-and-mixer-key',
      domain: 'sdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true, key: 0.5,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', key: 1, nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, blendMode: 'normal', key: 1, nodes: [serial('n2', [cool()])] },
        ],
      }],
    },
    {
      name: 'nested/parallel-in-layer',
      domain: 'sdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', nodes: [serial('n1', [desat()])] },
          {
            id: 'b2', enabled: true, blendMode: 'screen', key: 0.6,
            nodes: [{
              id: 'p1', kind: 'parallel', enabled: true,
              branches: [
                { id: 'pb1', enabled: true, nodes: [serial('pn1', [warm()])] },
                { id: 'pb2', enabled: true, nodes: [serial('pn2', [bright()])] },
              ],
            }],
          },
        ],
      }],
    },
    {
      name: 'nested/layer-in-parallel',
      domain: 'sdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true,
        branches: [
          { id: 'b1', enabled: true, nodes: [serial('n1', [warm()])] },
          {
            id: 'b2', enabled: true,
            nodes: [{
              id: 'l1', kind: 'layer', enabled: true,
              branches: [
                { id: 'lb1', enabled: true, blendMode: 'normal', nodes: [serial('ln1', [cool()])] },
                { id: 'lb2', enabled: true, blendMode: 'multiply', key: 0.5, nodes: [serial('ln2', [desat()])] },
              ],
            }],
          },
        ],
      }],
    },
    { name: 'hdr/serial-half-key', domain: 'hdr', nodes: [serial('s1', [fx('exp', 'gpu-exposure', { exposure: 0.5, offset: 0, gamma: 1 })], { key: 0.5 })] },
    {
      name: 'hdr/parallel-two-equal',
      domain: 'hdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true,
        branches: [
          { id: 'b1', enabled: true, nodes: [serial('n1', [fx('exp', 'gpu-exposure', { exposure: 0.5, offset: 0, gamma: 1 })])] },
          { id: 'b2', enabled: true, nodes: [serial('n2', [desat()])] },
        ],
      }],
    },
    {
      name: 'hdr/layer-add',
      domain: 'hdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', nodes: [serial('n1', [desat()])] },
          { id: 'b2', enabled: true, blendMode: 'add', key: 0.25, nodes: [serial('n2', [fx('exp', 'gpu-exposure', { exposure: -1, offset: 0, gamma: 1 })])] },
        ],
      }],
    },
    {
      name: 'hdr/layer-multiply',
      domain: 'hdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, blendMode: 'multiply', key: 0.75, nodes: [serial('n2', [cool()])] },
        ],
      }],
    },
    {
      name: 'hdr/layer-screen',
      domain: 'hdr',
      nodes: [{
        id: 'l1', kind: 'layer', enabled: true,
        branches: [
          { id: 'b1', enabled: true, blendMode: 'normal', nodes: [serial('n1', [warm()])] },
          { id: 'b2', enabled: true, blendMode: 'screen', key: 0.5, nodes: [serial('n2', [cool()])] },
        ],
      }],
    },
    {
      name: 'hdr/refused-in-branch',
      domain: 'hdr',
      nodes: [{
        id: 'p1', kind: 'parallel', enabled: true,
        branches: [
          { id: 'b1', enabled: true, nodes: [serial('n1', [fx('grain', 'gpu-grain', { amount: 0.3 })])] },
        ],
      }],
    },
  ];
  return cases;
}

export function buildGradeNodesGoldens() {
  const sdr = gradeNodesSdrInput();
  const hdr = gradeNodesHdrInput();
  const toleranceSdr = { abs: 2 / 255, relative: 0, meanAbs: 1 / 255, outliers: 0 };
  const toleranceHdr = { abs: 0.004, relative: 0.002, meanAbs: 0.002, outliers: 0 };
  const cases = gradeNodeCases().map((c) => {
    const input = c.domain === 'hdr' ? hdr : sdr;
    try {
      const out = evaluateGradeNodesReference(input, c.nodes, c.domain);
      return {
        name: c.name,
        domain: c.domain,
        nodes: c.nodes,
        outcome: 'rendered',
        class: 'pixel',
        output: encodeBuffer(out, BUFFER_ENCODING),
        tolerance: c.domain === 'hdr' ? toleranceHdr : toleranceSdr,
      };
    } catch (err) {
      if (err?.name === 'HdrRenderUnavailableError') {
        return {
          name: c.name,
          domain: c.domain,
          nodes: c.nodes,
          outcome: 'refused',
        };
      }
      throw err;
    }
  });
  return {
    schemaVersion: 1,
    spec: 'studio/spec/grade-nodes.md',
    size: GRADE_NODE_SIZE,
    encoding: BUFFER_ENCODING,
    inputs: {
      sdr: encodeBuffer(sdr, BUFFER_ENCODING),
      hdr: encodeBuffer(hdr, BUFFER_ENCODING),
    },
    cases,
  };
}

export function checkGradeNodesGoldens(goldens) {
  const encoding = goldens.encoding ?? BUFFER_ENCODING;
  const sdr = decodeBuffer(goldens.inputs.sdr, encoding);
  const hdr = decodeBuffer(goldens.inputs.hdr, encoding);
  for (const c of goldens.cases) {
    const input = c.domain === 'hdr' ? hdr : sdr;
    if (c.outcome === 'refused') {
      let threw = false;
      try {
        evaluateGradeNodesReference(input, c.nodes, c.domain);
      } catch (err) {
        threw = err?.name === 'HdrRenderUnavailableError';
      }
      if (!threw) throw new Error(`${c.name}: expected HdrRenderUnavailableError`);
      continue;
    }
    const actual = evaluateGradeNodesReference(input, c.nodes, c.domain);
    const expected = decodeBuffer(c.output, encoding);
    const result = compareCase({ name: c.name, expected, tolerance: c.tolerance }, actual);
    if (!result.pass) throw new Error(`${c.name}: missed=${result.missed} worst=${result.worst} mean=${result.mean}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  const outPath = fileURLToPath(new URL('../spec/goldens/grade-nodes.json', import.meta.url));
  const data = buildGradeNodesGoldens();
  await writeFile(outPath, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`Wrote ${data.cases.length} grade-node golden cases to ${outPath}`);
}
