// All registered effects: real pinned SDR measurements, linear HDR tone, spatial and grade operators, and typed refusals.
// HDR refusals never qualify rendered HDR fixtures. Historical encoded-HDR classifications
// are retained in effect-hdr-semantics.json; current HDR is linear display-referred BT.709.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { photometricCases, photometricInput, linearColorCases, photometricTolerance, validatePhotometricResults } from './photometric-goldens.mjs';
import { blurReference, HDR_BLURS } from './blur-reference.mjs';
import { pixelateReference } from './pixelate-reference.mjs';
import { geometryReference, HDR_GEOMETRY, polarNudges } from './geometry-reference.mjs';
import { HDR_GRADES, FILE_LUT_FIXTURES, cdlReference, chromaKeyReference, clampedEncoding, colorWheelsReference, fileLutCube, fileLutReference, liftGammaGainReference, lutFixture, sharpenReference, srgbDecode, srgbEncode, tableReference } from './grade-reference.mjs';
import { ENCODED_HDR_EFFECTS } from './render-goldens.mjs';
import { testedSource, domainObservations } from './lib/working-domain-report.mjs';
import { createHarness } from './lib/cross-browser-harness.mjs';
import { createChromiumDriver, createWebDriverClassicDriver } from './lib/browser-driver.mjs';

async function chromiumOptions() {
  const require = createRequire(new URL('../engine/package.json', import.meta.url));
  const { chromeLaunchArgs } = await import('../engine/headless/lib/cli.mjs');
  return { chromium: require('playwright').chromium, args: chromeLaunchArgs() };
}

/** One effects matrix session; the callback retains the same GPU measurement on every browser. */
export async function withEffectsMatrixPage({ origin, browser = 'chromium', endpoint }, measure, dependencies = {}) {
  assert(['chromium', 'firefox', 'safari'].includes(browser), `unsupported effects-matrix browser: ${browser}`);
  if (browser !== 'chromium') assert(endpoint, `${browser} requires WEBDRIVER_ENDPOINT`);
  const runtime = { createHarness, createChromiumDriver, createWebDriverClassicDriver, chromiumOptions, ...dependencies };
  const harness = runtime.createHarness({
    upstream: origin,
    overrides: [{
      test: (url) => url.pathname === '/effects-matrix',
      respond: () => ({ contentType: 'text/html', body: '<title>Effects matrix</title>' }),
    }],
  });
  let driver;
  try {
    const harnessOrigin = await harness.listen();
    driver = browser === 'chromium'
      ? await runtime.createChromiumDriver({ harnessOrigin, ...await runtime.chromiumOptions() })
      : await runtime.createWebDriverClassicDriver({
          endpoint, harnessOrigin,
          capabilities: {
            browserName: browser,
            // The full parameter matrix is one asynchronous GPU evaluation, not a
            // short DOM script. Keep its timeout explicit and bounded in classic drivers.
            timeouts: { script: 300_000 },
            ...(browser === 'firefox' ? {
              'moz:firefoxOptions': { prefs: {
                'dom.webgpu.enabled': true,
                'network.proxy.allow_hijacking_localhost': true,
              } },
            } : {}),
          },
        });
    const page = await driver.newPage();
    await page.goto(`${origin}/effects-matrix`);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    const matches = browser === 'firefox' ? /Firefox\//.test(userAgent)
      : browser === 'safari' ? /Safari\//.test(userAgent) && !/(Chrome|Chromium|Firefox)\//.test(userAgent)
      : /(Chrome|Chromium)\//.test(userAgent);
    assert(matches, `${browser} did not report the requested browser: ${userAgent}`);
    const report = await measure(page);
    return { ...report, browser: { name: browser, driver: browser === 'chromium' ? 'playwright' : 'webdriver-classic', userAgent } };
  } finally {
    try { await driver?.close(); }
    finally { await harness.close(); }
  }
}

export async function runEffectsMatrix() {
const source = await testedSource(new URL(import.meta.url));
// Per-file hosted adapted-source evidence gate, independent of the whole source
// digest (unrelated approved runtime policy changes may alter that digest).
const photometricSource = {};
for (const [file, expected] of Object.entries({
  // FL-1556: curves and colour wheels gain an HDR-only encode/decode around unchanged SDR arithmetic.
  'effects/color.ts': 'd371087282f69f6dcf7dd0a38acb58d339118dbfd7e9b3f3ce2ac20708910de0',
  'common.ts': 'aa331c3e74e465b567a2e319d8227001e33ed9be927970e89014edb621fa6410',
  // FL-1648/FL-1619: radial and zoom blur use the shared samplers, which are plain samples in SDR; denoise is added.
  'effects/blur.ts': '10b496d677897cea305bfebce68fe36c459f90fb086d585472d5ab14fb5341c5',
  // The shared HDR gate admits reviewed operators and decodes SDR ingress first.
  // Pinned SDR colour and spatial branches remain unchanged; HDR sampling is independently measured.
  // Execution-only file tables propagate validation failures; photometric math is retained.
  // FL-1648/FL-1620: the encoded HDR bridge and grade mixers are new passes; an SDR effect's own pass is unchanged.
  'effects-pipeline.ts': '3a632862537a48f28f35b93ad9b1e0b107fdb39d141105a318bb0b8a5a5e3fee',
})) {
  const observed = createHash('sha256').update(await readFile(new URL(`../engine/src/infrastructure/gpu-effects/${file}`, import.meta.url))).digest('hex');
  assert.equal(observed, expected, `photometric source contract changed: ${file}; numerical qualification requires source review`);
  photometricSource[file] = observed;
}
const origin = process.env.STUDIO_TEST_ORIGIN || 'http://127.0.0.1:5186';
const browser = process.env.BROWSER || 'chromium';
const semanticsPath = new URL('../effect-hdr-semantics.json', import.meta.url);
const semantics = process.env.EFFECTS_MATRIX_EXPLORE
  ? { effects: {} }
  : JSON.parse(await readFile(semanticsPath, 'utf8'));
const W = 8;
const H = 4;

// Row 0: SDR grey ramp. Row 1: SDR colours. Row 2: extended range (above 1 and
// negative). Row 3: SDR colours with partial alpha. SDR values are k/255 so the
// rgba8unorm route starts from the same numbers.
const q = (v) => Math.round(v * 255) / 255;
const sdrRows = [
  Array.from({ length: W }, (_, x) => [q(x / 7), q(x / 7), q(x / 7), 1]),
  [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1], [0, 1, 1, 1], [1, 0, 1, 1],
    [q(0.8), q(0.4), q(0.2), 1], [q(0.2), q(0.6), q(0.9), 1]],
];
const hdrRow = [[1.5, 1.5, 1.5, 1], [4, 2, 1, 1], [8, 8, 8, 1], [-0.25, 0.5, 1.25, 1],
  [2, -0.1, 0.3, 1], [0.5, 3, 0.25, 1], [1.25, 1.25, 6, 1], [q(0.5), q(0.5), q(0.5), 1]];
const alphaRow = [[1, 0, 0, q(0.5)], [0, 1, 0, q(0.25)], [0, 0, 1, q(0.75)], [1, 1, 1, 0],
  [q(0.5), q(0.5), q(0.5), q(0.5)], [q(0.2), q(0.4), q(0.6), 1], [1, q(0.5), 0, q(0.1)], [0, 0, 0, 1]];
const floatInput = [...sdrRows, hdrRow, alphaRow].flat(2);
const floatInput16 = Array.from(new Float16Array(floatInput));
const sdrInput = [...sdrRows, sdrRows[0], alphaRow].flat(2);
// Grades (FL-1556): SDR rows as SDR media in an HDR project (decoded with H5), the HDR row as it is.
const gradeInput = [...sdrRows, hdrRow, alphaRow].flatMap((row, y) => row.map((texel) =>
  y === 2 ? texel : texel.map((v, c) => (c === 3 ? v : srgbDecode(v))))).flat();
