import {
  StudioRenderStage,
  CloudMlJobActivityStage,
  CloudMlJobPurpose,
  CloudMlJobStage,
  MediaOperationBulkAction,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  CloudMlJobCostOutcome,
  type CloudMlJobActivityDto,
  type MediaOperationDto,
} from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  activityCompletion,
  activityCounts,
  activityEtaSeconds,
  activityInProgressCount,
  activityIndicatorState,
  activityStatusText,
  activitySettingsDetails,
  buildActivityList,
  buildFinishedRows,
  formatActivityDuration,
  formatFinishedTime,
  fromBulkOperation,
  fromDownload,
  fromMediaOperation,
  fromUpload,
  isShownAsCloudWork,
  isUnfinishedCloudWork,
  matchesActivityFilter,
  mediaOperationEdit,
  mediaOperationKindKey,
  mediaOperationPauseState,
  mediaOperationStage,
} from '$lib/frameleaf/activity';
import { activityDetailText, activityErrorText } from '$lib/frameleaf/activity-text';
import type { BulkOperationRecord } from '$lib/frameleaf/library-session';
import { UploadState } from '$lib/types';
import en from '../../../../i18n/en.json';

const operation = (overrides: Partial<MediaOperationDto> = {}): MediaOperationDto =>
  ({
    id: '0195e2a0-0000-7000-8000-000000000001',
    kind: MediaOperationKind.StudioExport,
    status: MediaOperationStatus.Rendering,
    destination: MediaOperationDestination.Local,
    destinationDetail: null,
    label: 'Summer in the Rockies',
    assetId: null,
    resultAssetId: null,
    retryOfId: null,
    projectId: null,
    revisionId: null,
    settings: { resolution: '3840×2160', format: 'MP4' },
    estimate: null,
    bulk: null,
    progress: 42,
    processedUnits: '420',
    totalUnits: '1000',
    attempt: 1,
    maxAttempts: 3,
    autoRetries: 0,
    retryAt: null,
    error: null,
    errorCode: null,
    cancelRequestedAt: null,
    cancelAcknowledgedAt: null,
    pausable: true,
    pauseRequestedAt: null,
    startedAt: '2026-09-22T09:50:00.000Z',
    finishedAt: null,
    createdAt: '2026-09-22T09:49:00.000Z',
    updatedAt: '2026-09-22T09:59:00.000Z',
    ...overrides,
  }) as MediaOperationDto;

const bulk = (overrides: Partial<BulkOperationRecord> = {}): BulkOperationRecord =>
  ({
    requestId: 'request-1',
    action: 'add-to-album',
    scope: {} as never,
    status: 'running',
    submittedTotal: 100,
    processed: 25,
    total: 100,
    succeeded: 25,
    failed: 0,
    skipped: 0,
    failures: [],
    truncated: false,
    startedAt: 1_700_000_000_000,
    ...overrides,
  }) as BulkOperationRecord;

