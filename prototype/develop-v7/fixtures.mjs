// node fixtures.mjs <folder of photos> <out>: ten photos (three made HDR by opening up their highlights), full size and as 1,536 px previews.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dec, enc, table } from './reference.mjs';
const sharp = createRequire(new URL('../../server/package.json', import.meta.url))('sharp');
const [folder, out, only] = process.argv.slice(2); // only: "preview" skips the full-size files
mkdirSync(out, { recursive: true });
const linear = Float32Array.from({ length: 256 }, (_, i) => dec(i / 255));
export const recipes = { ev: 0.4, tone: 0.6, amount: 0.8, halation: 0.35 };
const files = readdirSync(folder).filter((f) => f.endsWith('.jpg'));
const sized = await Promise.all(files.map(async (f) => { const m = await sharp(`${folder}/${f}`).metadata(); return { f, w: m.width, h: m.height, n: m.width * m.height }; }));
sized.sort((a, b) => b.n - a.n);
const step = Math.floor(sized.length / 10), picks = Array.from({ length: 10 }, (_, i) => sized[i * step]);
const list = [];
for (const [i, { f, w, h }] of picks.entries()) {
  const hdr = i % 4 === 0;
  for (const [kind, long] of [['preview', 1536], ['full', 0]].filter(([k]) => !only || k === only)) {
    let s = sharp(`${folder}/${f}`, { limitInputPixels: false }).removeAlpha().toColourspace('srgb');
    if (long) s = s.resize(long, long, { fit: 'inside' });
    const { data, info } = await s.raw().toBuffer({ resolveWithObject: true }), px = new Float32Array(data.length);
    for (let j = 0; j < data.length; j += 3) {
      const [r, g, b] = [linear[data[j]], linear[data[j + 1]], linear[data[j + 2]]];
      let c = [0.8224621 * r + 0.177538 * g, 0.0331941 * r + 0.9668058 * g, 0.0170827 * r + 0.0723974 * g + 0.9105199 * b];
      if (hdr) { const Y = 0.2289746 * c[0] + 0.6917385 * c[1] + 0.0792869 * c[2], t = Math.min(1, Math.max(0, (Y - 0.5) / 0.5)); const k = 1 + 5 * t * t * (3 - 2 * t); c = c.map((v) => v * k); }
      px.set(c, j);
    }
    writeFileSync(`${out}/${i}-${kind}.f32`, px);
    list.push({ id: i, kind, w: info.width, h: info.height, hdr });
  }
  console.log(i, f, `${w}x${h}`, hdr ? 'HDR (made from SDR)' : 'SDR');
}
const mw = 512, mh = 512, mask = Float32Array.from({ length: mw * mh }, (_, i) => { const d = Math.hypot((i % mw) / mw - 0.45, Math.floor(i / mw) / mh - 0.55) / 0.3; return Math.min(1, Math.max(0, (1.15 - d) / 0.3)); });
writeFileSync(`${out}/mask.f32`, mask);
writeFileSync(`${out}/lut.f32`, table([[0, 0], [0.25, 0.2], [0.5, 0.58], [0.75, 0.86], [1, 1]]));
writeFileSync(`${out}/cases.json`, JSON.stringify({ recipe: recipes, mask: [mw, mh], images: list }));
// For harnesses that read plain lines: id kind w h hdr
writeFileSync(`${out}/cases.txt`, list.map((c) => [c.id, c.kind, c.w, c.h, c.hdr ? 1 : 0].join(' ')).join('\n') + '\n');
