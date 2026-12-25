import {
  ICloudMediaTypesFilter,
  ICloudQuietHoursMode,
  ICloudReviewKind,
  ICloudSyncOrder,
  MediaOperationStatus,
  type ICloudActiveTransferDto,
  type ICloudConnectionResponseDto,
  type ICloudConnectionUpdateDto,
  type ICloudInventoryResponseDto,
  type ICloudSyncRunDto,
} from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import type { Translations } from 'svelte-i18n';

/**
 * The iCloud Photos connection rules the page shows (FL-68), kept free of Svelte so they can be read
 * and tested on their own. Ported from the `ICloudPanel` of the design template's
 * `UtilitiesManager.jsx`; the server decides every one of them again, so these only keep controls
 * from being offered pointlessly.
 */

/** Connections one account may keep; the server refuses the twenty-first. */
export const ICLOUD_MAX_CONNECTIONS = 20;

/** A pending explicit choice belongs to this account, connection and presentation only. */
export const icloudWeeklyConsentIsCurrent = (
  captured: { ownerId: string; connectionId: string; generation: number },
  current: { ownerId: string; connectionId: string; generation: number },
): boolean =>
  captured.ownerId === current.ownerId &&
  captured.connectionId === current.connectionId &&
  captured.generation === current.generation;

/** D5: the staging budget is typed in decimal GB (1 GB = 1,000,000,000 bytes). */
export const GB = 1000 ** 3;
/** FL-2305: the smallest budget the form takes, a round 0.01 GB (the server's floor is 1 MiB, just below it). */
const MIN_STAGING_BYTES = 0.01 * GB;
const MAX_STAGING_BYTES = Number.MAX_SAFE_INTEGER;

/** What the connection's badge says: its account state first, then its current run. */
export type ICloudStatus =
  | 'not-connected'
  | 'connecting'
  | 'awaiting-code'
  | 'awaiting-approval'
  | 'sign-in-again'
  | 'needs-attention'
  | 'connected'
  | 'queued'
  | 'waiting'
  | 'retrying'
  | 'syncing'
  | 'pausing'
  | 'paused'
  | 'cancelling'
  | 'cancelled'
  | 'failed'
  | 'completed';

export type ICloudTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const ACTIVE_RUN_STATUSES: ReadonlySet<MediaOperationStatus> = new Set([
  MediaOperationStatus.Queued,
  MediaOperationStatus.Preparing,
  MediaOperationStatus.Rendering,
  MediaOperationStatus.Validating,
  MediaOperationStatus.Cancelling,
  MediaOperationStatus.Paused,
]);

/** A run the server is still responsible for: queued, working, stopping or paused. */
export const isActiveRun = (run: ICloudSyncRunDto | null | undefined): boolean =>
  !!run && ACTIVE_RUN_STATUSES.has(run.status);

type Connection = Pick<ICloudConnectionResponseDto, 'state' | 'authenticated' | 'run'>;

/** Apple locked the account: no sign-in can work until its owner unlocks it with Apple. Kept across a disconnect. */
export const icloudAccountLocked = (connection: Pick<ICloudConnectionResponseDto, 'lastError'>): boolean =>
  connection.lastError === 'account_locked';

/**
 * FL-2305: whether the connection can be removed as it is. One that holds no Apple session (disconnected, or never
 * signed in after Add connection) has nothing to disconnect first; one mid sign-in is left until that settles.
 */
export const icloudRemovable = (connection: Pick<ICloudConnectionResponseDto, 'state' | 'authenticated'>): boolean =>
  connection.state === 'disconnected' || (!connection.authenticated && connection.state !== 'authenticating');