describe('fromMediaOperation', () => {
  it('reports the destination explicitly', () => {
    expect(fromMediaOperation(operation()).destinationKey).toBe('frameleaf_activity_destination_local');
    expect(
      fromMediaOperation(operation({ destination: MediaOperationDestination.FrameleafCloud })).destinationKey,
    ).toBe('frameleaf_activity_destination_frameleaf_cloud');
    expect(fromMediaOperation(operation({ destination: MediaOperationDestination.Lan })).destinationKey).toBe(
      'frameleaf_activity_destination_lan',
    );
  });

  it('counts restored Locked items encrypted with an older key, only when there are some (FL-721)', () => {
    expect(fromMediaOperation(operation({ encryptedWithOlderKey: 3 })).encryptedWithOlderKey).toBe(3);
    expect(fromMediaOperation(operation({ encryptedWithOlderKey: 0 }))).not.toHaveProperty('encryptedWithOlderKey');
    expect(fromMediaOperation(operation({ encryptedWithOlderKey: null }))).not.toHaveProperty('encryptedWithOlderKey');
  });

  describe('Studio clip jobs that share a kind (FL-637)', () => {
    it('names a voice clean-up by its work, not by the shared captions kind', () => {
      const voice = operation({ kind: MediaOperationKind.StudioTranscription, studioWork: 'voice-cleanup' });
      expect(fromMediaOperation(voice).kindKey).toBe('frameleaf_activity_kind_studio_voice_cleanup');
      expect(mediaOperationKindKey(voice)).toBe('frameleaf_activity_kind_studio_voice_cleanup');
      expect(fromMediaOperation(operation({ kind: MediaOperationKind.StudioTranscription })).kindKey).toBe(
        'frameleaf_activity_kind_studio_transcription',
      );
      expect(mediaOperationKindKey(operation({ kind: MediaOperationKind.StudioTranscription, studioWork: null }))).toBe(
        'frameleaf_activity_kind_studio_transcription',
      );
      expect(en.frameleaf_activity_kind_studio_voice_cleanup).toBe('Clean up voice');
    });
  });

  describe('edits the server renders (FL-43)', () => {
    const edit = (value: string, overrides: Partial<MediaOperationDto> = {}) =>
      operation({ kind: MediaOperationKind.QuickEdit, settings: { edit: value }, pausable: false, ...overrides });

    it('names each edit by what was edited', () => {
      expect(fromMediaOperation(edit('photo_edit')).kindKey).toBe('frameleaf_activity_kind_photo_edit');
      expect(fromMediaOperation(edit('photo_version')).kindKey).toBe('frameleaf_activity_kind_photo_version');
      expect(fromMediaOperation(edit('video_edit')).kindKey).toBe('frameleaf_activity_kind_video_edit');
      expect(fromMediaOperation(edit('video_export')).kindKey).toBe('frameleaf_activity_kind_video_export');
      // A render worker's quick edit, or an edit this client does not know, stays "Edit".
      expect(fromMediaOperation(edit('resize')).kindKey).toBe('frameleaf_activity_kind_quick_edit');
      expect(fromMediaOperation(operation({ kind: MediaOperationKind.QuickEdit })).kindKey).toBe(
        'frameleaf_activity_kind_quick_edit',
      );
      expect(mediaOperationEdit(operation({ settings: { edit: 'photo_edit' } }))).toBeUndefined();
    });

    it('offers cancel only for a photo version, which the server stops between stages', () => {
      expect(fromMediaOperation(edit('photo_version')).canCancel).toBe(true);
      for (const value of ['photo_edit', 'video_edit', 'video_export']) {
        expect(fromMediaOperation(edit(value)).canCancel).toBe(false);
        expect(fromMediaOperation(edit(value, { status: MediaOperationStatus.Queued })).canCancel).toBe(false);
      }
    });

    it('offers retry after a failure, and after a cancel only where a cancel was possible', () => {
      for (const value of ['photo_edit', 'photo_version', 'video_edit', 'video_export']) {
        expect(fromMediaOperation(edit(value, { status: MediaOperationStatus.Failed })).canRetry).toBe(true);
        expect(fromMediaOperation(edit(value, { status: MediaOperationStatus.Completed })).canRetry).toBe(false);
      }
      expect(fromMediaOperation(edit('photo_version', { status: MediaOperationStatus.Cancelled })).canRetry).toBe(true);
      expect(fromMediaOperation(edit('video_edit', { status: MediaOperationStatus.Cancelled })).canRetry).toBe(false);
    });

    it('names a withheld Locked edit only as a Locked item', () => {
      expect(fromMediaOperation(edit('photo_edit', { label: '', withheld: true }))).toMatchObject({
        kindKey: 'frameleaf_activity_kind_photo_edit',
        titleKey: 'frameleaf_activity_title_locked_item',
        withheld: true,
        title: '',
      });
    });

    it('never spills the edit into the settings line', () => {
      expect(fromMediaOperation(edit('video_export')).details).toEqual([]);
    });
  });

  it('never marks a server job as browser-local', () => {
    expect(fromMediaOperation(operation()).browserLocal).toBe(false);
  });

  it('reads an iCloud sync as syncing, and a run waiting out a back-off as waiting rather than retrying (FL-68)', () => {
    const icloud = { kind: MediaOperationKind.IcloudSync, label: 'Personal iCloud' };
    expect(fromMediaOperation(operation(icloud))).toMatchObject({
      kindKey: 'frameleaf_activity_kind_icloud_sync',
      statusKey: 'frameleaf_activity_icloud_syncing',
    });
    const retryAt = '2026-09-22T10:05:00.000Z';
    expect(
      fromMediaOperation(operation({ ...icloud, status: MediaOperationStatus.Queued, retryAt, autoRetries: 0 }))
        .statusKey,
    ).toBe('frameleaf_activity_status_waiting');
    expect(
      fromMediaOperation(operation({ ...icloud, status: MediaOperationStatus.Queued, retryAt, autoRetries: 1 }))
        .statusKey,
    ).toBe('frameleaf_activity_status_retrying');
  });

  it('shows no bar rather than a zero bar for a queued job with nothing counted', () => {
    const item = fromMediaOperation(
      operation({ status: MediaOperationStatus.Queued, progress: 0, totalUnits: null, startedAt: null }),
    );

    expect(item.progress).toBeNull();
    expect(item.running).toBe(true);
  });

  it('offers cancel while running and retry only after a failure or cancellation', () => {
    const retryable = operation({ kind: MediaOperationKind.Restoration });
    const running = fromMediaOperation(retryable);
    expect(running).toMatchObject({ canCancel: true, canRetry: false, canDismiss: false });

    const failed = fromMediaOperation({ ...retryable, status: MediaOperationStatus.Failed });
    expect(failed).toMatchObject({ canCancel: false, canRetry: true, canDismiss: true, failed: true });

    const cancelled = fromMediaOperation({ ...retryable, status: MediaOperationStatus.Cancelled });
    expect(cancelled).toMatchObject({ canRetry: true, canDismiss: true, failed: false });

    const done = fromMediaOperation({ ...retryable, status: MediaOperationStatus.Completed });
    expect(done).toMatchObject({ canCancel: false, canRetry: false, canDismiss: true, progress: 100 });
  });

  it.each([
    MediaOperationKind.StudioExport,
    MediaOperationKind.StudioExportPublish,
    MediaOperationKind.StudioReverseConform,
    MediaOperationKind.StudioPreview,
    MediaOperationKind.StudioPreviewStream,
  ])('never offers a copied retry for a Studio job requiring fresh authorization: %s', (kind) => {
    for (const status of [MediaOperationStatus.Failed, MediaOperationStatus.Cancelled]) {
      expect(fromMediaOperation(operation({ kind, status })).canRetry).toBe(false);
    }
  });

  it('titles a deduplication plan, names it and never offers a copied retry (FL-73)', () => {
    const item = fromMediaOperation(
      operation({
        kind: MediaOperationKind.PhysicalDeduplication,
        status: MediaOperationStatus.Failed,
        label: 'PD-ABABABAB',
        settings: { planId: 'PD-ABABABAB', copies: 2, resolution: '3840×2160' },
      }),
    );

    expect(item.titleKey).toBe('frameleaf_activity_title_physical_deduplication');
    expect(item.details).toEqual(['PD-ABABABAB']);
    expect(item.canRetry).toBe(false);
    expect(item.canDismiss).toBe(true);
  });

  it('titles a job about a withheld Locked item with words of its own, never an empty name (FL-43)', () => {
    const item = fromMediaOperation(
      operation({ kind: MediaOperationKind.Restoration, label: '', withheld: true, assetId: null }),
    );

    expect(item.titleKey).toBe('frameleaf_activity_title_locked_item');
    expect(item.assetId).toBeUndefined();
  });

  it('keeps cancelling as running until the server settles it', () => {
    const item = fromMediaOperation(operation({ status: MediaOperationStatus.Cancelling }));

    expect(item.running).toBe(true);
    expect(item.finished).toBe(false);
    expect(item.tone).toBe('warning');
  });

  it('carries the server’s failure detail verbatim', () => {
    const item = fromMediaOperation(
      operation({
        status: MediaOperationStatus.Failed,
        error: 'The worker stopped responding',
        errorCode: 'worker_lost',
      }),
    );

    expect(item.error).toBe('The worker stopped responding');
    expect(item.errorCode).toBe('worker_lost');
  });

  it('reads a job waiting for its automatic retry as retrying, with the failure it retries after (FL-104)', () => {
    const item = fromMediaOperation(
      operation({
        status: MediaOperationStatus.Queued,
        autoRetries: 1,
        retryAt: '2026-09-22T10:00:30.000Z',
        error: 'The worker stopped responding',
        errorCode: 'worker_lost',
      }),
    );

    expect(item.statusKey).toBe('frameleaf_activity_status_retrying');
    expect(item.tone).toBe('warning');
    expect(item.running).toBe(true);
    expect(item.failed).toBe(false);
    expect(item.canRetry).toBe(false);
    expect(item.error).toBe('The worker stopped responding');
  });

  it.each(Object.values(MediaOperationKind))(
    'reads a %s job waiting for its automatic retry as retrying, like every other kind (FL-104)',
    (kind) => {
      const item = fromMediaOperation(
        operation({
          kind,
          status: MediaOperationStatus.Queued,
          autoRetries: 1,
          retryAt: '2026-09-22T10:00:30.000Z',
          error: 'Could not finish',
          errorCode: 'failed_once',
        }),
      );

      expect(item.statusKey).toBe('frameleaf_activity_status_retrying');
      expect(item.tone).toBe('warning');
    },
  );

  it('reads a fresh queued job as queued', () => {
    expect(fromMediaOperation(operation({ status: MediaOperationStatus.Queued })).statusKey).toBe(
      'frameleaf_activity_status_queued',
    );
  });
});

