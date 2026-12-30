/**
 * What this deployment can actually run (FL-88 consumer, FL-110 owner).
 *
 * Studio needs a render worker: the machine-learning container or a paired computer. It draws on a
 * processor too, only slower. Ordinary library use and the quick editor must never depend on one. The
 * server publishes its capability snapshot at `GET /ml-destinations/capabilities`, built from
 * the last health probe of every configured destination: a workload is available only when
 * a destination is enabled, consented, allowed to run it, probed healthy and reporting that
 * it serves it. The Studio row of that snapshot is what this probe returns.
 *
 * `gpuWorker` and `renderWorker` come from render worker admission (FL-95, FL-104, FL-42):
 * the server reports them only while an admitted worker session is live, unrevoked and still
 * backed by fresh conformance evidence on the engine digest its worker is qualified with; it
 * never infers one from an ML endpoint. An initial request failure reports every capability as absent,
 * while a failed refresh keeps the last confirmed snapshot.
 */
import { getMlCapabilities, type StudioCapabilitiesDto } from '@frameleaf/sdk';
import { emptyStudioCapabilities, type StudioCapabilities, type StudioRenderEvidence } from './host-contract';

/**
 * Only a literal `true` confirms a capability: a missing or malformed field is absent. The server
 * snapshot has no analysis or generation row yet, so those stay false.
 */
/** The snapshot crosses the network, so its declared booleans are checked, not trusted. */
const confirmed = (value: unknown): boolean => value === true;

export const toStudioCapabilities = (studio: StudioCapabilitiesDto): StudioCapabilities => ({
  analysisWorker: false,
  generationWorker: false,
  gpuWorker: confirmed(studio.gpuWorker),
  renderWorker: confirmed(studio.renderWorker),
  previewWorker: confirmed(studio.previewWorker),
  previewStreamWorker: confirmed(studio.previewStreamWorker),
  restorationWorker: confirmed(studio.restorationWorker),
  transcriptionWorker: confirmed(studio.transcriptionWorker),
});

export const probeStudioCapabilities = async (): Promise<StudioCapabilities> => (await probeStudioHost()).capabilities;

/**
 * FL-42: the render evidence of the same snapshot, for the export sheet. A row whose fields are not
 * what the contract says is dropped rather than trusted, so nothing unverified enables an export.
 */
export const toStudioRenderEvidence = (studio: Pick<StudioCapabilitiesDto, 'render'>): StudioRenderEvidence[] =>
  (Array.isArray(studio.render) ? studio.render : []).filter(
    (row) =>
      !!row &&
      typeof row.destination === 'string' &&
      Number.isSafeInteger(row.sessions) &&
      row.sessions > 0 &&
      (row.gpuMemoryBytes === null || Number.isFinite(row.gpuMemoryBytes)) &&
      Array.isArray(row.codecs) &&
      row.codecs.every((codec) => typeof codec === 'string') &&
      typeof row.maxBitDepth === 'number' &&
      typeof row.hdr10 === 'boolean' &&
      typeof row.dolbyVision === 'boolean' &&
      Array.isArray(row.candidates) &&
      row.candidates.every(
        (candidate) =>
          !!candidate &&
          (candidate.gpuMemoryBytes === null ||
            (Number.isFinite(candidate.gpuMemoryBytes) && candidate.gpuMemoryBytes >= 0)) &&
          Array.isArray(candidate.outputFormats) &&
          candidate.outputFormats.every((format) => typeof format === 'string') &&
          Number.isSafeInteger(candidate.maxBitDepth) &&
          candidate.maxBitDepth >= 8 &&
          typeof candidate.hdr10 === 'boolean' &&
          typeof candidate.dolbyVision === 'boolean',
      ),
  );

/** Capabilities and render evidence from one request; a failure preserves the last confirmed snapshot, or reports neither. */
export interface StudioHostSnapshot {
  capabilities: StudioCapabilities;
  renderEvidence: StudioRenderEvidence[];
}

export const probeStudioHost = async (
  signal?: AbortSignal,
  previous?: StudioHostSnapshot,
): Promise<StudioHostSnapshot> => {
  try {
    const { studio } = await getMlCapabilities(signal ? { signal } : undefined);
    return { capabilities: toStudioCapabilities(studio), renderEvidence: toStudioRenderEvidence(studio) };
  } catch {
    return previous ?? { capabilities: emptyStudioCapabilities(), renderEvidence: [] };
  }
};

/** One event-driven request per live generation; admission and evidence publish together. */
export const createStudioHostRefresh = ({
  hasAccess,
  onChange,
  probe = probeStudioHost,
}: {
  hasAccess: () => boolean;
  onChange: (snapshot: StudioHostSnapshot) => void;
  probe?: typeof probeStudioHost;
}) => {
  let previous: StudioHostSnapshot | undefined;
  let generation = 0;
  let disposed = false;
  let pending: { generation: number; controller: AbortController; done: Promise<boolean> } | null = null;

  const invalidate = () => {
    generation += 1;
    pending?.controller.abort();
    pending = null;
  };

  return {
    refresh(): Promise<boolean> {
      if (disposed || !hasAccess()) {
        return Promise.resolve(false);
      }
      if (pending) {
        return pending.done;
      }
      const current = ++generation;
      const controller = new AbortController();
      const done = probe(controller.signal, previous)
        .then((snapshot) => {
          if (disposed || current !== generation || !hasAccess()) {
            return false;
          }
          previous = snapshot;
          onChange(snapshot);
          return true;
        })
        .finally(() => {
          if (pending?.generation === current) {
            pending = null;
          }
        });
      pending = { generation: current, controller, done };
      return done;
    },
    invalidate,
    dispose() {
      disposed = true;
      invalidate();
    },
  };
};