export const icloudStatus = (connection: Connection): ICloudStatus => {
  switch (connection.state) {
    case 'authenticating': {
      return 'connecting';
    }
    case 'awaiting-2fa': {
      return 'awaiting-code';
    }
    case 'awaiting-device-approval': {
      return 'awaiting-approval';
    }
    case 'reauthentication-required': {
      return 'sign-in-again';
    }
    case 'disconnected': {
      return 'not-connected';
    }
    case 'error': {
      return 'needs-attention';
    }
  }
  if (!connection.authenticated) {
    return 'not-connected';
  }
  const run = connection.run;
  if (!run) {
    return 'connected';
  }
  switch (run.status) {
    case MediaOperationStatus.Queued: {
      return run.waiting ? 'waiting' : run.retrying ? 'retrying' : 'queued';
    }
    case MediaOperationStatus.Preparing:
    case MediaOperationStatus.Rendering:
    case MediaOperationStatus.Validating: {
      return run.pauseRequested ? 'pausing' : 'syncing';
    }
    case MediaOperationStatus.Paused: {
      return 'paused';
    }
    case MediaOperationStatus.Cancelling: {
      return 'cancelling';
    }
    case MediaOperationStatus.Cancelled: {
      return 'cancelled';
    }
    case MediaOperationStatus.Failed: {
      return 'failed';
    }
    case MediaOperationStatus.Completed: {
      return 'completed';
    }
  }
  return 'connected';
};

const STATUS_TONE: Record<ICloudStatus, ICloudTone> = {
  'not-connected': 'neutral',
  connecting: 'info',
  'awaiting-code': 'warning',
  'awaiting-approval': 'warning',
  'sign-in-again': 'warning',
  'needs-attention': 'danger',
  connected: 'success',
  queued: 'info',
  waiting: 'warning',
  retrying: 'warning',
  syncing: 'info',
  pausing: 'warning',
  paused: 'warning',
  cancelling: 'warning',
  cancelled: 'neutral',
  failed: 'danger',
  completed: 'success',
};

export const icloudStatusTone = (status: ICloudStatus): ICloudTone => STATUS_TONE[status];

export const icloudStatusKey = (status: ICloudStatus): Translations =>
  `frameleaf_icloud_status_${status.replaceAll('-', '_')}` as Translations;

/**
 * Which sign-in step the connection dialog asks for. The account is only ever asked for what the
 * server says is next: a password, a code, a device approval — or nothing, when it is connected. A
 * connection stopped by an error offers the password again, beside a check of the saved session.
 */
export type ICloudAuthStep = 'sign-in' | 'code' | 'approval' | 'connected';

export const icloudAuthStep = (connection: Connection): ICloudAuthStep => {
  switch (connection.state) {
    case 'awaiting-2fa': {
      return 'code';
    }
    case 'awaiting-device-approval': {
      return 'approval';
    }
    case 'connected':
    case 'paused': {
      return connection.authenticated ? 'connected' : 'sign-in';
    }
    default: {
      return 'sign-in';
    }
  }
};

/** Which run controls are offered, mirroring what the server will accept. */
export type ICloudRunControls = {
  syncNow: boolean;
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  retry: boolean;
  rescan: boolean;
};

export const icloudRunControls = (connection: Connection): ICloudRunControls => {
  const run = connection.run;
  const active = isActiveRun(run);
  const signedIn = connection.authenticated && ['connected', 'paused', 'error'].includes(connection.state);
  const resume = !!run && (run.status === MediaOperationStatus.Paused || (active && run.pauseRequested));
  return {
    syncNow: connection.authenticated && ['connected', 'paused'].includes(connection.state) && !active,
    pause:
      !!run &&
      active &&
      !run.pauseRequested &&
      [MediaOperationStatus.Queued, MediaOperationStatus.Preparing, MediaOperationStatus.Rendering].includes(
        run.status,
      ),
    resume,
    cancel: !!run && active && run.status !== MediaOperationStatus.Cancelling,
    retry:
      signedIn &&
      !active &&
      (connection.state === 'error' ||
        run?.status === MediaOperationStatus.Failed ||
        run?.status === MediaOperationStatus.Cancelled),
    rescan: signedIn && !active,
  };
};

export type ICloudLibraryTotals = {
  photos: number;
  videos: number;
  hidden: number;
  total: number;
  done: number;
  found: boolean;
};