describe('Studio clip jobs that share the captions kind (FL-638)', () => {
  it('names a stabilise job Stabilise, not Captions', () => {
    const stabilise = operation({ kind: MediaOperationKind.StudioTranscription, studioWork: 'stabilise' });
    expect(fromMediaOperation(stabilise).kindKey).toBe('frameleaf_activity_kind_studio_stabilise');
    expect(mediaOperationKindKey(stabilise)).toBe('frameleaf_activity_kind_studio_stabilise');
  });

  it('keeps Captions for a transcription and the kind for an unknown or absent Studio work', () => {
    for (const studioWork of [null, undefined, 'something-new']) {
      expect(fromMediaOperation(operation({ kind: MediaOperationKind.StudioTranscription, studioWork })).kindKey).toBe(
        'frameleaf_activity_kind_studio_transcription',
      );
    }
    expect(mediaOperationKindKey({ kind: MediaOperationKind.StudioExport, studioWork: null })).toBe(
      'frameleaf_activity_kind_studio_export',
    );
  });
});

describe('durable bulk jobs', () => {
  const bulkJob = (overrides: Partial<MediaOperationDto> = {}) =>
    operation({
      kind: MediaOperationKind.Bulk,
      label: 'favorite (1200 items)',
      settings: {},
      processedUnits: '600',
      totalUnits: '1200',
      progress: 50,
      bulk: {
        action: MediaOperationBulkAction.Favorite,
        requested: 1200,
        succeeded: 590,
        failed: 0,
        skipped: 10,
        snapshotTruncated: false,
        itemsTruncated: false,
        retried: 0,
      },
      ...overrides,
    });

  it('is titled by its action and reads as running, not rendering', () => {
    const item = fromMediaOperation(bulkJob());

    expect(item.titleKey).toBe('frameleaf_bulk_favorite');
    expect(item.statusKey).toBe('frameleaf_activity_bulk_running');
    expect(item.kindKey).toBe('frameleaf_activity_kind_bulk');
    expect(item.progress).toBe(50);
    expect(item.canCancel).toBe(true);
    expect(item.canRetry).toBe(false);
  });

  it('shows counts only, never the items themselves', () => {
    const item = fromMediaOperation(bulkJob());

    expect(item.bulk).toEqual({ requested: 1200, succeeded: 590, failed: 0, skipped: 10, retried: 0 });
    expect(item.assetId).toBeUndefined();
    expect(item.details).toEqual([]);
  });

  it('offers retry for a completed job with failures inside it', () => {
    const item = fromMediaOperation(
      bulkJob({
        status: MediaOperationStatus.Completed,
        processedUnits: '1200',
        bulk: {
          action: MediaOperationBulkAction.Favorite,
          requested: 1200,
          succeeded: 1100,
          failed: 90,
          skipped: 10,
          snapshotTruncated: false,
          itemsTruncated: false,
          retried: 0,
        },
      }),
    );

    expect(item.failed).toBe(true);
    expect(item.tone).toBe('danger');
    expect(item.canRetry).toBe(true);
    expect(item.canDismiss).toBe(true);
  });

  it('offers retry for a cancelled job and not for a clean one', () => {
    expect(fromMediaOperation(bulkJob({ status: MediaOperationStatus.Cancelled })).canRetry).toBe(true);
    expect(
      fromMediaOperation(
        bulkJob({
          status: MediaOperationStatus.Completed,
          bulk: {
            action: MediaOperationBulkAction.Favorite,
            requested: 1200,
            succeeded: 1190,
            failed: 0,
            skipped: 10,
            snapshotTruncated: false,
            itemsTruncated: false,
            retried: 0,
          },
        }),
      ).canRetry,
    ).toBe(false);
  });

  it('does not offer a second cancel while one is being settled', () => {
    expect(fromMediaOperation(bulkJob({ status: MediaOperationStatus.Cancelling })).canCancel).toBe(false);
  });
});

describe('activitySettingsDetails', () => {
  it('shows only the known settings that carry a value', () => {
    expect(activitySettingsDetails({ resolution: '1920×1080', format: 'MP4', secret: 'x' })).toEqual([
      '1920×1080',
      'MP4',
    ]);
    expect(activitySettingsDetails({})).toEqual([]);
    expect(activitySettingsDetails(undefined)).toEqual([]);
  });

  it('formats an upscale factor', () => {
    expect(activitySettingsDetails({ upscale: 2 })).toEqual(['2×']);
  });
});

describe('browser-local transfers', () => {
  it('marks uploads as belonging to this tab', () => {
    const item = fromUpload({
      id: 'upload-1',
      file: { name: 'DSC_0001.ARW' } as File,
      state: UploadState.STARTED,
      progress: 63,
      startDate: 1_700_000_000_000,
    });

    expect(item).toMatchObject({ browserLocal: true, running: true, progress: 63, title: 'DSC_0001.ARW' });
    expect(item.statusKey).toBe('frameleaf_activity_upload_started');
  });

  const download = (status: 'preparing' | 'ready' | 'error', progress = 40) => ({
    name: 'Summer.zip',
    archiveName: 'Summer',
    assetIds: ['a'],
    count: 1,
    total: 10,
    received: 4,
    status,
    progress,
    buffered: status === 'ready',
  });

  it('marks downloads as belonging to this tab, with their real progress', () => {
    const item = fromDownload('key-1', download('preparing'));

    expect(item).toMatchObject({ browserLocal: true, running: true, title: 'Summer', progress: 40 });
    expect(item.statusKey).toBe('frameleaf_activity_download_running');
  });

  it('reports a ready download as done and a failed one as failed (FL-45 D-2)', () => {
    expect(fromDownload('key-1', download('ready', 100))).toMatchObject({
      finished: true,
      failed: false,
      progress: 100,
    });
    const failed = fromDownload('key-2', download('error'));
    expect(failed).toMatchObject({ finished: true, failed: true, progress: null });
    expect(failed.statusKey).toBe('frameleaf_activity_download_failed');
  });
});