const gradeInput16 = Array.from(new Float16Array(gradeInput));
// The SDR-route probe of the tables: the clamped encoding of the stored grade input.
const gradeProbeInput = clampedEncoding(gradeInput16);
// FL-1648: an SDR picture as it arrives in an HDR project (decoded with H5, hidden RGB cleared as the bridge clears it),
// and the encoding the bridge hands the effect.
const encodedInput = Array.from(new Float16Array(sdrInput.map((v, i) => {
  const alpha = sdrInput[i - i % 4 + 3];
  return i % 4 === 3 ? v : alpha === 0 ? 0 : srgbDecode(v);
})));
const encodedProbeInput = clampedEncoding(encodedInput);
const affineInput = [0,.25,.5,1].flatMap(alpha => [
  [-.25,.5,1.25],[-4,-2,-1],[4,2,1],[8,8,8],
  [65504,65504,65504],[-65504,-65504,-65504],[65504,-65504,.5],[.1,-.1,0],
].flatMap(rgb => [...rgb,alpha]));

const report = await withEffectsMatrixPage({ origin, browser, endpoint: process.env.WEBDRIVER_ENDPOINT }, async (page) =>
  page.evaluate(async ({ W, H, floatInput, sdrInput, photometricCases, photometricInput, linearColorCases, affineInput, HDR_BLURS, HDR_GEOMETRY, HDR_GRADES, ENCODED_HDR_EFFECTS, encodedInput, encodedProbeInput, gradeInput, gradeProbeInput, gradeLut, fileLutCases }) => {
    const { HdrRenderUnavailableError } = await import('/src/shared/graphics/color/managed-color.ts');
    const { EffectsPipeline, GPU_EFFECT_REGISTRY, EFFECT_CLOCK_PARAM, getGpuEffectDefaultParams } =
      await import('/src/infrastructure/gpu-effects/index.ts');
    const { resolveAnimatedGpuEffects } =
      await import('/src/features/keyframes/utils/effect-animatable-properties.ts');
    const { buildEffectAnimatableProperty } = await import('/src/types/keyframe.ts');
    const { getGpuEffectInstances } = await import('/src/features/export/utils/canvas-effects.ts');
    const pipeline = await EffectsPipeline.create();
    if (!pipeline) throw new Error('WebGPU unavailable; effects matrix cannot run');
    const device = pipeline.getDevice();
    const adapter = device.adapterInfo ?? {};
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT;
    const inputs = {
      rgba16float: device.createTexture({ size: [W, H], format: 'rgba16float', usage }),
      rgba8unorm: device.createTexture({ size: [W, H], format: 'rgba8unorm', usage }),
    };
    device.queue.writeTexture({ texture: inputs.rgba16float }, new Float16Array(floatInput),
      { bytesPerRow: W * 8 }, [W, H]);
    device.queue.writeTexture({ texture: inputs.rgba8unorm },
      new Uint8Array(sdrInput.map((v) => Math.round(v * 255))), { bytesPerRow: W * 4 }, [W, H]);
    const sdrFloatInput = device.createTexture({ size: [W, H], format: 'rgba16float', usage });
    device.queue.writeTexture({ texture: sdrFloatInput }, new Float16Array(sdrInput),
      { bytesPerRow: W * 8 }, [W, H]);

    const affineTexture = device.createTexture({size:[W,H],format:'rgba16float',usage});
    device.queue.writeTexture({texture:affineTexture},new Float16Array(affineInput),{bytesPerRow:W*8},[W,H]);
    const gradeTexture = device.createTexture({size:[W,H],format:'rgba16float',usage});
    device.queue.writeTexture({texture:gradeTexture},new Float16Array(gradeInput),{bytesPerRow:W*8},[W,H]);
    const gradeProbeTexture = device.createTexture({size:[W,H],format:'rgba16float',usage});
    device.queue.writeTexture({texture:gradeProbeTexture},new Float16Array(gradeProbeInput),{bytesPerRow:W*8},[W,H]);
    const encodedTexture = device.createTexture({size:[W,H],format:'rgba16float',usage});
    device.queue.writeTexture({texture:encodedTexture},new Float16Array(encodedInput),{bytesPerRow:W*8},[W,H]);
    const encodedProbeTexture = device.createTexture({size:[W,H],format:'rgba16float',usage});
    device.queue.writeTexture({texture:encodedProbeTexture},new Float16Array(encodedProbeInput),{bytesPerRow:W*8},[W,H]);
    const render = async (source, effects) => {
      const output = device.createTexture({ size: [W, H], format: source.format, usage });
      const buffer = device.createBuffer({ size: 256 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        device.pushErrorScope('validation');
        let accepted;
        try { accepted = pipeline.applyTextureEffectsToTexture(source, effects, output, W, H); }
        catch (error) {
          const validation = await device.popErrorScope();
          if (validation) throw new Error(validation.message);
          if (!(error instanceof HdrRenderUnavailableError)) throw error;
          return { outcome: 'refused', errorType: error.name, message: error.message };
        }
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: output }, { buffer, bytesPerRow: 256 }, [W, H]);
        device.queue.submit([encoder.finish()]);
        const error = await device.popErrorScope();
        if (!accepted) return { error: 'rejected' };
        if (error) return { error: error.message };
        await buffer.mapAsync(GPUMapMode.READ);
        const mapped = buffer.getMappedRange();
        const pixels = [];
        for (let y = 0; y < H; y++) {
          const row = source.format === 'rgba16float'
            ? new Float16Array(mapped, y * 256, W * 4)
            : new Uint8Array(mapped, y * 256, W * 4);
          for (const v of row) pixels.push(source.format === 'rgba16float' ? v : v / 255);
        }
        buffer.unmap();
        return { pixels };
      } finally {
        output.destroy();
        buffer.destroy();
      }
    };

    const instance = (id, params, entryId = 'fx') => ({
      id: entryId, type: id, name: id, enabled: true,
      params: { ...params, [EFFECT_CLOCK_PARAM]: 0.75 },
    });
    const cases = (definition) => {
      const defaults = getGpuEffectDefaultParams(definition.id);
      const list = [{ name: 'default', params: defaults }];
      for (const [key, param] of Object.entries(definition.params)) {
        if (param.type === 'number') {
          for (const bound of ['min', 'max']) {
            if (typeof param[bound] === 'number' && param[bound] !== param.default) {
              list.push({ name: `${key}=${bound}`, params: { ...defaults, [key]: param[bound] } });
            }
          }
        } else if (param.type === 'select') {
          for (const option of param.options ?? []) {
            if (option.value !== param.default) {
              list.push({ name: `${key}=${option.value}`, params: { ...defaults, [key]: option.value } });
            }
          }
        } else if (param.type === 'boolean') {
          list.push({ name: `${key}=${!param.default}`, params: { ...defaults, [key]: !param.default } });
        }
      }
      if (['gpu-grayscale','gpu-sepia'].includes(definition.id)) list.push({name:'interior',params:{amount:.375}});
      // FL-1556: hue curves need points to reach the picture (every curve is empty by default).
      if (definition.id === 'gpu-hue-curves') list.push({ name: 'curves', params: { ...defaults,
        hueHuePoints: '[[0,0.1],[0.5,-0.1]]', hueSatPoints: '[[0,1.5],[0.66,0.5]]', hueLumaPoints: '[[0.33,1.4]]' } });
      if (definition.id === 'gpu-hue-curves') list.push({ name: 'curves-half-mix', params: { ...defaults, mix: 0.5,
        hueHuePoints: '[[0,0.1],[0.5,-0.1]]', hueSatPoints: '[[0,1.5],[0.66,0.5]]', hueLumaPoints: '[[0.33,1.4]]' } });
      if (definition.id === 'gpu-temperature') {
        for (const temperature of [-1, 1]) for (const tint of [-1, 1]) {
          list.push({ name: `temperature=${temperature},tint=${tint}`, params: { temperature, tint } });
        }
        list.push({ name: 'interior', params: { temperature: -.375, tint: .625 } });
      }
      return list;
    };

    const effects = [];
    for (const definition of GPU_EFFECT_REGISTRY.values()) {
      const entry = { id: definition.id, category: definition.category, cases: [] };
      if ([...HDR_BLURS,'gpu-pixelate',...HDR_GEOMETRY].includes(definition.id)) entry.hdrSpatial = { cases: [], invalid: [], defaults: getGpuEffectDefaultParams(definition.id) };
      if (['gpu-brightness','gpu-contrast','gpu-exposure','gpu-saturation','gpu-temperature','gpu-vibrance'].includes(definition.id)) entry.hdr = { cases: [], invalid: [] };
      if (['gpu-grayscale','gpu-sepia','gpu-invert'].includes(definition.id)) {
        const packedDefault = definition.packUniforms(getGpuEffectDefaultParams(definition.id));
        // Classic WebDriver cannot serialize typed arrays across Firefox's boundary.
        entry.hdrAffine = {cases:[],invalid:[],uniformSize:definition.uniformSize,packedDefault:packedDefault===null?null:Array.from(packedDefault)};
      }
      if (HDR_GRADES.includes(definition.id)) entry.hdrGrade = { cases: [], invalid: [] };
      if (ENCODED_HDR_EFFECTS.includes(definition.id)) entry.hdrEncoded = { cases: [], invalid: [] };
      const hdr = entry.hdr ?? entry.hdrSpatial ?? entry.hdrAffine ?? entry.hdrGrade ?? entry.hdrEncoded;
      const hdrInput = entry.hdrAffine ? affineTexture : entry.hdrGrade ? gradeTexture : entry.hdrEncoded ? encodedTexture : inputs.rgba16float;
      // A grade's table oracle needs the SDR route on the clamped encoding of the same input.
      const probe = async (effects) => {
        if (!entry.hdrGrade && !entry.hdrEncoded) return {};
        const range = pipeline.getWorkingRange();
        pipeline.setWorkingRange('sdr');
        try { return { probe: await render(entry.hdrGrade ? gradeProbeTexture : encodedProbeTexture, effects) }; } finally { pipeline.setWorkingRange(range); }
      };
      for (const { name, params } of cases(definition)) {
        const effect = [instance(definition.id, params)];
        // SDR project: Freecut's reference behaviour on both routes.
        pipeline.setWorkingRange('sdr');
        const [floatSdr, sdrFloat, sdr, again] = await Promise.all([
          render(inputs.rgba16float, effect), render(sdrFloatInput, effect),
          render(inputs.rgba8unorm, effect), render(sdrFloatInput, effect),
        ]);
        entry.cases.push({ name, params, again, floatSdr, sdrFloat, sdr });
        if (hdr) {
          pipeline.setWorkingRange('hdr');
          hdr.cases.push({ name, amount: params.amount, params, ...await render(hdrInput, effect), ...await probe(effect) });
        }
      }
      if (definition.id === 'gpu-lut') {
        const effect = [instance(definition.id, { ...getGpuEffectDefaultParams(definition.id), ...gradeLut })];
        pipeline.setWorkingRange('hdr');
        hdr.cases.push({ name: 'fixture-lut', params: { ...getGpuEffectDefaultParams(definition.id), ...gradeLut },
          ...await render(hdrInput, effect), ...await probe(effect) });
      }
      pipeline.setWorkingRange('hdr');
      if (!hdr) entry.hdrRefusal = await render(inputs.rgba16float, [instance(definition.id, getGpuEffectDefaultParams(definition.id))]);
      pipeline.setWorkingRange('sdr');

      // Animation: keyframe the first animatable numeric parameter between its
      // extremes through the production keyframe resolver.
      const animatable = Object.entries(definition.params).find(([, param]) =>
        param.type === 'number' && param.animatable !== false &&
        typeof param.min === 'number' && typeof param.max === 'number');
      if (animatable) {
        const [key, param] = animatable;
        const defaults = getGpuEffectDefaultParams(definition.id);
        const itemEffect = { id: 'fx', enabled: true,
          effect: { type: 'gpu-effect', gpuEffectType: definition.id, params: defaults } };
        const keyframes = { itemId: 'clip', properties: [{
          property: buildEffectAnimatableProperty(definition.id, 'fx', key),
          keyframes: [
            { id: 'start', frame: 0, value: param.min, easing: 'linear' },
            { id: 'end', frame: 10, value: param.max, easing: 'linear' },
          ],
        }] };
        const frames = {};
        const hdrFrames = {};
        for (const frame of [0, 5, 10]) {
          const resolved = getGpuEffectInstances(resolveAnimatedGpuEffects([itemEffect], keyframes, frame));
          const value = resolved[0]?.params?.[key];
          const rendered = await render(sdrFloatInput,
            resolved.map((e) => ({ ...e, params: { ...e.params, [EFFECT_CLOCK_PARAM]: 0.75 } })));
          frames[frame] = { value, ...rendered };
          if (hdr) {
            pipeline.setWorkingRange('hdr');
            // The encoded effects include temporal ones, which need the clock to be the same picture twice.
            const chain = entry.hdrEncoded ? resolved.map((e) => ({ ...e, params: { ...e.params, [EFFECT_CLOCK_PARAM]: 0.75 } })) : resolved;
            hdrFrames[frame] = { value, ...await render(hdrInput, chain), ...await probe(chain) };
            pipeline.setWorkingRange('sdr');
          }
        }
        const statics = {};
        for (const bound of ['min', 'max']) {
          statics[bound] = await render(sdrFloatInput, [instance(definition.id, { ...defaults, [key]: param[bound] })]);
        }
        entry.animation = { key, min: param.min, max: param.max, frames, statics };
        if (hdr) hdr.animation = { key, min: param.min, max: param.max, frames: hdrFrames };
      }

      // Stack order: this effect then Brightness equals the two applied in turn.
      const withBrightness = [instance(definition.id, getGpuEffectDefaultParams(definition.id), 'a'),
        instance('gpu-brightness', { amount: 0.1 }, 'b')];
      const stacked = await render(sdrFloatInput, withBrightness);
      const firstOnly = await render(sdrFloatInput, [withBrightness[0]]);
      let sequential = { error: firstOnly.error };
      if (firstOnly.pixels) {
        const intermediate = device.createTexture({ size: [W, H], format: 'rgba16float', usage });
        device.queue.writeTexture({ texture: intermediate }, new Float16Array(firstOnly.pixels),
          { bytesPerRow: W * 8 }, [W, H]);
        sequential = await render(intermediate, [withBrightness[1]]);
        intermediate.destroy();
      }
      entry.stack = { stacked, sequential };
      if (entry.hdr) {
        pipeline.setWorkingRange('hdr');
        const chain = [instance(definition.id, definition.id === 'gpu-temperature' ? {temperature:1,tint:-.5} : definition.id === 'gpu-exposure' ? {exposure:1,offset:.125,gamma:2} : { amount: definition.id === 'gpu-vibrance' ? 1 : definition.id !== 'gpu-brightness' ? 1.5 : .125 }, 'a'), ['gpu-saturation','gpu-temperature','gpu-vibrance'].includes(definition.id) ? instance('gpu-exposure',{exposure:1,offset:.125,gamma:2},'b') : instance('gpu-brightness', { amount: definition.id === 'gpu-brightness' ? -.25 : .125 }, 'b')];
        const stacked = await render(inputs.rgba16float, chain);
        const first = await render(inputs.rgba16float, [chain[0]]);
        if (!first.pixels) throw new Error(`linear ${definition.id} first pass failed`);
        const intermediate = device.createTexture({ size: [W, H], format: 'rgba16float', usage });
        device.queue.writeTexture({ texture: intermediate }, new Float16Array(first.pixels), { bytesPerRow: W * 8 }, [W, H]);
        if (definition.id !== 'gpu-brightness') {
          const limitInput = device.createTexture({ size: [W,H], format: 'rgba16float', usage });
          device.queue.writeTexture({texture:limitInput},new Float16Array(Array.from({length:W*H},(_,i)=>[65504,-65504,.5,i%2 ? .5 : 0]).flat()),{bytesPerRow:W*8},[W,H]);
          try { entry.hdr.rangeLimit=await render(limitInput,[instance(definition.id,definition.id === 'gpu-temperature' ? {temperature:1,tint:-1} : definition.id === 'gpu-exposure' ? {exposure:3,offset:.5,gamma:.2} : {amount:definition.id === 'gpu-vibrance' ? 1 : 3})]); }
          finally { limitInput.destroy(); }
        }
        try { entry.hdr.stack = { stacked, sequential: await render(intermediate, [chain[1]]) };
          if (definition.id !== 'gpu-brightness') entry.hdr.stack.reverse = await render(inputs.rgba16float, [...chain].reverse());
        }
        finally { intermediate.destroy(); pipeline.setWorkingRange('sdr'); }
      }

      // Invalid parameters (FL-99): each set draws exactly as its declared meaning, the
      // test's own restatement of the contract (not the engine's sanitiser): a finite
      // number outside [min, max] is clamped, a non-finite number, an unknown select
      // option and a non-boolean flag fall back to the default.
      const declared = getGpuEffectDefaultParams(definition.id);
      const invalidSets = {
        'non-finite-and-unknown': (key, param) => param.type === 'number' ? Number.NaN
          : param.type === 'select' ? 'not-an-option' : param.type === 'boolean' ? 'yes' : undefined,
        'below-range': (key, param) => param.type === 'number' && typeof param.min === 'number' ? param.min - 1000 : undefined,
        'above-range': (key, param) => param.type === 'number' && typeof param.max === 'number' ? param.max + 1000 : undefined,
        infinite: (key, param) => param.type === 'number' ? Number.POSITIVE_INFINITY : undefined,
      };
      entry.invalid = [];
      for (const [name, pick] of Object.entries(invalidSets)) {
        const given = { ...declared };
        const meant = { ...declared };
        let touched = 0;
        for (const [key, param] of Object.entries(definition.params)) {
          const value = pick(key, param);
          if (value === undefined) continue;
          touched++;
          given[key] = value;
          meant[key] = param.type === 'number' && Number.isFinite(value)
            ? Math.min(param.max ?? Infinity, Math.max(param.min ?? -Infinity, value)) : param.default;
        }
        if (touched === 0) continue;
        const got = await render(sdrFloatInput, [instance(definition.id, given)]);
        const want = await render(sdrFloatInput, [instance(definition.id, meant)]);
        entry.invalid.push({ name, touched, got, want });
        if (hdr) {
          pipeline.setWorkingRange('hdr');
          hdr.invalid.push({ name, amount: meant.amount, params: meant,
            got: await render(hdrInput, [instance(definition.id, given)]),
            want: await render(hdrInput, [instance(definition.id, meant)]),
            ...await probe([instance(definition.id, meant)]) });
          pipeline.setWorkingRange('sdr');
        }
      }
      if (entry.hdrAffine) {
        pipeline.setWorkingRange('hdr');
        const params=definition.id==='gpu-invert'?{}:{amount:.375};
        const effect=instance(definition.id,params,'affine');
        const next=definition.id==='gpu-grayscale'?instance('gpu-exposure',{exposure:1,offset:.125,gamma:2},'next'):
          definition.id==='gpu-sepia'?instance('gpu-temperature',{temperature:1,tint:-1},'next'):instance('gpu-brightness',{amount:.125},'next');
        entry.hdrAffine.stack={params,forward:await render(affineTexture,[effect,next]),reverse:await render(affineTexture,[next,effect])};
        entry.hdrAffine.disabled=await render(affineTexture,[{...effect,enabled:false}]);
        entry.hdrAffine.extra=[await render(affineTexture,[instance(definition.id,{})]),await render(affineTexture,[instance(definition.id,{amount:'invalid','not-a-param':NaN})])];
        pipeline.setWorkingRange('sdr');
      }
      if (entry.hdrGrade) {
        // Composed: the grade, then one stop of exposure, is twice the grade in linear light.
        pipeline.setWorkingRange('hdr');
        const grade = instance(definition.id, getGpuEffectDefaultParams(definition.id));
        const exposure = instance('gpu-exposure', { exposure: 1, offset: 0, gamma: 1 }, 'exposure');
        entry.hdrGrade.stack = { single: await render(gradeTexture, [grade]), chained: await render(gradeTexture, [grade, exposure]) };
        pipeline.setWorkingRange('sdr');
      }
      if (entry.hdrEncoded) {
        pipeline.setWorkingRange('hdr');
        const encoded = instance(definition.id, getGpuEffectDefaultParams(definition.id));
        const exposure = instance('gpu-exposure', { exposure: 1, offset: 0, gamma: 1 }, 'exposure');
        entry.hdrEncoded.stack = { single: await render(encodedTexture, [encoded]), chained: await render(encodedTexture, [encoded, exposure]) };
        // Light above reference white, negative components and partial coverage.
        entry.hdrEncoded.extended = await render(inputs.rgba16float, [encoded]);
        pipeline.setWorkingRange('sdr');
      }
      if (entry.hdrSpatial) {
        pipeline.setWorkingRange('hdr');
        const blur = instance(definition.id, getGpuEffectDefaultParams(definition.id));
        const exposure = instance('gpu-exposure', { exposure: 1, offset: 0, gamma: 1 }, 'exposure');
        entry.hdrSpatial.stack = await render(inputs.rgba16float, [blur, exposure]);
        pipeline.setWorkingRange('sdr');
      }
      // A parameter the effect does not declare is ignored.
      entry.invalid.push({ name: 'undeclared', touched: 1,
        got: await render(sdrFloatInput, [instance(definition.id, { ...declared, 'not-a-parameter': Number.NaN })]),
        want: await render(sdrFloatInput, [instance(definition.id, declared)]) });
      effects.push(entry);
    }
    // An unknown effect id is skipped: the input passes through unchanged.
    const unknownEffect = { ...(await render(sdrFloatInput, [instance('gpu-not-an-effect', {})])),
      input: Array.from(new Float16Array(sdrInput)) };
    // Additional independent numerical qualification; existing registry cases,
    // animation, SDR parity, stacks and invalid-parameter oracles stay intact.
    const numericalInput = device.createTexture({ size: [W, H], format: 'rgba16float', usage });
    device.queue.writeTexture({ texture: numericalInput }, new Float16Array(photometricInput),
      { bytesPerRow: W * 8 }, [W, H]);
    pipeline.setWorkingRange('sdr');
    const photometric = [];
    for (const entry of photometricCases) {
      if (!GPU_EFFECT_REGISTRY.has(entry.id)) throw new Error(`missing numerical node ${entry.id}`);
      photometric.push({ ...entry, ...await render(numericalInput, [instance(entry.id, entry.params)]) });
    }
    pipeline.setWorkingRange('hdr');
    const linearColor = [];
    for (const entry of linearColorCases)
      linearColor.push({ ...entry, ...await render(numericalInput, [instance(entry.id, entry.params)]) });
    numericalInput.destroy();
    // FL-1556: the verified file LUTs (execution-only, outside the registry) in linear HDR.
    const { materializeCubeFileLut } = await import('/src/infrastructure/gpu-effects/lut/file-lut.ts');
    const { describeCubeFile, materializeCubeFileLut1d } = await import('/src/infrastructure/gpu-effects/lut/cube-file.ts');
    pipeline.setWorkingRange('hdr');
    const fileLuts = [];
    for (const entry of fileLutCases) {
      const descriptor = describeCubeFile(entry.cube);
      const table = entry.id === 'gpu-file-lut-1d-v1'
        ? materializeCubeFileLut1d(entry.cube, descriptor) : materializeCubeFileLut(entry.cube, descriptor);
      fileLuts.push({ ...entry, ...await render(gradeTexture, [instance(entry.id, { ...table, intensity: entry.intensity })]) });
    }
    pipeline.setWorkingRange('sdr');
    pipeline.destroy();
    for (const texture of [...Object.values(inputs), sdrFloatInput, affineTexture, gradeTexture, gradeProbeTexture, encodedTexture, encodedProbeTexture]) texture.destroy();
    device.destroy();
    return { adapter: { vendor: adapter.vendor, architecture: adapter.architecture }, effects, unknownEffect, photometric, linearColor, fileLuts };
  }, { W, H, floatInput, sdrInput, photometricCases, photometricInput, linearColorCases, affineInput, HDR_BLURS, HDR_GEOMETRY, HDR_GRADES, ENCODED_HDR_EFFECTS, encodedInput, encodedProbeInput, gradeInput, gradeProbeInput, gradeLut: lutFixture(),
    fileLutCases: Object.keys(FILE_LUT_FIXTURES).flatMap((id) => [
      { id, domainMin: [0, 0, 0], domainMax: [1, 1, 1], intensity: 1 },
      { id, domainMin: [-0.5, 0, -0.25], domainMax: [1.5, 1, 2], intensity: 1 },
      { id, domainMin: [0, 0, 0], domainMax: [1, 1, 1], intensity: 0.4 },
    ].map((entry) => ({ ...entry, cube: fileLutCube(id, entry.domainMin, entry.domainMax) }))) }),
);
report.photometricSource = photometricSource;

