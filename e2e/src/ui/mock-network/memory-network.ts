import { StudioExportFormat, type MemoryResponseDto } from '@frameleaf/sdk';
import { type BrowserContext, type Route } from '@playwright/test';

type MemoryHighlightState = {
  lengthSeconds: number;
  resolution: string;
  audio: string;
  destination: string;
  progress: number;
  savedAssetId: string | null;
};

type MemoryExportMock = {
  id: string;
  memoryId: string;
  ownerId: string;
  title: string;
  format: 'archive' | 'highlight';
  status: 'pending' | 'running' | 'cancelling' | 'ready' | 'failed' | 'cancelled';
  assetCount: number;
  processedAssets: number;
  sizeInBytes: number | null;
  error: string | null;
  isDownloadable: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  highlight: MemoryHighlightState | null;
};

export type MemoryChanges = {
  memoryDeletions: string[];
  assetRemovals: Map<string, string[]>;
  hiddenMemories?: string[];
  curations?: Map<string, { title?: string | null; assetOrder?: string[]; isSaved?: boolean }>;
  exports?: MemoryExportMock[];
  holdExports?: boolean;
  savedHighlights?: string[];
};

const ACTIVE_EXPORT_STATUSES = new Set(['pending', 'running', 'cancelling']);
const START_EXPORT_PATTERN = /^\/api\/memories\/([^/]+)\/exports$/;
const EXPORT_ITEM_PATTERN = /^\/api\/memories\/exports\/([^/]+)(?:\/(cancel|download|library))?$/;
const EXPORTS_ROUTE_PATTERN = /\/api\/memories\/(?:exports(?:\?.*)?$|exports\/.+|[^/]+\/exports$)/;
const ONE_DAY_MS = 86_400_000;
const GPU_VRAM_16_GIB = 16 * 1024 ** 3;