describe('fromBulkOperation', () => {
  it('treats a completed run with failures as needing attention', () => {
    const item = fromBulkOperation(bulk({ status: 'completed', processed: 100, failed: 4, succeeded: 96 }));

    expect(item.finished).toBe(true);
    expect(item.failed).toBe(true);
    expect(matchesActivityFilter(item, 'done')).toBe(false);
    expect(matchesActivityFilter(item, 'failed')).toBe(true);
  });

  it('reports real progress against the frozen total', () => {
    expect(fromBulkOperation(bulk()).progress).toBe(25);
    expect(fromBulkOperation(bulk({ total: null })).progress).toBeNull();
  });
});

describe('a Studio export in Activity (FL-2511)', () => {
  const render = operation({
    id: 'render-1',
    status: MediaOperationStatus.Completed,
    settings: { resolution: '1080p', format: 'mp4-h264' },
  });
  const saved = operation({
    id: 'publish-1',
    kind: MediaOperationKind.StudioExportPublish,
    status: MediaOperationStatus.Completed,
    resultAssetId: 'film-1',
    renderOperationId: 'render-1',
    settings: { resolution: '1080p', format: 'mp4-h264' },
  });

  it('is one row, the one that knows the film', () => {
    const list = buildActivityList({ operations: [saved, render] });
    expect(list).toHaveLength(1);
    expect(list[0].id).toContain('publish-1');
  });

  it('says where the film was made, not only where it was saved', () => {
    const lan = { ...render, destination: MediaOperationDestination.Lan };
    const [elsewhere] = buildActivityList({ operations: [lan] });
    expect(buildActivityList({ operations: [saved, lan] })[0].destinationKey).toBe(elsewhere.destinationKey);
    expect(elsewhere.destinationKey).not.toBe('frameleaf_activity_destination_local');
  });

  it('says in the person’s language that the container could not draw the film', () => {
    const say = (key: string) => (en as unknown as Record<string, string>)[key];
    const error = { error: 'What the server said', errorCode: 'bundled_effects_need_gpu' };
    expect(activityErrorText(error, say)).toBe(en.frameleaf_studio_export_effects_not_drawn);
    expect(activityErrorText({ ...error, errorCode: 'bundled_no_audio' }, say)).toBe('What the server said');
  });

  it('is still listed while only the render exists', () => {
    expect(buildActivityList({ operations: [render] })).toHaveLength(1);
  });

  it('names the format as the export dialog does and leaves other details alone', () => {
    const say = (key: string) => (en as unknown as Record<string, string>)[key];
    expect(activityDetailText('mp4-h264', say)).toBe(en.frameleaf_studio_export_format_h264);
    expect(activityDetailText('1080p', say)).toBe('1080p');
    expect(activityDetailText('constructor', say)).toBe('constructor');
  });
});

describe('buildActivityList', () => {
  it('puts running work above finished work regardless of age', () => {
    const list = buildActivityList({
      operations: [
        operation({
          id: '0195e2a0-0000-7000-8000-00000000000a',
          status: MediaOperationStatus.Completed,
          startedAt: '2026-09-22T11:00:00.000Z',
        }),
        operation({
          id: '0195e2a0-0000-7000-8000-00000000000b',
          status: MediaOperationStatus.Rendering,
          startedAt: '2026-09-22T08:00:00.000Z',
        }),
      ],
    });

    expect(list.map((item) => item.running)).toEqual([true, false]);
  });

  it('drops a stopped scan once the same library has been scanned again (FL-1456)', () => {
    const scan = (id: string, label: string, status: MediaOperationStatus, createdAt: string) =>
      operation({
        id: id as never,
        kind: MediaOperationKind.LibraryScan,
        label,
        status,
        createdAt,
        errorCode: status === MediaOperationStatus.Failed ? 'library_scan_interrupted' : null,
      });
    const list = buildActivityList({
      operations: [
        scan('old', 'Family archive', MediaOperationStatus.Failed, '2026-11-10T22:34:55.000Z'),
        scan('again', 'Family archive', MediaOperationStatus.Completed, '2026-11-10T22:35:30.000Z'),
        scan('other', "Jamie's phone", MediaOperationStatus.Failed, '2026-11-10T22:34:00.000Z'),
      ],
    });

    expect(list.map((item) => item.operationId)).toEqual(expect.arrayContaining(['again', 'other']));
    expect(list).toHaveLength(2);
  });

  it('never collides ids across sources', () => {
    const list = buildActivityList({
      operations: [operation({ id: 'shared-id' as never })],
      uploads: [{ id: 'shared-id', file: { name: 'a.jpg' } as File, state: UploadState.PENDING }],
      downloads: [
        [
          'shared-id',
          {
            name: 'a.zip',
            archiveName: 'a',
            assetIds: [],
            count: 0,
            total: 1,
            received: 0,
            status: 'preparing',
            progress: 0,
            buffered: false,
          },
        ],
      ],
    });

    expect(new Set(list.map((item) => item.id)).size).toBe(3);
  });
});

describe('counts and the indicator', () => {
  const items = buildActivityList({
    operations: [
      operation({ id: '0195e2a0-0000-7000-8000-000000000011', status: MediaOperationStatus.Rendering, progress: 40 }),
      operation({ id: '0195e2a0-0000-7000-8000-000000000012', status: MediaOperationStatus.Rendering, progress: 60 }),
      operation({ id: '0195e2a0-0000-7000-8000-000000000013', status: MediaOperationStatus.Completed }),
      operation({ id: '0195e2a0-0000-7000-8000-000000000014', status: MediaOperationStatus.Failed }),
    ],
  });

  it('counts each filter', () => {
    expect(activityCounts(items)).toEqual({ all: 4, running: 2, done: 1, failed: 1 });
  });

  it('averages only the jobs that have a real figure', () => {
    expect(activityIndicatorState(items)).toEqual({ count: 2, progress: 50 });
  });

  it('reports no progress when nothing running has been counted', () => {
    const queued = buildActivityList({
      operations: [operation({ status: MediaOperationStatus.Queued, progress: 0, totalUnits: null })],
    });

    expect(activityIndicatorState(queued)).toEqual({ count: 1, progress: null });
  });

  it('is silent when nothing is running', () => {
    expect(activityIndicatorState([])).toEqual({ count: 0, progress: null });
  });

  it('runs and measures an administrator’s running background cards with the jobs', () => {
    const cards = [
      { stage: 'running', progress: 20 },
      { stage: 'queued', progress: null },
    ];
    expect(activityIndicatorState(items, cards)).toEqual({ count: 3, progress: 40 });
    expect(activityIndicatorState([], cards)).toEqual({ count: 1, progress: 20 });
  });

  it('counts running work and background cards, never paused ones (FL-2108)', () => {
    const paused = fromMediaOperation(operation({ status: MediaOperationStatus.Paused }));
    const cards = ['running', 'queued', 'paused', 'paused'].map((stage) => ({ stage }));
    expect(activityInProgressCount([...items, paused], cards)).toBe(2 + 2);
    expect(activityInProgressCount([paused], [{ stage: 'paused' }])).toBe(0);
  });
});

