// node high.mjs <low binary> <data> <in.jpg> <out.jpg> [metal|vulkan|d3d11|swiftshader] [times]: low.rs's reader and writer, drawing on the graphics card in a private browser.
// `times` repeats the final drawing, to stand in for a recipe with that many times the work.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
const safePath = (root, urlPath) => {
  const base = resolve(root);
  const target = resolve(base, decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, ''));
  if (target !== base && !target.startsWith(`${base}${sep}`)) throw new Error('Invalid path');
  return target;
};
const [low, dir, from, to, angle = 'metal', times = '1'] = process.argv.slice(2), here = new URL('.', import.meta.url).pathname, start = performance.now();
const child = spawn(low, ['gpu', from, to], { stdio: ['pipe', 'pipe', 'inherit'] }), ended = new Promise((r) => child.on('close', r));
const held = []; let size = 0, wake; child.stdout.on('data', (d) => { held.push(d); size += d.length; if (size > 2 ** 27) child.stdout.pause(); wake?.(); });
const take = async (n) => { while (size < n) { child.stdout.resume(); await new Promise((r) => (wake = r)); } const out = new Uint8Array(n); size -= n;
  for (let at = 0; at < n; ) { const d = held[0], k = Math.min(d.length, n - at); out.set(d.subarray(0, k), at); at += k; if (k < d.length) held[0] = d.subarray(k); else held.shift(); } return out; };
const [w, h, gw, gh, rows] = new Uint32Array((await take(20)).buffer), grid = await take(gw * gh * 12);
const work = async ({ w, h, gw, gh, rows, times }) => {
  const text = async (f) => (await fetch(f)).text(), f32 = async (f) => new Float32Array(await (await fetch(f)).arrayBuffer());
  const gl = document.querySelector('canvas').getContext('webgl2'); if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no float targets');
  log(gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL));
  const common = await text('/shaders/common.glsl'), programs = {};
  const compile = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  for (const name of ['luma', 'box', 'coef', 'glow', 'final']) { const p = (programs[name] = gl.createProgram());
    gl.attachShader(p, compile(gl.VERTEX_SHADER, '#version 300 es\nvoid main(){gl_Position=vec4(vec2((gl_VertexID<<1)&2,gl_VertexID&2)*2.0-1.0,0.0,1.0);}'));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, common + (await text(`/shaders/${name}.frag`)))); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); }
  const texture = (w, h, data, format = gl.RGBA32F, layout = gl.RGBA) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, layout, gl.FLOAT, data);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST); return { t, w, h }; };
  const target = (w, h) => { const x = texture(w, h, null); x.f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, x.f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0); return x; };
  const draw = (name, to, textures, set = () => {}) => { const p = programs[name]; gl.useProgram(p); gl.bindFramebuffer(gl.FRAMEBUFFER, to.f); gl.viewport(0, 0, to.w, to.h);
    Object.entries(textures).forEach(([k, v], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, v.t); gl.uniform1i(gl.getUniformLocation(p, k), i); }); set((k) => gl.getUniformLocation(p, k)); gl.drawArrays(gl.TRIANGLES, 0, 3); };
  const r = { ev: 0.4, tone: 0.6, amount: 0.8, halation: 0.35 }, mask = texture(512, 512, await f32('/mask.f32'), gl.R32F, gl.RED), lut = texture(1024, 1, await f32('/lut.f32'), gl.R32F, gl.RED);
  const grid = texture(gw, gh, await f32('/grid'), gl.RGB32F, gl.RGB), small = Array.from({ length: 4 }, () => target(gw, gh)), out = target(w, rows), photo = texture(w, rows, null, gl.RGB32F, gl.RGB);
  const box = (from, via, to) => { draw('box', via, { src: from }, (u) => gl.uniform2i(u('dir'), 1, 0)); draw('box', to, { src: via }, (u) => gl.uniform2i(u('dir'), 0, 1)); };
  draw('luma', small[0], { grid }, (u) => gl.uniform1f(u('ev'), r.ev));
  draw('glow', small[1], { src: small[0] }, (u) => { gl.uniform2i(u('dir'), 1, 0); gl.uniform1i(u('channel'), 2); }); draw('glow', small[3], { src: small[1] }, (u) => { gl.uniform2i(u('dir'), 0, 1); gl.uniform1i(u('channel'), 0); });
  box(small[0], small[1], small[2]); draw('coef', small[0], { src: small[2] }); box(small[0], small[1], small[2]);
  const all = new Float32Array(w * rows * 4), rgb = new Float32Array(w * rows * 3); let gpu = 0;
  for (let y = 0; y < h; y += rows) { const n = Math.min(rows, h - y), strip = await f32(`/strip?${n}`), t = performance.now();
    gl.bindTexture(gl.TEXTURE_2D, photo.t); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, n, gl.RGB, gl.FLOAT, strip);
    for (let k = 0; k < times; k++) draw('final', out, { photo, base: small[2], glow: small[3], mask, lut }, (u) => { gl.uniform2f(u('size'), w, h); gl.uniform1f(u('top'), y); for (const k of ['ev', 'tone', 'amount', 'halation']) gl.uniform1f(u(k), r[k]); gl.uniform1i(u('hdr'), 1); });
    gl.readPixels(0, 0, w, n, gl.RGBA, gl.FLOAT, all); for (let i = 0, a = 0, b = 0; i < w * n; i++, a += 4, b += 3) { rgb[b] = all[a]; rgb[b + 1] = all[a + 1]; rgb[b + 2] = all[a + 2]; }
    gpu += performance.now() - t; if (gl.getError()) throw new Error('GL error'); await fetch('/drawn', { method: 'POST', body: rgb.subarray(0, w * n * 3) }); }
  await log(`graphics card ${(gpu / 1000).toFixed(2)}s`);
};
const server = createServer(async (q, r) => { if (q.url === '/log') { let t = ''; for await (const d of q) t += d; console.log(t); return r.end(); }
  if (q.method === 'POST') { for await (const d of q) if (!child.stdin.write(d)) await new Promise((k) => child.stdin.once('drain', k)); return r.end(); }
  if (q.url === '/') { r.setHeader('content-type', 'text/html'); return r.end(`<canvas></canvas><script>const log = (body) => fetch('/log', { method: 'POST', body }); (${work})(${JSON.stringify({ w, h, gw, gh, rows, times: +times }).replace(/</g, '\\u003c')}).catch((e) => log('ERROR ' + e.message));</script>`); }
  if (q.url === '/grid') return r.end(grid); if (q.url.startsWith('/strip')) return r.end(await take(+q.url.split('?')[1] * w * 12));
  if (q.url === '/favicon.ico') { r.statusCode = 404; return r.end(); }
  let file;
  try { file = safePath(q.url.startsWith('/shaders') ? here : dir, q.url); } catch { r.statusCode = 400; return r.end(); }
  r.end(readFileSync(file)); }).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
// Started directly: a browser driven through its debugging port copies every request, which took 28 s of a 30 s save.
const profile = mkdtempSync(join(tmpdir(), 'high-')), browser = spawn(process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', `--use-angle=${angle}`, '--enable-gpu', '--enable-unsafe-swiftshader', `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' }), closed = new Promise((r) => browser.on('close', r));
const code = await ended; browser.kill(); await closed; server.close(); rmSync(profile, { recursive: true, force: true }); if (code !== 0) process.exit(1); // null when the process was killed
console.log(`high ${w}x${h} ${((performance.now() - start) / 1000).toFixed(2)}s`);