/** Progress of the current run, or null when nothing has been counted yet (no bar beats a stuck bar). */
export const icloudRunProgress = (
  run: ICloudSyncRunDto | null | undefined,
  totals?: ICloudLibraryTotals | null,
): number | null => {
  if (!run) {
    return null;
  }
  if (run.status === MediaOperationStatus.Completed) {
    return 100;
  }
  if (totals && totals.total > 0) {
    return Math.min(100, Math.max(0, Math.round((totals.done / totals.total) * 100)));
  }
  if (!run.totalUnits) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round(run.progress)));
};

/** Human-readable decimal byte size for live transfer progress (matching GB = 1000^3). */
export const formatTransferBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1000 && unitIndex < units.length - 1) {
    value /= 1000;
    unitIndex++;
  }
  const decimals = unitIndex === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
};

export const formatTransferRate = (bytesPerSec: number): string => `${formatTransferBytes(bytesPerSec)}/s`;

/** Compact human-readable duration for live transfer ETA and bridge uptime (e.g. `< 1m`, `14m`, `2h 5m`, `1d 3h`). */
export const formatTransferEta = (seconds: number | null | undefined): string => {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return '';
  }
  const rounded = Math.ceil(seconds);
  if (rounded < 60) {
    return '< 1m';
  }
  const totalMinutes = Math.ceil(rounded / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
};

export const icloudTransferPercent = (
  transfer: Pick<ICloudActiveTransferDto, 'bytesReceived' | 'expectedSize'>,
): number | null => {
  if (!Number.isFinite(transfer.expectedSize) || transfer.expectedSize <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((transfer.bytesReceived / transfer.expectedSize) * 100)));
};

/**
 * FL-1955: the iCloud library's totals, as iCloud gave them when the sync started, and how far the run has got
 * against them: while it is still finding photos (`found`), the ones it found; after that, the ones that are here.
 * Null when the server has no totals (a bridge from before them, iCloud could not count, or an album selection).
 */
export const icloudLibraryTotals = (
  counts: Record<string, number>,
  run: ICloudSyncRunDto | null | undefined,
): ICloudLibraryTotals | null => {
  const read = (key: string) => (Number.isSafeInteger(counts[key]) && counts[key] >= 0 ? counts[key] : null);
  const [photos, videos, hidden] = [read('libraryPhotos'), read('libraryVideos'), read('libraryHidden')];
  if (photos === null || videos === null || hidden === null) {
    return null;
  }
  const listed = read('libraryItemsFound');
  // Apple's count index can under-report large libraries relative to actual listed CPLAsset records;
  // use the larger of the two so progress never clamps at 100% while listed items remain pending.
  const total = Math.max(photos + videos + hidden, listed ?? 0);
  const found = isActiveRun(run) && read('libraryListing') === 1;
  const done = Math.min(total, read(found ? 'libraryItemsFound' : 'libraryItemsHere') ?? 0);
  return { photos, videos, hidden, total, done, found };
};

/* ------------------------------------------------------------------ */
/* Sync preferences                                                    */
/* ------------------------------------------------------------------ */

/**
 * The editable preferences. Numbers stay as typed text until saved so a half-typed value is never
 * silently coerced; `librariesAll` is the server's empty list, which also takes in libraries that
 * appear later.
 */
export type ICloudDraft = {
  label: string;
  librariesAll: boolean;
  libraries: string[];
  albums: string[];
  includeEdits: boolean;
  intervalHours: string;
  /** FL-539: "By itself" (in the overnight run) or "Only when I ask". */
  automatic: boolean;
  concurrency: string;
  stagingGb: string;
  maxBandwidthMbps: string;
  syncOrder: ICloudSyncOrder;
  mediaTypes: ICloudMediaTypesFilter;
  startDate: string;
  endDate: string;
  maxFileSizeMb: string;
  quietHoursEnabled: boolean;
  quietHoursMode: ICloudQuietHoursMode;
  quietHoursStartHour: string;
  quietHoursEndHour: string;
  quietHoursTimezone: string;
  quietHoursThrottleMbps: string;
  importPeopleNames: boolean;
  loadedImportPeopleNames: boolean;
};

const defaultBrowserTimeZone = (): string => {
  try {
    return DateTime.local().zoneName || 'UTC';
  } catch {
    return 'UTC';
  }
};

