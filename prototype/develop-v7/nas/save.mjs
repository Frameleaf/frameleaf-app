// node save.mjs <prep|sdr|hdr> <folder>: the stages of one full-size save, inside the server's own image. draw is ../rust/main.rs built for Linux.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { dec, enc, table } from './reference.mjs' // copied beside it;
const need = createRequire('/usr/src/app/server/package.json'), sharp = need('sharp');
const codec = createRequire(import.meta.url)('/usr/local/lib/frameleaf/image-hdr.node');
const [kind, dir] = process.argv.slice(2), room = 2 ** 33, most = 2e8;
sharp.concurrency(availableParallelism()); sharp.cache(false);
const out = {}, rss = () => Math.round(process.resourceUsage().maxRSS / 1024);
const timed = async (name, work) => { const t = performance.now(), r = await work(); out[name] = +((performance.now() - t) / 1000).toFixed(2); return r; };
const floats = (f) => { const b = readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const lin = Float32Array.from({ length: 256 }, (_, i) => dec(i / 255));
const p3 = (data, hdr) => { const px = new Float32Array(data.length);
  for (let j = 0; j < data.length; j += 3) { const r = lin[data[j]], g = lin[data[j + 1]], b = lin[data[j + 2]];
    let R = 0.8224621 * r + 0.177538 * g, G = 0.0331941 * r + 0.9668058 * g, B = 0.0170827 * r + 0.0723974 * g + 0.9105199 * b, k = 1;
    if (hdr) { const Y = 0.2289746 * R + 0.6917385 * G + 0.0792869 * B, t = Math.min(1, Math.max(0, (Y - 0.5) / 0.5)); k = 1 + 5 * t * t * (3 - 2 * t); }
    px[j] = R * k; px[j + 1] = G * k; px[j + 2] = B * k; } return px; };
const rgba = (px) => { const a = new Float32Array((px.length / 3) * 4).fill(1); for (let i = 0, j = 0; i < px.length; i += 3, j += 4) { a[j] = px[i]; a[j + 1] = px[i + 1]; a[j + 2] = px[i + 2]; } return Buffer.from(a.buffer); };
const draw = (id) => new Promise((done, fail) => { let peak = 0, text = ''; const p = spawn(`${dir}/draw`, [dir, 'full', id]);
  const poll = setInterval(() => { try { peak = Math.max(peak, +/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${p.pid}/status`, 'utf8'))[1]); } catch {} }, 20);
  p.stdout.on('data', (d) => (text += d)); p.stderr.on('data', (d) => (text += d));
  p.on('close', (c) => { clearInterval(poll); if (c) return fail(new Error(text)); out.draw = +/([\d.]+)s/.exec(text)[1]; out.drawMB = Math.round(peak / 1024); done(); }); });
const jpeg = (raw, w, h, size) => sharp(raw, { raw: { width: w, height: h, channels: 3 }, limitInputPixels: false }).resize(size ? { width: size, height: size, fit: 'inside' } : undefined)
  .jpeg({ quality: size ? 80 : 92, chromaSubsampling: '4:4:4' }).toBuffer();
if (kind === 'prep') {
  const lines = [];
  for (const [id, f, hdr, rw, rh] of [['9', '12.jpg', false], ['0', '50.jpg', true, 8064, 6048]]) {
    const { data, info } = await sharp(`${dir}/${f}`, { limitInputPixels: false }).resize(rw, rh).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const px = p3(data, hdr); writeFileSync(`${dir}/${id}-full.f32`, px); lines.push(`${id} full ${info.width} ${info.height} ${hdr ? 1 : 0}`);
    if (hdr) writeFileSync(`${dir}/source-hdr.jpg`, codec.encode(rgba(px), info.width, info.height, 1, most, room));
  }
  writeFileSync(`${dir}/cases.txt`, lines.join('\n') + '\n');
  writeFileSync(`${dir}/mask.f32`, Float32Array.from({ length: 512 * 512 }, (_, i) => { const d = Math.hypot((i % 512) / 512 - 0.45, Math.floor(i / 512) / 512 - 0.55) / 0.3; return Math.min(1, Math.max(0, (1.15 - d) / 0.3)); }));
  writeFileSync(`${dir}/lut.f32`, table([[0, 0], [0.25, 0.2], [0.5, 0.58], [0.75, 0.86], [1, 1]]));
  console.log('prepared', lines.join(' | ')); process.exit();
}
const id = kind === 'sdr' ? '9' : '0', line = readFileSync(`${dir}/cases.txt`, 'utf8').split('\n').find((l) => l.startsWith(`${id} `)).split(' '), w = +line[2], h = +line[3];
if (kind === 'sdr') await timed('open', () => sharp(`${dir}/12.jpg`).removeAlpha().toColourspace('srgb').raw().toBuffer());
else await timed('open', () => { const d = codec.decode(readFileSync(`${dir}/source-hdr.jpg`), most, room); if (d.width !== w) throw new Error('size'); });
await draw(id);
const done = floats(`${dir}/${id}-full.rust.f32`), bytes = Buffer.alloc(done.length), eight = Uint8Array.from({ length: 4097 }, (_, i) => Math.round(255 * enc(i / 4096)));
for (let i = 0; i < done.length; i++) { const v = Math.min(1, Math.max(0, done[i])); bytes[i] = kind === 'sdr' ? Math.round(v * 255) : eight[Math.round(v * 4096)]; }
if (kind === 'hdr') { const px = rgba(done); const f = await timed('write HDR', () => codec.encode(px, w, h, 1, most, room)); out.hdrFileMB = +(f.length / 2 ** 20).toFixed(1); }
const master = await timed('write copy', () => jpeg(bytes, w, h)); out.fileMB = +(master.length / 2 ** 20).toFixed(1);
await timed('write preview', () => jpeg(bytes, w, h, 1440));
out.total = +['open', 'draw', 'write HDR', 'write copy', 'write preview'].reduce((s, k) => s + (out[k] ?? 0), 0).toFixed(2); out.testMB = rss();
console.log(kind, `${w}x${h}`, `cores ${availableParallelism()}`, JSON.stringify(out));
