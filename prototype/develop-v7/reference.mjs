// The definition in README.md. Images are Float32Array RGB, row by row.
export const W = [0.2289746, 0.6917385, 0.0792869];
const FLOOR = 2 ** -12, PIVOT = Math.log2(0.18), R = 16, EPS = 0.16, SIGMA = 6, CUT = 18;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const enc = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
export const dec = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luma = (r, g, b) => r * W[0] + g * W[1] + b * W[2];

export function areaAverage({ data, w, h }, gw, gh) {
  const out = new Float64Array(gw * gh * 3), row = new Float64Array(gw * 3);
  const sx = w / gw, sy = h / gh;
  for (let y = 0; y < h; y++) {
    row.fill(0);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      for (let g = Math.min(gw - 1, Math.floor(x / sx)); g < gw && g * sx < x + 1; g++) {
        const c = Math.min(x + 1, (g + 1) * sx) - Math.max(x, g * sx);
        if (c > 0) for (let k = 0; k < 3; k++) row[g * 3 + k] += data[i + k] * c;
      }
    }
    for (let g = Math.min(gh - 1, Math.floor(y / sy)); g < gh && g * sy < y + 1; g++) {
      const c = Math.min(y + 1, (g + 1) * sy) - Math.max(y, g * sy);
      if (c > 0) for (let k = 0; k < row.length; k++) out[g * gw * 3 + k] += row[k] * c;
    }
  }
  const area = 1 / (sx * sy);
  return { data: Float32Array.from(out, (v) => v * area), w: gw, h: gh };
}
export function gridOf(image) {
  const s = Math.min(1, 512 / Math.max(image.w, image.h));
  return areaAverage(image, Math.max(1, Math.round(image.w * s)), Math.max(1, Math.round(image.h * s)));
}
function separable(src, w, h, radius, weight, normalise) {
  const pass = (from, along, across, step, line) => {
    const to = new Float32Array(from.length);
    for (let l = 0; l < across; l++) for (let p = 0; p < along; p++) {
      let sum = 0, total = 0;
      for (let d = -radius; d <= radius; d++) {
        if (normalise && (p + d < 0 || p + d >= along)) continue;
        const q = weight(d);
        sum += from[l * line + clamp(p + d, 0, along - 1) * step] * q; total += q;
      }
      to[l * line + p * step] = sum / total;
    }
    return to;
  };
  return pass(pass(src, w, h, 1, w), h, w, w, 1);
}
const box = (s, w, h) => separable(s, w, h, R, () => 1, true);
const gauss = Array.from({ length: CUT + 1 }, (_, d) => Math.exp(-(d * d) / (2 * SIGMA * SIGMA)));

const bright = (e) => { const t = clamp((e - 0.6) / 0.4, 0, 1); return t * t * (3 - 2 * t) * Math.min(e, 4); };
export function analyse(grid, ev) {
  const { data, w, h } = grid, n = w * h;
  const L = new Float32Array(n), LL = new Float32Array(n), seed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const Y = luma(data[i * 3], data[i * 3 + 1], data[i * 3 + 2]);
    L[i] = Math.log2(Math.max(Y, FLOOR)); LL[i] = L[i] * L[i];
    seed[i] = bright(Y * 2 ** ev);
  }
  const m = box(L, w, h), mm = box(LL, w, h), a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) { const v = Math.max(0, mm[i] - m[i] * m[i]); a[i] = v / (v + EPS); b[i] = m[i] * (1 - a[i]); }
  return { w, h, a: box(a, w, h), b: box(b, w, h), glow: separable(seed, w, h, CUT, (d) => gauss[Math.abs(d)], false) };
}
const curve = (lut, v) => {
  const t = clamp(v, 0, 1) * (lut.length - 1), i = Math.min(lut.length - 2, Math.floor(t));
  return lut[i] + (lut[i + 1] - lut[i]) * (t - i) + Math.max(v - 1, 0);
};
/** Draws `image` with recipe { ev, tone, amount, halation, hdr }, a mask { data, w, h } of 0 to 1 and the curve's table. */
export function render(image, recipe, mask, lut, grid = gridOf(image)) {
  const g = analyse(grid, recipe.ev), { w, h, data } = image, out = new Float32Array(data.length), px = [0, 0, 0];
  const at = (n, count) => { const u = clamp(((n + 0.5) / count.of) * count.cells - 0.5, 0, count.cells - 1), i = Math.min(Math.floor(u), Math.max(0, count.cells - 2)); return [i, Math.min(i + 1, count.cells - 1), u - i]; };
  const mix = (d, cw, [x0, x1, fx], [y0, y1, fy]) => (d[y0 * cw + x0] * (1 - fx) + d[y0 * cw + x1] * fx) * (1 - fy) + (d[y1 * cw + x0] * (1 - fx) + d[y1 * cw + x1] * fx) * fy;
  const gx = Array.from({ length: w }, (_, x) => at(x, { of: w, cells: g.w })), mx = Array.from({ length: w }, (_, x) => at(x, { of: w, cells: mask.w }));
  const tint = [1, 0.25, 0.05];
  for (let y = 0; y < h; y++) {
    const gy = at(y, { of: h, cells: g.h }), my = at(y, { of: h, cells: mask.h });
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3, Y = luma(data[i], data[i + 1], data[i + 2]), l = Math.log2(Math.max(Y, FLOOR));
      const B = mix(g.a, g.w, gx[x], gy) * l + mix(g.b, g.w, gx[x], gy);
      const gain = 2 ** (PIVOT + (B + recipe.ev - PIVOT) * (1 - 0.5 * recipe.tone) + (l - B) * (1 + 0.3 * recipe.tone) - l);
      const weight = recipe.amount * mix(mask.data, mask.w, mx[x], my), glow = recipe.halation * Math.max(0, mix(g.glow, g.w, gx[x], gy) - bright(Y * 2 ** recipe.ev));
      for (let c = 0; c < 3; c++) {
        let v = data[i + c] * gain;
        if (weight > 0) { const e = enc(v); v = dec(e + (curve(lut, e) - e) * weight); }
        v += glow * tint[c];
        px[c] = recipe.hdr ? v : enc(clamp(v, 0, 1));
      }
      out[i] = px[0]; out[i + 1] = px[1]; out[i + 2] = px[2];
    }
  }
  return { data: out, w, h };
}
/** The 1,024-entry table of a smooth curve through `points` that never turns back (Fritsch-Carlson). */
export function table(points, n = 1024) {
  const d = points.slice(1).map((p, i) => (p[1] - points[i][1]) / (p[0] - points[i][0]));
  const m = points.map((_, i) => (i === 0 ? d[0] : i === points.length - 1 ? d.at(-1) : d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i])));
  return Float32Array.from({ length: n }, (_, k) => {
    const x = k / (n - 1), i = clamp(points.findIndex((p) => p[0] >= x) - 1, 0, points.length - 2);
    const s = points[i + 1][0] - points[i][0], t = (x - points[i][0]) / s;
    return (2 * t ** 3 - 3 * t ** 2 + 1) * points[i][1] + (t ** 3 - 2 * t ** 2 + t) * s * m[i] + (3 * t ** 2 - 2 * t ** 3) * points[i + 1][1] + (t ** 3 - t ** 2) * s * m[i + 1];
  });
}
