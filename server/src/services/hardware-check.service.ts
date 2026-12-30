import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { MachineLearningConfig } from 'src/dtos/config.dto.js';
import { OnEvent } from 'src/decorators.js';
import { HardwareCheck, HardwareCheckResponseDto } from 'src/dtos/hardware-check.dto.js';
import {
  FrameleafWorker,
  MlDestinationKind,
  MlWorkerRole,
  MlWorkload,
  RenderWorkerStatus,
  SystemMetadataKey,
  TranscodeHardwareAcceleration,
} from 'src/enum.js';
import { MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { RENDER_WORKER_STALE_MS } from 'src/services/worker-inventory.service.js';
import { isServerEnrolledRenderWorker } from 'src/utils/bundled-render-worker.js';
import {
  computeDesktopMemoryBudget,
  computeDesktopMemoryBudgetsByProvider,
  mergeDesktopWorkloadRates,
  resolveDesktopWorkloadRate,
} from 'src/utils/desktop-gpu-policy.js';
import { loadDesktopV3ModelProfilesByKey } from 'src/utils/desktop-model-catalogue.js';
import { evaluateApprovedRenderSession } from 'src/utils/gpu-working-budget-policy.js';
import {
  ContainerTest,
  HardwareBackend,
  MlContainerReport,
  WORKER_MODEL_MODES,
  WorkerCheck,
  WorkloadBenchmark,
  benchmarkFactors,
  detectHardwareFindings,
  measuredWorkload,
  median,
  mlCheckFrom,
  renderWorkerCheckFrom,
  restorationThroughput,
  restorationWorkerCheckFrom,
  runsOnDevice,
  serverCheckFrom,
  testEncoderFor,
  unavailableWorkload,
} from 'src/utils/hardware-check.js';
import { mlWorkerRoleOf, resolveEndpoint } from 'src/utils/ml-destination.js';

/** Search embeddings the standard hardware check times: 1 warmup (model load) + 1 warm measurement. */
const CHECK_EMBEDDINGS = 2;
/** Search embeddings the benchmark times; the median decides, so the first (model load) does not. */
const BENCHMARK_EMBEDDINGS = 5;
/** Test photos the description benchmark times after one that loads the model. */
const BENCHMARK_DESCRIPTIONS = 2;

/** The playback-video setting for a card the server's test transcode ran on. */
const CARD_ACCEL: Partial<Record<HardwareBackend, TranscodeHardwareAcceleration>> = {
  NVENC: TranscodeHardwareAcceleration.Nvenc,
  'VA-API': TranscodeHardwareAcceleration.Vaapi,
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

type MeasurementSource = { destinations: MlDestinationRow[]; machineLearning: MachineLearningConfig; scope: string };

/**
 * Settings → Compute & jobs → Hardware & GPU (FL-159, CLD-201). Checks the GPU each container can
 * use: the server container reads its own devices and runs a short test transcode; the ML container
 * reports through its `GET /hardware` probe, and a test search embedding is timed through the route
 * search uses. Render and restoration workers are shown from the evidence they reported. The result
 * is kept, so the model sliders follow it until the next check.
 */
@Injectable()
export class HardwareCheckService extends BaseService {
  /**
   * Playback videos use the graphics card without anyone having to find the switch: at start-up, while
   * the switch is still off and the server's test transcode runs on a card, it is turned on, once.
   * Once it has been on (turned on here or by an administrator), start-up leaves it alone, so turning
   * it off stays off. Runs in the background so a slow test never holds up start-up.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    void this.enableVideoCard().catch((error) =>
      this.logger.warn(`Could not check the graphics card for playback videos: ${errorText(error)}`),
    );
  }

  async enableVideoCard(): Promise<void> {
    // A config file is the administrator's to edit; it cannot be written here.
    if (this.configRepository.getEnv().configFile) {
      return;
    }
    if (await this.systemMetadataRepository.get(SystemMetadataKey.VideoCardAuto)) {
      return;
    }
    const mark = () =>
      this.systemMetadataRepository.set(SystemMetadataKey.VideoCardAuto, { at: new Date().toISOString() });
    const { ffmpeg } = await this.getConfig({ withCache: false });
    if (ffmpeg.accel !== TranscodeHardwareAcceleration.Disabled) {
      await mark();
      return;
    }
    // ponytail: until a card is found this runs one short test transcode per start-up
    const facts = await this.hardwareProbeRepository.readServer();
    const accel = CARD_ACCEL[serverCheckFrom(facts).backend];
    if (!accel) {
      return;
    }
    // VA-API with `auto` opens the highest render node; the test used this one, so jobs use it too.
    const node = accel === TranscodeHardwareAcceleration.Vaapi ? testEncoderFor(facts).node : null;
    let changed = false;
    const { oldConfig, newConfig } = await this.updateConfigExclusively((config) => {
      // The test takes a while; a choice an administrator saved meanwhile wins.
      if (config.ffmpeg.accel !== TranscodeHardwareAcceleration.Disabled) {
        return;
      }
      config.ffmpeg.accel = accel;
      if (node && config.ffmpeg.preferredHwDevice === 'auto') {
        config.ffmpeg.preferredHwDevice = node;
      }
      changed = true;
    });
    if (changed) {
      await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
      this.logger.log(`Playback videos now use the graphics card (${accel.toUpperCase()}), found by a test transcode`);
    }
    await mark();
  }

  async getCheck(): Promise<HardwareCheckResponseDto> {
    const stored = await this.systemMetadataRepository.get(SystemMetadataKey.HardwareCheck);
    const desktopFleet = await this.buildDesktopFleet();
    if (
      stored &&
      'findings' in stored &&
      'workers' in stored &&
      'benchmarkScope' in stored &&
      typeof stored.benchmarkScope === 'string'
    ) {
      const { benchmarkScope: _scope, ...result } = stored;
      let server = result.server;
      if (
        server &&
        server.cpuModel === undefined &&
        server.memoryBytes === undefined &&
        typeof this.hardwareProbeRepository.readHostCpuAndMemory === 'function'
      ) {
        const hostInfo = await this.hardwareProbeRepository.readHostCpuAndMemory().catch(() => null);
        if (hostInfo) {
          server = { ...server, cpuModel: hostInfo.cpuModel, memoryBytes: hostInfo.memoryBytes };
        }
      }
      return { ...result, server, desktopFleet };
    }
    return this.runCheck();
  }

  async runCheck(): Promise<HardwareCheckResponseDto> {
    const previous = await this.systemMetadataRepository.get(SystemMetadataKey.HardwareCheck);
    const source = await this.readMeasurementSource();
    const check = await this.check(CHECK_EMBEDDINGS, source);
    // A benchmark measured on other hardware says nothing about this one.
    const same =
      previous?.benchmark &&
      'benchmarkScope' in previous &&
      previous.benchmarkScope === source.scope &&
      previous.server.model === check.server.model &&
      previous.server.backend === check.server.backend &&
      previous.ml.model === check.ml.model &&
      previous.ml.backend === check.ml.backend;
    const result: HardwareCheck = {
      ...check,
      benchmark: same ? { ...previous.benchmark!, workloads: previous.benchmark!.workloads ?? [] } : null,
    };
    const stored = { ...result, benchmarkScope: source.scope };
    await this.systemMetadataRepository.set(SystemMetadataKey.HardwareCheck, stored);
    return result;
  }

  /**
   * Check again, timing a few search embeddings and the test transcode for the speed factors, and
   * record the throughput of each kind of work the model sliders estimate, or why it has none.
   */
  async runBenchmark(): Promise<HardwareCheckResponseDto> {
    const source = await this.readMeasurementSource();
    const check = await this.check(BENCHMARK_EMBEDDINGS, source);
    const embeddingMs = check.ml.test?.gpu || check.ml.test?.ok ? check.ml.test.value : null;
    const transcodeSpeed = check.server.test?.value ?? null;
    const factors = benchmarkFactors(
      { backend: check.ml.backend, embeddingMs },
      { backend: check.server.backend, transcodeSpeed },
    );
    const result: HardwareCheck = {
      ...check,
      benchmark: {
        ranAt: new Date().toISOString(),
        embeddingMs,
        transcodeSpeed,
        mlFactor: factors.ml,
        serverFactor: factors.server,
        workloads: await this.benchmarkWorkloads(source),
      },
    };
    const stored = { ...result, benchmarkScope: source.scope };
    await this.systemMetadataRepository.set(SystemMetadataKey.HardwareCheck, stored);
    return result;
  }

  private async readMeasurementSource(): Promise<MeasurementSource> {
    const [destinations, { machineLearning }] = await Promise.all([
      this.mlDestinationRepository.getAll(),
      this.getConfig({ withCache: true }),
    ]);
    const workers = destinations
      .filter((row) => row.enabled && row.kind !== MlDestinationKind.FrameleafCloud)
      .map(({ id, kind, name, url, authToken, workloads }) => ({
        id,
        kind,
        name,
        url,
        authToken,
        workloads: [...workloads].sort(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    // Only the digest is persisted; endpoint credentials and model settings stay out of responses.
    const scope = createHash('sha256')
      .update(JSON.stringify({ localId: this.localDestination(destinations)?.id ?? null, workers, machineLearning }))
      .digest('hex');
    return { destinations, machineLearning, scope };
  }

  private async check(embeddings: number, source: MeasurementSource): Promise<Omit<HardwareCheck, 'benchmark'>> {
    const { destinations, machineLearning } = source;
    const [serverFacts, mlReport, workers, desktopFleet] = await Promise.all([
      this.hardwareProbeRepository.readServer(),
      this.readMlContainer(destinations),
      this.readWorkers(destinations),
      this.buildDesktopFleet(),
    ]);
    const embedding = await this.timeEmbeddings(
      embeddings,
      mlReport,
      this.localDestination(destinations),
      machineLearning,
    );
    const findings = detectHardwareFindings(serverFacts, mlReport);
    return {
      checkedAt: new Date().toISOString(),
      server: serverCheckFrom(serverFacts),
      ml: mlCheckFrom(mlReport, embedding),
      mlImage: mlReport?.image ?? null,
      issues: [...new Set(findings.map((finding) => finding.id))],
      findings,
      workers,
      desktopFleet,
    };
  }

  private async buildDesktopFleet(): Promise<HardwareCheckResponseDto['desktopFleet']> {
    const helpers = await this.mlDestinationRepository.getDesktopHelpers().catch(() => []);
    const catalogueByKey = loadDesktopV3ModelProfilesByKey();
    return helpers.map((helper) => {
      const profile = helper.hardwareProfile;
      const gpus = profile?.gpus ?? [];
      const backends = [...new Set(gpus.map((gpu) => gpu.backend))];
      const defaultProvider = gpus[0]?.backend ?? null;
      const budget = computeDesktopMemoryBudget(profile);
      const rates = mergeDesktopWorkloadRates(helper.workloadRates, profile?.workloadRates);
      const hasRates = Object.keys(rates).length > 0;
      return {
        deviceId: helper.id,
        name: helper.name,
        platform: helper.platform,
        architecture: (profile?.architecture ?? (helper.architecture === 'arm64' ? 'aarch64' : 'x86_64')) as
          'arm64' | 'aarch64' | 'x86_64',
        ready: helper.ready,
        sleeping: helper.sleeping ?? !helper.ready,
        sleepingSince: helper.sleepingSince ? new Date(helper.sleepingSince).toISOString() : null,
        sleepState: helper.sleepState,
        lastSeenAt: helper.lastSeenAt ? new Date(helper.lastSeenAt).toISOString() : null,
        cpuModel: profile?.cpuModel ?? null,
        cpuCores: profile?.cpuCores ?? null,
        systemMemoryBytes: profile?.systemMemoryBytes ?? null,
        unifiedMemoryBytes: profile?.unifiedMemoryBytes ?? null,
        gpus,
        backends,
        installedEngines: profile?.installedEngines ?? [],
        hardwareEncoders: profile?.hardwareEncoders ?? [],
        proGpuPack: helper.proGpuPack ?? profile?.proGpuPack ?? null,
        runtimeEpoch: profile?.runtimeEpoch ?? null,
        catalogueEpoch: profile?.catalogueEpoch ?? null,
        usableMemoryBytes: budget?.usableBytes ?? null,
        totalMemoryBytes: budget?.totalBytes ?? null,
        memoryBudgets: computeDesktopMemoryBudgetsByProvider(profile),
        ...(hasRates ? { workloadRates: rates } : {}),
        qualifiedWorkloads: (helper.qualifiedWorkloads ?? []).map((entry) => {
          const matched = catalogueByKey.get(entry)?.[0];
          if (matched) {
            return {
              workload: matched.workload,
              modelName: matched.modelName,
              provider: defaultProvider,
              perHour: resolveDesktopWorkloadRate(rates, entry, matched.workload),
            };
          }
          const [workload, remainder] = entry.includes(':') ? entry.split(':', 2) : [entry, ''];
          return {
            workload,
            modelName: remainder || null,
            provider: defaultProvider,
            perHour: resolveDesktopWorkloadRate(rates, entry, workload),
          };
        }),
      };
    });
  }

  /** The ML container of this server: the first enabled local destination, as the settings probe it. */
  private localDestination(destinations: MlDestinationRow[]) {
    return destinations.find((row) => row.kind === MlDestinationKind.Local && row.enabled);
  }

  private async readMlContainer(destinations: MlDestinationRow[]): Promise<MlContainerReport | null> {
    const local = this.localDestination(destinations);
    const endpoint = local ? resolveEndpoint(local) : null;
    return endpoint ? this.machineLearningRepository.getContainerHardware(endpoint) : null;
  }

  /** Enabled restoration workers on this network (local or LAN, never Frameleaf Cloud). */
  private restorationDestinations(destinations: MlDestinationRow[]) {
    return destinations.filter(
      (row) =>
        row.enabled &&
        row.kind !== MlDestinationKind.FrameleafCloud &&
        mlWorkerRoleOf(row.workloads) === MlWorkerRole.Restoration,
    );
  }

  private async restorationReport(row: MlDestinationRow) {
    const endpoint = resolveEndpoint(row);
    if (!endpoint) {
      return null;
    }
    return this.machineLearningRepository.getRestorationModels(endpoint).catch((error: unknown) => {
      this.logger.warn(`Hardware check could not read restoration worker ${row.id}: ${errorText(error)}`);
      return null;
    });
  }

  /**
   * Enrolled render workers from their live sessions, and restoration workers from their own
   * report. Neither is inspected here; a fact a worker does not report stays unknown.
   */
  private async readWorkers(destinations: MlDestinationRow[]): Promise<WorkerCheck[]> {
    const [renderWorkers, sessions] = await Promise.all([
      this.renderWorkerRepository.listWorkers(),
      this.renderWorkerRepository.listLiveSessions(),
    ]);
    const evaluated = await Promise.all(
      sessions.map(async (entry) => ({
        ...entry,
        budget: evaluateApprovedRenderSession({
          ...entry,
          capabilities: await this.renderWorkerRepository.getSessionCapabilities(entry.session.id),
          now: new Date(),
        }),
      })),
    );
    const render = renderWorkers
      .filter((worker) => worker.status === RenderWorkerStatus.Active)
      .map((worker) => {
        const qualified = evaluated.find((entry) => entry.worker.id === worker.id && entry.budget.valid);
        const seenAt = worker.lastSeenAt ? new Date(worker.lastSeenAt).getTime() : null;
        const answering = seenAt !== null && Date.now() - seenAt <= RENDER_WORKER_STALE_MS;
        return renderWorkerCheckFrom(
          { ...worker, serverEnrolled: isServerEnrolledRenderWorker(worker) },
          qualified?.budget.valid ? qualified.budget : null,
          answering,
        );
      });
    const restoration = await Promise.all(
      this.restorationDestinations(destinations).map(async (row) =>
        restorationWorkerCheckFrom(row, await this.restorationReport(row)),
      ),
    );
    return [...render, ...restoration];
  }

  /** Time the search route only when it still names the local container whose hardware was read. */
  private async timeEmbeddings(
    times: number,
    report: MlContainerReport | null,
    local: MlDestinationRow | undefined,
    machineLearning: MachineLearningConfig,
  ): Promise<ContainerTest | null> {
    if (!machineLearning.enabled || !machineLearning.clip.enabled || !local) {
      return null;
    }
    const gpu = !!report && report.gpus.length > 0 && report.backend !== 'CPU';
    try {
      const selection = await this.selectRoutedMlDestination({ workload: MlWorkload.Clip, jobName: 'HardwareCheck' });
      if (
        selection.destinationId !== local.id ||
        selection.endpoint.url !== local.url ||
        selection.endpoint.authToken !== (local.authToken ?? undefined)
      ) {
        return null;
      }
      const timings: number[] = [];
      for (let index = 0; index < times; index++) {
        const started = performance.now();
        await this.machineLearningRepository.encodeText(selection, 'a photo of a dog on a beach', {
          modelName: machineLearning.clip.modelName,
        });
        timings.push(performance.now() - started);
      }
      const ms = median(times > 1 ? timings.slice(1) : timings);
      return { kind: 'embedding', ok: true, gpu, value: ms === null ? null : Math.round(ms), error: null };
    } catch (error) {
      return { kind: 'embedding', ok: false, gpu: false, value: null, error: errorText(error) };
    }
  }

  /**
   * Throughput per kind of work the model sliders estimate. Descriptions are timed on this server's
   * ML container with the configured model and a generated test photo (never sent to Frameleaf
   * Cloud); restoration and Smooth motion (interpolation, which the restoration service runs on the
   * same worker, FL-162) come from what that worker measured on the GPU it has now; the rest have
   * no local runner or no measurement, and say so.
   */
  private async benchmarkWorkloads(source: MeasurementSource): Promise<WorkloadBenchmark[]> {
    const { destinations, machineLearning } = source;
    const studioWorker = destinations.some(
      (row) =>
        row.enabled && row.kind !== MlDestinationKind.FrameleafCloud && row.workloads.includes(MlWorkload.StudioAi),
    );
    const [restoration, interpolation] = await this.benchmarkRestorationWorkers(destinations);
    return [
      await this.benchmarkDescriptions(destinations, machineLearning),
      unavailableWorkload('upscale', 'no-local-runner'),
      restoration,
      // A transcription worker publishes no throughput and has no test route to time.
      unavailableWorkload('studio', studioWorker ? 'not-measured' : 'no-local-worker'),
      interpolation,
    ];
  }

  /**
   * The model and device are what the worker reports for the timed photos (FL-427): the configured
   * model's fallback may answer instead, and OpenVINO may retry on the processor.
   */
  private async benchmarkDescriptions(
    destinations: MlDestinationRow[],
    machineLearning: MachineLearningConfig,
  ): Promise<WorkloadBenchmark> {
    if (!machineLearning.enabled) {
      return unavailableWorkload('descriptions', 'machine-learning-off');
    }
    const local = this.localDestination(destinations);
    if (!local) {
      return unavailableWorkload('descriptions', 'no-local-worker');
    }
    try {
      const selection = await this.selectMlDestination({
        workload: MlWorkload.Enrichment,
        destinationId: local.id,
        jobName: 'HardwareBenchmark',
      });
      if (
        selection.destinationId !== local.id ||
        selection.endpoint.url !== local.url ||
        selection.endpoint.authToken !== (local.authToken ?? undefined)
      ) {
        throw new Error('Local ML destination changed during the hardware benchmark');
      }
      const runs = await this.hardwareProbeRepository.withTestImage(async (path) => {
        const measured: Array<{ ms: number; model: string; device: string | null }> = [];
        // The first photo loads the model; only the ones after it are timed.
        for (let index = 0; index <= BENCHMARK_DESCRIPTIONS; index++) {
          const started = performance.now();
          const run = await this.machineLearningRepository.describeImageRun(
            selection,
            path,
            machineLearning.imageDescription,
          );
          if (index > 0) {
            measured.push({ ms: performance.now() - started, model: run.model, device: run.device });
          }
        }
        return measured;
      });
      const ms = median(runs.map((run) => run.ms));
      const last = runs.at(-1);
      if (ms === null || ms <= 0 || !last) {
        return unavailableWorkload('descriptions', 'failed');
      }
      const configured = machineLearning.imageDescription.modelName;
      return measuredWorkload('descriptions', {
        unit: 'photo',
        secondsPerUnit: ms / 1000,
        source: 'benchmark',
        runsOn: runsOnDevice(last.device),
        worker: local.name,
        model: last.model,
        fallbackFrom: last.model === configured ? null : configured,
      });
    } catch (error) {
      return unavailableWorkload('descriptions', 'failed', errorText(error));
    }
  }

  /**
   * Restoration and Smooth motion from the restoration workers' own reports, each read once: the
   * fastest ready model of the workload's modes measured on the GPU the worker has now. Smooth motion
   * counts only workers allowed to run it.
   */
  private async benchmarkRestorationWorkers(
    destinations: MlDestinationRow[],
  ): Promise<[WorkloadBenchmark, WorkloadBenchmark]> {
    const reports = await Promise.all(
      this.restorationDestinations(destinations).map(async (row) => ({
        row,
        report: await this.restorationReport(row),
      })),
    );
    const benchmark = (
      workload: 'restoration' | 'interpolation',
      serves: (row: MlDestinationRow) => boolean,
    ): WorkloadBenchmark => {
      const candidates = reports.filter(({ row }) => serves(row));
      if (candidates.length === 0) {
        return unavailableWorkload(workload, 'no-local-worker');
      }
      let best: { row: MlDestinationRow; fps: number } | null = null;
      for (const { row, report } of candidates) {
        const fps = report ? restorationThroughput(report, WORKER_MODEL_MODES[workload]) : null;
        if (fps !== null && (!best || fps > best.fps)) {
          best = { row, fps };
        }
      }
      if (!best) {
        return unavailableWorkload(workload, 'not-measured');
      }
      return measuredWorkload(workload, {
        unit: 'frame',
        secondsPerUnit: 1 / best.fps,
        source: 'qualification',
        runsOn: 'gpu',
        worker: best.row.name,
      });
    };
    return [
      benchmark('restoration', () => true),
      benchmark('interpolation', (row) => row.workloads.includes(MlWorkload.Interpolation)),
    ];
  }
}