/**
 * Bytes as GB text, to the form's 0.01 GB step: the server's default of 20 GiB reads 21.47, not 21.47483648
 * (FL-2335). An unchanged field is compared as this text, so the stored bytes are kept exactly.
 */
export const formatGb = (bytes: number) =>
  String(bytes > 0 ? Math.max(MIN_STAGING_BYTES / GB, Math.round((bytes / GB) * 100) / 100) : 0);

export const icloudDraft = (connection: Pick<ICloudConnectionResponseDto, 'label' | 'config'>): ICloudDraft => ({
  label: connection.label,
  librariesAll: connection.config.libraries.length === 0,
  libraries: [...connection.config.libraries],
  albums: [...connection.config.albums],
  includeEdits: connection.config.includeEdits,
  intervalHours: String(connection.config.intervalHours),
  automatic: connection.config.automatic ?? true,
  concurrency: String(connection.config.concurrency),
  stagingGb: formatGb(connection.config.stagingBytes),
  maxBandwidthMbps: connection.config.maxBandwidthMbps ? String(connection.config.maxBandwidthMbps) : '',
  syncOrder: connection.config.syncOrder ?? ICloudSyncOrder.OldestFirst,
  mediaTypes: connection.config.mediaTypes ?? ICloudMediaTypesFilter.All,
  startDate: connection.config.startDate ?? '',
  endDate: connection.config.endDate ?? '',
  maxFileSizeMb: connection.config.maxFileSizeMb ? String(connection.config.maxFileSizeMb) : '',
  quietHoursEnabled: connection.config.quietHours?.enabled ?? false,
  quietHoursMode: connection.config.quietHours?.mode ?? ICloudQuietHoursMode.Throttle,
  quietHoursStartHour: String(connection.config.quietHours?.startHour ?? 8),
  quietHoursEndHour: String(connection.config.quietHours?.endHour ?? 22),
  quietHoursTimezone: connection.config.quietHours?.timezone ?? defaultBrowserTimeZone(),
  quietHoursThrottleMbps: connection.config.quietHours?.throttleMbps
    ? String(connection.config.quietHours.throttleMbps)
    : '',
  importPeopleNames: connection.config.importPeopleNames ?? false,
  loadedImportPeopleNames: connection.config.importPeopleNames ?? false,
});

/** A draft for no connection, so the page never has to carry an optional one. */
export const icloudBlankDraft = (): ICloudDraft => ({
  label: '',
  librariesAll: true,
  libraries: [],
  albums: [],
  includeEdits: true,
  intervalHours: '24',
  automatic: true,
  concurrency: '10',
  stagingGb: '20',
  maxBandwidthMbps: '',
  syncOrder: ICloudSyncOrder.OldestFirst,
  mediaTypes: ICloudMediaTypesFilter.All,
  startDate: '',
  endDate: '',
  maxFileSizeMb: '',
  quietHoursEnabled: false,
  quietHoursMode: ICloudQuietHoursMode.Throttle,
  quietHoursStartHour: '8',
  quietHoursEndHour: '22',
  quietHoursTimezone: defaultBrowserTimeZone(),
  quietHoursThrottleMbps: '',
  importPeopleNames: false,
  loadedImportPeopleNames: false,
});

export const isLibrarySelected = (draft: ICloudDraft, id: string) => draft.librariesAll || draft.libraries.includes(id);

/**
 * Toggle one library. Unchecking one of "all" makes the rest explicit; checking the last missing one
 * returns to "all". An empty explicit selection is allowed here and refused by validation, as in the
 * design, rather than silently meaning every library.
 */
export const toggleLibrary = (draft: ICloudDraft, id: string, available: string[]): ICloudDraft => {
  const current = draft.librariesAll ? available : draft.libraries;
  const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
  const all = available.length > 0 && available.every((value) => next.includes(value));
  return { ...draft, librariesAll: all, libraries: all ? [] : next };
};

export const toggleAlbum = (draft: ICloudDraft, id: string): ICloudDraft => ({
  ...draft,
  albums: draft.albums.includes(id) ? draft.albums.filter((value) => value !== id) : [...draft.albums, id],
});

