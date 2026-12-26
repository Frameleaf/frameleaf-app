// node scale.mjs <data> [id…]: is the preview what the full-size save looks like when shrunk? Uses the full-size saves drawn by rust/main.rs.
import { readFileSync, writeFileSync } from 'node:fs';
import { areaAverage, dec, enc, render } from './reference.mjs';
const [dir, ...ids] = process.argv.slice(2);
const f32 = (f) => { const b = readFileSync(`${dir}/${f}`); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const { recipe, mask, images } = JSON.parse(readFileSync(`${dir}/cases.json`, 'utf8'));
for (const c of images.filter((i) => i.kind === 'full' && (!ids.length || ids.includes(String(i.id))))) {
  const p = images.find((i) => i.id === c.id && i.kind === 'preview');
  const small = areaAverage({ data: f32(`${c.id}-full.f32`), w: c.w, h: c.h }, p.w, p.h);
  const preview = render(small, { ...recipe, hdr: c.hdr }, { data: f32('mask.f32'), w: mask[0], h: mask[1] }, f32('lut.f32'));
  const full = f32(`${c.id}-full.rust.f32`); if (!c.hdr) for (let i = 0; i < full.length; i++) full[i] = dec(full[i]);
  const shrunk = areaAverage({ data: full, w: c.w, h: c.h }, p.w, p.h).data; if (!c.hdr) for (let i = 0; i < shrunk.length; i++) shrunk[i] = enc(shrunk[i]);
  writeFileSync(`${dir}/${c.id}-scale.ref.f32`, shrunk); writeFileSync(`${dir}/${c.id}-scale.preview.f32`, preview.data);
}