describe('pause and resume (FL-104)', () => {
  it('offers pause on a running pausable job and counts its work', () => {
    const item = fromMediaOperation(operation());

    expect(item).toMatchObject({ canPause: true, canResume: false, paused: false, pausePending: false });
    expect(item).toMatchObject({ done: 420, total: 1000 });
    expect(item.pauseBlockedKey).toBeUndefined();
  });

  it('reads a paused job as paused: unfinished, cancellable, resumable, not counted as running', () => {
    const item = fromMediaOperation(
      operation({ status: MediaOperationStatus.Paused, pauseRequestedAt: '2026-09-23T10:00:00.000Z' }),
    );

    expect(item).toMatchObject({
      statusKey: 'frameleaf_activity_status_paused',
      tone: 'warning',
      paused: true,
      running: false,
      finished: false,
      canResume: true,
      canPause: false,
      canCancel: true,
      canRetry: false,
      canDismiss: false,
    });
    expect(matchesActivityFilter(item, 'running')).toBe(true);
    expect(matchesActivityFilter(item, 'done')).toBe(false);
    expect(activityIndicatorState([item])).toEqual({ count: 0, progress: null });
  });

  it('reads a pause the worker has not reached as pausing, with resume to withdraw it', () => {
    const item = fromMediaOperation(operation({ pauseRequestedAt: '2026-09-23T10:00:00.000Z' }));

    expect(item).toMatchObject({
      statusKey: 'frameleaf_activity_status_pausing',
      running: true,
      pausePending: true,
      canResume: true,
      canPause: false,
    });
  });

  it('says why a job cannot pause: a one-shot kind, validating, stopping', () => {
    expect(
      mediaOperationPauseState(
        operation({ kind: MediaOperationKind.StudioPreview, pausable: false, status: MediaOperationStatus.Rendering }),
      ).pauseBlockedKey,
    ).toBe('frameleaf_running_pause_unavailable_kind');
    expect(mediaOperationPauseState(operation({ status: MediaOperationStatus.Validating })).pauseBlockedKey).toBe(
      'frameleaf_running_pause_unavailable_finishing',
    );
    expect(mediaOperationPauseState(operation({ status: MediaOperationStatus.Cancelling })).pauseBlockedKey).toBe(
      'frameleaf_running_pause_unavailable_stopping',
    );
    const completed = operation({ status: MediaOperationStatus.Completed });
    expect(mediaOperationPauseState(completed).pauseBlockedKey).toBeUndefined();
  });

  it('keeps a paused bulk job out of retry and clearing, and counts items answered of items requested', () => {
    const item = fromMediaOperation(
      operation({
        kind: MediaOperationKind.Bulk,
        status: MediaOperationStatus.Paused,
        pauseRequestedAt: '2026-09-23T10:00:00.000Z',
        processedUnits: '600',
        totalUnits: '1200',
        bulk: {
          action: MediaOperationBulkAction.Favorite,
          requested: 1200,
          succeeded: 590,
          failed: 0,
          skipped: 10,
          snapshotTruncated: false,
          itemsTruncated: false,
          retried: 0,
        },
      }),
    );

    expect(item).toMatchObject({ paused: true, canRetry: false, canDismiss: false, canCancel: true, canResume: true });
    expect(item).toMatchObject({ done: 600, total: 1200 });
  });

  it('keeps paused work up with the running work', () => {
    const list = buildActivityList({
      operations: [
        operation({
          id: '0195e2a0-0000-7000-8000-000000000021',
          status: MediaOperationStatus.Completed,
          startedAt: '2026-09-23T11:00:00.000Z',
        }),
        operation({
          id: '0195e2a0-0000-7000-8000-000000000022',
          status: MediaOperationStatus.Paused,
          startedAt: '2026-09-23T08:00:00.000Z',
        }),
      ],
    });

    expect(list.map((item) => item.statusKey)).toEqual([
      'frameleaf_activity_status_paused',
      'frameleaf_activity_status_completed',
    ]);
  });
});

describe('fromMediaOperation, Studio bundles (FL-91)', () => {
  it('offers a finished export its file and a finished import its project, and nothing before', () => {
    const exported = fromMediaOperation(
      operation({ kind: MediaOperationKind.StudioBundleExport, status: MediaOperationStatus.Completed }),
    );
    expect(exported.studioBundle).toBe('export');
    expect(exported.kindKey).toBe('frameleaf_activity_kind_studio_bundle_export');

    const imported = fromMediaOperation(
      operation({ kind: MediaOperationKind.StudioBundleImport, status: MediaOperationStatus.Completed }),
    );
    expect(imported.studioBundle).toBe('import');

    for (const status of [
      MediaOperationStatus.Rendering,
      MediaOperationStatus.Cancelled,
      MediaOperationStatus.Failed,
    ]) {
      expect(fromMediaOperation(operation({ kind: MediaOperationKind.StudioBundleExport, status })).studioBundle).toBe(
        undefined,
      );
    }
    expect(fromMediaOperation(operation({ status: MediaOperationStatus.Completed })).studioBundle).toBeUndefined();
  });
});