/** FL-1724: matches the server's per-connection limit. */
export const ICLOUD_MAX_CONCURRENCY = 100;
/** Per-connection download bandwidth limit ceiling in Mbps (10 Gbps). */
export const ICLOUD_MAX_BANDWIDTH_MBPS = 10_000;
/** Optional single-file size filter ceiling in decimal MB (1 TB). */
export const ICLOUD_MAX_FILE_SIZE_MB = 1_000_000;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const integerIn = (value: string, min: number, max: number) => {
  const number = Number(value);
  return value.trim() !== '' && Number.isSafeInteger(number) && number >= min && number <= max;
};

export type ICloudDraftProblem =
  | 'label'
  | 'libraries'
  | 'interval'
  | 'concurrency'
  | 'staging'
  | 'bandwidth'
  | 'dateRange'
  | 'maxFileSize'
  | 'quietHours';

/** Every problem with the draft, in the order the form shows its fields. Empty means it can be saved. */
export const icloudDraftProblems = (draft: ICloudDraft): ICloudDraftProblem[] => {
  const problems: ICloudDraftProblem[] = [];
  const label = draft.label.trim();
  if (label.length === 0 || label.length > 100) {
    problems.push('label');
  }
  if (!draft.librariesAll && draft.libraries.length === 0) {
    problems.push('libraries');
  }
  if (!integerIn(draft.intervalHours, 1, 8760)) {
    problems.push('interval');
  }
  if (!integerIn(draft.concurrency, 1, ICLOUD_MAX_CONCURRENCY)) {
    problems.push('concurrency');
  }
  const gb = Number(draft.stagingGb);
  if (
    draft.stagingGb.trim() === '' ||
    !Number.isFinite(gb) ||
    gb * GB < MIN_STAGING_BYTES ||
    gb * GB > MAX_STAGING_BYTES
  ) {
    problems.push('staging');
  }
  if (draft.maxBandwidthMbps.trim() !== '' && !integerIn(draft.maxBandwidthMbps, 1, ICLOUD_MAX_BANDWIDTH_MBPS)) {
    problems.push('bandwidth');
  }
  const startDate = draft.startDate.trim();
  const endDate = draft.endDate.trim();
  if (
    (startDate !== '' && !ISO_DATE_RE.test(startDate)) ||
    (endDate !== '' && !ISO_DATE_RE.test(endDate)) ||
    (startDate !== '' && endDate !== '' && startDate > endDate)
  ) {
    problems.push('dateRange');
  }
  if (draft.maxFileSizeMb.trim() !== '' && !integerIn(draft.maxFileSizeMb, 1, ICLOUD_MAX_FILE_SIZE_MB)) {
    problems.push('maxFileSize');
  }
  if (
    draft.quietHoursEnabled &&
    (!integerIn(draft.quietHoursStartHour, 0, 23) ||
      !integerIn(draft.quietHoursEndHour, 0, 23) ||
      draft.quietHoursTimezone.trim().length === 0 ||
      draft.quietHoursTimezone.trim().length > 100 ||
      (draft.quietHoursMode === ICloudQuietHoursMode.Throttle &&
        draft.quietHoursThrottleMbps.trim() !== '' &&
        !integerIn(draft.quietHoursThrottleMbps, 1, ICLOUD_MAX_BANDWIDTH_MBPS)))
  ) {
    problems.push('quietHours');
  }
  return problems;
};

/**
 * The update to send. An album of a library that is no longer selected is dropped, since it would
 * no longer be read (a Shared Album, which has no library, stays); the staging budget keeps its exact bytes when the GiB text was not changed.
 */
