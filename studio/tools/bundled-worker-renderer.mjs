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
import { STALL_MS, stalledError } from './bundled-worker-hdr.mjs';
import { loadAdmissionFonts, registerClaimFonts, requireGraphFonts } from './bundled-worker-fonts.mjs';
import { BundledRefusal, EFFECTS_NEED_GPU, UNREADABLE_VIDEO, avDrift } from './bundled-worker-recipe.mjs';

const defaultEngine = fileURLToPath(new URL('../engine/', import.meta.url));
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const MAX_SIGNAL_WORKERS = 4;
const MAX_SIGNAL_CHUNK_FRAMES = 16;
const MAX_SIGNAL_BUFFER_BYTES = 128 * MIB;

/**
 * FL-2521: choose how many parallel Chromium HDR renderers and how many frames per chunk fit
 * inside the worker's memory limit and CPU count. Hardware GPUs keep one renderer so parallel
 * browsers never compete for VRAM; software (CPU) renderers split the film into contiguous
 * chunks so multiple cores work side by side while buffered frames stay strictly bounded.
 */
export function signalRenderPlan({
  softwareRenderer = true,
  cpuCount = os.availableParallelism?.() ?? os.cpus().length,
  memoryBytes = 2n * BigInt(GIB),
  width = 1920,
  height = 1080,
  frameCount = 0,
  maxConcurrency,
} = {}) {
  const safeWidth = Math.max(2, Number(width) || 1920);
  const safeHeight = Math.max(2, Number(height) || 1080);
  const safeFrames = Math.max(0, Math.floor(Number(frameCount) || 0));
  const safeCpus = Math.max(1, Math.floor(Number(cpuCount) || 1));
  const pixels = safeWidth * safeHeight;
  const frameBytes = pixels * 6; // rgb48le
  const encoderReserveBytes = 256 * MIB + pixels * 64;
  const workerBytes = 512 * MIB + pixels * 128;
  const limitBytes = Math.max(0, Number(memoryBytes));
  const configuredMax =
    Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : MAX_SIGNAL_WORKERS;

  if (!softwareRenderer || safeFrames < 4 || safeCpus <= 1 || configuredMax <= 1) {
    return {
      workers: 1,
      chunkFrames: safeFrames,
      maxBufferedFrames: 0,
      estimatedMemoryBytes: encoderReserveBytes + workerBytes,
    };
  }

  const availableBytes = Math.max(0, limitBytes - encoderReserveBytes);
  const cpuCap = Math.min(MAX_SIGNAL_WORKERS, Math.max(2, safeCpus - 1));
  const frameCap = Math.max(1, Math.floor(safeFrames / 2));
  let workers = Math.max(
    1,
    Math.min(cpuCap, frameCap, configuredMax, Math.floor(availableBytes / workerBytes)),
  );

  // Ensure at least one buffered frame per extra worker fits inside the worker's memory limit.
  while (workers > 1 && workers * workerBytes + (workers - 1) * frameBytes > availableBytes) {
    workers--;
  }

  if (workers <= 1) {
    return {
      workers: 1,
      chunkFrames: safeFrames,
      maxBufferedFrames: 0,
      estimatedMemoryBytes: encoderReserveBytes + workerBytes,
    };
  }

  const remainingForBuffers = Math.max(0, availableBytes - workers * workerBytes);
  const bufferBudget = Math.min(MAX_SIGNAL_BUFFER_BYTES, Math.floor(remainingForBuffers / 2));
  const maxChunkByMemory = Math.max(1, Math.floor(bufferBudget / ((workers - 1) * frameBytes)));
  const chunkFrames = Math.max(
    1,
    Math.min(MAX_SIGNAL_CHUNK_FRAMES, maxChunkByMemory, Math.ceil(safeFrames / workers)),
  );
  const maxBufferedFrames = (workers - 1) * chunkFrames;
  return {
    workers,
    chunkFrames,
    maxBufferedFrames,
    estimatedMemoryBytes: encoderReserveBytes + workers * workerBytes + maxBufferedFrames * frameBytes,
  };
}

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
  memoryBytes,
  signalConcurrency,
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

  const resolvedMemoryBytes =
    memoryBytes !== null && memoryBytes !== undefined
      ? BigInt(memoryBytes)
      : BigInt(Math.min(8 * GIB, Math.max(2 * GIB, Math.floor(os.totalmem() / 2))));
  const envConcurrency = Number(process.env.FRAMELEAF_STUDIO_HDR_WORKERS);
  const configuredConcurrency =
    signalConcurrency ?? (Number.isSafeInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : undefined);

  /** Start a loopback harness that serves exactly `files` (media id -> path) under random names. */
  const openHarness = async (files) => {
    // The harness has no credentials of its own and anything on this loopback can reach it, so a
    // file is served only under a random name that exists for this session, never its asset id.
    const names = new Map([...files.keys()].map((id) => [id, randomBytes(24).toString('hex')]));
    const named = new Map([...names].map(([id, name]) => [name, files.get(id)]));
    const server = await createHarnessServer({
      distDir,
      resolveMedia: (name) => named.get(name) ?? null,
    });
    return {
      harnessUrl: server.harnessUrl,
      mediaUrl: (id) => server.mediaUrl(names.get(id)),
      close: () => server.close(),
    };
  };

  /** Open one private Chromium browser on an already-running loopback harness. */
  const openBrowser = async (harness, signal, args = launchArgs) => {
    signal?.throwIfAborted();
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
      const origin = new URL(harness.harnessUrl).origin;
      await page.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await page.goto(harness.harnessUrl, {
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
        mediaUrl: harness.mediaUrl,
        adapter,
        drawsEffects: await page.evaluate(probeGpuPicture),
        decodesHevc: await page.evaluate(decodesHevcHere),
        close: async () => {
          signal?.removeEventListener('abort', abort);
          await closeBrowser();
        },
      };
    } catch (error) {
      signal?.removeEventListener('abort', abort);
      await closeBrowser();
      throw signal?.aborted ? signal.reason : error;
    }
  };

  /** Open a browser on a harness that serves exactly `files` (media id -> path). */
  const open = async (files, signal, args = launchArgs) => {
    signal?.throwIfAborted();
    const harness = await openHarness(files);
    try {
      const browser = await openBrowser(harness, signal, args);
      return {
        ...browser,
        close: async () => {
          await browser.close();
          await harness.close();
        },
      };
    } catch (error) {
      await harness.close();
      throw error;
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
        if (stalled) throw stalledError('The Studio engine');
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
     * FL-107 / FL-2521: the engine's float route, as rgb48le BT.2020 signal in `target` (`pq` or
     * `hlg`) with alpha applied over black. Frames are yielded in strict order `bounds.inPoint` ..
     * `bounds.outPoint - 1`. Each Chromium keeps one float renderer open for the whole film (no
     * per-frame rebuild or media reopen); on CPU-only workers, several Chromium renderers draw
     * contiguous chunks side by side within the worker's memory limit. Any engine warning, HDR
     * refusal, stall or abort stops every renderer immediately.
     */
    async *renderSignalFrames({ fonts = [], project, files, bounds, target, signal }) {
      signal?.throwIfAborted();
      requireGraphFonts(project, fonts);
      const frameCount = Math.max(0, bounds.outPoint - bounds.inPoint);
      if (frameCount === 0) return;

      const mapSignalError = (error) => {
        if (signal?.aborted) return signal.reason;
        if (error instanceof BundledRefusal) return error;
        if (error?.code === 'STALLED') return error;
        const message = String(error?.message ?? error);
        if (/HdrRenderUnavailableError|not migrated to linear HDR|linear HDR/i.test(message)) {
          return new BundledRefusal(
            'hdr_unsupported',
            `The Studio engine cannot render this project as HDR yet (${message.split('\n')[0].replace(/^.*?Error:\s*/, '')}).`,
          );
        }
        if (/requires WebGPU|float route/i.test(message)) {
          return new BundledRefusal(
            'hdr_needs_gpu',
            'HDR export renders on the GPU float route, which this worker could not open.',
          );
        }
        if (/UNREADABLE_MEDIA/.test(message)) return new BundledRefusal('unsupported_resource', UNREADABLE_VIDEO);
        if (/MISSING_MEDIA/.test(message))
          return new BundledRefusal('missing_media', 'A clip reads media this export was not granted.');
        return error;
      };

      const withStallTimeout = async (promise) => {
        let timer;
        try {
          return await Promise.race([
            promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(stalledError('The Studio engine')), stallMs);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };

      const openPageSession = (page, payload) =>
        page.evaluate(async ({ project, media, range, target }) => {
          if (typeof window.freecut?.openSignalSession !== 'function') return null;
          window.__frameleafSignalSession?.dispose?.();
          const session = await window.freecut.openSignalSession({
            project,
            media,
            range,
            target,
            strict: true,
          });
          window.__frameleafSignalSession = session;
          return {
            warnings: (session.warnings ?? []).map((warning) => warning?.code ?? 'UNKNOWN'),
          };
        }, payload);

      const renderPageFrame = (page, payload) =>
        page.evaluate(async ({ project, media, frame, range, target }) => {
          const session = window.__frameleafSignalSession;
          const rendered = session
            ? await session.renderFrame(frame)
            : await window.freecut.renderFrameSignal({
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
        }, payload);

      const disposePageSession = (page) =>
        page
          .evaluate(() => {
            window.__frameleafSignalSession?.dispose?.();
            window.__frameleafSignalSession = null;
          })
          .catch(() => {});

      const assertNoWarnings = (warnings) => {
        if (warnings?.length > 0) {
          throw new BundledRefusal(
            'render_warning',
            `The engine could not render this project exactly (${[...new Set(warnings)].join(', ')}); nothing was exported.`,
          );
        }
      };

      const plan = signalRenderPlan({
        softwareRenderer,
        memoryBytes: resolvedMemoryBytes,
        width: project.metadata?.width,
        height: project.metadata?.height,
        frameCount,
        maxConcurrency: configuredConcurrency,
      });

      const range = { inPoint: bounds.inPoint, outPoint: bounds.outPoint };
      const harness = await openHarness(files);
      const media = [...files.keys()].map((mediaId) => ({
        mediaId,
        url: harness.mediaUrl(mediaId),
      }));
      const localAbort = new AbortController();
      const browsers = [];
      let workerPromises = [];
      let completed = false;
      let failure = null;
      let wakeConsumer = null;
      const waitingWorkers = [];

      const notifyConsumer = () => {
        const fn = wakeConsumer;
        wakeConsumer = null;
        fn?.();
      };
      const notifyWorkers = () => {
        while (waitingWorkers.length > 0) waitingWorkers.shift()();
      };
      const failAll = (error) => {
        if (!failure) {
          failure = error;
          localAbort.abort(error);
        }
        notifyConsumer();
        notifyWorkers();
      };
      const onParentAbort = () => failAll(signal.reason);
      signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        await Promise.all(
          Array.from({ length: plan.workers }, async () => {
            const browser = await openBrowser(harness, localAbort.signal);
            if (localAbort.signal.aborted) {
              await browser.close();
              throw localAbort.signal.reason;
            }
            browsers.push(browser);
          }),
        );

        if (plan.workers === 1) {
          const [browser] = browsers;
          await registerClaimFonts(browser.page, fonts);
          try {
            const opened = await withStallTimeout(openPageSession(browser.page, { project, media, range, target }));
            assertNoWarnings(opened?.warnings);
            for (let frame = bounds.inPoint; frame < bounds.outPoint; frame++) {
              localAbort.signal.throwIfAborted();
              const result = await withStallTimeout(
                renderPageFrame(browser.page, { project, media, frame, range, target }),
              );
              assertNoWarnings(result.warnings);
              yield {
                width: result.width,
                height: result.height,
                rgb48: Buffer.from(result.base64, 'base64'),
              };
            }
            completed = true;
          } catch (error) {
            throw mapSignalError(error);
          }
          return;
        }

        const chunks = [];
        for (let start = bounds.inPoint; start < bounds.outPoint; start += plan.chunkFrames) {
          const end = Math.min(bounds.outPoint, start + plan.chunkFrames);
          chunks.push({ start, end, frames: new Array(end - start) });
        }
        let nextChunk = 0;
        let consumerChunk = 0;

        workerPromises = browsers.map(async (browser) => {
          try {
            await registerClaimFonts(browser.page, fonts);
            const opened = await withStallTimeout(openPageSession(browser.page, { project, media, range, target }));
            assertNoWarnings(opened?.warnings);
            while (!localAbort.signal.aborted) {
              // Strict memory bound: never start a chunk more than `plan.workers` ahead of the consumer.
              while (
                !localAbort.signal.aborted &&
                nextChunk >= consumerChunk + plan.workers &&
                nextChunk < chunks.length
              ) {
                await new Promise((resolve) => waitingWorkers.push(resolve));
              }
              if (localAbort.signal.aborted || nextChunk >= chunks.length) break;
              const index = nextChunk++;
              const chunk = chunks[index];
              for (let offset = 0; offset < chunk.frames.length; offset++) {
                localAbort.signal.throwIfAborted();
                const frame = chunk.start + offset;
                const result = await withStallTimeout(
                  renderPageFrame(browser.page, { project, media, frame, range, target }),
                );
                assertNoWarnings(result.warnings);
                chunk.frames[offset] = {
                  width: result.width,
                  height: result.height,
                  rgb48: Buffer.from(result.base64, 'base64'),
                };
                notifyConsumer();
              }
            }
          } catch (error) {
            failAll(mapSignalError(error));
          }
        });

        for (let c = 0; c < chunks.length; c++) {
          const chunk = chunks[c];
          for (let offset = 0; offset < chunk.frames.length; offset++) {
            while (!chunk.frames[offset] && !failure) {
              await new Promise((resolve) => {
                wakeConsumer = resolve;
              });
            }
            if (failure) throw failure;
            const frame = chunk.frames[offset];
            chunk.frames[offset] = null;
            yield frame;
          }
          chunks[c] = null;
          consumerChunk = c + 1;
          notifyWorkers();
        }
        await Promise.all(workerPromises);
        if (failure) throw failure;
        completed = true;
      } finally {
        signal?.removeEventListener('abort', onParentAbort);
        if (!completed && !localAbort.signal.aborted) localAbort.abort(new Error('SIGNAL_RENDER_CLOSED'));
        notifyWorkers();
        notifyConsumer();
        await Promise.allSettled(workerPromises);
        if (completed) await Promise.allSettled(browsers.map((browser) => disposePageSession(browser.page)));
        await Promise.allSettled(browsers.map((browser) => browser.close()));
        await harness.close();
      }
    },
  };
}
