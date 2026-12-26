// node compare.mjs <data> <name> [kind]: each <id>-<kind>.<name>.f32 against the reference. SDR: dE2000. HDR: dE ITP (BT.2124).
import { existsSync, readFileSync } from 'node:fs';
import { dec } from './reference.mjs';
const [dir, name, kind = 'preview'] = process.argv.slice(2);
const f32 = (f) => { const b = readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const lab = (r, g, b) => {
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const x = f((0.4865709 * r + 0.2656677 * g + 0.1982173 * b) / 0.9504559), y = f(0.2289746 * r + 0.6917385 * g + 0.0792869 * b), z = f((0.0451134 * g + 1.0439444 * b) / 1.0890578);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
};
export function de2000([L1, a1, b1], [L2, a2, b2]) {
  const rad = Math.PI / 180, C = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2, G = 0.5 * (1 - Math.sqrt(C ** 7 / (C ** 7 + 25 ** 7)));
  const A1 = a1 * (1 + G), A2 = a2 * (1 + G), C1 = Math.hypot(A1, b1), C2 = Math.hypot(A2, b2);
  const hue = (a, b) => (a === 0 && b === 0 ? 0 : (Math.atan2(b, a) / rad + 360) % 360), h1 = hue(A1, b1), h2 = hue(A2, b2);
  let dh = h2 - h1; if (C1 * C2 === 0) dh = 0; else if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
  const dL = L2 - L1, dC = C2 - C1, dH = 2 * Math.sqrt(C1 * C2) * Math.sin((dh / 2) * rad), L = (L1 + L2) / 2, Cm = (C1 + C2) / 2;
  let H = h1 + h2; if (C1 * C2 !== 0) H = Math.abs(h1 - h2) <= 180 ? H / 2 : H < 360 ? (H + 360) / 2 : (H - 360) / 2;
  const T = 1 - 0.17 * Math.cos((H - 30) * rad) + 0.24 * Math.cos(2 * H * rad) + 0.32 * Math.cos((3 * H + 6) * rad) - 0.2 * Math.cos((4 * H - 63) * rad);
  const SL = 1 + (0.015 * (L - 50) ** 2) / Math.sqrt(20 + (L - 50) ** 2), SC = 1 + 0.045 * Cm, SH = 1 + 0.015 * Cm * T;
  const RT = -2 * Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)) * Math.sin(60 * rad * Math.exp(-(((H - 275) / 25) ** 2)));
  return Math.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH));
}
const pq = (v) => { const y = Math.max(0, v * 203 / 10000) ** 0.1593017578125; return ((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y)) ** 78.84375; };
const itp = (r, g, b) => {
  const R = 0.753833 * r + 0.198597 * g + 0.04757 * b, G = 0.045744 * r + 0.941777 * g + 0.012479 * b, B = -0.00121 * r + 0.017602 * g + 0.983609 * b;
  const l = pq((1688 * R + 2146 * G + 262 * B) / 4096), m = pq((683 * R + 2951 * G + 462 * B) / 4096), s = pq((99 * R + 309 * G + 3688 * B) / 4096);
  return [0.5 * l + 0.5 * m, 0.5 * (6610 * l - 13613 * m + 7003 * s) / 4096, (17933 * l - 17390 * m - 543 * s) / 4096];
};
let worst = 0;
for (const c of JSON.parse(readFileSync(`${dir}/cases.json`, 'utf8')).images.filter((i) => i.kind === (kind === 'scale' ? 'preview' : kind))) {
  const file = `${dir}/${c.id}-${kind}.${name}.f32`; if (!existsSync(file)) continue;
  const a = f32(`${dir}/${c.id}-${kind}.ref.f32`), b = f32(file), n = c.w * c.h, e = new Float32Array(n); let sum = 0;
  if (a.length !== b.length) throw new Error(`${file}: ${b.length} values, not ${a.length}`);
  for (let i = 0; i < n; i++) {
    const p = [a, b].map((d) => (c.hdr ? itp(d[i * 3], d[i * 3 + 1], d[i * 3 + 2]) : lab(dec(d[i * 3]), dec(d[i * 3 + 1]), dec(d[i * 3 + 2]))));
    e[i] = c.hdr ? 720 * Math.hypot(...p[0].map((v, k) => v - p[1][k])) : de2000(p[0], p[1]); sum += e[i];
  }
  e.sort(); worst = Math.max(worst, sum / n);
  console.log(`${name} ${c.id} ${c.hdr ? 'HDR dE ITP' : 'SDR dE2000'} average ${(sum / n).toFixed(4)}  99% ${e[Math.floor(n * 0.99)].toFixed(3)}  worst ${e[n - 1].toFixed(2)}`);
}
console.log('largest average', worst.toFixed(4));
