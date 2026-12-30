import {
  createStudioExport,
  createStudioExportBatch,
  exportStudioProjectBundle,
  getMediaOperation,
  getStudioExports,
  listMlDestinations,
  LookWorkspace,
  MediaOperationDestination,
  MlDestinationKind,
  StudioExportSubtitleMode,
  updateStudioProject,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { beforeNavigate, goto } from '$app/navigation';
import { look } from '$lib/frameleaf/look.svelte';
import { studioCaptionExportSidecars } from '$lib/frameleaf/studio/caption-languages';
import { createStudioCommandEnvelope } from '$lib/frameleaf/studio/commands';
import { emptyStudioCapabilities } from '$lib/frameleaf/studio/host-contract';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
import { downloadBlob } from '$lib/utils';
import { deferredPromise } from '@test-data/deferred';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import type { PageData } from './$types';
import StudioPage from './+page.svelte';

const harness = vi.hoisted(() => ({
  exportDialog: undefined as
    | {
        onExport: (choice: object) => Promise<void>;
        open?: boolean;
        retryPending?: boolean;
        deliveryResults?: { queued: boolean }[];
      }
    | undefined,
  host: undefined as
    | {
        services: {
          requestExport: () => void;
          requestRestore: (assetId: string | null) => void;
          setDirty: (dirty: boolean) => void;
          submitCommands: (envelopes: object[]) => Promise<{ status: string }[]>;
          startCloudCaptions: (request: object) => Promise<{ id: string; clipId: string } | null>;
        };
        onExport?: () => void;
        onOpenExport?: () => void;
        exportJob?: { status: string; resultAssetId: string | null } | null;
        restoreRequest?: { assetId: string | null } | null;
        banner?: unknown;
      }
    | undefined,
  /** The Cloud price dialog on show. */
  cloudJob: undefined as
    { open: boolean; summary: string; onSubmitted: (job: object) => void; onDismissed: () => void } | undefined,
  bundleDialog: undefined as { onConfirm: (includeMedia: boolean) => void } | undefined,
  /** The capabilities the host reports, once set. */
  capabilities: undefined as object | undefined,
  previewRequest: vi.fn(),
  hasDraft: false,
  /** Runs inside the session's flush; may change the session state it is given. */
  flush: undefined as undefined | ((state: Record<string, unknown>) => Promise<void>),
  /** The live session: its state and the page's change callback. */
  session: undefined as undefined | { state: Record<string, unknown>; onChange: (state: object) => void },
}));

vi.mock('$app/navigation', () => ({ beforeNavigate: vi.fn(), goto: vi.fn(), replaceState: vi.fn() }));
vi.mock('$lib/components/shared-components/navigation-bar/NavigationBar.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/frameleaf/StudioHost.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof harness.host>) => {
    harness.host = props;
  },
}));
vi.mock('$lib/components/frameleaf/StudioBundleExportDialog.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof harness.bundleDialog>) => {
    harness.bundleDialog = props;
  },
}));
vi.mock('$lib/components/frameleaf/StudioExportDialog.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof harness.exportDialog>) => {
    harness.exportDialog = props;
  },
}));
vi.mock('$lib/components/frameleaf/cloud/CloudJobDialog.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof harness.cloudJob>) => {
    harness.cloudJob = props;
  },
}));
vi.mock('$lib/frameleaf/studio/frame-engine', () => ({ registerFrameStudioEngine: vi.fn() }));
vi.mock('$lib/frameleaf/studio/engine-loader', () => ({
  loadStudioEngine: vi.fn().mockResolvedValue({ status: 'unavailable' }),
  pinnedFreecutRevision: 'test',
}));
vi.mock('$lib/frameleaf/studio/capabilities', () => ({
  createStudioHostRefresh: ({ onChange }: { onChange: (snapshot: object) => void }) => ({
    refresh: vi.fn(async () => {
      if (harness.capabilities) {
        onChange({ capabilities: harness.capabilities, renderEvidence: [] });
      }
    }),
    invalidate: vi.fn(),
    dispose: vi.fn(),
  }),
}));
vi.mock('$lib/frameleaf/studio/workspace', () => ({
  loadStudioWorkspace: vi.fn().mockResolvedValue(undefined),
  saveStudioWorkspaceLayout: vi.fn(),
}));
vi.mock('$lib/frameleaf/studio/preview-transport', () => ({
  createStudioPreviewTransport: () => ({ request: harness.previewRequest }),
}));
vi.mock('$lib/frameleaf/studio/preview-stream-transport', () => ({ createStudioPreviewStreamTransport: () => ({}) }));
vi.mock('$lib/frameleaf/studio/project-imports', () => ({
  createStudioRetentionApi: vi.fn(() => ({})),
  loadStudioProjectImports: vi.fn().mockResolvedValue([]),
  uploadStudioProjectImport: vi.fn(),
}));
vi.mock('$lib/frameleaf/studio/import-retention', () => ({
  onStudioImportSessionRetired: () => () => {},
  reconcileRetainedImports: vi.fn().mockResolvedValue({ items: [] }),
  retireStudioImportSessions: vi.fn(),
  submitRetainedImport: vi.fn(),
}));
vi.mock('$lib/frameleaf/studio/project-session', () => ({
  STUDIO_DRAFT_PROJECT_ID: 'draft',
  isEmptyStudioExport: () => false,
  studioProjectSize: () => null,
  createStudioProjectSession: (options: { onChange: (state: object) => void }) => {
    const state = {
      project: {
        id: 'project-1',
        name: 'Trip',
        revision: 3,
        graphDigest: null,
        leaseEpoch: 1,
        leaseExpiresAt: null,
        graph: null,
        hasLease: true,
      },
      status: 'saved',
      access: 'owner',
      hasDraft: harness.hasDraft,
    };
    harness.session = { state, onChange: options.onChange };
    return {
      state,
      open: vi.fn(async () => options.onChange(state)),
      dispose: vi.fn(async () => {}),
      flush: vi.fn(async () => {
        state.hasDraft = false;
        await harness.flush?.(state);
        options.onChange({ ...state });
      }),
      comments: vi.fn().mockResolvedValue({ items: [] }),
      setOnline: vi.fn(),
    };
  },
}));
vi.mock('@frameleaf/sdk', async (original) => ({
  ...(await original<object>()),
  createStudioExport: vi.fn(),
  createStudioExportBatch: vi.fn(),
  getMediaOperation: vi.fn(),
  getStudioExports: vi.fn(),
  listMlDestinations: vi.fn(),
  estimateStudioTranscription: vi.fn().mockRejectedValue(new Error('not priced here')),
  exportStudioProjectBundle: vi.fn(),
  updateStudioProject: vi.fn(),
  isHttpError: (error: unknown) => error instanceof Error && 'status' in error,
}));