export const icloudDraftUpdate = (
  draft: ICloudDraft,
  connection: Pick<ICloudConnectionResponseDto, 'config'>,
  inventory?: Pick<ICloudInventoryResponseDto, 'albums'>,
): ICloudConnectionUpdateDto => {
  const libraries = draft.librariesAll ? [] : [...draft.libraries];
  const albums =
    inventory && libraries.length > 0
      ? draft.albums.filter((id) => {
          const album = inventory.albums.find((candidate) => candidate.id === id);
          // a Shared Album belongs to no library, so choosing libraries never drops it
          return !album || !!album.shared || libraries.includes(album.libraryId);
        })
      : [...draft.albums];
  const stagingBytes =
    draft.stagingGb === formatGb(connection.config.stagingBytes)
      ? connection.config.stagingBytes
      : Math.min(MAX_STAGING_BYTES, Math.max(MIN_STAGING_BYTES, Math.round(Number(draft.stagingGb) * GB)));
  const maxBandwidthMbps = draft.maxBandwidthMbps.trim() === '' ? null : Number(draft.maxBandwidthMbps);
  const startDate = draft.startDate.trim() === '' ? null : draft.startDate.trim();
  const endDate = draft.endDate.trim() === '' ? null : draft.endDate.trim();
  const maxFileSizeMb = draft.maxFileSizeMb.trim() === '' ? null : Number(draft.maxFileSizeMb);
  const quietHoursThrottleMbps =
    draft.quietHoursThrottleMbps.trim() === '' ? null : Number(draft.quietHoursThrottleMbps);
  const quietHours = draft.quietHoursEnabled
    ? {
        enabled: true,
        startHour: Number(draft.quietHoursStartHour),
        endHour: Number(draft.quietHoursEndHour),
        timezone: draft.quietHoursTimezone.trim() || 'UTC',
        mode: draft.quietHoursMode,
        throttleMbps: draft.quietHoursMode === ICloudQuietHoursMode.Throttle ? quietHoursThrottleMbps : null,
      }
    : null;
  return {
    label: draft.label.trim(),
    config: {
      libraries,
      albums,
      includeEdits: draft.includeEdits,
      intervalHours: Number(draft.intervalHours),
      automatic: draft.automatic,
      concurrency: Number(draft.concurrency),
      stagingBytes,
      maxBandwidthMbps,
      syncOrder: draft.syncOrder,
      mediaTypes: draft.mediaTypes,
      startDate,
      endDate,
      maxFileSizeMb,
      quietHours,
      // Omit when unchanged so saving unrelated settings in a stale tab preserves a newer People import choice.
      ...(draft.importPeopleNames !== draft.loadedImportPeopleNames && { importPeopleNames: draft.importPeopleNames }),
    },
  };
};

/* ------------------------------------------------------------------ */
/* Reconciliation                                                      */
/* ------------------------------------------------------------------ */

export type ICloudSummary = {
  imported: number;
  matched: number;
  repaired: number;
  review: number;
  skipped: number;
  failed: number;
  sourceRemoved: number;
  discovered: number;
};

/** The reconciliation line: counts the server saved, never estimated here. */
export const icloudSummary = (counts: Record<string, number>): ICloudSummary => {
  const count = (key: string) => (Number.isFinite(counts[key]) ? counts[key] : 0);
  return {
    imported: count('imported'),
    matched: count('reused'),
    repaired: count('repaired-missing') + count('repaired-corrupt'),
    review: count('needs-review'),
    skipped: count('unsupported') + count('preserve-trashed'),
    failed: count('failed'),
    sourceRemoved: count('source_removed'),
    discovered: count('discoveredLogicalAssets'),
  };
};

type ReviewItem = ICloudInventoryResponseDto['review'][number];

const REASON_KEYS: Record<string, string> = {
  multiple_content_matches: 'ambiguous_match',
  saved_checksum_conflict: 'ambiguous_match',
  mapped_asset_identity_changed: 'ambiguous_match',
  reserved_import_content_match: 'ambiguous_match',
  media_type_mismatch: 'unsupported',
  media_type_unsupported: 'unsupported',
  no_original_or_render_descriptor: 'unsupported',
  quota_exceeded: 'quota',
  retained_edit_limit: 'edit_limit',
  destination_not_active: 'kept_trashed',
  live_photo_identity_conflict: 'live_photo',
  local_live_photo_override: 'live_photo',
  motion_visibility_override: 'live_photo',
  motion_has_manual_membership: 'live_photo',
  local_stack_membership_override: 'stack',
  manual_stack_conflict: 'stack',
  source_stack_removed: 'stack',
  source_stack_provenance_conflict: 'stack',
  shared_edit_primary_ambiguous: 'stack',
  source_metadata_conflict: 'metadata',
  source_metadata_family_too_large: 'metadata',
  owner_skipped: 'owner_skipped',
};

