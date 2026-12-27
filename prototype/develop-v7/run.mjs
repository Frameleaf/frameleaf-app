// node run.mjs <data> preview|full [id…]: the reference renderer; prints time and memory.
import { readFileSync, writeFileSync } from 'node:fs';
import { gridOf, render } from './reference.mjs';
const [dir, kind, ...ids] = process.argv.slice(2);
const f32 = (f) => { const b = readFileSync(`${dir}/${f}`); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const { recipe, mask, images } = JSON.parse(readFileSync(`${dir}/cases.json`, 'utf8'));
for (const c of images.filter((i) => i.kind === kind && (!ids.length || ids.includes(String(i.id))))) {
  const image = { data: f32(`${c.id}-${kind}.f32`), w: c.w, h: c.h }, t = performance.now(), grid = gridOf(image), g = performance.now();
  const out = render(image, { ...recipe, hdr: c.hdr }, { data: f32('mask.f32'), w: mask[0], h: mask[1] }, f32('lut.f32'), grid);
  console.log(`js ${c.id} ${kind} ${c.w}x${c.h} grid ${((g - t) / 1000).toFixed(2)}s all ${((performance.now() - t) / 1000).toFixed(2)}s rss ${(process.memoryUsage().rss / 2 ** 20) | 0} MB`);
  writeFileSync(`${dir}/${c.id}-${kind}.ref.f32`, out.data);
}
