// node web.mjs <data> [metal|swiftshader] [name]: draws the previews in Chrome with WebGL 2, writes <id>-preview.web.f32 and times 120 frames of a moving slider.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
const [dir, angle = 'metal', name = 'web'] = process.argv.slice(2), here = new URL('.', import.meta.url).pathname;
const safePath = (root, urlPath) => {
  const base = resolve(root);
  const target = resolve(base, decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, ''));
  if (target !== base && !target.startsWith(`${base}${sep}`)) throw new Error('Invalid path');
  return target;
};
const { chromium } = createRequire(process.env.PLAYWRIGHT ?? import.meta.url)('playwright-core');
const server = createServer((q, r) => {
  if (q.method === 'POST') {
    let file;
    try { file = safePath(dir, q.url.replace('.web.', `.${name}.`)); } catch { r.statusCode = 400; return r.end(); }
    const b = []; q.on('data', (d) => b.push(d)).on('end', () => { writeFileSync(file, Buffer.concat(b)); r.end(); }); return;
  }
  if (q.url === '/') { r.setHeader('content-type', 'text/html'); return r.end('<canvas></canvas>'); }
  if (q.url === '/favicon.ico') { r.statusCode = 404; return r.end(); }
  let file;
  try { file = safePath(q.url.startsWith('/shaders') ? here : dir, q.url); } catch { r.statusCode = 400; return r.end(); }
  r.end(readFileSync(file));
}).listen(0, '127.0.0.1');
const browser = await chromium.launch({ channel: 'chrome', args: [`--use-angle=${angle}`, '--enable-gpu', '--enable-unsafe-swiftshader'] }), page = await browser.newPage();
page.on('console', (m) => console.log(m.text())); page.on('pageerror', (e) => console.log('ERROR', e.message));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.evaluate(async () => {
  const text = async (f) => (await fetch(f)).text(), f32 = async (f) => new Float32Array(await (await fetch(f)).arrayBuffer());
  const gl = document.querySelector('canvas').getContext('webgl2'); if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no float targets');
  console.log(gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL));
  const common = await text('/shaders/common.glsl'), programs = {};
  const compile = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  for (const name of ['luma', 'box', 'coef', 'glow', 'final']) { const p = (programs[name] = gl.createProgram());
    gl.attachShader(p, compile(gl.VERTEX_SHADER, '#version 300 es\nvoid main(){gl_Position=vec4(vec2((gl_VertexID<<1)&2,gl_VertexID&2)*2.0-1.0,0.0,1.0);}'));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, common + (await text(`/shaders/${name}.frag`)))); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); }
  const texture = (w, h, data, format = gl.RGBA32F, layout = gl.RGBA) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, layout, gl.FLOAT, data);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST); return { t, w, h }; };
  const target = (w, h, format) => { const x = texture(w, h, null, format); x.f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, x.f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0); return x; };
  const draw = (name, to, textures, set = () => {}) => { const p = programs[name]; gl.useProgram(p); gl.bindFramebuffer(gl.FRAMEBUFFER, to.f); gl.viewport(0, 0, to.w, to.h);
    Object.entries(textures).forEach(([k, v], i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, v.t); gl.uniform1i(gl.getUniformLocation(p, k), i); }); set((k) => gl.getUniformLocation(p, k)); gl.drawArrays(gl.TRIANGLES, 0, 3); };
  const cases = JSON.parse(await text('/cases.json')), r = cases.recipe, mask = texture(512, 512, await f32('/mask.f32'), gl.R32F, gl.RED), lut = texture(1024, 1, await f32('/lut.f32'), gl.R32F, gl.RED);
  for (const c of cases.images.filter((i) => i.kind === 'preview')) {
    const data = await f32(`/${c.id}-preview.f32`), g = await (await fetch(`/${c.id}-grid.json`)).json();
    const photo = texture(c.w, c.h, data, gl.RGB32F, gl.RGB), grid = texture(g.w, g.h, await f32(`/${c.id}-grid.f32`), gl.RGB32F, gl.RGB);
    const small = Array.from({ length: 4 }, () => target(g.w, g.h)), out = target(c.w, c.h);
    const box = (from, via, to) => { draw('box', via, { src: from }, (u) => gl.uniform2i(u('dir'), 1, 0)); draw('box', to, { src: via }, (u) => gl.uniform2i(u('dir'), 0, 1)); };
    const frame = (ev, to) => { draw('luma', small[0], { grid }, (u) => gl.uniform1f(u('ev'), ev));
      draw('glow', small[1], { src: small[0] }, (u) => { gl.uniform2i(u('dir'), 1, 0); gl.uniform1i(u('channel'), 2); }); draw('glow', small[3], { src: small[1] }, (u) => { gl.uniform2i(u('dir'), 0, 1); gl.uniform1i(u('channel'), 0); });
      box(small[0], small[1], small[2]); draw('coef', small[0], { src: small[2] }); box(small[0], small[1], small[2]);
      draw('final', to, { photo, base: small[2], glow: small[3], mask, lut }, (u) => { gl.uniform2f(u('size'), c.w, c.h); for (const k of ['tone', 'amount', 'halation']) gl.uniform1f(u(k), r[k]); gl.uniform1f(u('ev'), ev); gl.uniform1i(u('hdr'), c.hdr ? 1 : 0); }); };
    frame(r.ev, out);
    const all = new Float32Array(c.w * c.h * 4); gl.readPixels(0, 0, c.w, c.h, gl.RGBA, gl.FLOAT, all); const rgb = new Float32Array(c.w * c.h * 3); for (let i = 0; i < c.w * c.h; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = all[i * 4 + k];
    if (gl.getError()) throw new Error('GL error'); await fetch(`/${c.id}-preview.web.f32`, { method: 'POST', body: rgb });
    const one = new Float32Array(4), t = performance.now(); for (let i = 0; i < 120; i++) { frame(i / 120, out); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, one); }
    console.log(`web ${c.id} ${c.w}x${c.h} ${((performance.now() - t) / 120).toFixed(2)} ms a frame`);
  }
});
await browser.close(); server.close();