vi.mock('$lib/utils', async (original) => ({
  ...(await original<object>()),
  downloadBlob: vi.fn(),
}));
vi.mock('$lib/frameleaf/studio/caption-languages', async (original) => ({
  ...(await original<object>()),
  studioCaptionExportSidecars: vi.fn().mockReturnValue([{ language: 'fr', srt: 'French captions' }]),
}));

const data = {
  projectId: 'project-1',
  assets: [],
  restoredVersions: [],
  returnTo: null,
  at: null,
  unavailableAssetCount: 0,
  meta: { title: 'Studio' },
} as unknown as PageData;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('stops following an export once the page is gone, even with a status read in flight', async () => {
  vi.useFakeTimers();
  authManager.setUser(userAdminFactory.build());
  const running = { id: 'op-1', status: 'running' };
  const inFlight = deferredPromise<typeof running>();
  vi.mocked(createStudioExport).mockResolvedValue({ operation: running } as never);
  vi.mocked(getMediaOperation)
    .mockReturnValueOnce(inFlight.promise as never)
    .mockResolvedValue(running as never);

  const view = render(StudioPage, { data });
  await vi.advanceTimersByTimeAsync(0);
  await tick();
  await harness.exportDialog!.onExport({});
  await vi.advanceTimersByTimeAsync(1000);
  expect(getMediaOperation).toHaveBeenCalledTimes(1);

  view.unmount();
  inFlight.resolve(running);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(getMediaOperation).toHaveBeenCalledTimes(1);
});

