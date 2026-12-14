import {
  TakeoutPhase,
  TakeoutState,
  type ImportConnectionResponseDto,
  type TakeoutCountsDto,
  type TakeoutItemResponseDto,
  type TakeoutResponseDto,
} from '@frameleaf/sdk';

/** Sample cloud-drive connections and runs for the FL-1016 specs, shaped as the server answers. */
export const driveConnection = (overrides: Partial<ImportConnectionResponseDto> = {}): ImportConnectionResponseDto =>
  ({
    id: 'c1',
    provider: 'dropbox',
    displayName: 'Dropbox (taylor@example.test)',
    status: 'active',
    roots: ['Photos', 'Camera Uploads'],
    dailyCheck: true,
    lastScanAt: '2026-11-14T03:10:00.000Z',
    importedItems: 6942,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-14T03:10:00.000Z',
    ...overrides,
  }) as ImportConnectionResponseDto;

export const driveCounts = (overrides: Partial<TakeoutCountsDto> = {}): TakeoutCountsDto => ({
  failed: 0,
  files: 0,
  hiddenLocked: 0,
  imported: 0,
  importing: 0,
  inTrash: 0,
  items: 0,
  matched: 0,
  matchedOriginals: 0,
  newAssets: 0,
  ready: 0,
  rejected: 0,
  review: 0,
  skipped: 0,
  suggestedPairs: 0,
  unresolvedPairs: 0,
  ...overrides,
});

export const driveRun = (
  overrides: Partial<Omit<TakeoutResponseDto, 'counts' | 'options'>> & {
    counts?: Partial<TakeoutCountsDto>;
    options?: Partial<TakeoutResponseDto['options']>;
  } = {},
): TakeoutResponseDto =>
  ({
    id: 'r1',
    name: 'Dropbox',
    state: TakeoutState.Review,
    phase: TakeoutPhase.Review,
    action: null,
    operationId: null,
    processed: 0,
    total: null,
    error: null,
    errorCode: null,
    sources: [],
    albums: [],
    options: { albums: true },
    createdAt: '2026-11-14T03:10:00.000Z',
    updatedAt: '2026-11-14T03:12:00.000Z',
    ...overrides,
    counts: driveCounts(overrides.counts),
  }) as TakeoutResponseDto;

export const driveItem = (overrides: Partial<TakeoutItemResponseDto> = {}): TakeoutItemResponseDto =>
  ({
    id: 'i1',
    path: 'Photos/IMG_2231.HEIC',
    folder: 'Photos',
    error: 'The file is damaged and can’t be opened.',
    state: 'failed',
    albums: [],
    ...overrides,
  }) as TakeoutItemResponseDto;
