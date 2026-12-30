// FL-408: the bundled Studio worker's renderer: the prepared Studio engine's own headless render
// core in a private Chromium. Each render gets a fresh browser and a loopback harness that serves
// only that claim's verified files; the page may reach nothing but that harness.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  execFileClosed as execFileAsync,
  listedNames,
  probeExportMatrix,
  probeMedia,
} from './bundled-worker-formats.mjs';
import { STALL_MS } from './bundled-worker-hdr.mjs';
import { loadAdmissionFonts, registerClaimFonts, requireGraphFonts } from './bundled-worker-fonts.mjs';
import { BundledRefusal, EFFECTS_NEED_GPU, UNREADABLE_VIDEO, avDrift } from './bundled-worker-recipe.mjs';

const defaultEngine = fileURLToPath(new URL('../engine/', import.meta.url));

/** ffprobe's stream list for a file. */
export async function probeStreams(file, ffprobe = 'ffprobe', signal) {
  return (await probeMedia(file, ffprobe, { signal })).streams;
}

/**
 * The engine copies an untouched source's audio packets whole, so a source whose audio runs past
 * its last video frame (AAC priming and padding, common in camera files) yields an export whose
 * audio is longer than its picture. Cut the audio at the video's end, copying both streams, so the
 * server's alignment check (one audio plus one video frame) holds. Nothing is re-encoded.
 */
export async function alignAudioToVideo(file, fps, { ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', signal } = {}) {
  const drift = avDrift(await probeStreams(file, ffprobe, signal), fps);
  if (!drift || drift.excess <= 0 || drift.audioSeconds <= drift.videoSeconds) return false;
  const trimmed = `${file}.aligned.mp4`;
  await execFileAsync(
    ffmpeg,
    [
      '-v',
      'error',
      '-i',
      file,
      '-map',
      '0',
      '-c',
      'copy',
      '-t',
      drift.videoSeconds.toFixed(6),
      '-movflags',
      '+faststart',
      '-y',
      trimmed,
    ],
    { signal, timeout: 10 * 60_000 },
  );
  await rename(trimmed, file);
  return true;
}

/** A short 16-bit PCM tone, so the conformance render has an audible source. */
export function toneWav({ sampleRate = 48_000, seconds = 1, frequency = 440 } = {}) {
  const samples = Math.round(sampleRate * seconds);
  const wav = Buffer.alloc(44 + samples * 4);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 4, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 4, 40);
  for (let index = 0; index < samples; index++) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * index) / sampleRate) * 8000);
    wav.writeInt16LE(value, 44 + index * 4);
    wav.writeInt16LE(value, 46 + index * 4);
  }
  return wav;
}

/** Is this WebGPU adapter a software or fallback device? No adapter counts as software. */
export const isSoftwareAdapter = (adapter) =>
  !adapter ||
  adapter.isFallbackAdapter !== false ||
  /swiftshader|llvmpipe|lavapipe|software|microsoft basic/i.test(
    `${adapter.vendor ?? ''} ${adapter.architecture ?? ''} ${adapter.device ?? ''} ${adapter.description ?? ''}`,
  );

/**
 * FL-2511: Chromium's flags for a machine without a graphics card. Under the engine's own flags
 * (`--use-angle=vulkan`) SwiftShader draws, but a WebGPU canvas read back into a 2D canvas comes back
 * empty, so a transition exported as black. These are the flags the render spec's goldens are drawn
 * with (studio/spec/README.md), where every effect and transition matches a graphics card.
 */
export const softwareLaunchArgs = (args) => [
  ...args.filter((arg) => !/^--(?:use-angle|use-vulkan)=|^--ignore-gpu-blocklist$/.test(arg)),
  '--use-angle=swiftshader',
  '--use-vulkan=swiftshader',
  '--disable-accelerated-2d-canvas',
];

/** 8-bit and 10-bit HEVC, as phones record it. Runs in the page. */
const decodesHevcHere = async () => {
  try {
    const found = await Promise.all(
      ['hvc1.1.6.L150.B0', 'hvc1.2.4.L150.B0'].map((codec) => VideoDecoder.isConfigSupported({ codec })),
    );
    return found.every((answer) => answer.supported);
  } catch {
    return false;
  }
};