describe('the status line (FL-30, prototype `statusText`)', () => {
  const translate = (key: string, options?: { values?: Record<string, unknown> }) =>
    options?.values ? `${key}(${JSON.stringify(options.values)})` : key;
  const formatDuration = (seconds: number) => `${seconds}s`;
  const started = Date.parse('2026-09-22T09:50:00.000Z');
  const item = (overrides: Partial<ReturnType<typeof fromMediaOperation>> = {}) => ({
    ...fromMediaOperation(operation({ kind: MediaOperationKind.Restoration })),
    startedAt: started,
    ...overrides,
  });

  it('estimates the time left from the rate so far, and only from a measured percentage', () => {
    // 42% in 42 seconds: 58 seconds to go.
    expect(activityEtaSeconds(item({ progress: 42 }), started + 42_000)).toBe(58);
    expect(activityEtaSeconds(item({ progress: null }), started + 42_000)).toBeNull();
    expect(activityEtaSeconds(item({ progress: 0 }), started + 42_000)).toBeNull();
    expect(activityEtaSeconds(item({ running: false }), started + 42_000)).toBeNull();
    expect(activityEtaSeconds(item({ startedAt: 0 }), started + 42_000)).toBeNull();
  });

  it('reads "state · percent · about time left" while running', () => {
    const text = activityStatusText(item({ progress: 42 }), { translate, formatDuration, now: started + 42_000 });
    expect(text).toBe(
      'frameleaf_activity_status_eta({"status":"frameleaf_activity_status_rendering","progress":42,"time":"58s"})',
    );
  });

  it('reads "Paused at N%" and "Waiting for connection" while offline', () => {
    const paused = item({ paused: true, running: false, statusKey: 'frameleaf_activity_status_paused', progress: 30 });
    expect(activityStatusText(paused, { translate, formatDuration })).toBe(
      'frameleaf_activity_status_at({"status":"frameleaf_activity_status_paused","progress":30})',
    );
    expect(activityStatusText(item({ progress: 42 }), { translate, formatDuration, online: false })).toBe(
      'frameleaf_activity_status_offline_progress({"progress":42})',
    );
    // A queued job waits for the connection too.
    const queued = item({ running: false, progress: null, statusKey: 'frameleaf_activity_status_queued' });
    expect(activityStatusText(queued, { translate, formatDuration, online: false })).toBe(
      'frameleaf_activity_status_offline',
    );
  });

  it('keeps a finished state plain, but says where a cancelled job stopped', () => {
    const done = item({
      finished: true,
      running: false,
      statusKey: 'frameleaf_activity_status_completed',
      progress: 100,
    });
    expect(activityStatusText(done, { translate, formatDuration })).toBe('frameleaf_activity_status_completed');
    const cancelled = item({
      finished: true,
      running: false,
      statusKey: 'frameleaf_activity_status_cancelled',
      progress: 63,
    });
    expect(activityStatusText(cancelled, { translate, formatDuration })).toBe(
      'frameleaf_activity_status_at({"status":"frameleaf_activity_status_cancelled","progress":63})',
    );
  });

  it('formats the estimate in seconds, minutes or hours', () => {
    expect(formatActivityDuration(20, 'en')).toBe('20 seconds');
    expect(formatActivityDuration(125, 'en')).toBe('3 minutes');
    expect(formatActivityDuration(5400, 'en')).toBe('1.5 hours');
  });
});

describe('Studio renders, server estimates and completion (FL-104)', () => {
  const translate = (key: string, options?: { values?: Record<string, unknown> }) =>
    options?.values ? `${key}(${JSON.stringify(options.values)})` : key;
  const formatDuration = (seconds: number) => `${seconds}s`;

  it('carries the project of a Studio export or preview so the row can open it in Studio', () => {
    expect(
      fromMediaOperation(operation({ kind: MediaOperationKind.StudioExport, projectId: 'project-1' })).projectId,
    ).toBe('project-1');
    expect(
      fromMediaOperation(operation({ kind: MediaOperationKind.StudioExportPublish, projectId: 'project-1' })).projectId,
    ).toBe('project-1');
    expect(
      fromMediaOperation(operation({ kind: MediaOperationKind.StudioPreview, projectId: 'project-1' })).projectId,
    ).toBe('project-1');
    expect(
      fromMediaOperation(operation({ kind: MediaOperationKind.StudioPreviewStream, projectId: 'project-1' })).projectId,
    ).toBe('project-1');
    expect(
      fromMediaOperation(operation({ kind: MediaOperationKind.StudioBundleExport, projectId: 'p' })).projectId,
    ).toBe(undefined);
    expect(fromMediaOperation(operation({ kind: MediaOperationKind.StudioExport, projectId: null })).projectId).toBe(
      undefined,
    );
  });

  it("prefers the server's measured estimate and says the finished size", () => {
    const running = fromMediaOperation(
      operation({
        progress: 10,
        estimate: { seconds: 125.2, sizeBytes: '12000000', cloudCost: null },
        renderProgress: {
          stage: StudioRenderStage.Rendering,
          lastProgressAt: new Date().toISOString(),
          framesPerSecond: 25,
          remainingRenderSeconds: 125.2,
        },
      }),
    );
    expect(activityEtaSeconds(running, Date.now())).toBe(126);
    expect(running.sizeBytes).toBe(12_000_000);

    const done = fromMediaOperation(
      operation({
        status: MediaOperationStatus.Completed,
        estimate: { seconds: 0, sizeBytes: '12000000', cloudCost: null },
      }),
    );
    expect(activityStatusText(done, { translate, formatDuration, formatSize: (bytes) => `${bytes}B` })).toBe(
      'frameleaf_activity_status_done_size({"status":"frameleaf_activity_status_completed","size":"12000000B"})',
    );
    // No estimate: nothing is invented.
    expect(fromMediaOperation(operation()).estimateSeconds).toBeUndefined();
  });

  it('announces a job that finishes or fails after it was seen, never on first sight', () => {
    const running = fromMediaOperation(operation());
    const done = fromMediaOperation(operation({ status: MediaOperationStatus.Completed }));
    const failed = fromMediaOperation(operation({ status: MediaOperationStatus.Failed }));

    expect(activityCompletion(new Map(), [done])).toBeNull();
    expect(activityCompletion(new Map([[running.id, running.statusKey]]), [done])).toEqual({
      id: done.id,
      outcome: 'finished',
    });
    expect(activityCompletion(new Map([[running.id, running.statusKey]]), [failed])).toEqual({
      id: failed.id,
      outcome: 'failed',
    });
    expect(activityCompletion(new Map([[done.id, done.statusKey]]), [done])).toBeNull();
  });
});