it('opens the finished film, which only the export knows and not the render it followed (FL-2511)', async () => {
  vi.useFakeTimers();
  authManager.setUser(userAdminFactory.build());
  const rendered = { id: 'op-1', status: 'completed', projectId: 'project-1', resultAssetId: null };
  const version = { renderOperationId: 'op-1', state: 'staged', resultAssetId: null };
  vi.mocked(createStudioExport).mockResolvedValue({ operation: { ...rendered, status: 'rendering' } } as never);
  vi.mocked(getMediaOperation).mockResolvedValue(rendered as never);
  vi.mocked(getStudioExports)
    .mockResolvedValueOnce({ items: [version] } as never)
    .mockResolvedValue({ items: [{ ...version, state: 'published', resultAssetId: 'film-1' }] } as never);
  const view = render(StudioPage, { data });
  await vi.advanceTimersByTimeAsync(0);
  await tick();
  await harness.exportDialog!.onExport({});
  await vi.advanceTimersByTimeAsync(1000);
  // Rendered, still being saved: not called ready yet.
  expect(harness.host!.exportJob).toMatchObject({ status: 'validating' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(harness.host!.exportJob).toMatchObject({ status: 'completed', resultAssetId: 'film-1' });
  harness.host!.onOpenExport!();
  expect(goto).toHaveBeenCalledWith(expect.stringContaining('film-1'));
  view.unmount();
});

it('restores the clip chosen in the editor, else the one it last showed (FL-2511)', async () => {
  authManager.setUser(userAdminFactory.build());
  render(StudioPage, { data });
  await vi.waitFor(() => expect(harness.host).toBeDefined());
  harness.host!.services.requestRestore('clip-2');
  await tick();
  expect(harness.host!.restoreRequest).toMatchObject({ assetId: 'clip-2' });
  harness.host!.services.requestRestore(null);
  await tick();
  expect(harness.host!.restoreRequest).toMatchObject({ assetId: 'clip-2' });
  harness.host!.services.requestRestore('clip-3');
  await tick();
  expect(harness.host!.restoreRequest).toMatchObject({ assetId: 'clip-3' });
});

it('asks for import notes only when the project came from another editor (FL-2118)', async () => {
  authManager.setUser(userAdminFactory.build());
  render(StudioPage, { data });
  await vi.waitFor(() => expect(harness.session).toBeDefined());
  await tick();
  expect(harness.host!.banner).toBeUndefined();

  harness.session!.onChange({ ...harness.session!.state, importedFromEditor: true });
  await tick();
  expect(harness.host!.banner).toBeDefined();
});

it('counts as a visit to Studio in 2.0, where an open project has no top bar to note it (FL-2499)', async () => {
  const note = vi.spyOn(look, 'noteUsed').mockReturnValue(undefined);
  const isV2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(false);
  authManager.setUser(userAdminFactory.build());
  render(StudioPage, { data }).unmount();
  expect(note).not.toHaveBeenCalled();
  isV2.mockReturnValue(true);
  const view = render(StudioPage, { data });
  await tick();
  expect(note).toHaveBeenCalledExactlyOnceWith(LookWorkspace.Studio);
  view.unmount();
  vi.restoreAllMocks();
});

it('offers a refused cover again after a look at another tab, each time with a deadline', async () => {
  const beach = '00000000-0000-4000-8000-00000000000b';
  vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  vi.mocked(updateStudioProject).mockRejectedValue(Object.assign(new Error('in the trash'), { status: 400 }));
  authManager.setUser(userAdminFactory.build());
  const view = render(StudioPage, { data });
  await vi.waitFor(() => expect(harness.session).toBeDefined());
  const { state, onChange } = harness.session!;
  const graph = { timeline: { items: [{ type: 'image', mediaId: beach, from: 0 }], tracks: [] } };
  const save = async (lastSavedAt: number) => {
    onChange({ ...state, lastSavedAt, project: { ...(state.project as object), graph } });
    for (let index = 0; index < 20; index++) {
      await tick();
    }
  };
  await save(1);
  await save(2);
  expect(updateStudioProject).toHaveBeenCalledExactlyOnceWith(
    { id: 'project-1', studioProjectUpdateDto: { thumbnailAssetId: beach } },
    { signal: expect.any(AbortSignal) },
  );
  document.dispatchEvent(new Event('visibilitychange'));
  await save(3);
  expect(updateStudioProject).toHaveBeenCalledTimes(2);
  view.unmount();
  vi.restoreAllMocks();
});

describe('opening the export dialog (FL-674)', () => {
  const opened = async () => {
    authManager.setUser(userAdminFactory.build());
    render(StudioPage, { data });
    await vi.waitFor(() => expect(harness.host).toBeDefined());
    await tick();
  };
  const settle = async () => {
    for (let index = 0; index < 5; index++) {
      await tick();
    }
  };

  afterEach(() => {
    harness.hasDraft = false;
    harness.flush = undefined;
    harness.exportDialog = undefined;
    harness.host = undefined;
  });

  it('saves a pending edit first, and keeps the dialog closed when the save fails', async () => {
    harness.hasDraft = true;
    harness.flush = () => Promise.reject(new Error('offline'));
    await opened();

    harness.host!.services.requestExport();
    await settle();
    expect(harness.exportDialog?.open).toBeFalsy();

    harness.flush = async () => {};
    harness.host!.services.requestExport();
    await vi.waitFor(() => expect(harness.exportDialog?.open).toBe(true));
  });

  it('waits for an edit the editor has marked but not staged yet, then saves it', async () => {
    await opened();
    harness.host!.services.setDirty(true);
    await settle();

    harness.host!.services.requestExport();
    await settle();
    // The editor stages after its pause: nothing is opened on the stale timeline meanwhile.
    expect(harness.exportDialog?.open).toBeFalsy();

    const { state, onChange } = harness.session!;
    state.hasDraft = true;
    onChange({ ...state });
    await settle();
    // Newer work may still be with the editor: it says when everything is staged.
    expect(harness.exportDialog?.open).toBeFalsy();
    harness.host!.services.setDirty(false);
    await vi.waitFor(() => expect(harness.exportDialog?.open).toBe(true));
    expect(state.hasDraft).toBe(false);
  });

  it('keeps the dialog closed when the edit is never staged', async () => {
    vi.useFakeTimers();
    await opened();
    harness.host!.services.setDirty(true);
    await settle();
    harness.host!.services.requestExport();
    await vi.advanceTimersByTimeAsync(5000);
    expect(harness.exportDialog?.open).toBeFalsy();
  });

  it('keeps the dialog closed when the save leaves the session unable to write (a 404)', async () => {
    harness.hasDraft = true;
    harness.flush = async (state) => {
      // A missing project clears the draft and leaves the session forbidden, without throwing.
      state.status = 'forbidden';
      state.project = { ...(state.project as object), hasLease: false };
    };
    await opened();
    harness.host!.services.requestExport();
    await settle();
    expect(harness.exportDialog?.open).toBeFalsy();
  });
});

describe('leaving with unsaved work', () => {
  const asked = async ({ hasDraft = true, dirty = false } = {}) => {
    harness.hasDraft = hasDraft;
    authManager.setUser(userAdminFactory.build());
    const view = render(StudioPage, { data });
    await vi.waitFor(() => expect(harness.host).toBeDefined());
    await tick();
    if (dirty) {
      harness.host!.services.setDirty(true);
      await tick();
    }
    const cancel = vi.fn();
    const guard = vi.mocked(beforeNavigate).mock.calls.at(-1)![0];
    guard({ cancel, willUnload: false, to: { url: new URL('/photos', location.href) } } as never);
    expect(cancel).toHaveBeenCalled();
    await tick();
    return view;
  };
  const save = () => screen.getByText('frameleaf_studio_leave_save').closest('button')!;
  const settle = async () => {
    for (let index = 0; index < 8; index++) {
      await tick();
    }
  };

  afterEach(() => {
    harness.hasDraft = false;
    harness.flush = undefined;
    harness.host = undefined;
  });

  it('leaves once the draft is stored', async () => {
    await asked();
    await fireEvent.click(save());
    await vi.waitFor(() => expect(goto).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['error', 'frameleaf_studio_save_refused'],
    ['saved', 'frameleaf_studio_save_not_ready'],
    ['offline', 'frameleaf_studio_offline_saving'],
    ['dirty', 'frameleaf_studio_save_failed'],
    ['conflict', 'frameleaf_studio_conflict_body'],
  ])('stays and says why when the save ends as %s', async (status, message) => {
    await asked();
    harness.flush = async (state) => {
      Object.assign(state, { status, hasDraft: true, error: 'refused' });
    };
    await fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(goto).not.toHaveBeenCalled();
    expect(screen.getByText('frameleaf_studio_leave_title')).toBeInTheDocument();
    expect(harness.session!.state.hasDraft).toBe(true);
  });

  it('offers Save for work the editor has not staged, and waits for it', async () => {
    await asked({ hasDraft: false, dirty: true });
    await fireEvent.click(save());
    await settle();
    expect(goto).not.toHaveBeenCalled();

    const { state, onChange } = harness.session!;
    state.hasDraft = true;
    onChange({ ...state });
    harness.host!.services.setDirty(false);
    await vi.waitFor(() => expect(goto).toHaveBeenCalledTimes(1));
    expect(state.hasDraft).toBe(false);
  });

  it('saves once however often Save is pressed', async () => {
    await asked();
    const pending = deferredPromise<undefined>();
    let saves = 0;
    harness.flush = async () => {
      saves++;
      await pending.promise;
    };
    const button = save();
    await Promise.all([fireEvent.click(button), fireEvent.click(button)]);
    pending.resolve(undefined);
    await vi.waitFor(() => expect(goto).toHaveBeenCalledTimes(1));
    expect(saves).toBe(1);
  });

  it('stays when the person chose Stay, or the page closed, during the save', async () => {
    for (const close of [
      async () => void (await fireEvent.click(screen.getByText('frameleaf_studio_leave_stay'))),
      async (view: { unmount: () => void }) => view.unmount(),
    ]) {
      const view = await asked();
      const pending = deferredPromise<undefined>();
      harness.flush = async () => void (await pending.promise);
      await fireEvent.click(save());
      await close(view);
      pending.resolve(undefined);
      await settle();
      expect(goto).not.toHaveBeenCalled();
      view.unmount();
      harness.flush = undefined;
    }
  });

  it('answers within a bounded wait when the save never ends', async () => {
    vi.useFakeTimers();
    await asked();
    harness.flush = async (state) => {
      state.hasDraft = true;
      await new Promise(() => {});
    };
    await fireEvent.click(save());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(save()).toBeEnabled();
    expect(goto).not.toHaveBeenCalled();
  });
});

it('exports nothing when the newest edit could not be stored', async () => {
  harness.hasDraft = true;
  harness.flush = async (state) => {
    Object.assign(state, { status: 'dirty', hasDraft: true, error: 'network' });
  };
  authManager.setUser(userAdminFactory.build());
  render(StudioPage, { data });
  await vi.waitFor(() => expect(harness.exportDialog).toBeDefined());
  await tick();
  const danger = vi.spyOn(toastManager, 'danger');
  void harness.exportDialog!.onExport({});
  await vi.waitFor(() => expect(danger).toHaveBeenCalledWith('frameleaf_studio_export_failed'));
  expect(createStudioExport).not.toHaveBeenCalled();
  harness.hasDraft = false;
  harness.flush = undefined;
});

describe('bundles and previews of the stored revision', () => {
  const opened = async (change: Record<string, unknown>) => {
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build());
    render(StudioPage, { data });
    await vi.waitFor(() => expect(harness.bundleDialog).toBeDefined());
    const { state, onChange } = harness.session!;
    Object.assign(state, change);
    onChange({ ...state });
    await tick();
  };

  beforeEach(() => {
    harness.capabilities = { ...emptyStudioCapabilities(), previewWorker: true };
    harness.previewRequest.mockReturnValue(new Promise(() => {}));
    vi.mocked(exportStudioProjectBundle).mockResolvedValue({ id: 'bundle-op' } as never);
  });
  afterEach(() => {
    harness.capabilities = undefined;
    harness.bundleDialog = undefined;
    harness.flush = undefined;
  });

  it.each(['lease-lost', 'conflict', 'review'])(
    'exports the stored project as a file when this window may not write it (%s)',
    async (status) => {
      await opened({ status, hasDraft: true });
      const { state, onChange } = harness.session!;
      state.project = { ...(state.project as object), hasLease: status === 'conflict' };
      onChange({ ...state });
      await tick();
      harness.bundleDialog!.onConfirm(false);
      await vi.waitFor(() => expect(exportStudioProjectBundle).toHaveBeenCalledTimes(1));
    },
  );

  it('saves before a file is made, and makes none when the save fails', async () => {
    await opened({ hasDraft: true });
    harness.flush = async (state) => {
      Object.assign(state, { status: 'error', hasDraft: true, error: 'refused' });
    };
    const danger = vi.spyOn(toastManager, 'danger');
    harness.bundleDialog!.onConfirm(false);
    await vi.waitFor(() => expect(danger).toHaveBeenCalledWith('frameleaf_studio_bundle_export_failed'));
    expect(exportStudioProjectBundle).not.toHaveBeenCalled();
  });

  it.each(['conflict', 'lease-lost', 'review', 'error', 'offline', 'dirty'])(
    'previews the stored revision while a draft waits as %s',
    async (status) => {
      await opened({ status, hasDraft: true, error: 'waiting' });
      harness.flush = async (state) => {
        Object.assign(state, { status, hasDraft: true, error: 'waiting' });
      };
      const [result] = await harness.host!.services.submitCommands([
        createStudioCommandEnvelope(
          'preview.request',
          { at: { num: 0, den: 1 }, quality: 'standard', viewportWidth: 640, viewportHeight: 360 } as never,
          3,
        ),
      ]);
      expect(result.status).toBe('accepted');
      await vi.waitFor(() => expect(harness.previewRequest).toHaveBeenCalled());
      expect(harness.previewRequest.mock.calls[0]![0]).toMatchObject({ projectId: 'project-1', revision: 3 });
    },
  );
});

describe('delivery batch recovery', () => {
  const choice = {
    destination: MediaOperationDestination.Local,
    subtitleMode: StudioExportSubtitleMode.Burn,
    reviewedRevision: 3,
    deliveries: [{ shape: 'landscape', format: 'mp4-h264', color: 'preserve', resolution: '1080p' }],
  };
  const refused = { shape: 'square', result: null, error: 'Unsupported' };
  const admitted = {
    shape: 'landscape',
    result: { operation: { id: 'batch-op', status: 'rendering' } },
    error: null,
  };
  const open = async () => {
    harness.host!.services.requestExport();
    await vi.waitFor(() => expect(harness.exportDialog?.open).toBe(true));
  };
  beforeEach(async () => {
    harness.hasDraft = false;
    harness.flush = undefined;
    harness.host = undefined;
    harness.exportDialog = undefined;
    authManager.setUser(userAdminFactory.build());
    vi.mocked(getMediaOperation).mockResolvedValue({ id: 'batch-op', status: 'completed' } as never);
    render(StudioPage, { data });
    await vi.waitFor(() => expect(harness.host).toBeDefined());
    await open();
  });

  it('keeps the request key and outcomes when a lost or partial response is retried after reopening', async () => {
    vi.mocked(createStudioExportBatch)
      .mockRejectedValueOnce(new Error('Response lost'))
      .mockResolvedValue({ items: [admitted, refused] } as never);
    await harness.exportDialog!.onExport(choice);
    const first = vi.mocked(createStudioExportBatch).mock.calls[0]![0];
    await tick();
    expect(harness.exportDialog!.retryPending).toBe(true);
    harness.exportDialog!.open = false;
    await open();
    await harness.exportDialog!.onExport(choice);
    expect(vi.mocked(createStudioExportBatch).mock.calls[1]![0]).toEqual(first);
    await tick();
    expect(harness.exportDialog!.deliveryResults).toHaveLength(2);
    harness.exportDialog!.open = false;
    await open();
    expect(harness.exportDialog!.deliveryResults).toHaveLength(2);
    await harness.exportDialog!.onExport(choice);
    expect(vi.mocked(createStudioExportBatch).mock.calls[2]![0]).toEqual(first);
  });

  it('rejects a changed retry once, then allows a deliberate new batch with a new key', async () => {
    vi.mocked(createStudioExportBatch).mockResolvedValue({ items: [refused] } as never);
    await harness.exportDialog!.onExport(choice);
    const first = vi.mocked(createStudioExportBatch).mock.calls[0]![0];
    const changed = { ...choice, deliveries: [{ ...choice.deliveries[0], resolution: '720p' }] };
    await harness.exportDialog!.onExport(changed);
    expect(createStudioExportBatch).toHaveBeenCalledTimes(1);
    await harness.exportDialog!.onExport(changed);
    expect(createStudioExportBatch).toHaveBeenCalledTimes(2);
    const next = vi.mocked(createStudioExportBatch).mock.calls[1]![0];
    expect(next.studioExportBatchCreateDto.requestKey).not.toBe(first.studioExportBatchCreateDto.requestKey);
    expect(next.studioExportBatchCreateDto.variants[0]!.resolution).toBe('720p');
  });

  it('requires a deliberate second submission when switching an unresolved batch to a single export', async () => {
    vi.mocked(createStudioExportBatch).mockResolvedValue({ items: [refused] } as never);
    vi.mocked(createStudioExport).mockResolvedValue({ operation: { id: 'single-op', status: 'rendering' } } as never);
    await harness.exportDialog!.onExport(choice);
    const single = {
      destination: choice.destination,
      subtitleMode: choice.subtitleMode,
      format: 'mp4-h264',
      color: 'preserve',
      resolution: '1080p',
    };
    await harness.exportDialog!.onExport(single);
    expect(createStudioExport).not.toHaveBeenCalled();
    await tick();
    expect(harness.exportDialog!.retryPending).toBe(false);
    await harness.exportDialog!.onExport(single);
    expect(createStudioExport).toHaveBeenCalledTimes(1);
  });

  it('queues Original as an ordinary export beside the reframed shapes and names refused shapes in words', async () => {
    vi.mocked(createStudioExportBatch).mockResolvedValue({ items: [refused] } as never);
    vi.mocked(createStudioExport).mockResolvedValue({ operation: { id: 'original-op', status: 'rendering' } } as never);
    const danger = vi.spyOn(toastManager, 'danger');
    const both = {
      ...choice,
      deliveries: [
        { shape: 'original', format: 'mp4-h264', color: 'preserve', resolution: '1080p' },
        { shape: 'square', format: 'mp4-h264', color: 'preserve', resolution: '1080p', framing: [] },
      ],
    };
    await harness.exportDialog!.onExport(both);
    const single = vi.mocked(createStudioExport).mock.calls[0]![0].studioExportCreateDto;
    expect(single).not.toHaveProperty('shape');
    expect(single).not.toHaveProperty('framing');
    expect(single).toMatchObject({ expectedRevision: 3, format: 'mp4-h264', destination: 'local' });
    expect(vi.mocked(createStudioExportBatch).mock.calls[0]![0].studioExportBatchCreateDto.variants).toEqual([
      expect.objectContaining({ shape: 'square' }),
    ]);
    await tick();
    expect(harness.exportDialog!.deliveryResults).toEqual([
      { shape: 'original', queued: true, error: null },
      { shape: 'square', queued: false, error: 'Unsupported' },
    ]);
    expect(danger).toHaveBeenCalledTimes(1);
    // Trying again reuses Original's key, so the server answers with the same export.
    await harness.exportDialog!.onExport(both);
    expect(vi.mocked(createStudioExport).mock.calls[1]![0].studioExportCreateDto.requestKey).toBe(single.requestKey);
  });

  it('saves caption files once per submission, not again on each retry', async () => {
    vi.mocked(createStudioExportBatch).mockResolvedValue({ items: [admitted, refused] } as never);
    await harness.exportDialog!.onExport(choice);
    await harness.exportDialog!.onExport(choice);
    expect(studioCaptionExportSidecars).toHaveBeenCalledTimes(1);
  });

  it('shows and follows the admitted batch before reporting a lost Original response', async () => {
    vi.mocked(createStudioExportBatch).mockResolvedValue({ items: [admitted] } as never);
    vi.mocked(createStudioExport).mockRejectedValueOnce(new Error('Response lost'));
    const both = {
      ...choice,
      deliveries: [
        { shape: 'original', format: 'mp4-h264', color: 'preserve', resolution: '1080p' },
        ...choice.deliveries,
      ],
    };
    await harness.exportDialog!.onExport(both);
    await tick();
    expect(harness.exportDialog!.deliveryResults).toEqual([{ shape: 'landscape', queued: true, error: null }]);
    expect(studioCaptionExportSidecars).toHaveBeenCalledTimes(1);
    expect(harness.exportDialog!.retryPending).toBe(true);
  });

  it.each([false, true])(
    'downloads caption sidecars only when a delivery is admitted (admitted=%s)',
    async (accepted) => {
      vi.mocked(createStudioExportBatch).mockResolvedValue({
        items: accepted ? [admitted, refused] : [refused],
      } as never);
      await harness.exportDialog!.onExport(choice);
      expect(studioCaptionExportSidecars).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(downloadBlob).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(harness.exportDialog!.open).toBe(true);
    },
  );
});

describe('Cloud captions before Frameleaf Cloud is set up (FL-2064)', () => {
  const cloud = [{ id: 'cloud-1', kind: MlDestinationKind.FrameleafCloud }];
  const one = { clipId: 'clip-a', language: 'auto', name: 'a.mp4' };
  const clips = [
    { clipId: 'clip-a', name: 'a.mp4' },
    { clipId: 'clip-b', name: 'b.mp4' },
  ];
  const inBatch = (id: string, index: number) => ({ ...clips[index], language: 'auto', batch: { id, index, clips } });
  const start = (request: object) => harness.host!.services.startCloudCaptions(request);
  const sheet = () => vi.waitFor(() => expect(getCloudManager.request?.feature).toBe('processing'));
  /** What GetCloudSheet does once nothing is missing. */
  const finishSetUp = () => {
    getCloudManager.request!.onDone?.();
    getCloudManager.close();
  };
  const priced = (name: string) => vi.waitFor(() => expect(harness.cloudJob?.summary).toBe(name));

  beforeEach(async () => {
    localStorage.clear();
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build());
    vi.mocked(listMlDestinations).mockReset();
    vi.mocked(listMlDestinations)
      .mockResolvedValueOnce([])
      .mockResolvedValue(cloud as never);
    render(StudioPage, { data });
    await vi.waitFor(() => expect(harness.session).toBeDefined());
    await tick();
  });

  afterEach(() => {
    getCloudManager.close();
    harness.cloudJob = undefined;
    harness.host = undefined;
    harness.session = undefined;
  });

  it('shows the price of the same clip once set-up finishes', async () => {
    const started = start(one);
    await sheet();
    expect(harness.cloudJob).toBeUndefined();
    finishSetUp();
    await priced('a.mp4');
    harness.cloudJob!.onSubmitted({ operationId: 'job-1' });
    await expect(started).resolves.toMatchObject({ id: 'job-1', clipId: 'clip-a' });
  });

  it('sends nothing when the sheet is closed, and can be asked again', async () => {
    const started = start(one);
    await sheet();
    getCloudManager.close();
    await expect(started).resolves.toBeNull();
    expect(harness.cloudJob).toBeUndefined();

    const again = start(one);
    await priced('a.mp4');
    harness.cloudJob!.onDismissed();
    await expect(again).resolves.toBeNull();
  });

  it('carries a batch on from its first clip, then prices the next', async () => {
    const first = start(inBatch('batch-on', 0));
    await sheet();
    finishSetUp();
    await priced('a.mp4');
    harness.cloudJob!.onSubmitted({ operationId: 'job-1' });
    await expect(first).resolves.toMatchObject({ id: 'job-1' });

    const second = start(inBatch('batch-on', 1));
    await priced('b.mp4');
    harness.cloudJob!.onDismissed();
    await expect(second).resolves.toBeNull();
  });

  it('stops the whole batch when the sheet is closed', async () => {
    const first = start(inBatch('batch-off', 0));
    await sheet();
    getCloudManager.close();
    await expect(first).resolves.toBeNull();
    await expect(start(inBatch('batch-off', 1))).resolves.toBeNull();
    expect(getCloudManager.request).toBeNull();
    expect(harness.cloudJob).toBeUndefined();
  });

  it.each([
    [
      'the project has a newer revision',
      () => {
        const { state, onChange } = harness.session!;
        onChange({ ...state, project: { ...(state.project as object), revision: 4 } });
      },
    ],
    ['someone else is signed in', () => authManager.setUser(userAdminFactory.build())],
  ])('shows no price when %s by the time set-up finishes', async (_, change) => {
    const started = start(one);
    await sheet();
    change();
    await tick();
    finishSetUp();
    await expect(started).resolves.toBeNull();
    expect(harness.cloudJob).toBeUndefined();
  });

  it('reports a failure when Cloud is still missing after set-up', async () => {
    vi.mocked(listMlDestinations).mockReset();
    vi.mocked(listMlDestinations).mockResolvedValue([]);
    const started = start(one);
    await sheet();
    finishSetUp();
    await expect(started).rejects.toThrow('not available after set-up');
  });
});