if (process.env.EFFECTS_MATRIX_REPORT) {
  await writeFile(process.env.EFFECTS_MATRIX_REPORT, JSON.stringify(report));
}
if (process.env.EFFECTS_MATRIX_EXPLORE) return;

const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
const photometric = validatePhotometricResults(report.photometric, 'srgb-display-bt709');
const linearColor = validatePhotometricResults(report.linearColor, 'linear-display-bt709-v1');
const declared = new Map(Object.entries(semantics.effects));
const ids = report.effects.map((effect) => effect.id);
assert.deepEqual([...declared.keys()].sort(), [...ids].sort(),
  'effect-hdr-semantics.json must declare every registered GPU effect exactly once');
const pixelIndex = (x, y) => (y * W + x) * 4;
const rows = (pixels, wanted) => wanted.flatMap((y) => pixels.slice(pixelIndex(0, y), pixelIndex(0, y + 1)));
let caseCount = 0;
// FL-1556: verified file LUTs in HDR against the independent table reference, every domain and mix.
check(report.fileLuts.length === 6, 'every verified file LUT case requires HDR measurement');
for (const entry of report.fileLuts) {
  const want = fileLutReference(gradeInput16, entry.id, entry);
  const label = `HDR ${entry.id} domain ${entry.domainMin}..${entry.domainMax} intensity ${entry.intensity}`;
  check(!entry.error && !entry.errorType && entry.pixels?.length === want.length, `${label}: linear render failed ${entry.error ?? entry.message ?? ''}`);
  if (entry.pixels) want.forEach((v, i) => check(Number.isFinite(entry.pixels[i]) && Math.abs(entry.pixels[i] - v) <= Math.max(.004, Math.abs(v) * .003), `${label}: channel ${i} ${entry.pixels[i]} != ${v}`));
}
for (const effect of report.effects) {
  const rule = declared.get(effect.id);
  if (effect.hdrAffine) {
    check(rule.hdr === 'linear-display-bt709-v1', `${effect.id}: affine linear domain required`);
    const quantize = values => Array.from(new Float16Array(values));
    const input = quantize(affineInput);
    const halfUlp = v => Math.max(2**-24,2**(Math.floor(Math.log2(Math.max(Math.abs(v),2**-14)))-10));
    const limit = v => Math.max(-65504,Math.min(65504,v));
    const matrix = amount => {
      const base = effect.id==='gpu-grayscale' ? Array.from({length:3},()=>[.299,.587,.114]) :
        effect.id==='gpu-sepia' ? [[.393,.769,.189],[.349,.686,.168],[.272,.534,.131]] : [[-1,0,0],[0,-1,0],[0,0,-1]];
      return base.map((row,c)=>row.map((v,k)=>effect.id==='gpu-invert'?v:(1-amount)*(c===k?1:0)+amount*v));
    };
    const expected = (values,amount,clamp=limit) => {
      const m=matrix(amount);
      return values.map((v,i)=>i%4===3?v:clamp(m[i%4].reduce((sum,w,c)=>sum+w*values[i-i%4+c],effect.id==='gpu-invert'?1:0)));
    };
    const arithmetic = (values,amount,i) => i%4===3?0:2**-20*(
      Math.abs(effect.id==='gpu-invert'?1:0)+matrix(amount)[i%4].reduce((sum,w,c)=>sum+Math.abs(w*values[i-i%4+c]),0));
    const verify = (result,want,label,values=input,amount=1,propagated=[],byte=false) => {
      check(!result.error && !result.errorType && result.pixels?.length===want.length,`${label}: affine render required`);
      if(result.pixels)want.forEach((v,i)=>check(Number.isFinite(result.pixels[i]) &&
        Math.abs(result.pixels[i]-v)<=(i%4===3?(byte?1/255:0):(byte?1/255:halfUlp(v))+arithmetic(values,amount,i)+(propagated[i]??0)),`${label}: independent channel ${i}`));
    };
    const hdr=effect.hdrAffine;
    check(hdr.cases.length===(effect.id==='gpu-invert'?1:3),`${effect.id}: complete affine cases`);
    for(const entry of hdr.cases) verify(entry,expected(input,entry.params.amount),`HDR ${effect.id} ${entry.name}`,input,entry.params.amount);
    if(effect.id==='gpu-invert') {
      check(hdr.uniformSize===0 && hdr.packedDefault===null && !hdr.animation && !effect.animation,'invert has no uniforms, strength or animation');
    } else {
      check(hdr.uniformSize===16 && hdr.packedDefault[0]===1,`${effect.id}: full-strength default retained`);
      check(JSON.stringify(hdr.cases.map(e=>e.params.amount))==='[1,0,0.375]',`${effect.id}: exact default/min/interior`);
      for(const frame of [0,5,10]) {
        const entry=hdr.animation.frames[frame];check(entry.value===frame/10,`${effect.id}: actual animation resolver`);
        verify(entry,expected(input,entry.value),`HDR ${effect.id} frame ${frame}`,input,entry.value);
      }
    }
    check(hdr.invalid.length===(effect.id==='gpu-invert'?0:4),`${effect.id}: declared invalid scope`);
    for(const entry of hdr.invalid)for(const route of ['got','want'])verify(entry[route],expected(input,entry.params.amount),`HDR ${effect.id} ${entry.name}/${route}`,input,entry.params.amount);
    for(const entry of hdr.extra)verify(entry,expected(input,1),`HDR ${effect.id} missing/non-number/unknown parameters`);
    verify(hdr.disabled,input,`HDR ${effect.id} disabled`,input,0);
    const amount=hdr.stack.params.amount;
    const first=quantize(expected(input,amount));
    const next = values => values.map((v,i)=>i%4===3?v:limit(effect.id==='gpu-grayscale'?
      Math.sign(v*2+.125)*Math.abs(v*2+.125)**.5:effect.id==='gpu-sepia'?v+[.05,.1,-.15][i%4]:v+.125));
    const forward=next(first);
    const firstError=first.map((v,i)=>i%4===3?0:halfUlp(v)+arithmetic(input,amount,i));
    const low=next(first.map((v,i)=>v-firstError[i])),high=next(first.map((v,i)=>v+firstError[i]));
    verify(hdr.stack.forward,forward,`HDR ${effect.id} forward order`,first,amount,
      forward.map((v,i)=>Math.max(Math.abs(low[i]-v),Math.abs(high[i]-v))));
    const second=quantize(next(input)),reverse=expected(second,amount);
    const reverseError=second.map((v,i)=>i%4===3?0:matrix(amount)[i%4].reduce((sum,w,c)=>{
      const at=i-i%4+c;return sum+Math.abs(w)*(halfUlp(second[at])+2**-20*Math.max(1,Math.abs(second[at])));
    },0));
    verify(hdr.stack.reverse,reverse,`HDR ${effect.id} reverse order`,second,amount,reverseError);
    check(forward.some((v,i)=>i%4!==3&&Math.abs(v-reverse[i])>.01),`${effect.id}: chosen orders must differ`);
    for(const entry of effect.cases) {
      const clamp=effect.id==='gpu-sepia'?v=>Math.max(0,Math.min(1,v)):v=>v;
      for(const [route,values] of [['floatSdr',quantize(floatInput)],['sdrFloat',quantize(sdrInput)]])
        verify(entry[route],expected(values,entry.params.amount,clamp),`SDR ${effect.id} ${entry.name}/${route}`,values,entry.params.amount);
      verify(entry.sdr,expected(sdrInput,entry.params.amount,v=>Math.max(0,Math.min(1,v))),`SDR ${effect.id} ${entry.name}/rgba8`,sdrInput,entry.params.amount,[],true);
    }
  } else if (['gpu-brightness','gpu-contrast','gpu-exposure','gpu-saturation','gpu-temperature','gpu-vibrance'].includes(effect.id)) {
    check(rule.hdr === 'linear-display-bt709-v1', `${effect.id} must declare the measured linear domain`);
    const input = Array.from(new Float16Array(floatInput));
    const transform = (v, p, i, values) => {
      if (effect.id === 'gpu-temperature') return v + [.1*p.temperature+.05*p.tint,-.1*p.tint,-.1*p.temperature+.05*p.tint][i%4];
      if (effect.id === 'gpu-vibrance') {const at=i-i%4,rgb=values.slice(at,at+3),scale=Math.max(...rgb.map(Math.abs),1e-6),weight=1-Math.min(1,Math.max(0,(Math.max(...rgb)-Math.min(...rgb))/scale)),gray=.299*rgb[0]+.587*rgb[1]+.114*rgb[2];return gray+(v-gray)*(1+p.amount*weight);}
      if (effect.id === 'gpu-saturation') {const at=i-i%4;const gray=.299*values[at]+.587*values[at+1]+.114*values[at+2];return gray+(v-gray)*p.amount;}
      if (effect.id === 'gpu-exposure') {const x=v*2**p.exposure+p.offset;return Math.sign(x)*Math.abs(x)**(1/p.gamma);}
      return effect.id === 'gpu-contrast' ? (v-.5)*p.amount+.5 : v+p.amount;
    };
    const expected = (params,values=input) => values.map((v, i) => i % 4 === 3 ? v : Math.max(-65504, Math.min(65504, transform(v,params,i,values))));
    const halfUlp = (v) => Math.max(2**-24,2**(Math.floor(Math.log2(Math.max(Math.abs(v),2**-14)))-10));
    const pixels = (result, want, label, propagated = []) => {
      check(!result.error && !result.errorType && result.pixels?.length === want.length, `${label}: linear render failed`);
      if (result.pixels) want.forEach((v,i) => check(Number.isFinite(result.pixels[i]) && Math.abs(result.pixels[i]-v) <= (effect.id === 'gpu-temperature' ? (i%4 === 3 ? 0 : halfUlp(v) + Math.max(1,Math.abs(v))*2**-22 + (propagated[i] ?? 0)) : photometricTolerance(v,i)), `${label}: independent channel ${i}`));
    };
    check(effect.hdr.cases.length === (effect.id === 'gpu-temperature' ? 10 : effect.id === 'gpu-exposure' ? 7 : 3), `${effect.id} requires default/min/max HDR cases`);
    if (effect.id === 'gpu-exposure') assert.deepEqual(effect.hdr.cases.map(e=>e.params), [
      {exposure:0,offset:0,gamma:1},{exposure:-3,offset:0,gamma:1},{exposure:3,offset:0,gamma:1},
      {exposure:0,offset:-.5,gamma:1},{exposure:0,offset:.5,gamma:1},{exposure:0,offset:0,gamma:.2},{exposure:0,offset:0,gamma:3},
    ],'HDR exposure must retain declared EV/offset/gamma defaults and limits');
    for (const entry of effect.hdr.cases) pixels(entry, expected(entry.params), `HDR ${effect.id} ${entry.name}`);
    for (const frame of [0,5,10]) {
      const entry = effect.hdr.animation.frames[frame];
      check(entry.value === (effect.id === 'gpu-temperature' ? [-1,0,1] : effect.id === 'gpu-exposure' ? [-3,0,3] : effect.id === 'gpu-vibrance' ? [-1,0,1] : effect.id !== 'gpu-brightness' ? [0,1.5,3] : [-1,0,1])[frame/5], `HDR ${effect.id} animation ${frame}: resolver`);
      pixels(entry, expected(effect.id === 'gpu-temperature' ? {temperature:entry.value,tint:0} : effect.id === 'gpu-exposure' ? {exposure:entry.value,offset:0,gamma:1} : {amount:entry.value}), `HDR ${effect.id} animation ${frame}`);
    }
    const firstParams=effect.id === 'gpu-temperature' ? {temperature:1,tint:-.5} : effect.id === 'gpu-exposure' ? {exposure:1,offset:.125,gamma:2} : {amount:effect.id === 'gpu-vibrance' ? 1 : effect.id !== 'gpu-brightness' ? 1.5 : .125};
    const first = Array.from(new Float16Array(expected(firstParams)));
    const stackWant = first.map((v,i) => i % 4 === 3 ? v : ['gpu-saturation','gpu-temperature','gpu-vibrance'].includes(effect.id) ? Math.sign(v*2+.125)*Math.abs(v*2+.125)**.5 : v+(effect.id === 'gpu-brightness' ? -.25 : .125));
    // Each GPU pass stores binary16; propagate its ULP through the next independent equation.
    const expose = v => Math.sign(v*2+.125)*Math.abs(v*2+.125)**.5;
    const stackError = effect.id === 'gpu-temperature' ? first.map((v,i) => i%4 === 3 ? 0 :
      Math.max(Math.abs(expose(v-halfUlp(v))-expose(v)),Math.abs(expose(v+halfUlp(v))-expose(v)))) : [];
    for (const route of ['stacked','sequential']) pixels(effect.hdr.stack[route],stackWant,`HDR ${effect.id} ${route}`,stackError);
    if (effect.id !== 'gpu-brightness') {
      const lifted = Array.from(new Float16Array(input.map((v,i) => i%4 === 3 ? v : ['gpu-saturation','gpu-temperature','gpu-vibrance'].includes(effect.id) ? Math.sign(v*2+.125)*Math.abs(v*2+.125)**.5 : v+.125)));
      const reverseWant = expected(firstParams,lifted);
      pixels(effect.hdr.stack.reverse,reverseWant,`HDR ${effect.id} reverse mixed stack`,effect.id === 'gpu-temperature' ? lifted.map((v,i) => i%4 === 3 ? 0 : halfUlp(v)) : []);
      const limits=Array.from({length:W*H},(_,i)=>[65504,-65504,.5,i%2 ? .5 : 0]).flat();
      pixels(effect.hdr.rangeLimit,expected(effect.id === 'gpu-temperature' ? {temperature:1,tint:-1} : effect.id === 'gpu-exposure' ? {exposure:3,offset:.5,gamma:.2} : {amount:effect.id === 'gpu-vibrance' ? 1 : 3},limits),`HDR ${effect.id} binary16 signed limit and hidden RGB`);
      check(stackWant.some((v,i) => i%4 !== 3 && Math.abs(v-reverseWant[i])>.05),'mixed HDR stack must discriminate order');
    }
    check(effect.hdr.invalid.length === 4, `${effect.id} requires all HDR invalid-number contracts`);
    for (const entry of effect.hdr.invalid) {
      pixels(entry.got,expected(entry.params),`HDR ${effect.id} invalid ${entry.name}`);
      pixels(entry.want,expected(entry.params),`HDR ${effect.id} invalid meaning ${entry.name}`);
    }
  } else if (HDR_BLURS.includes(effect.id) || effect.id === 'gpu-pixelate' || HDR_GEOMETRY.includes(effect.id)) {
    check(rule.hdr === 'linear-display-bt709-v1', `${effect.id}: linear domain required`);
    const input = Array.from(new Float16Array(floatInput));
    const expected = params => effect.id === 'gpu-pixelate' ? pixelateReference(input,W,H,params) : HDR_GEOMETRY.includes(effect.id) ? geometryReference(input,W,H,effect.id,params) : blurReference(input,W,H,effect.id,params);
    // The distance of a polar remap from its reference, less what the platform's permitted atan2 error explains.
    const excess = (got, v, i, params, gain) => {
      const spread = polarNudges(effect.id);
      if (spread.length === 1) return Math.abs(got-v);
      const at = spread.map((nudge) => geometryReference(input,W,H,effect.id,params,undefined,nudge)[i]*(i%4===3?1:gain));
      return Math.max(Math.min(...at)-got,got-Math.max(...at),0);
    };
    const pixels = (result, want, label, params, gain = 1) => {
      check(!result.error && !result.errorType && result.pixels?.length === want.length, `${label}: linear render failed`);
      if (result.pixels) want.forEach((v,i) => check(Number.isFinite(result.pixels[i]) && excess(result.pixels[i],v,i,params,gain) <= Math.max(.004,Math.abs(v)*.003), `${label}: independent channel ${i} ${result.pixels[i]} != ${v}`));
    };
    check(effect.hdrSpatial.cases.length === effect.cases.length, `${effect.id}: every parameter bound requires HDR measurement`);
    for (const entry of effect.hdrSpatial.cases) pixels(entry, expected(entry.params), `HDR ${effect.id} ${entry.name}`, entry.params);
    // Mirror has only switches, so nothing to keyframe.
    check(Boolean(effect.hdrSpatial.animation) === (effect.id !== 'gpu-mirror'), `${effect.id}: HDR animation measured`);
    const { key, min, max, frames } = effect.hdrSpatial.animation ?? {};
    for (const frame of frames ? [0,5,10] : []) {
      check(frames[frame].value === min+(max-min)*frame/10, `${effect.id}: HDR animation resolver`);
      pixels(frames[frame],expected({...effect.hdrSpatial.defaults,[key]:frames[frame].value}), `HDR ${effect.id} animation ${frame}`, {...effect.hdrSpatial.defaults,[key]:frames[frame].value});
    }
    for (const entry of effect.hdrSpatial.invalid) {
      const want = expected(entry.params);
      pixels(entry.got,want,`HDR ${effect.id} invalid ${entry.name}`,entry.params);
      pixels(entry.want,want,`HDR ${effect.id} invalid meaning ${entry.name}`,entry.params);
    }
    const filtered = Array.from(new Float16Array(expected(effect.hdrSpatial.defaults)));
    pixels(effect.hdrSpatial.stack,filtered.map((v,i)=>i%4===3?v:v*2),`HDR ${effect.id} exposure stack`,effect.hdrSpatial.defaults,2);
  } else if (effect.hdrGrade) {
    // FL-1556 grades: tables, wheels and key on the extended sRGB encoding; sharpen on premultiplied light.
    check(rule.hdr === 'linear-display-bt709-v1', `${effect.id}: linear domain required`);
    const halfRound = (v) => new Float16Array([v])[0];
    const oracle = (params, probePixels) => {
      if (effect.id === 'gpu-curves' || effect.id === 'gpu-lut' || effect.id === 'gpu-hue-curves') return probePixels ? tableReference(gradeInput16, probePixels) : null;
      if (effect.id === 'gpu-cdl') return cdlReference(gradeInput16, params);
      if (effect.id === 'gpu-lift-gamma-gain') return liftGammaGainReference(gradeInput16, params);
      if (effect.id === 'gpu-chroma-key') return chromaKeyReference(gradeInput16, params);
      if (effect.id === 'gpu-color-wheels') return colorWheelsReference(gradeInput16, params);
      return sharpenReference(gradeInput16, W, H, params, halfRound);
    };
    // A 3D table's trilinear weights are quantised by the texture unit (C2, commonly to 1/256): one step of
    // the table's range on the encoding, decoded. The probe's coordinate is the stored binary16 encoding.
    const step = (v) => effect.id === 'gpu-lut' ? Math.abs(srgbDecode(srgbEncode(v) + Math.sign(v || 1) / 256) - v) : 0;
    // The wheels' signed power 1/gamma (to 20 at the gamma floor) multiplies the backend's power error.
    // CDL's power and lift/gamma/gain's 1/gamma do the same, then the decode raises them to 2.4.
    const gain = (params) => effect.id === 'gpu-color-wheels' ? Math.max(1, 1 / (4 * Math.max(params?.gamma ?? 1, .05)))
      : effect.id === 'gpu-cdl' ? Math.max(1, 2.4 * Math.max(...['R', 'G', 'B'].map((c) => params?.[`power${c}`] ?? 1)))
      : effect.id === 'gpu-lift-gamma-gain' ? Math.max(1, 2.4 / Math.min(...['R', 'G', 'B'].map((c) => Math.max(params?.[`gamma${c}`] ?? 1, .1))))
      : 1;
    const pixels = (result, want, label, params) => {
      check(!result.error && !result.errorType && result.pixels?.length === want?.length, `${label}: linear grade render failed`);
      if (result.pixels && want) want.forEach((v, i) => check(Number.isFinite(result.pixels[i]) && Math.abs(result.pixels[i] - v) <= Math.max(.004, Math.abs(v) * .003 * gain(params)) + (i % 4 === 3 ? 0 : step(v)), `${label}: independent channel ${i} ${result.pixels[i]} != ${v}`));
    };
    const grade = effect.hdrGrade;
    check(grade.cases.length === effect.cases.length + (effect.id === 'gpu-lut' ? 1 : 0), `${effect.id}: every parameter bound requires HDR measurement`);
    for (const entry of grade.cases) pixels(entry, oracle(entry.params, entry.probe?.pixels), `HDR ${effect.id} ${entry.name}`, entry.params);
    // Some measured case changes the picture.
    check(grade.cases.some((entry) => entry.pixels?.some((v, i) => i % 4 !== 3 && Math.abs(v - gradeInput16[i]) > .01)), `${effect.id}: grade did not reach the picture`);
    const { key, min, max, frames } = grade.animation;
    for (const frame of [0, 5, 10]) {
      check(frames[frame].value === min + (max - min) * frame / 10, `${effect.id}: HDR animation resolver`);
      const defaults = grade.cases[0].params;
      pixels(frames[frame], oracle({ ...defaults, [key]: frames[frame].value }, frames[frame].probe?.pixels), `HDR ${effect.id} animation ${frame}`, { ...defaults, [key]: frames[frame].value });
    }
    for (const entry of grade.invalid) {
      check(entry.got.pixels?.every((v, i) => Object.is(v, entry.want.pixels?.[i])), `HDR ${effect.id} invalid ${entry.name}: not its declared meaning`);
      pixels(entry.want, oracle(entry.params, entry.probe?.pixels), `HDR ${effect.id} invalid meaning ${entry.name}`, entry.params);
    }
    const { single, chained } = grade.stack;
    check(single.pixels && chained.pixels && single.pixels.every((v, i) => i % 4 === 3 ? Object.is(chained.pixels[i], v)
      : Math.abs(chained.pixels[i] - 2 * v) <= Math.max(2 ** -23, Math.abs(v) * 2 ** -9)), `HDR ${effect.id} then exposure +1 is not twice the grade`);
  } else if (effect.hdrEncoded) {
    // FL-1648: the page runs on the extended sRGB encoding, so an SDR picture in an HDR project draws as its SDR
    // render, decoded (README C4). Where the SDR page clamps, the HDR result may go past the clamp.
    check(rule.hdr === 'encoded-srgb-on-linear-bt709-v1', `${effect.id}: encoded domain required`);
    const clamp = (v) => Math.min(1, Math.max(0, v));
    const pixels = (result, label) => {
      const want = result.probe?.pixels;
      check(!result.error && !result.errorType && want && result.pixels?.length === want.length, `${label}: encoded render failed ${result.error ?? result.message ?? ''}`);
      if (!result.pixels || !want) return;
      const missed = [];
      want.forEach((v, i) => {
        if (i % 4 !== 3 && !(want[i - i % 4 + 3] > 0)) { if (result.pixels[i] !== 0) missed.push(i); return; }
        const got = i % 4 === 3 ? result.pixels[i] : srgbEncode(result.pixels[i]);
        if (!(Math.abs((rule.sdrClamped ? clamp(got) : got) - (rule.sdrClamped ? clamp(v) : v)) <= .004)) missed.push(i);
      });
      check(missed.length === 0, `${label}: ${missed.length} channels differ from the decoded SDR render, first ${missed[0]}: ${result.pixels[missed[0]]} for encoded ${want[missed[0]]}`);
    };
    const encoded = effect.hdrEncoded;
    check(encoded.cases.length === effect.cases.length, `${effect.id}: every parameter bound requires HDR measurement`);
    for (const entry of encoded.cases) pixels(entry, `HDR ${effect.id} ${entry.name}`);
    check(encoded.cases.some((entry) => entry.pixels?.some((v, i) => Math.abs(v - encodedInput[i]) > .01)), `${effect.id}: the effect did not reach the picture`);
    check(Boolean(encoded.animation), `${effect.id}: HDR animation measured`);
    for (const frame of encoded.animation ? [0, 5, 10] : []) {
      const { min, max, frames } = encoded.animation;
      check(Math.abs(frames[frame].value - (min + (max - min) * frame / 10)) < 1e-9, `${effect.id}: HDR animation resolver`);
      pixels(frames[frame], `HDR ${effect.id} animation ${frame}`);
    }
    for (const entry of encoded.invalid) {
      check(entry.got.pixels?.every((v, i) => Object.is(v, entry.want.pixels?.[i])), `HDR ${effect.id} invalid ${entry.name}: not its declared meaning`);
      pixels({ ...entry.want, probe: entry.probe }, `HDR ${effect.id} invalid meaning ${entry.name}`);
    }
    const { single, chained } = encoded.stack;
    check(single.pixels && chained.pixels && single.pixels.every((v, i) => i % 4 === 3 ? Object.is(chained.pixels[i], v)
      : Math.abs(chained.pixels[i] - 2 * v) <= Math.max(2 ** -23, Math.abs(v) * 2 ** -9)), `HDR ${effect.id} then exposure +1 is not twice the effect`);
    check(encoded.extended.pixels?.every((v, i) => Number.isFinite(v) && (i % 4 !== 3 || (v >= 0 && v <= 1))), `HDR ${effect.id}: extended input must stay finite with coverage in [0, 1]`);
  } else {
    check(rule.hdr === 'refused', `${effect.id}: undeclared HDR admission`);
    check(effect.hdrRefusal.errorType === 'HdrRenderUnavailableError', `${effect.id}: missing typed HDR refusal`);
  }
  for (const entry of effect.cases) {
    caseCount++;
    const label = `${effect.id} [${entry.name}]`;
    if(effect.id==='gpu-saturation') {
      const amount=entry.name==='default'?1:entry.name==='amount=min'?0:3;
      const encoded=Array.from(new Float16Array(sdrInput));
      encoded.forEach((v,i)=>{const at=i-i%4,gray=.299*encoded[at]+.587*encoded[at+1]+.114*encoded[at+2];const want=i%4===3?v:Math.max(0,Math.min(1,gray+(v-gray)*amount));check(Math.abs(entry.sdrFloat.pixels[i]-want)<=photometricTolerance(want,i),`${label}: pinned encoded SDR saturation ${i}`);});
    }
    const routes = ['again', 'floatSdr', 'sdrFloat', 'sdr'];
    for (const route of routes) check(!entry[route].error, `${label} ${route}: ${entry[route].error}`);
    if (routes.some((route) => entry[route].error)) continue;
    // SDR projects keep upstream clamps for the effects declared so.
    // At strength 0 noise reduction is an exact passthrough, so it does not clamp either (gpu-denoise, Notes).
    const passthrough = effect.id === 'gpu-denoise' && entry.params.strength === 0;
    if (passthrough) check(entry.floatSdr.pixels.every((v, i) => Object.is(v, floatInput16[i])), `${label}: not a passthrough`);
    if (rule.sdrClamped && !passthrough) {
      const sdrHdrRow = rows(entry.floatSdr.pixels, [2]).filter((_, i) => i % 4 !== 3);
      check(sdrHdrRow.every((v) => v >= -1e-3 && v <= 1 + 1e-3), `${label}: SDR project left [0, 1]`);
    }
    check(entry.sdrFloat.pixels.every(Number.isFinite), `${label}: non-finite float output`);
    check(entry.sdrFloat.pixels.every((v, i) => Object.is(v, entry.again.pixels[i])),
      `${label}: two renders of the same frame differ`);
    // SDR reference behaviour: in-range float result equals the 8-bit route.
    if (rule.sdrParity) {
      const tolerance = rule.sdrTolerance ?? 2 / 255;
      const budget = rule.sdrMismatchBudget ?? 0;
      let mismatches = 0;
      entry.sdrFloat.pixels.forEach((v, i) => {
        const expected = Math.min(1, Math.max(0, v));
        if (Math.abs(expected - entry.sdr.pixels[i]) > tolerance) mismatches++;
      });
      check(mismatches <= budget, `${label}: ${mismatches} channels differ from the rgba8 SDR route`);
    }
  }
  if (effect.animation) {
    const { frames, statics, key } = effect.animation;
    const label = `${effect.id} animated ${key}`;
    check(frames[0].value === effect.animation.min && frames[10].value === effect.animation.max,
      `${label}: keyframes did not resolve to the extremes`);
    if (!frames[0].error && !statics.min.error) {
      check(frames[0].pixels.every((v, i) => Object.is(v, statics.min.pixels[i])), `${label}: frame 0 != static min`);
      check(frames[10].pixels.every((v, i) => Object.is(v, statics.max.pixels[i])), `${label}: frame 10 != static max`);
    }
    check(Math.abs(frames[5].value - (effect.animation.min + effect.animation.max) / 2) < 1e-9,
      `${label}: midpoint keyframe value`);
  }
  const { stacked, sequential } = effect.stack;
  if (!stacked.error && !sequential.error) {
    const worst = Math.max(...stacked.pixels.map((v, i) => Math.abs(v - sequential.pixels[i])));
    check(worst <= 2e-3, `${effect.id}: stacked chain differs from sequential application by ${worst}`);
  } else {
    check(false, `${effect.id}: stack render failed (${stacked.error ?? sequential.error})`);
  }
}
// Invalid parameters and an unknown effect id (FL-99).
for (const effect of report.effects) {
  check(effect.invalid.length > 0, `${effect.id}: no invalid-parameter case measured`);
  for (const { name, got, want } of effect.invalid) {
    if (got.error || want.error) {
      check(false, `${effect.id} invalid ${name}: ${got.error ?? want.error}`);
      continue;
    }
    check(got.pixels.every(Number.isFinite), `${effect.id} invalid ${name}: non-finite output`);
    check(got.pixels.every((v, i) => Object.is(v, want.pixels[i])),
      `${effect.id} invalid ${name}: does not draw as the declared meaning`);
  }
}
check(!report.unknownEffect.error && report.unknownEffect.pixels.every((v, i) => Object.is(v, report.unknownEffect.input[i])),
  `unknown effect id did not pass the input through: ${report.unknownEffect.error ?? ''}`);
if (failures.length) {
  console.error(failures.join('\n'));
  assert.fail(`${failures.length} effects-matrix failures on ${report.adapter.vendor}/${report.adapter.architecture}`);
}
assert.deepEqual(await testedSource(new URL(import.meta.url)), source, 'tested inputs changed during measurement');
Object.assign(report, { schemaVersion: 1, kind: 'studio-domain-regression', result: 'passed', source });
report.observations = domainObservations(report);
if (process.env.EFFECTS_MATRIX_REPORT) await writeFile(process.env.EFFECTS_MATRIX_REPORT, JSON.stringify(report));
console.log(JSON.stringify({ check: 'every GPU effect: SDR parameter extremes, independent math, determinism, parity, animation, stack order, invalid parameters; linear HDR tone, alpha-aware spatial blur, extended-sRGB grades, encoded stylised effects and remaining typed refusals',
  browser: report.browser, adapter: report.adapter, effects: report.effects.length, cases: caseCount,
  photometric, linearColor, photometricSource,
  invalid: report.effects.reduce((sum, effect) => sum + effect.invalid.length, 0) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runEffectsMatrix();