describe('cloud backup and restore in Activity (FL-164)', () => {
  const cloud = (kind: MediaOperationKind, status: MediaOperationStatus) =>
    fromMediaOperation(operation({ kind, status, label: 'Cloud backup', settings: { bucket: 'family-backup' } }));

  it('names each kind and follows its stages from queued to done', () => {
    expect(cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Queued)).toMatchObject({
      kindKey: 'frameleaf_activity_kind_cloud_backup',
      statusKey: 'frameleaf_activity_status_queued',
      stage: 'queued',
      running: true,
    });
    expect(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Preparing)).toMatchObject({
      kindKey: 'frameleaf_activity_kind_cloud_restore',
      // one stage vocabulary (FL-162): the chip reads as the In progress group it sits in
      statusKey: 'frameleaf_activity_stage_starting',
      stage: 'starting',
      running: true,
    });
    expect(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Rendering)).toMatchObject({
      statusKey: 'frameleaf_activity_stage_running',
      stage: 'running',
      progress: 42,
      done: 420,
      total: 1000,
    });
    expect(cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Paused)).toMatchObject({
      paused: true,
      stage: 'paused',
    });
    expect(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Completed)).toMatchObject({
      finished: true,
      progress: 100,
      stage: 'done',
    });
  });

  it('is started again from Cloud backup, never copied from Activity', () => {
    expect(cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Failed).canRetry).toBe(false);
    expect(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Failed).canRetry).toBe(false);
  });

  it('belongs to the background work while unfinished, and to the person’s list once finished', () => {
    expect(isUnfinishedCloudWork(cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Rendering))).toBe(true);
    expect(isUnfinishedCloudWork(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Paused))).toBe(true);
    expect(isUnfinishedCloudWork(cloud(MediaOperationKind.CloudRestore, MediaOperationStatus.Failed))).toBe(false);
    expect(isUnfinishedCloudWork(fromMediaOperation(operation()))).toBe(false);
  });

  it('leaves the person’s list only once the background rows show that operation', () => {
    const running = cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Rendering);
    expect(isShownAsCloudWork(running, new Set([running.operationId!]))).toBe(true);
    // Status not read yet, or unavailable: the row stays where the person can see it.
    expect(isShownAsCloudWork(running, new Set())).toBe(false);
    expect(isShownAsCloudWork(running, new Set(['another-operation']))).toBe(false);
  });

  it('is not a Frameleaf Cloud job: it has no cost, and a Frameleaf Cloud job is never background work', () => {
    expect(cloud(MediaOperationKind.CloudBackup, MediaOperationStatus.Rendering).cloud).toBeUndefined();
    const mlJob = fromMediaOperation(operation({ kind: MediaOperationKind.CloudMlJob }));
    expect(mlJob.cloudWork).toBeUndefined();
    expect(isUnfinishedCloudWork(mlJob)).toBe(false);
  });
});

describe('stages and Frameleaf Cloud jobs (FL-162)', () => {
  const cloudJob = (overrides: Partial<CloudMlJobActivityDto> = {}): CloudMlJobActivityDto => ({
    activityStage: CloudMlJobActivityStage.Running,
    cloudStatus: 'running',
    model: 'Restore XL',
    modelSku: 'ms_RESTORE_XL',
    plannedWorkers: 3,
    progressUnit: 'segments',
    purpose: CloudMlJobPurpose.Restoration,
    stage: CloudMlJobStage.Full,
    workers: 3,
    cost: {
      estimatedP50Usd: 1.2,
      estimatedP90Usd: 1.6,
      holdUsd: 1.6,
      note: null,
      outcome: null,
      settledUsd: null,
      soFarUsd: 0.4,
    },
    ...overrides,
  });
  const cloudOperation = (job: CloudMlJobActivityDto, overrides: Partial<MediaOperationDto> = {}) =>
    operation({
      kind: MediaOperationKind.CloudMlJob,
      destination: MediaOperationDestination.FrameleafCloud,
      status: MediaOperationStatus.Queued,
      cloudJob: job,
      ...overrides,
    });

  it('maps a server status to the stage a person sees', () => {
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Queued }))).toBe('queued');
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Preparing }))).toBe('starting');
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Validating }))).toBe('running');
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Paused }))).toBe('paused');
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Completed }))).toBe('done');
    expect(mediaOperationStage(operation({ status: MediaOperationStatus.Cancelled }))).toBe('cancelled');
  });

  it("takes a cloud job's stage from the cloud job, not from the server's queue", () => {
    // between two reads of the cloud job the server row sits queued; the job itself is running
    const item = fromMediaOperation(cloudOperation(cloudJob()));
    expect(item.stage).toBe('running');
    expect(item.statusKey).toBe('frameleaf_activity_stage_running');
    expect(item.kindKey).toBe('frameleaf_activity_kind_cloud_restoration');
    expect(item.progress).toBe(42);
    expect(item.canRetry).toBe(false);
    expect(item.cloud).toMatchObject({
      model: 'Restore XL',
      plannedWorkers: 3,
      cost: { estimatedUsd: 1.2, estimatedHighUsd: 1.6, holdUsd: 1.6, soFarUsd: 0.4, settledUsd: null },
    });
  });

  it('shows a starting cloud job as indeterminate, never as a made-up percentage', () => {
    const item = fromMediaOperation(
      cloudOperation(cloudJob({ activityStage: CloudMlJobActivityStage.Starting, workers: 0 }), { progress: 0 }),
    );
    expect(item.stage).toBe('starting');
    expect(item.progress).toBeNull();
  });

  it('names Smooth motion jobs and carries a settled outcome', () => {
    const item = fromMediaOperation(
      cloudOperation(
        cloudJob({
          activityStage: CloudMlJobActivityStage.Failed,
          purpose: CloudMlJobPurpose.SmoothMotion,
          cost: {
            estimatedP50Usd: 0.5,
            estimatedP90Usd: 0.8,
            holdUsd: 0.8,
            note: null,
            outcome: CloudMlJobCostOutcome.NotCharged,
            settledUsd: 0,
            soFarUsd: null,
          },
        }),
        { status: MediaOperationStatus.Failed },
      ),
    );
    expect(item.kindKey).toBe('frameleaf_activity_kind_cloud_smooth_motion');
    expect(item.stage).toBe('failed');
    expect(item.canRetry).toBe(false);
    expect(item.cloud?.cost.outcome).toBe(CloudMlJobCostOutcome.NotCharged);
  });

  it('gives every other job a stage too', () => {
    expect(fromMediaOperation(operation()).stage).toBe('running');
    expect(fromMediaOperation(operation({ status: MediaOperationStatus.Failed })).stage).toBe('failed');
  });
});

