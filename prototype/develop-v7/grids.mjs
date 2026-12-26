// node grids.mjs <data>: the 512-cell grid of every preview, which each client works out once when a photo opens.
import { readFileSync, writeFileSync } from 'node:fs';
import { gridOf } from './reference.mjs';
const dir = process.argv[2];
for (const c of JSON.parse(readFileSync(`${dir}/cases.json`, 'utf8')).images.filter((i) => i.kind === 'preview')) {
  const b = readFileSync(`${dir}/${c.id}-preview.f32`), g = gridOf({ data: new Float32Array(b.buffer, b.byteOffset, b.length / 4), w: c.w, h: c.h });
  writeFileSync(`${dir}/${c.id}-grid.f32`, g.data); writeFileSync(`${dir}/${c.id}-grid.json`, JSON.stringify({ w: g.w, h: g.h }));
}