/** Runs in the page: does a picture drawn by WebGPU arrive in a 2D canvas, as the engine needs? */
export const probeGpuPicture = async () => {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    const device = await adapter?.requestDevice();
    if (!device) return false;
    const drawn = new OffscreenCanvas(16, 16);
    const context = drawn.getContext('webgpu');
    context.configure({ device, format: 'rgba8unorm', alphaMode: 'premultiplied' });
    const encoder = device.createCommandEncoder();
    const view = context.getCurrentTexture().createView();
    const clearValue = { r: 0, g: 1, b: 0, a: 1 };
    encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue }] }).end();
    device.queue.submit([encoder.finish()]);
    const read = new OffscreenCanvas(16, 16).getContext('2d');
    read.drawImage(drawn, 0, 0);
    const [red, green, , alpha] = read.getImageData(8, 8, 1, 1).data;
    device.destroy();
    return red < 8 && green > 247 && alpha > 247;
  } catch {
    return false;
  }
};

export async function createEngineRenderer({
  engineDir = defaultEngine,
  chromiumPath = process.env.FRAMELEAF_STUDIO_CHROMIUM,
  browserGuard = process.env.FRAMELEAF_STUDIO_BROWSER_GUARD,
  admissionFontDir = path.resolve(engineDir, '../runtime'),
  ffprobe = 'ffprobe',
  ffmpeg = 'ffmpeg',
  log = () => {},
  // The engine reports each picture; an hour without one ends the export.
  stallMs = STALL_MS,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const native = Boolean(process.env.FRAMELEAF_STUDIO_NODE || browserGuard);
  if (
    native &&
    (!path.isAbsolute(chromiumPath ?? '') || (process.platform !== 'win32' && !path.isAbsolute(browserGuard ?? '')))
  ) {
    throw new Error('Native Studio requires its private browser and process guardian');
  }
  const require = createRequire(path.join(engineDir, 'package.json'));
  const { chromium } = require('playwright');
  const { createHarnessServer } = await import(pathToFileURL(path.join(engineDir, 'headless/server.mjs')).href);
  const { chromeLaunchArgs } = await import(pathToFileURL(path.join(engineDir, 'headless/lib/cli.mjs')).href);
  const { renderJob } = await import(pathToFileURL(path.join(engineDir, 'headless/lib/render-core.mjs')).href);
  const hardwareArgs = chromeLaunchArgs();
  let launchArgs = hardwareArgs;
  if (native && launchArgs.some((arg) => /^--(?:no-sandbox|disable-[^=]*sandbox)(?:=|$)/.test(arg))) {
    throw new Error('Native Studio requires Chromium sandboxing');
  }
  const distDir = path.join(engineDir, 'dist');
  if (!existsSync(path.join(distDir, 'headless.html'))) throw new Error('The Studio engine harness is not built');
  const executablePath =
    browserGuard || chromiumPath || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);

  /** Open a browser on a harness that serves exactly `files` (media id -> path). */
  const open = async (files, signal, args = launchArgs) => {
    signal?.throwIfAborted();
    // The harness has no credentials of its own and anything on this loopback can reach it, so a
    // file is served only under a random name that exists for this session, never its asset id.
    const names = new Map([...files.keys()].map((id) => [id, randomBytes(24).toString('hex')]));
    const named = new Map([...names].map(([id, name]) => [name, files.get(id)]));
    const server = await createHarnessServer({
      distDir,
      resolveMedia: (name) => named.get(name) ?? null,
    });
    const mediaUrl = (id) => server.mediaUrl(names.get(id));
    let browser, closing;
    const closeBrowser = () => (browser ? (closing ??= browser.close().catch(() => {})) : Promise.resolve());
    const abort = () => void closeBrowser();
    try {
      signal?.throwIfAborted();
      browser = await chromium.launch({
        headless: true,
        args,
        ...(executablePath && { executablePath }),
        ...(native && { chromiumSandbox: true }),
        env: {
          ...process.env,
          ...(browserGuard && { FRAMELEAF_STUDIO_CHROMIUM: chromiumPath }),
          FRAMELEAF_STUDIO_OWNER_PID: String(process.pid),
        },
      });
      signal?.addEventListener('abort', abort, { once: true });
      // Stop during launch must join browser cleanup before creating pages or using scratch files.
      signal?.throwIfAborted();
      const page = await browser.newPage({ acceptDownloads: true });
      const origin = new URL(server.harnessUrl).origin;
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await page.goto(server.harnessUrl, {
        waitUntil: 'load',
        timeout: 60_000,
      });
      await page.waitForFunction(() => Boolean(window.freecut?.ready), {
        timeout: 30_000,
      });
      const adapter = await page.evaluate(async () => {
        const found = await navigator.gpu?.requestAdapter();
        return found
          ? {
              ...found.info,
              isFallbackAdapter: found.info?.isFallbackAdapter ?? null,
            }
          : null;
      });
      return {
        page,
        mediaUrl,
        adapter,
        drawsEffects: await page.evaluate(probeGpuPicture),
        decodesHevc: await page.evaluate(decodesHevcHere),
        close: async () => {
          signal?.removeEventListener('abort', abort);
          await closeBrowser();
          await server.close();
        },
      };
    } catch (error) {
      signal?.removeEventListener('abort', abort);
      await closeBrowser();
      await server.close();
      throw signal?.aborted ? signal.reason : error;
    }
  };

  /**
   * Render a tiny video+audio+title timeline and check the encoded file, so admission reports only
   * outputs this container actually produced, and whether its renderer is software.
   */
  const conformance = async (signal) => {
    signal?.throwIfAborted();
    const folder = await mkdtemp(path.join(os.tmpdir(), 'frameleaf-conformance-'));
    const tone = path.join(folder, 'tone.wav');
    let session;
    try {
      const fonts = native ? await loadAdmissionFonts(admissionFontDir, signal) : [];
      await writeFile(tone, toneWav());
      const files = new Map([['tone', tone]]);
      // From the graphics card each time: one bad check must not leave it unused until a restart.
      let args = hardwareArgs;
      session = await open(files, signal, args);
      if (!session.drawsEffects && !process.env.FREECUT_CHROME_ARGS_REPLACE) {
        log('WebGPU pictures come back empty here; drawing on the processor instead');
        await session.close();
        args = softwareLaunchArgs(hardwareArgs);
        session = await open(files, signal, args);
      }
      launchArgs = args;
      await registerClaimFonts(session.page, fonts);
      signal?.throwIfAborted();
      const fps = 30;
      const project = {
        metadata: { width: 320, height: 180, fps, backgroundColor: '#000000' },
        timeline: {
          tracks: [
            {
              id: 'v',
              name: 'V1',
              kind: 'video',
              order: 0,
              visible: true,
              muted: false,
              locked: false,
              items: [],
            },
            {
              id: 'a',
              name: 'A1',
              kind: 'audio',
              order: 1,
              visible: true,
              muted: false,
              locked: false,
              items: [],
            },
          ],
          items: [
            {
              id: 't',
              trackId: 'v',
              type: 'text',
              from: 0,
              durationInFrames: fps,
              text: 'Frameleaf',
              fontSize: 40,
              color: '#ffffff',
            },
            {
              id: 's',
              trackId: 'a',
              type: 'audio',
              mediaId: 'tone',
              from: 0,
              durationInFrames: fps,
              sourceStart: 0,
              sourceEnd: fps,
              sourceDuration: fps,
              sourceFps: fps,
              speed: 1,
              volume: -1,
            },
          ],
          transitions: [],
        },
      };
      const output = path.join(folder, 'conformance.mp4');
      const summary = await renderJob(
        session.page,
        {
          project,
          media: [{ mediaId: 'tone', url: session.mediaUrl('tone') }],
          // Encode both streams (the tone's gain change also prevents audio packet copy): copying a source
          // would prove nothing about the encoders.
          settings: {
            mode: 'video',
            codec: 'avc',
            container: 'mp4',
            audioCodec: 'aac',
            quality: 'low',
            resolution: { width: 320, height: 180 },
            fps,
            videoBitrate: 500_000,
            audioBitrate: 128_000,
            smartCopy: false,
          },
          hasRange: true,
          inPoint: 0,
          outPoint: fps,
          missing: [],
          outPath: output,
          strict: true,
        },
        { onWarn: () => {}, downloadTimeoutMs: 120_000 },
      );
      const streams = await probeStreams(summary.outputPath, ffprobe, signal);
      const video = streams.find((stream) => stream.codec_type === 'video');
      const audio = streams.find((stream) => stream.codec_type === 'audio');
      const proven =
        summary.effectiveSettings?.codec === 'avc' && video?.codec_name === 'h264' && audio?.codec_name === 'aac';
      const softwareRenderer = isSoftwareAdapter(session.adapter);
      log(
        `Conformance: ${proven ? 'H.264/AAC MP4 written' : `no verified output (engine ${summary.effectiveSettings?.codec ?? 'none'}, streams ${streams.map((stream) => stream.codec_name).join('+') || 'none'})`}; ` +
          `renderer ${softwareRenderer ? 'software (CPU)' : `GPU ${session.adapter?.vendor ?? ''} ${session.adapter?.architecture ?? ''}`.trim()}`,
      );
      // FL-105: every other format is written from this same render, read back, and only then offered.
      const matrix = proven
        ? await probeExportMatrix({
            master: summary.outputPath,
            ffmpeg,
            ffprobe,
            log,
            signal,
          })
        : null;
      return {
        reportedAt: new Date(),
        softwareRenderer,
        drawsEffects: session.drawsEffects,
        decodesHevc: session.decodesHevc,
        codecs: matrix?.codecs ?? [],
        formats: matrix?.formats ?? [],
        writers: matrix?.writers ?? {},
        colorPrecision: matrix?.colorPrecision ?? null,
      };
    } catch (error) {
      throw signal?.aborted ? signal.reason : error;
    } finally {
      await session?.close();
      await rm(folder, { recursive: true, force: true });
    }
  };

  let softwareRenderer = true;
  let drawsEffects = false;
  let decodesHevc = false;
  let writers = {};
  const encoders = [
    ...listedNames(
      (
        await execFileAsync(ffmpeg, ['-hide_banner', '-encoders'], {
          signal,
          timeout: 60_000,
        })
      ).stdout,
    ),
  ];
  return {
    get softwareRenderer() {
      return softwareRenderer;
    },
    /** FL-2511: whether this browser decodes HEVC; without it the executor hands the page an H.264 copy. */
    get decodesHevc() {
      return decodesHevc;
    },
    /** Whether the last admission check saw a WebGPU picture arrive: effects, transitions and blend modes need it. */
    get drawsEffects() {
      return drawsEffects;
    },
    /** Format id -> encoder, for the formats the last admission check wrote and read back. */
    get writers() {
      return writers;
    },
    encoders,
    async conformance({ signal } = {}) {
      const result = await conformance(signal);
      ({ softwareRenderer, drawsEffects, decodesHevc } = result);
      writers = result.writers;
      return result;
    },
    probe: (file, options) => probeMedia(file, ffprobe, options),
    async render({ fonts = [], project, files, settings, bounds, outputPath, signal, onProgress }) {
      signal?.throwIfAborted();
      requireGraphFonts(project, fonts);
      const session = await open(files, signal);
      let movedAt = Date.now();
      let stalled = false;
      const watch = setInterval(() => {
        if (Date.now() - movedAt < stallMs) return;
        stalled = true;
        void session.page.close().catch(() => {});
      }, Math.min(stallMs, 60_000));
      try {
        await registerClaimFonts(session.page, fonts);
        signal?.throwIfAborted();
        await session.page.exposeBinding('__freecutProgress', (_source, progress) => {
          movedAt = Date.now();
          const value = Number(progress?.progress);
          if (Number.isFinite(value))
            onProgress?.(Math.max(0, Math.min(1, value / 100)), {
              phase: progress.phase,
              currentFrame: progress.currentFrame,
              totalFrames: progress.totalFrames,
            });
        });
        const summary = await renderJob(
          session.page,
          {
            project,
            media: [...files.keys()].map((mediaId) => ({
              mediaId,
              url: session.mediaUrl(mediaId),
            })),
            settings,
            hasRange: true,
            inPoint: bounds.inPoint,
            outPoint: bounds.outPoint,
            missing: [],
            outPath: outputPath,
            strict: true,
          },
          {
            onWarn: () => {},
            softwareGpu: !session.drawsEffects,
            // No limit on a film that moves; `stallMs` ends one that does not.
            downloadTimeoutMs: 0,
          },
        );
        if (summary.ok === false)
          throw new BundledRefusal('render_refused', 'The Studio engine refused to render this project.');
        if (summary.effectiveSettings?.codec !== 'avc' || summary.effectiveSettings?.container !== 'mp4') {
          throw new BundledRefusal(
            'codec_fallback',
            'The engine could not encode H.264 here and fell back to another codec.',
          );
        }
        const warnings = summary.warnings ?? [];
        if (warnings.length > 0) {
          const codes = [...new Set(warnings.map((warning) => warning.code ?? 'UNKNOWN'))].join(', ');
          throw new BundledRefusal(
            'render_warning',
            `The engine could not render this project exactly (${codes}); nothing was exported.`,
          );
        }
        if (summary.outputPath !== outputPath)
          throw new BundledRefusal('render_refused', 'The engine wrote an unexpected file.');
        if (
          await alignAudioToVideo(outputPath, settings.fps, {
            ffmpeg,
            ffprobe,
            signal,
          })
        ) {
          log('Cut copied source audio at the end of the picture');
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (stalled) throw new Error('The Studio engine stopped making progress');
        if (error?.code === 'HARDWARE_GPU_REQUIRED') {
          throw new BundledRefusal('effects_need_gpu', EFFECTS_NEED_GPU);
        }
        if (/UNREADABLE_MEDIA/.test(String(error?.message))) throw new BundledRefusal('unsupported_resource', UNREADABLE_VIDEO);
        if (error?.code === 'MISSING_MEDIA')
          throw new BundledRefusal('missing_media', 'A clip reads media this export was not granted.');
        throw error;
      } finally {
        clearInterval(watch);
        await session.close();
      }
    },
    /**
     * FL-107: the engine's float route, one frame at a time, as rgb48le BT.2020 signal in `target`
     * (`pq` or `hlg`) with alpha applied over black. Frames are absolute timeline frames
     * `bounds.inPoint` .. `bounds.outPoint - 1`; any engine warning or HDR refusal stops the export.
     */
    async *renderSignalFrames({ fonts = [], project, files, bounds, target, signal }) {
      signal?.throwIfAborted();
      requireGraphFonts(project, fonts);
      const session = await open(files, signal);
      try {
        await registerClaimFonts(session.page, fonts);
        const media = [...files.keys()].map((mediaId) => ({
          mediaId,
          url: session.mediaUrl(mediaId),
        }));
        for (let frame = bounds.inPoint; frame < bounds.outPoint; frame++) {
          signal?.throwIfAborted();
          let result;
          let stall;
          try {
            const drawn = session.page.evaluate(
              async ({ project, media, frame, range, target }) => {
                const rendered = await window.freecut.renderFrameSignal({
                  project,
                  media,
                  frame,
                  range,
                  target,
                  strict: true,
                });
                const { width, height, rgba } = rendered;
                const out = new Uint16Array(width * height * 3);
                for (let i = 0; i < width * height; i++) {
                  const alpha = Math.min(Math.max(rgba[i * 4 + 3], 0), 1);
                  for (let c = 0; c < 3; c++) {
                    out[i * 3 + c] = Math.round(Math.min(Math.max(rgba[i * 4 + c] * alpha, 0), 1) * 65_535);
                  }
                }
                const bytes = new Uint8Array(out.buffer);
                let binary = '';
                for (let i = 0; i < bytes.length; i += 32_768)
                  binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
                return {
                  width,
                  height,
                  base64: btoa(binary),
                  warnings: (rendered.warnings ?? []).map((warning) => warning?.code ?? 'UNKNOWN'),
                };
              },
              { project, media, frame, range: { inPoint: bounds.inPoint, outPoint: bounds.outPoint }, target },
            );
            // Closing the session, below, ends the picture that never comes.
            result = await Promise.race([
              drawn,
              new Promise((_, reject) => {
                stall = setTimeout(() => reject(new Error('The Studio engine stopped making progress')), stallMs);
              }),
            ]);
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const message = String(error?.message ?? error);
            if (/HdrRenderUnavailableError|not migrated to linear HDR|linear HDR/i.test(message)) {
              throw new BundledRefusal(
                'hdr_unsupported',
                `The Studio engine cannot render this project as HDR yet (${message.split('\n')[0].replace(/^.*?Error:\s*/, '')}).`,
              );
            }
            if (/requires WebGPU|float route/i.test(message)) {
              throw new BundledRefusal(
                'hdr_needs_gpu',
                'HDR export renders on the GPU float route, which this worker could not open.',
              );
            }
            if (/UNREADABLE_MEDIA/.test(message)) throw new BundledRefusal('unsupported_resource', UNREADABLE_VIDEO);
            if (/MISSING_MEDIA/.test(message))
              throw new BundledRefusal('missing_media', 'A clip reads media this export was not granted.');
            throw error;
          } finally {
            clearTimeout(stall);
          }
          if (result.warnings.length > 0) {
            throw new BundledRefusal(
              'render_warning',
              `The engine could not render this project exactly (${[...new Set(result.warnings)].join(', ')}); nothing was exported.`,
            );
          }
          yield {
            width: result.width,
            height: result.height,
            rgb48: Buffer.from(result.base64, 'base64'),
          };
        }
      } finally {
        await session.close();
      }
    },
  };
}