const replyJson = (route: Route, json: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', json });

const applyCuration = (memory: MemoryResponseDto, changes: MemoryChanges): MemoryResponseDto => {
  const removed = changes.assetRemovals.get(memory.id) ?? [];
  const curation = changes.curations?.get(memory.id) ?? {};
  let assets = memory.assets.filter((item) => !removed.includes(item.id));

  if (curation.assetOrder) {
    const order = curation.assetOrder;
    assets = assets.toSorted((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
  }

  return {
    ...memory,
    ...(curation.title !== undefined ? { title: curation.title } : {}),
    ...(curation.isSaved !== undefined ? { isSaved: curation.isSaved } : {}),
    isHidden: (changes.hiddenMemories ?? []).includes(memory.id),
    assets,
  };
};

const buildRenderCapabilities = () => ({
  workloads: [],
  studio: {
    gpuWorker: true,
    renderWorker: true,
    restorationWorker: false,
    transcriptionWorker: false,
    render: [
      {
        destination: 'local',
        sessions: 1,
        gpuMemoryBytes: GPU_VRAM_16_GIB,
        codecs: ['hevc_nvenc', 'h264_nvenc'],
        maxBitDepth: 10,
        hdr10: true,
        dolbyVision: false,
        candidates: [
          {
            gpuMemoryBytes: GPU_VRAM_16_GIB,
            outputFormats: [StudioExportFormat.Mp4HevcMain10, StudioExportFormat.Mp4H264],
            maxBitDepth: 10,
            hdr10: true,
            dolbyVision: false,
            sdrTenBit: true,
          },
        ],
      },
    ],
  },
  probedAt: new Date().toISOString(),
});

const createExportRun = (
  memory: MemoryResponseDto,
  format: 'archive' | 'highlight',
  held: boolean,
  highlightOverrides: Partial<MemoryHighlightState> | undefined,
  nowIso: string,
): MemoryExportMock => ({
  id: crypto.randomUUID(),
  memoryId: memory.id,
  ownerId: memory.ownerId,
  title: 'Memory',
  format,
  status: held ? 'running' : 'ready',
  assetCount: memory.assets.length,
  processedAssets: held ? 1 : memory.assets.length,
  sizeInBytes: held ? null : 42,
  error: null,
  isDownloadable: !held,
  createdAt: nowIso,
  updatedAt: nowIso,
  startedAt: nowIso,
  finishedAt: held ? null : nowIso,
  expiresAt: held || format === 'highlight' ? null : new Date(Date.now() + ONE_DAY_MS).toISOString(),
  highlight:
    format === 'highlight'
      ? {
          lengthSeconds: highlightOverrides?.lengthSeconds ?? 60,
          resolution: highlightOverrides?.resolution ?? '2160p',
          audio: highlightOverrides?.audio ?? 'original',
          destination: highlightOverrides?.destination ?? 'local',
          progress: held ? 30 : 100,
          savedAssetId: null,
        }
      : null,
});

export const setupMemoryMockApiRoutes = async (
  context: BrowserContext,
  memories: MemoryResponseDto[],
  changes: MemoryChanges,
) => {
  await context.route('**/api/memories*', async (route, req) => {
    const parsedUrl = new URL(req.url());
    if (parsedUrl.pathname !== '/api/memories' || req.method() !== 'GET') {
      await route.fallback();
      return;
    }

    const hiddenIds = changes.hiddenMemories ?? [];
    const wantHidden = parsedUrl.searchParams.get('isHidden') === 'true';
    const visible = memories
      .filter((item) => !changes.memoryDeletions.includes(item.id) && hiddenIds.includes(item.id) === wantHidden)
      .map((item) => applyCuration(item, changes))
      .filter((item) => item.assets.length > 0);

    return replyJson(route, visible);
  });

  await context.route('**/api/memories/*', async (route, req) => {
    const memoryId = new URL(req.url()).pathname.split('/').pop()!;
    if (memoryId === 'show-less') {
      return req.method() === 'GET' ? replyJson(route, []) : route.fulfill({ status: 204 });
    }

    const memory = memories.find((item) => item.id === memoryId);
    if (!memory) {
      await route.fallback();
      return;
    }

    if (req.method() === 'GET') {
      return changes.memoryDeletions.includes(memoryId)
        ? route.fulfill({ status: 404 })
        : replyJson(route, applyCuration(memory, changes));
    }

    if (req.method() === 'DELETE') {
      changes.memoryDeletions.push(memoryId);
      return route.fulfill({ status: 204 });
    }

    if (req.method() === 'PUT') {
      const payload = req.postDataJSON() as {
        isHidden?: boolean;
        isSaved?: boolean;
        title?: string | null;
        assetOrder?: string[];
      };
      changes.curations ??= new Map();
      const definedFields = Object.fromEntries(
        Object.entries({
          title: payload.title,
          assetOrder: payload.assetOrder,
          isSaved: payload.isSaved,
        }).filter(([, val]) => val !== undefined),
      );
      changes.curations.set(memoryId, { ...changes.curations.get(memoryId), ...definedFields });

      changes.hiddenMemories ??= [];
      if (payload.isHidden === true && !changes.hiddenMemories.includes(memoryId)) {
        changes.hiddenMemories.push(memoryId);
      } else if (payload.isHidden === false) {
        changes.hiddenMemories = changes.hiddenMemories.filter((entry) => entry !== memoryId);
      }

      return replyJson(route, applyCuration(memory, changes));
    }

    await route.fallback();
  });

  await context.route('**/api/ml-destinations/capabilities', (route) => replyJson(route, buildRenderCapabilities()));

  await context.route(EXPORTS_ROUTE_PATTERN, async (route, req) => {
    const parsedUrl = new URL(req.url());
    const pathname = parsedUrl.pathname;
    changes.exports ??= [];
    const nowIso = new Date().toISOString();

    const startMatch = pathname.match(START_EXPORT_PATTERN);
    if (startMatch && req.method() === 'POST') {
      const targetMemory = memories.find((item) => item.id === startMatch[1])!;
      const payload = (req.postDataJSON() ?? {}) as {
        format?: 'archive' | 'highlight';
        highlight?: Partial<MemoryHighlightState>;
      };
      const format = payload.format ?? 'archive';
      const activeRun = changes.exports.find(
        (run) => run.memoryId === targetMemory.id && run.format === format && ACTIVE_EXPORT_STATUSES.has(run.status),
      );
      if (activeRun) {
        return replyJson(route, activeRun, 201);
      }

      const createdRun = createExportRun(targetMemory, format, Boolean(changes.holdExports), payload.highlight, nowIso);
      changes.exports.unshift(createdRun);
      return replyJson(route, createdRun, 201);
    }

    if (pathname === '/api/memories/exports' && req.method() === 'GET') {
      const filterMemoryId = parsedUrl.searchParams.get('memoryId');
      const matchingRuns = changes.exports.filter((run) => !filterMemoryId || run.memoryId === filterMemoryId);
      return replyJson(route, matchingRuns);
    }

    const itemMatch = pathname.match(EXPORT_ITEM_PATTERN);
    const run = itemMatch ? changes.exports.find((entry) => entry.id === itemMatch[1]) : undefined;
    if (itemMatch && !run) {
      return route.fulfill({ status: 404 });
    }

    const subAction = itemMatch?.[2];
    if (run && subAction === 'cancel' && req.method() === 'POST') {
      Object.assign(run, { status: 'cancelled', isDownloadable: false, finishedAt: nowIso, updatedAt: nowIso });
      return replyJson(route, run, 201);
    }
    if (run && subAction === 'download' && req.method() === 'GET') {
      if (!run.isDownloadable) {
        return route.fulfill({ status: 400 });
      }
      return run.format === 'highlight'
        ? route.fulfill({ status: 200, contentType: 'video/mp4', body: Buffer.from('mp4') })
        : route.fulfill({ status: 200, contentType: 'application/zip', body: Buffer.from('PK') });
    }
    if (run?.highlight && subAction === 'library' && req.method() === 'POST') {
      run.highlight.savedAssetId = crypto.randomUUID();
      (changes.savedHighlights ??= []).push(run.id);
      return replyJson(route, run);
    }
    if (run && req.method() === 'GET') {
      return replyJson(route, run);
    }

    await route.fallback();
  });

  await context.route('**/api/memories/statistics*', (route) => replyJson(route, { total: memories.length }));
};