describe('buildFinishedRows (FL-1388)', () => {
  const scan = (index: number, patch: Partial<MediaOperationDto> = {}) =>
    operation({
      id: `0195e2a0-0000-7000-8000-${String(index).padStart(12, '0')}`,
      kind: MediaOperationKind.MediaHealth,
      status: MediaOperationStatus.Completed,
      label: 'Scheduled library health scan',
      settings: {},
      progress: 100,
      startedAt: `2026-09-${String(index).padStart(2, '0')}T03:00:00.000Z`,
      finishedAt: `2026-09-${String(index).padStart(2, '0')}T03:12:00.000Z`,
      ...patch,
    });
  const rowsOf = (operations: MediaOperationDto[]) => buildFinishedRows(buildActivityList({ operations }));

  it('puts every run of the same job on one line, with the newest run and how many there were', () => {
    const rows = rowsOf([scan(20), scan(22), scan(21)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'job:0195e2a0-0000-7000-8000-000000000022',
      count: 3,
      at: Date.parse('2026-09-22T03:12:00.000Z'),
    });
    expect(rows[0].item.title).toBe('Scheduled library health scan');
  });

  it('keeps jobs of another name, another kind or another ending on their own lines, newest first', () => {
    const rows = rowsOf([
      scan(20),
      scan(21),
      scan(19, { label: 'Library health scan' }),
      scan(23, { kind: MediaOperationKind.LibraryScan, label: 'Scheduled library health scan' }),
      scan(22, { status: MediaOperationStatus.Cancelled }),
    ]);
    expect(rows.map(({ item, count }) => [item.kindKey, item.title, item.stage, count])).toEqual([
      ['frameleaf_activity_kind_library_scan', 'Scheduled library health scan', 'done', 1],
      ['frameleaf_activity_kind_media_health', 'Scheduled library health scan', 'cancelled', 1],
      ['frameleaf_activity_kind_media_health', 'Scheduled library health scan', 'done', 2],
      ['frameleaf_activity_kind_media_health', 'Library health scan', 'done', 1],
    ]);
  });

  it('never folds away something of a job’s own: a result, a bundle, a bulk job’s counts, a cost, a warning', () => {
    const twice = <T>(make: (index: number) => T) => [make(20), make(21)];
    const bulk = { action: MediaOperationBulkAction.Favorite, requested: 4, succeeded: 4, failed: 0, skipped: 0 };
    for (const operations of [
      twice((index) => scan(index, { kind: MediaOperationKind.Restoration, resultAssetId: `asset-${index}` })),
      twice((index) => scan(index, { kind: MediaOperationKind.StudioBundleExport })),
      twice((index) => scan(index, { kind: MediaOperationKind.Bulk, bulk } as Partial<MediaOperationDto>)),
      twice((index) => scan(index, { kind: MediaOperationKind.CloudRestore, encryptedWithOlderKey: 2 })),
    ]) {
      expect(rowsOf(operations).map(({ count }) => count)).toEqual([1, 1]);
    }
  });

  it('lists only what ended well: failures and work in progress are not lines', () => {
    const rows = rowsOf([
      scan(20),
      scan(21, { status: MediaOperationStatus.Failed, error: 'The drive is not mounted.' }),
      scan(22, { status: MediaOperationStatus.Rendering, finishedAt: null }),
      scan(23, { status: MediaOperationStatus.Paused, finishedAt: null }),
    ]);
    expect(rows.map(({ id }) => id)).toEqual(['job:0195e2a0-0000-7000-8000-000000000020']);
  });

  it('times a line by when the run ended, else when it started, and says nothing when neither is known', () => {
    const [ended] = rowsOf([scan(20)]);
    expect(ended.at).toBe(Date.parse('2026-09-20T03:12:00.000Z'));
    const [started] = rowsOf([scan(20, { finishedAt: null })]);
    expect(started.at).toBe(Date.parse('2026-09-20T03:00:00.000Z'));
    const [download] = buildFinishedRows([fromDownload('archive', { status: 'ready', progress: 100 } as never)]);
    expect(download.at).toBeNull();
  });
});

describe('formatFinishedTime (FL-1388)', () => {
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
  const now = at(10, 15);

  it('says today and yesterday by the calendar, then the date', () => {
    expect(formatFinishedTime(at(10, 3, 12), 'en-US', now)).toBe('Today, 3:12 AM');
    // Yesterday evening is yesterday, however few hours ago.
    expect(formatFinishedTime(at(9, 20, 46), 'en-US', now)).toBe('Yesterday, 8:46 PM');
    expect(formatFinishedTime(at(8, 2, 2), 'en-US', now)).toBe('Nov 8, 2:02 AM');
  });

  it('uses the reader’s language', () => {
    expect(formatFinishedTime(at(10, 3, 12), 'fr-FR', now)).toMatch(/^Aujourd’hui, 0?3:12$/);
  });
});

// FL-1409 (M7): what stopped a library scan, from the server's stable code and never from its message.
describe('a library scan that stopped early (FL-1409)', () => {
  const scan = (overrides: Partial<MediaOperationDto>) =>
    fromMediaOperation(
      operation({
        kind: MediaOperationKind.LibraryScan,
        label: 'Family archive',
        status: MediaOperationStatus.Failed,
        error: 'The library queue attempt was interrupted',
        errorCode: 'library_scan_interrupted',
        ...overrides,
      }),
    );

  it('is interrupted after a restart or a lost worker', () => {
    expect(scan({}).scan).toBe('interrupted');
    expect(scan({ errorCode: 'lease_expired' }).scan).toBe('interrupted');
  });

  it('is waiting for a drive, not interrupted, when its folder can’t be reached', () => {
    expect(scan({ errorCode: 'library_source_unavailable', error: '/mnt/archive: not found' }).scan).toBe('drive');
    expect(scan({ errorCode: 'library_source_empty' }).scan).toBe('drive');
  });

  it('is carrying on by itself while it waits for its automatic retry', () => {
    const item = scan({ status: MediaOperationStatus.Queued, autoRetries: 1, retryAt: '2026-11-10T10:00:30.000Z' });
    expect(item.scan).toBe('resuming');
    expect(item.failed).toBe(false);
  });

  it('says nothing for any other failure, or any other job', () => {
    expect(scan({ errorCode: 'library_scan_no_folders' }).scan).toBeUndefined();
    expect(scan({ kind: MediaOperationKind.MediaHealth }).scan).toBeUndefined();
    expect(scan({ status: MediaOperationStatus.Completed, errorCode: null }).scan).toBeUndefined();
  });
});