/** A plain explanation of one finding: by its reason when known, else by what kind of finding it is. */
export const icloudReviewReasonKey = (item: Pick<ReviewItem, 'kind' | 'reason'>): Translations => {
  if (item.kind === ICloudReviewKind.SourceRemoved) {
    return 'frameleaf_icloud_reason_source_removed';
  }
  if (item.kind === ICloudReviewKind.KeptTrashed) {
    return 'frameleaf_icloud_reason_kept_trashed';
  }
  const known = item.reason ? REASON_KEYS[item.reason] : undefined;
  if (known) {
    return `frameleaf_icloud_reason_${known}` as Translations;
  }
  return `frameleaf_icloud_reason_kind_${item.kind.replaceAll('-', '_')}` as Translations;
};

const OUTCOME_KEYS: Record<string, string> = {
  imported: 'imported',
  reused: 'matched',
  'repaired-missing': 'repaired_missing',
  'repaired-corrupt': 'repaired_corrupt',
};

export const icloudOutcomeKey = (outcome: string): Translations =>
  `frameleaf_icloud_outcome_${OUTCOME_KEYS[outcome] ?? 'other'}` as Translations;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

const ERROR_KEYS: Record<string, string> = {
  two_factor_required: 'two_factor_required',
  device_approval_required: 'device_approval_required',
  reauthentication_required: 'reauthentication_required',
  account_locked: 'account_locked',
  icloud_authenticating: 'authenticating',
  icloud_sign_in_required: 'sign_in_required',
  icloud_disconnected: 'disconnected',
  rate_limited: 'rate_limited',
  icloud_transport_failed: 'provider_unavailable',
  icloud_transport_timeout: 'provider_unavailable',
  invalid_change_token: 'change_token',
  resource_changed: 'resource_changed',
  staging_retained_capacity: 'staging_full',
  staging_disk_full: 'staging_full',
  icloud_finalization_failed: 'finalization',
  icloud_disabled: 'disabled',
  icloud_bridge_configuration_invalid: 'configuration',
  icloud_secrets_not_configured: 'configuration',
  icloud_secrets_invalid: 'configuration',
  staging_not_configured: 'configuration',
  staging_permissions_invalid: 'staging_permissions',
  staging_overlaps_library: 'configuration',
  staging_symlink: 'configuration',
  icloud_admin_limit_exceeded: 'admin_limit',
  icloud_auth_rate_limited: 'auth_rate_limited',
  icloud_requires_https: 'requires_https',
  icloud_run_active: 'run_active',
  icloud_no_active_run: 'no_active_run',
  icloud_run_not_pausable: 'no_active_run',
  icloud_connection_limit: 'connection_limit',
  icloud_remove_in_flight: 'remove_in_flight',
  icloud_disconnect_first: 'disconnect_first',
  icloud_connection_unavailable: 'connection_unavailable',
  icloud_sync_stalled: 'stalled',
  icloud_uploads_paused: 'uploads_paused',
  icloud_invalid_date_range: 'invalid_date_range',
  icloud_invalid_timezone: 'invalid_timezone',
  icloud_queue_item_not_found: 'queue_item_not_found',
};

/** A stable server code as a translated message; anything unknown reads as a general failure. */
export const icloudErrorKey = (code: string | null | undefined): Translations =>
  `frameleaf_icloud_error_${(code && ERROR_KEYS[code]) || 'generic'}` as Translations;

/** FL-1956: what an iCloud Shared Album's line says: one this account made, one it joined, or one that ended. */
export const icloudSharedKey = (shared: string | undefined) =>
  shared === 'made'
    ? 'frameleaf_album_icloud_shared_made'
    : shared === 'joined'
      ? 'frameleaf_album_icloud_shared_joined'
      : shared === 'ended'
        ? 'frameleaf_album_icloud_shared_ended'
        : undefined;
