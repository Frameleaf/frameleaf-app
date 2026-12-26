import {
  DecodeRefusal,
  StudioProjectAccess,
  StudioProjectShelf,
  type StudioProjectDetailDto,
  type StudioProjectLeaseDto,
  type StudioProjectSaveResponseDto,
} from '@frameleaf/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { websocketEvents, websocketStore } from '$lib/stores/websocket';
import { decideStudioDraft, studioDraftResult } from './draft-staging';
import { generatedMediaAlias, storeGeneratedMedia } from './generated-media';
import { createStudioGeneratedAccess } from './generated-media-client';
import {
  createStudioProjectSession,
  isEmptyStudioExport,
  isEmptyStudioGraph,
  STUDIO_DRAFT_PROJECT_ID,
  type StudioProjectApi,
  type StudioProjectSession,
  type StudioProjectSessionState,
} from './project-session';

/** An error shaped like the SDK's `HttpError`: a status and the parsed body. */
const httpError = (status: number, data: unknown) => {
  const error = new Error(`HTTP ${status}`) as Error & { status: number; data: unknown };
  error.status = status;
  error.data = data;
  return error;
};

const lease = (overrides: Partial<StudioProjectLeaseDto> = {}): StudioProjectLeaseDto => ({
  heldByYou: true,
  heldByAnother: false,
  expiresAt: '2026-09-22T12:01:30.000Z',
  leaseMs: 90_000,
  renewMs: 30_000,
  autosaveDebounceMs: 1500,
  ...overrides,
});

const detail = (overrides: Partial<StudioProjectDetailDto> = {}): StudioProjectDetailDto => ({
  id: 'p-1',
  ownerId: 'me',
  name: 'Lake trip',
  spaceId: null,
  revision: 3,
  access: StudioProjectAccess.Owner,
  lease: lease(),
  createdAt: '2026-09-22T10:00:00.000Z',
  updatedAt: '2026-09-22T10:05:00.000Z',
  envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { tracks: ['t1'] } },
  digest: '3'.repeat(64),
  withheld: false,
  resources: {
    complete: true,
    refusedCount: 0,
    unsupportedSources: [],
    hiddenSources: [],
    hdrSources: [],
    pqSources: [],
    hlgSources: [],
    hdrProxySources: [],
    checkedAt: '2026-09-22T10:05:00.000Z',
  },
  shelf: StudioProjectShelf.Active,
  archivedAt: null,
  deletedAt: null,
  purgeAfter: null,
  lastOpenedAt: null,
  thumbnailAssetId: null,
  duplicatedFromId: null,
  importedFromBundle: false,
  ...overrides,
});

const saved = (revision: number): StudioProjectSaveResponseDto => ({
  revision,
  revisionId: `r-${revision}`,
  digest: String(revision).repeat(64).slice(0, 64),
  replayed: false,
  unchanged: false,
  lease: lease(),
});

type Timer = { callback: () => void; ms: number; cancelled: boolean };

/** Deterministic timers: the test decides when the debounce, the renewal and the retry fire. */
const makeTimers = () => {
  const timers: Timer[] = [];
  const setTimer = (callback: () => void, ms: number) => {
    const timer: Timer = { callback, ms, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const pending = () => timers.filter((timer) => !timer.cancelled);
  const fire = async (predicate: (timer: Timer) => boolean = () => true) => {
    const timer = pending().find((timer) => predicate(timer));
    if (!timer) {
      throw new Error('no pending timer');
    }
    timer.cancelled = true;
    timer.callback();
    await flushPromises();
  };
  return { timers, pending, fire, setTimer };
};

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const makeApi = () => {
  const api = {
    get: vi.fn(),
    create: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    acquireLease: vi.fn(),
    releaseLease: vi.fn().mockResolvedValue(''),
    history: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    comments: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    addComment: vi.fn(),
    updateComment: vi.fn(),
    rename: vi.fn(),
  };
  api.get.mockResolvedValue(detail());
  api.acquireLease.mockResolvedValue(lease());
  return api as typeof api & StudioProjectApi;
};

describe('studio project session', () => {
  let api: ReturnType<typeof makeApi>;
  let timers: ReturnType<typeof makeTimers>;
  let states: StudioProjectSessionState[];
  let online: boolean;
  let keys: string[];

  const create = (projectId: string | null = 'p-1'): StudioProjectSession => {
    let counter = 0;
    return createStudioProjectSession({
      api,
      clientId: 'tab-a',
      projectId,
      name: 'Untitled project',
      engineRevision: 'rev',
      onChange: (state) => void states.push(state),
      now: () => 1000,
      setTimer: timers.setTimer,
      isOnline: () => online,
      newKey: () => {
        const key = `key-${++counter}`;
        keys.push(key);
        return key;
      },
    });
  };

  const last = () => states.at(-1)!;

  beforeEach(() => {
    api = makeApi();
    timers = makeTimers();
    states = [];
    online = true;
    keys = [];
  });

  describe('open', () => {
    it('loads the project, takes the lease for the owner and schedules renewal', async () => {
      const session = create();
      await session.open();

      expect(api.get).toHaveBeenCalledWith('p-1', expect.anything());
      expect(api.acquireLease).toHaveBeenCalledWith('p-1', { clientId: 'tab-a' });
      expect(last()).toMatchObject({
        status: 'saved',
        access: 'owner',
        project: { id: 'p-1', name: 'Lake trip', revision: 3, graph: { tracks: ['t1'] }, hasLease: true },
      });
      expect(last().project.graphDigest).toBe('3'.repeat(64));
      expect(last().project.leaseExpiresAt).toBe(lease().expiresAt);
      expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);
    });

    it('shows no lease while a saved project is still being read (FL-1612)', async () => {
      const session = create();
      await session.open();

      const loading = states.find((state) => state.status === 'loading')!;
      expect(loading.project).toMatchObject({ graph: null, hasLease: false });
      expect(last().project).toMatchObject({ id: 'p-1', hasLease: true });
    });

    it('keeps the lease of a brand-new project, which has nothing to read', async () => {
      const session = create(null);
      await session.open();

      expect(states.some((state) => state.status === 'loading')).toBe(false);
      expect(states.every((state) => state.project.hasLease)).toBe(true);
    });

    it('knows which projects came from another editor, so only those are asked for notes (FL-2118)', async () => {
      await create().open();
      expect(last().importedFromEditor).toBe(false);
      api.get.mockResolvedValue(detail({ importedFromEditor: 'finalcut' as never }));
      await create().open();
      expect(last().importedFromEditor).toBe(true);
    });

    it('opens read-only for a reviewer and never asks for a lease', async () => {
      api.get.mockResolvedValue(
        detail({ access: StudioProjectAccess.Reviewer, withheld: true, envelope: null, digest: null }),
      );
      const session = create();
      await session.open();

      expect(api.acquireLease).not.toHaveBeenCalled();
      expect(last()).toMatchObject({
        status: 'review',
        access: 'reviewer',
        withheld: true,
        project: { hasLease: false, graph: null },
      });

      session.stage({ tracks: [] }, ['clip.add']);
      expect(last().hasDraft).toBe(false);
    });

    it('opens for review when another instance holds the lease, without taking it', async () => {
      api.acquireLease.mockRejectedValue(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      const session = create();
      await session.open();

      expect(last()).toMatchObject({
        status: 'lease-lost',
        project: { id: 'p-1', hasLease: false, graph: { tracks: ['t1'] } },
        conflict: { reason: 'lease-held' },
      });
      expect(api.acquireLease).toHaveBeenCalledWith('p-1', { clientId: 'tab-a' });
    });

    it('opens an archived or trashed project read-only for its owner, without taking the lease', async () => {
      for (const shelf of [StudioProjectShelf.Archived, StudioProjectShelf.Trashed]) {
        api.get.mockResolvedValue(detail({ shelf }));
        api.acquireLease.mockClear();
        const session = create();
        await session.open();

        expect(api.acquireLease).not.toHaveBeenCalled();
        expect(last()).toMatchObject({ status: 'review', access: 'owner', project: { hasLease: false } });
        await session.dispose();
      }
    });

    it('reports a project this account cannot read as forbidden', async () => {
      api.get.mockRejectedValue(httpError(404, { message: 'Studio project not found' }));
      const session = create();
      await session.open();

      expect(last().status).toBe('forbidden');
    });

    it('drops a response from before a reload instead of applying it', async () => {
      let resolveFirst!: (value: StudioProjectDetailDto) => void;
      api.get.mockReturnValueOnce(new Promise<StudioProjectDetailDto>((resolve) => (resolveFirst = resolve)));
      api.get.mockResolvedValueOnce(detail({ revision: 7, name: 'Second' }));
      const session = create();

      const first = session.open();
      await session.reload();
      resolveFirst(detail({ revision: 1, name: 'Stale' }));
      await first;

      expect(last().project).toMatchObject({ revision: 7, name: 'Second' });
      expect(states.some((state) => state.project.name === 'Stale')).toBe(false);
    });
  });

  describe('autosave', () => {
    it('sends the complete document after the debounce with the head it was built on', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();

      session.stage({ tracks: ['t1', 't2'] }, ['clip.add', 'clip.add', 'clip.move']);
      expect(last().status).toBe('dirty');
      expect(api.save).not.toHaveBeenCalled();

      await timers.fire((timer) => timer.ms === 1500);

      expect(api.save).toHaveBeenCalledWith('p-1', {
        clientId: 'tab-a',
        requestKey: 'key-1',
        expectedRevision: 3,
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { tracks: ['t1', 't2'] } },
        summary: { counts: { 'clip.add': 2, 'clip.move': 1 }, total: 3 },
      });
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, lastSavedAt: 1000, project: { revision: 4 } });
    });

    it("hides a locked session's hidden clips from the editor and keeps them in every save (FL-195)", async () => {
      const graph = {
        timeline: {
          items: [
            { id: 'c-plain', mediaId: 'a-plain' },
            { id: 'c-locked', mediaId: 'a-locked' },
          ],
          transitions: [{ id: 'x-1', leftClipId: 'c-plain', rightClipId: 'c-locked' }],
        },
      };
      api.get.mockResolvedValue(
        detail({
          envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph },
          resources: {
            complete: false,
            refusedCount: 1,
            unsupportedSources: [],
            hiddenSources: ['a-locked'],
            hdrSources: [],
            pqSources: [],
            hlgSources: [],
            hdrProxySources: [],
            checkedAt: '2026-09-22T10:05:00.000Z',
          },
        }),
      );
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();

      // the editor never meets the hidden clip, nor the transition into it
      expect(last().project.graph).toEqual({
        timeline: { items: [{ id: 'c-plain', mediaId: 'a-plain' }], transitions: [] },
      });

      session.stage({ timeline: { items: [{ id: 'c-plain', mediaId: 'a-plain', from: 30 }], transitions: [] } }, [
        'clip.move',
      ]);
      await timers.fire((timer) => timer.ms === 1500);

      expect(api.save.mock.calls[0][1].envelope.graph).toEqual({
        timeline: {
          items: [
            { id: 'c-plain', mediaId: 'a-plain', from: 30 },
            { id: 'c-locked', mediaId: 'a-locked' },
          ],
          transitions: [{ id: 'x-1', leftClipId: 'c-plain', rightClipId: 'c-locked' }],
        },
      });
      // what the editor shows stays its own graph
      expect(last().project.graph).toEqual({
        timeline: { items: [{ id: 'c-plain', mediaId: 'a-plain', from: 30 }], transitions: [] },
      });
    });

    it('takes how the new revision’s sources resolved from the save, so an undecodable video shows now (FL-101)', async () => {
      const unsupportedSources = [
        { assetId: 'v-7', refusal: DecodeRefusal.DolbyVisionEnhancementLayer, reason: 'Dolby Vision profile 7' },
      ];
      api.save.mockResolvedValue({
        ...saved(4),
        resources: {
          complete: false,
          refusedCount: 1,
          unsupportedSources,
          hiddenSources: [],
          hdrSources: [],
          pqSources: [],
          hlgSources: [],
          hdrProxySources: [],
          checkedAt: '2026-09-22T10:06:00.000Z',
        },
      });
      const session = create();
      await session.open();

      session.stage({ tracks: ['t1', 'v-7'] }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      expect(last()).toMatchObject({ status: 'saved', resources: { complete: false, unsupportedSources } });
    });

    it('sends the canonical commands behind a draft so the server can check and count them (FL-92)', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      const envelope = (id: 'track.add' | 'title.add', key: string) => ({
        id,
        payload: id === 'track.add' ? { kind: 'video' } : { at: { num: 1, den: 1 }, text: 'Hi' },
        revision: 3,
        idempotencyKey: key,
        issuedAt: 5,
      });

      session.stage({ step: 1 }, ['track.add'], [envelope('track.add', 'k-1') as never]);
      session.stage({ step: 2 }, ['title.add'], [envelope('title.add', 'k-2') as never]);
      await timers.fire((timer) => timer.ms === 1500);

      expect(api.save).toHaveBeenCalledWith(
        'p-1',
        expect.objectContaining({
          envelope: expect.objectContaining({ graph: { step: 2 } }),
          summary: { counts: { 'track.add': 1, 'title.add': 1 }, total: 2 },
          commands: [
            expect.objectContaining({ id: 'track.add', idempotencyKey: 'k-1', revision: 3 }),
            expect.objectContaining({ id: 'title.add', idempotencyKey: 'k-2', revision: 3 }),
          ],
        }),
      );
    });

    it('treats a 400 as final: quarantines the commands once, and never retries the same request (FL-92)', async () => {
      api.save
        .mockRejectedValueOnce(httpError(400, { message: 'command 0: unknown field extra' }))
        .mockRejectedValueOnce(httpError(400, { message: 'The graph is not JSON-serializable' }))
        .mockResolvedValueOnce(saved(4));
      const session = create();
      await session.open();
      const envelope = { id: 'track.add', payload: { kind: 'video' }, revision: 3, idempotencyKey: 'k-1', issuedAt: 1 };
      session.stage({ step: 1 }, ['track.add'], [envelope as never]);
      await timers.fire((timer) => timer.ms === 1500);

      // The batch was refused: the document goes again once, on its own, with a fresh key.
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(last()).toMatchObject({ status: 'dirty', error: expect.stringMatching(/./) });
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(2);
      const second = api.save.mock.calls[1][1];
      expect(second.commands).toBeUndefined();
      expect(second.requestKey).not.toBe(api.save.mock.calls[0][1].requestKey);

      // Refused again without commands: final, surfaced, no retry timer.
      expect(last()).toMatchObject({ status: 'error', hasDraft: true });
      expect(timers.pending().some((timer) => timer.ms === 5000)).toBe(false);

      // The next edit is a new document and gets a new attempt, with no old commands piled on.
      session.stage({ step: 2 }, ['title.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(3);
      expect(api.save.mock.calls[2][1].commands).toBeUndefined();
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 4 } });
    });

    describe('a save whose answer was lost', () => {
      it('is sent again with its own key before a newer edit, which then follows it', async () => {
        api.save
          .mockRejectedValueOnce(new Error('network'))
          .mockResolvedValueOnce({ ...saved(4), replayed: true })
          .mockResolvedValueOnce(saved(5));
        const session = create();
        await session.open();
        session.stage({ step: 1 }, ['clip.add']);
        await session.flush();
        session.stage({ step: 2 }, ['clip.move']);
        await session.flush();

        const [first, again, next] = api.save.mock.calls.map(([, dto]) => dto);
        expect(again).toEqual(first);
        expect(next).toMatchObject({
          expectedRevision: 4,
          envelope: { graph: { step: 2 } },
          summary: { counts: { 'clip.move': 1 }, total: 1 },
        });
        expect(last()).toMatchObject({
          status: 'saved',
          hasDraft: false,
          project: { revision: 5, graph: { step: 2 } },
        });
      });

      it('goes on with the newer edit when the earlier document is refused', async () => {
        api.save
          .mockRejectedValueOnce(new Error('network'))
          .mockRejectedValueOnce(httpError(400, { message: 'refused' }))
          .mockResolvedValueOnce(saved(4));
        const session = create();
        await session.open();
        session.stage({ step: 1 });
        await session.flush();
        session.stage({ step: 2 });
        await session.flush();
        expect(api.save.mock.calls[2][1]).toMatchObject({ expectedRevision: 3, envelope: { graph: { step: 2 } } });
        expect(last()).toMatchObject({ status: 'saved', project: { revision: 4 } });
      });

      it('is no conflict with itself when the lease comes back', async () => {
        api.save.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ...saved(4), replayed: true });
        const session = create();
        await session.open();
        session.stage({ step: 1 });
        await session.flush();
        api.acquireLease.mockRejectedValueOnce(
          httpError(409, { reason: 'lease-lost', currentRevision: 4, lease: null }),
        );
        await timers.fire((timer) => timer.ms === 30_000);
        expect(last().status).toBe('lease-lost');
        api.get.mockResolvedValue(detail({ revision: 4 }));
        await session.reacquire();
        expect(last().status).toBe('dirty');
        await session.flush();
        expect(last()).toMatchObject({ status: 'saved', project: { revision: 4 } });
      });
    });

    it('still waits for Reacquire or Take over when asking for the lease fails', async () => {
      api.acquireLease.mockRejectedValueOnce(httpError(409, { reason: 'lease-held', currentRevision: 3, lease: null }));
      const session = create();
      await session.open();
      expect(last().status).toBe('lease-lost');
      api.acquireLease.mockRejectedValueOnce(new Error('network'));
      await expect(session.takeOver()).resolves.toBe(false);
      expect(last()).toMatchObject({ status: 'lease-lost', project: { hasLease: false } });
      await expect(session.takeOver()).resolves.toBe(true);
      expect(last().status).toBe('saved');
    });

    describe('a save there is no room for (413)', () => {
      const refusedSession = async () => {
        api.save.mockRejectedValueOnce(httpError(413, { message: 'Over the storage quota' }));
        const session = create();
        await session.open();
        session.stage({ step: 1 }, ['clip.add']);
        await timers.fire((timer) => timer.ms === 1500);
        return session;
      };

      it('is final: keeps the draft, says so and is not sent again on its own', async () => {
        await refusedSession();
        expect(last()).toMatchObject({
          status: 'error',
          hasDraft: true,
          project: { graph: { step: 1 }, hasLease: true },
        });
        expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);
        await timers.fire((timer) => timer.ms === 30_000);
        expect(api.save).toHaveBeenCalledTimes(1);
      });

      it('cancels a retry waiting from an earlier lost response', async () => {
        api.save
          .mockRejectedValueOnce(new Error('network'))
          .mockRejectedValueOnce(httpError(413, { message: 'Over the storage quota' }));
        const session = create();
        await session.open();
        session.stage({ step: 1 });
        await timers.fire((timer) => timer.ms === 1500);
        await session.flush();
        expect(last().status).toBe('error');
        expect(timers.pending().some((timer) => timer.ms === 5000)).toBe(false);
      });

      it('recovers with the next edit', async () => {
        const session = await refusedSession();
        api.save.mockResolvedValueOnce(saved(4));
        session.stage({ step: 2 }, ['clip.move']);
        expect(last().status).toBe('dirty');
        await timers.fire((timer) => timer.ms === 1500);
        expect(api.save.mock.calls[1][1]).toMatchObject({ expectedRevision: 3, envelope: { graph: { step: 2 } } });
        expect(last()).toMatchObject({ status: 'saved', hasDraft: false, error: null, project: { revision: 4 } });
      });

      it('recovers when the person saves again once there is room', async () => {
        const session = await refusedSession();
        api.save.mockResolvedValueOnce(saved(4));
        await session.flush();
        expect(api.save.mock.calls[1][1].requestKey).toBe(api.save.mock.calls[0][1].requestKey);
        expect(last()).toMatchObject({ status: 'saved', hasDraft: false });
      });

      it('creates a new project from the newest document after its creation was refused', async () => {
        api.create
          .mockRejectedValueOnce(httpError(413, { message: 'Too large' }))
          .mockResolvedValueOnce(detail({ id: 'p-9', revision: 1 }));
        const session = create(null);
        await session.open();
        session.stage({ timeline: { items: [1, 2] } });
        await session.flush();
        expect(last()).toMatchObject({ status: 'error', hasDraft: true });
        session.stage({ timeline: { items: [1] } });
        await session.flush();
        const [first, second] = api.create.mock.calls.map(([dto]) => dto);
        expect(second.envelope.graph).toEqual({ timeline: { items: [1] } });
        expect(second.requestKey).not.toBe(first.requestKey);
        expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { id: 'p-9' } });
      });

      it('gives a newer document its own attempt, and stops when that is refused too', async () => {
        let refuse!: (error: unknown) => void;
        api.save
          .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
          .mockRejectedValueOnce(httpError(413, { message: 'Too large' }));
        const session = create();
        await session.open();
        session.stage({ step: 1 });
        const saving = session.flush();
        session.stage({ step: 2 });
        refuse(httpError(413, { message: 'Too large' }));
        await saving;
        expect(last()).toMatchObject({ status: 'dirty', hasDraft: true });
        await timers.fire((timer) => timer.ms === 1500);
        expect(api.save.mock.calls[1][1].envelope.graph).toEqual({ step: 2 });
        expect(last()).toMatchObject({ status: 'error', hasDraft: true });
        expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);
      });

      it('takes the editor’s next edit on the copy of a project that was never created', async () => {
        api.create
          .mockRejectedValueOnce(httpError(413, { message: 'Too large' }))
          .mockResolvedValueOnce(detail({ id: 'p-2', revision: 1 }));
        api.save.mockResolvedValueOnce(saved(2)).mockResolvedValueOnce(saved(3));
        const session = create(null);
        await session.open();
        const graph = (step: number) => ({ timeline: { items: [step] } });
        expect(session.stageEditor(graph(1), ['editor.save'], 0, 0)).toBe('staged');
        await session.flush();
        await expect(session.saveAsCopy('Copy')).resolves.toBe('p-2');
        for (const step of [2, 3]) {
          expect(session.stageEditor(graph(step), ['editor.save'], 0, 0)).toBe('staged');
          await session.flush();
        }
        expect(api.save.mock.calls.map(([id, dto]) => [id, dto.expectedRevision])).toEqual([
          ['p-2', 1],
          ['p-2', 2],
        ]);
        expect(last()).toMatchObject({ status: 'saved', project: { revision: 3 } });
      });

      it('saves the draft as a copy', async () => {
        const session = await refusedSession();
        api.create.mockResolvedValue(detail({ id: 'p-2', revision: 1 }));
        await expect(session.saveAsCopy('Copy')).resolves.toBe('p-2');
        expect(api.create.mock.calls[0][0].envelope.graph).toEqual({ step: 1 });
        expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { id: 'p-2' } });
      });

      it('keeps the draft and the lease when the copy is refused too', async () => {
        const session = await refusedSession();
        api.create.mockRejectedValueOnce(httpError(413, { message: 'Over the storage quota' }));
        await expect(session.saveAsCopy('Copy')).resolves.toBeNull();
        expect(last()).toMatchObject({ status: 'error', hasDraft: true, project: { id: 'p-1', graph: { step: 1 } } });
        expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);

        api.save.mockResolvedValueOnce(saved(4));
        await session.flush();
        expect(last()).toMatchObject({ status: 'saved', project: { id: 'p-1', revision: 4 } });
      });

      it('takes no edit and sends nothing while the copy is made, so a newer edit stays with the editor', async () => {
        const session = await refusedSession();
        let finish!: (value: StudioProjectDetailDto) => void;
        api.create.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
        const copying = session.saveAsCopy('Copy');
        expect(session.stageEditor({ step: 2 }, ['editor.save'], 3, 1)).toBe('ignored');
        await session.flush();
        await expect(session.saveAsCopy('Second copy')).resolves.toBeNull();
        finish(detail({ id: 'p-2', revision: 1 }));
        await expect(copying).resolves.toBe('p-2');
        expect(api.save).toHaveBeenCalledTimes(1);
        expect(api.create).toHaveBeenCalledTimes(1);

        api.save.mockResolvedValueOnce(saved(2));
        expect(session.stageEditor({ step: 2 }, ['editor.save'], 3, 1)).toBe('staged');
        await session.flush();
        expect(api.save.mock.calls[1][0]).toBe('p-2');
        expect(api.save.mock.calls[1][1]).toMatchObject({ expectedRevision: 1, envelope: { graph: { step: 2 } } });
      });
    });

    it('sends at most 500 commands with a save and counts the rest (FL-92)', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      const envelopes = Array.from({ length: 502 }, (_, index) => ({
        id: 'track.add',
        payload: { kind: 'video' },
        revision: 3,
        idempotencyKey: `k-${index}`,
        issuedAt: index,
      }));
      session.stage(
        { step: 1 },
        envelopes.map(() => 'track.add'),
        envelopes as never,
      );
      // At the limit it is sent now, not after the pause.
      await Promise.resolve();
      await Promise.resolve();
      expect(api.save).toHaveBeenCalledTimes(1);
      const dto = api.save.mock.calls[0][1];
      expect(dto.commands).toHaveLength(500);
      expect(dto.commands[0].idempotencyKey).toBe('k-2');
      expect(dto.summary.counts['commands.unchecked']).toBe(2);
    });

    it('retries a lost response with the same key, and takes a new key for a new document', async () => {
      api.save.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(saved(4));
      const session = create();
      await session.open();

      session.stage({ tracks: ['a'] }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(last()).toMatchObject({ status: 'dirty', hasDraft: true, error: 'Failed to fetch' });

      await timers.fire((timer) => timer.ms === 5000);
      expect(api.save.mock.calls.map(([, dto]) => dto.requestKey)).toEqual(['key-1', 'key-1']);
      expect(last().status).toBe('saved');

      session.stage({ tracks: ['a', 'b'] }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save.mock.calls.at(-1)?.[1]).toMatchObject({ requestKey: 'key-2', expectedRevision: 4 });
    });

    it('keeps a draft staged while a save is in flight and sends it afterwards', async () => {
      let resolveSave!: (value: StudioProjectSaveResponseDto) => void;
      api.save.mockReturnValueOnce(new Promise<StudioProjectSaveResponseDto>((resolve) => (resolveSave = resolve)));
      api.save.mockResolvedValueOnce(saved(5));
      const session = create();
      await session.open();

      session.stage({ v: 1 }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      session.stage({ v: 2 }, ['clip.move']);
      resolveSave(saved(4));
      await flushPromises();

      expect(last()).toMatchObject({ status: 'dirty', hasDraft: true, project: { revision: 4 } });
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save.mock.calls.at(-1)?.[1]).toMatchObject({
        expectedRevision: 4,
        envelope: expect.objectContaining({ graph: { v: 2 } }),
        summary: { counts: { 'clip.move': 1 }, total: 1 },
      });
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 5 } });
    });

    it('flush waits for an in-flight save and saves the newer staged draft', async () => {
      let resolveSave!: (value: StudioProjectSaveResponseDto) => void;
      api.save.mockReturnValueOnce(new Promise<StudioProjectSaveResponseDto>((resolve) => (resolveSave = resolve)));
      api.save.mockResolvedValueOnce(saved(5));
      const session = create();
      await session.open();
      session.stage({ v: 1 }, ['clip.add']);
      const first = session.flush();
      session.stage({ v: 2 }, ['clip.move']);
      const latest = session.flush();
      resolveSave(saved(4));
      await Promise.all([first, latest]);
      expect(api.save).toHaveBeenCalledTimes(2);
      expect(api.save.mock.calls.at(-1)?.[1]).toMatchObject({
        expectedRevision: 4,
        envelope: expect.objectContaining({ graph: { v: 2 } }),
      });
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 5 }, hasDraft: false });
    });

    it('holds the draft while offline and sends it when the connection returns', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      online = false;

      session.stage({ tracks: ['a'] }, ['clip.add']);
      expect(last().status).toBe('offline');
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);

      online = true;
      session.setOnline(true);
      expect(last().status).toBe('dirty');
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(last().status).toBe('saved');
    });
  });

  describe('conflicts', () => {
    it('keeps the draft on a stale head and resolves it only by the person’s choice', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'stale-revision', currentRevision: 5 }));
      const session = create();
      await session.open();

      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      expect(last()).toMatchObject({
        status: 'conflict',
        hasDraft: true,
        conflict: { reason: 'stale-revision', currentRevision: 5 },
      });

      // More edits join the waiting draft; autosave does not keep knocking.
      session.stage({ mine: true, more: true }, ['clip.move']);
      expect(last().status).toBe('conflict');
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);

      api.get.mockResolvedValue(
        detail({
          revision: 5,
          envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { theirs: true } },
        }),
      );
      await session.reload();
      expect(last()).toMatchObject({
        status: 'saved',
        hasDraft: false,
        project: { revision: 5, graph: { theirs: true } },
      });
    });

    it('saves the draft as a new project and switches to it', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'stale-revision', currentRevision: 5 }));
      api.create.mockResolvedValue(detail({ id: 'p-2', name: 'Lake trip (copy)', revision: 1 }));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      const id = await session.saveAsCopy('Lake trip (copy)');

      expect(id).toBe('p-2');
      expect(api.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Lake trip (copy)',
          clientId: 'tab-a',
          envelope: expect.objectContaining({ graph: { mine: true } }),
        }),
      );
      expect(last()).toMatchObject({
        status: 'saved',
        hasDraft: false,
        conflict: null,
        project: { id: 'p-2', revision: 1, hasLease: true },
      });
    });

    it('leaves the same choices open when saving a copy does not go through', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'lease-lost', lease: lease({ heldByYou: false }) }));
      api.create.mockRejectedValueOnce(new Error('network'));
      const session = create();
      await session.open();
      session.stage({ mine: true });
      await timers.fire((timer) => timer.ms === 1500);
      await expect(session.saveAsCopy('Copy')).resolves.toBeNull();
      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: true, conflict: { reason: 'lease-lost' } });
    });

    it('keeps the draft when the lease is lost and resubmits it after an explicit reacquire', async () => {
      api.save
        .mockRejectedValueOnce(httpError(409, { reason: 'lease-lost', lease: lease({ heldByYou: false }) }))
        .mockResolvedValueOnce(saved(4));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: true, project: { hasLease: false } });
      expect(timers.pending().some((timer) => timer.ms === 30_000)).toBe(false);

      const ok = await session.reacquire();
      expect(ok).toBe(true);
      expect(api.acquireLease).toHaveBeenLastCalledWith('p-1', { clientId: 'tab-a', takeover: false });
      expect(last()).toMatchObject({ status: 'dirty', project: { hasLease: true } });

      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(2);
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 4 } });
    });

    it('keeps edits made after the lease was lost with the draft, and sends them on reacquire', async () => {
      api.save
        .mockRejectedValueOnce(httpError(409, { reason: 'lease-lost', lease: lease({ heldByYou: false }) }))
        .mockResolvedValueOnce(saved(4));
      const session = create();
      await session.open();
      session.stage({ step: 1 }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: true });

      session.stage({ step: 2 }, ['clip.move']);
      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: true, project: { graph: { step: 2 } } });
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);

      await session.reacquire();
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith(
        'p-1',
        expect.objectContaining({
          envelope: expect.objectContaining({ graph: { step: 2 } }),
          summary: { counts: { 'clip.add': 1, 'clip.move': 1 }, total: 2 },
        }),
      );
    });

    it('turns a reacquire into a conflict when the head moved under the draft', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'lease-lost', lease: lease({ heldByYou: false }) }));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      api.get.mockResolvedValue(detail({ revision: 9 }));
      await session.takeOver();

      expect(api.acquireLease).toHaveBeenLastCalledWith('p-1', { clientId: 'tab-a', takeover: true });
      expect(last()).toMatchObject({
        status: 'conflict',
        hasDraft: true,
        conflict: { reason: 'stale-revision', currentRevision: 9 },
        // The draft and its base stay in view; only Reload shows the head.
        project: { revision: 3, graph: { mine: true }, hasLease: true },
      });
    });

    it('never overwrites a newer head through conflict, lease lost and take over', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'stale-revision', currentRevision: 4 }));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(last()).toMatchObject({ status: 'conflict', hasDraft: true });

      // The renewal is refused while the conflict is still open; the conflict stays until resolved.
      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      await timers.fire((timer) => timer.ms === 30_000);
      expect(last()).toMatchObject({
        status: 'conflict',
        conflict: { reason: 'stale-revision' },
        project: { hasLease: false },
      });

      session.stage({ mine: 2 }, ['clip.move']);
      expect(last()).toMatchObject({ status: 'conflict', hasDraft: true, project: { graph: { mine: 2 } } });

      api.get.mockResolvedValue(detail({ revision: 4 }));
      expect(await session.takeOver()).toBe(true);
      expect(last()).toMatchObject({
        status: 'conflict',
        conflict: { reason: 'stale-revision', currentRevision: 4 },
        project: { revision: 3, graph: { mine: 2 }, hasLease: true },
      });
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(api.save).toHaveBeenLastCalledWith('p-1', expect.objectContaining({ expectedRevision: 3 }));
    });

    it('never saves a discarded draft after Reload, a refused lease, an edit and a take over', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'stale-revision', currentRevision: 4 }));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      expect(last()).toMatchObject({ status: 'conflict', hasDraft: true });

      // Reload reads B's revision 4, but B still holds the lease.
      api.get.mockResolvedValue(detail({ revision: 4, envelope: { ...detail().envelope!, graph: { theirs: true } } }));
      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      await session.reload();
      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: false, project: { revision: 4 } });

      // An editor that still shows the discarded draft reports the revision it was loaded from.
      // Loaded before Reload, it is refused (FL-174); even one that has the head's graph version
      // but still names revision 3 is never saved over revision 4.
      expect(session.stageEditor({ mine: 2 }, ['clip.move'], 3, 1)).toBe('superseded');
      session.stageEditor({ mine: 2 }, ['clip.move'], 3, 2);
      expect(await session.takeOver()).toBe(true);
      expect(last()).toMatchObject({ status: 'conflict', conflict: { currentRevision: 4 }, hasDraft: true });
      expect(api.save).toHaveBeenCalledTimes(1);
    });

    it('carries an editor edit over its own save the editor has not heard of yet', async () => {
      api.save.mockResolvedValueOnce(saved(4)).mockResolvedValueOnce(saved(5));
      const session = create();
      await session.open();
      session.stageEditor({ step: 1 }, ['editor.save'], 3, 0);
      await timers.fire((timer) => timer.ms === 1500);
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 4 } });

      // The next edit lands before the editor sees revision 4: it still reports base 3.
      session.stageEditor({ step: 2 }, ['editor.save'], 3, 0);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith('p-1', expect.objectContaining({ expectedRevision: 4 }));
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 5 } });
    });

    it('never carries an editor edit over a save that was not the editor’s own graph', async () => {
      api.save.mockResolvedValueOnce(saved(4)).mockResolvedValueOnce(saved(5));
      const session = create();
      await session.open();
      // A canonical command stored by the host: the editor has not loaded it.
      session.stage({ command: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);
      // The editor reloaded to the command's graph (version 1) but its mount still names revision 3.
      session.stageEditor({ editor: true }, ['editor.save'], 3, 1);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith('p-1', expect.objectContaining({ expectedRevision: 3 }));
    });

    it('forgets the editor’s own saves once the project is read again', async () => {
      api.save.mockResolvedValueOnce(saved(4)).mockResolvedValueOnce(saved(6));
      const session = create();
      await session.open();
      session.stageEditor({ step: 1 }, ['editor.save'], 3, 0);
      await timers.fire((timer) => timer.ms === 1500);
      api.get.mockResolvedValue(detail({ revision: 5 }));
      await session.reload();
      session.stageEditor({ stale: true }, ['editor.save'], 3, 1);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith('p-1', expect.objectContaining({ expectedRevision: 3 }));
    });

    it('sends an edit from an editor still showing an older revision against that revision', async () => {
      api.save.mockResolvedValueOnce(saved(5));
      api.get.mockResolvedValue(detail({ revision: 4 }));
      const session = create();
      await session.open();

      session.stageEditor({ stale: true }, ['clip.add'], 3, 0);
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith('p-1', expect.objectContaining({ expectedRevision: 3 }));
    });

    it('keeps the conflict when the lease lapses and is reacquired over a moved head', async () => {
      api.save.mockRejectedValueOnce(httpError(409, { reason: 'stale-revision', currentRevision: 4 }));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-lost', lease: lease({ heldByYou: false }) }),
      );
      await timers.fire((timer) => timer.ms === 30_000);
      expect(last()).toMatchObject({ status: 'conflict', project: { hasLease: false } });

      api.get.mockResolvedValue(detail({ revision: 4 }));
      expect(await session.reacquire()).toBe(true);
      expect(last()).toMatchObject({ status: 'conflict', conflict: { currentRevision: 4 }, hasDraft: true });
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);
      expect(api.save).toHaveBeenCalledTimes(1);
    });

    it('sends a draft staged during a save against the revision that save stored', async () => {
      let resolveFirst: (value: ReturnType<typeof saved>) => void = () => {};
      api.save
        .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
        .mockResolvedValueOnce(saved(5));
      const session = create();
      await session.open();
      session.stage({ step: 1 }, ['clip.add']);
      const firing = timers.fire((timer) => timer.ms === 1500);
      await flushPromises();
      session.stage({ step: 2 }, ['clip.move']);
      resolveFirst(saved(4));
      await firing;
      await flushPromises();
      expect(last()).toMatchObject({ status: 'dirty', project: { revision: 4, graph: { step: 2 } } });

      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenLastCalledWith(
        'p-1',
        expect.objectContaining({ expectedRevision: 4, envelope: expect.objectContaining({ graph: { step: 2 } }) }),
      );
    });

    it('renews the lease on the timer and drops to review when renewal is refused', async () => {
      const session = create();
      await session.open();

      await timers.fire((timer) => timer.ms === 30_000);
      expect(api.acquireLease).toHaveBeenCalledTimes(2);
      expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);

      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      await timers.fire((timer) => timer.ms === 30_000);
      expect(last()).toMatchObject({ status: 'lease-lost', project: { hasLease: false } });
    });

    it.each(['project-archived', 'project-trashed'] as const)(
      'recovers the final editor snapshot when %s arrives before generated invalidation',
      async (reason) => {
        websocketStore.connected.set(true);
        const session = create();
        await session.open();
        const operationId = '0195e2a0-0000-7000-8000-000000000012';
        const generatedId = `reverse-${operationId}`;
        const initial = { timeline: { items: [{ generatedId, from: 10 }] } };
        session.stageEditor(initial, ['editor.save'], 3, 0);
        const finalGraph = { timeline: { items: [{ generatedId, from: 42 }] } };
        const listen = vi.spyOn(websocketEvents, 'on');
        let staged: unknown;
        const access = createStudioGeneratedAccess(
          () => {
            // The final frame message is normalized at the host, then judged by the route gate
            // and the real project session, including the editor revision and graph version.
            const graph = storeGeneratedMedia({
              timeline: {
                items: [
                  {
                    ...finalGraph.timeline.items[0],
                    mediaId: generatedMediaAlias(generatedId),
                    src: '/private-preview',
                  },
                ],
              },
            });
            const decision = decideStudioDraft(
              {
                accessLost: false,
                forbidden: false,
                authenticated: true,
                access: session.state.access,
                status: session.state.status,
                conflict: session.state.conflict,
              },
              graph,
            );
            staged = decision.stage
              ? studioDraftResult(session.stageEditor(graph, ['editor.save'], 3, 0), session.state.hasDraft)
              : decision.result;
          },
          vi.fn(async () =>
            Response.json({
              operationId,
              projectId: 'p-1',
              generatedId,
              frames: 300,
              frameRate: { num: 30, den: 1 },
              width: 32,
              height: 32,
              browserPreview: {
                generatedId: `reverse-preview-${operationId}`,
                checksum: 'ab'.repeat(32),
                contentType: 'video/mp4',
                profile: 'h264-main-3.2-aac-lc-v1',
                delivery: 'authenticated',
              },
            }),
          ),
        );
        try {
          await access.admit('p-1', initial, 3);
          api.acquireLease.mockRejectedValueOnce(httpError(409, { reason, currentRevision: 3 }));
          await timers.fire((timer) => timer.ms === 30_000);
          expect(session.state).toMatchObject({ status: 'review', access: 'owner', project: { hasLease: false } });
          const invalidate = listen.mock.calls.find(([event]) => event === 'StudioProjectInvalidatedV1')![1] as (data: {
            projectId: string | null;
          }) => void;
          invalidate({ projectId: 'p-1' });
          expect(staged).toEqual({ status: 'staged' });
          expect(session.state).toMatchObject({
            status: 'review',
            hasDraft: true,
            project: { graph: finalGraph, revision: 3, graphVersion: 0, hasLease: false },
          });
          expect(session.stageEditor({ stale: true }, ['editor.save'], 3, -1)).toBe('superseded');
          expect(session.stage({ hostCommand: true })).toBe('ignored');
          await session.flush();
          session.setOnline(false);
          session.setOnline(true);
          await session.flush();
          expect(timers.pending()).toEqual([]);
          expect(api.save).not.toHaveBeenCalled();
          expect(session.state.project.graph).toEqual(finalGraph);
        } finally {
          access.dispose();
          listen.mockRestore();
          await session.dispose();
        }
      },
    );

    it.each(['project-archived', 'project-trashed'])(
      'keeps %s authoritative when an earlier save answers before the final recovery draft',
      async (reason) => {
        let finish!: (result: StudioProjectSaveResponseDto) => void;
        api.save.mockImplementationOnce(
          () =>
            new Promise<StudioProjectSaveResponseDto>((resolve) => {
              finish = resolve;
            }),
        );
        const session = create();
        await session.open();
        session.stageEditor({ edit: 1 }, ['editor.save'], 3, 0);
        const saving = session.flush();
        api.acquireLease.mockRejectedValueOnce(httpError(409, { reason, currentRevision: 4 }));
        await timers.fire((timer) => timer.ms === 30_000);
        const revokedEpoch = session.state.project.leaseEpoch;
        expect(session.state.project).toMatchObject({ hasLease: false, leaseExpiresAt: null, graphDigest: null });
        finish(saved(4));
        await saving;
        expect(session.stageEditor({ edit: 2 }, ['editor.save'], 3, 0)).toBe('staged');
        expect(session.state).toMatchObject({
          status: 'review',
          conflict: { reason },
          hasDraft: true,
          project: {
            graph: { edit: 2 },
            revision: 4,
            hasLease: false,
            leaseEpoch: revokedEpoch,
            leaseExpiresAt: null,
            graphDigest: null,
          },
        });
        await session.flush();
        expect(api.save).toHaveBeenCalledOnce();
        expect(timers.pending()).toEqual([]);
        await session.dispose();
      },
    );

    it('turns read-only, keeping the draft, when the owner archives the project elsewhere', async () => {
      const session = create();
      await session.open();
      session.stage({ tracks: ['t1', 't2'] }, ['clip.add']);

      api.acquireLease.mockRejectedValueOnce(httpError(409, { reason: 'project-archived', currentRevision: 3 }));
      await timers.fire((timer) => timer.ms === 30_000);

      expect(last()).toMatchObject({
        status: 'review',
        project: { hasLease: false },
        conflict: { reason: 'project-archived' },
        hasDraft: true,
      });
      expect(timers.pending()).toEqual([]);
    });
  });

  // FL-174: a canonical command or undo stages the host's own graph; the editor reloads to show it.
  // An editor draft sent before that reload was built without the command and must never replace it.
  describe('an untouched visit (FL-2233)', () => {
    it('saves nothing when the editor hands back the stored document, and saves the first real edit', async () => {
      api.save.mockResolvedValue(saved(4));
      api.get.mockResolvedValue(
        detail({
          envelope: {
            schemaVersion: 1,
            engine: 'freecut',
            engineRevision: 'rev',
            graph: { id: 'g', updatedAt: 1, timeline: { items: [] } },
          },
        }),
      );
      const session = create();
      await session.open();

      // Opening the project rewrites Freecut's project file, which stamps a new `updatedAt`.
      expect(session.stageEditor({ timeline: { items: [] }, id: 'g', updatedAt: 2 }, ['editor.save'], 3, 0)).toBe(
        'unchanged',
      );
      expect(studioDraftResult('unchanged', false)).toEqual({ status: 'staged' });
      await session.flush();
      expect(api.save).not.toHaveBeenCalled();
      expect(last()).toMatchObject({ hasDraft: false, project: { revision: 3 } });

      const edited = { id: 'g', updatedAt: 3, timeline: { items: [{ id: 'clip' }] } };
      expect(session.stageEditor(edited, ['editor.save'], 3, 0)).toBe('staged');
      await session.flush();
      expect(api.save).toHaveBeenCalledOnce();
      expect(api.save.mock.calls[0][1].envelope.graph).toEqual(edited);
    });
  });

  describe('host graph and editor drafts (FL-174)', () => {
    const command = {
      id: 'clip.add',
      payload: { trackId: 'v1', assetId: 'a-1', at: { num: 0, den: 1 } },
      revision: 3,
      idempotencyKey: 'cmd-1',
      issuedAt: 5,
    };

    it('keeps a staged command’s effect when an editor draft from before the remount arrives', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      expect(last().project.graphVersion).toBe(0);

      expect(session.stage({ command: true }, ['clip.add'], [command as never])).toBe('staged');
      expect(last()).toMatchObject({ status: 'dirty', project: { graph: { command: true }, graphVersion: 1 } });

      // The editor still shows version 0: this draft never saw the command.
      expect(session.stageEditor({ editor: 'before' }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last()).toMatchObject({ hasDraft: true, project: { graph: { command: true }, graphVersion: 1 } });

      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(api.save).toHaveBeenCalledWith(
        'p-1',
        expect.objectContaining({
          expectedRevision: 3,
          envelope: expect.objectContaining({ graph: { command: true } }),
          commands: [expect.objectContaining({ id: 'clip.add', idempotencyKey: 'cmd-1' })],
        }),
      );
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { revision: 4 } });
    });

    it('takes the remounted editor’s draft, built on the command, together with the command', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      session.stage({ command: true }, ['clip.add'], [command as never]);
      expect(session.stageEditor({ editor: 'before' }, ['editor.save'], 3, 0)).toBe('superseded');

      // After the remount the editor loaded version 1, the command's graph, and edits on top of it.
      expect(session.stageEditor({ command: true, editor: 'after' }, ['editor.save'], 3, 1)).toBe('staged');
      await timers.fire((timer) => timer.ms === 1500);
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(api.save).toHaveBeenCalledWith(
        'p-1',
        expect.objectContaining({
          expectedRevision: 3,
          envelope: expect.objectContaining({ graph: { command: true, editor: 'after' } }),
          summary: { counts: { 'clip.add': 1, 'editor.save': 1 }, total: 2 },
          commands: [expect.objectContaining({ id: 'clip.add' })],
        }),
      );
    });

    it('refuses an editor draft from before a command that is already saved, instead of a conflict', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      session.stage({ command: true }, ['clip.add'], [command as never]);
      await timers.fire((timer) => timer.ms === 1500);

      expect(session.stageEditor({ editor: 'before' }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, conflict: null });
      expect(last().project).toMatchObject({ revision: 4, graph: { command: true } });
      expect(timers.pending().some((timer) => timer.ms === 1500)).toBe(false);
      expect(api.save).toHaveBeenCalledTimes(1);
    });

    it('keeps an undo staged by the host over an editor draft from before it', async () => {
      const session = create();
      await session.open();
      session.stageEditor({ step: 1 }, ['editor.save'], 3, 0);
      // `history.undo` stages the replaced graph as the host's own.
      session.stage({ tracks: ['t1'] }, ['history.undo']);
      expect(session.stageEditor({ step: 2 }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last().project).toMatchObject({ graph: { tracks: ['t1'] }, graphVersion: 1 });
    });

    it('refuses a draft from before Reload or a restore, and takes one from after it', async () => {
      api.restore.mockResolvedValue(saved(6));
      const session = create();
      await session.open();

      api.get.mockResolvedValue(detail({ revision: 5 }));
      await session.reload();
      expect(last().project).toMatchObject({ revision: 5, graphVersion: 1 });
      expect(session.stageEditor({ stale: true }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false });

      api.get.mockResolvedValue(detail({ revision: 6 }));
      expect(await session.restore(2)).toBe(true);
      expect(last().project).toMatchObject({ revision: 6, graphVersion: 2 });
      expect(session.stageEditor({ stale: true }, ['editor.save'], 5, 1)).toBe('superseded');
      expect(session.stageEditor({ fresh: true }, ['editor.save'], 6, 2)).toBe('staged');
      expect(last()).toMatchObject({ status: 'dirty', hasDraft: true, project: { graph: { fresh: true } } });
    });

    it('never takes an editor draft for the host’s own graph', async () => {
      const session = create();
      await session.open();
      expect(session.stageEditor({ step: 1 }, ['editor.save'], 3, 0)).toBe('staged');
      expect(last().project.graphVersion).toBe(0);
      session.stage({ command: true }, ['clip.add'], [command as never]);
      expect(last().project.graphVersion).toBe(1);
      expect(session.stageEditor({ step: 2 }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last().project).toMatchObject({ graph: { command: true }, graphVersion: 1 });
    });

    it('refuses a late editor draft after a take over finds a moved head and no draft', async () => {
      const session = create();
      await session.open();
      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      await timers.fire((timer) => timer.ms === 30_000);
      expect(last()).toMatchObject({ status: 'lease-lost', hasDraft: false });

      api.get.mockResolvedValue(
        detail({
          revision: 5,
          envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { theirs: true } },
        }),
      );
      expect(await session.takeOver()).toBe(true);
      expect(last()).toMatchObject({
        status: 'saved',
        project: { revision: 5, graph: { theirs: true }, graphVersion: 1 },
      });
      // Made on revision 3 before the editor reloaded to the head: never staged over it.
      expect(session.stageEditor({ late: true }, ['editor.save'], 3, 0)).toBe('superseded');
      expect(last()).toMatchObject({ hasDraft: false, project: { graph: { theirs: true } } });
      expect(session.stageEditor({ next: true }, ['editor.save'], 5, 1)).toBe('staged');
    });

    it('keeps the version when a take over finds the head where this tab left it', async () => {
      const session = create();
      await session.open();
      api.acquireLease.mockRejectedValueOnce(
        httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) }),
      );
      await timers.fire((timer) => timer.ms === 30_000);
      expect(await session.takeOver()).toBe(true);
      expect(last().project).toMatchObject({ revision: 3, graphVersion: 0 });
      expect(session.stageEditor({ kept: true }, ['editor.save'], 3, 0)).toBe('staged');
    });

    it('never advances the version for the editor’s own drafts, their saves or a take over', async () => {
      api.save.mockResolvedValue(saved(4));
      const session = create();
      await session.open();
      session.stageEditor({ step: 1 }, ['editor.save'], 3, 0);
      await timers.fire((timer) => timer.ms === 1500);
      expect(session.stageEditor({ step: 2 }, ['editor.save'], 3, 0)).toBe('staged');
      api.get.mockResolvedValue(detail({ revision: 4 }));
      expect(await session.takeOver()).toBe(true);
      expect(last()).toMatchObject({ status: 'dirty', hasDraft: true });
      expect(last().project.graphVersion).toBe(0);
    });
  });

  describe('new draft', () => {
    it('recovers the original create before saving edits made during and after response loss', async () => {
      let rejectCreate!: (error: Error) => void;
      api.create
        .mockReturnValueOnce(new Promise<StudioProjectDetailDto>((_, reject) => (rejectCreate = reject)))
        .mockResolvedValueOnce(detail({ id: 'p-new', name: 'Untitled project', revision: 1 }));
      api.save.mockResolvedValue(saved(2));
      const session = create(null);
      await session.open();
      session.stage({ first: true });
      const first = session.flush();
      session.stage({ second: true });
      expect(await session.rename('Later name')).toBe(false);
      rejectCreate(new TypeError('Failed to fetch'));
      await first;
      session.stage({ latest: true });
      await session.flush();
      expect(api.create.mock.calls[1]).toEqual(api.create.mock.calls[0]);
      expect(api.create.mock.calls[1][0]).toMatchObject({ requestKey: 'key-1', envelope: { graph: { first: true } } });
      expect(last()).toMatchObject({ status: 'dirty', project: { id: 'p-new', revision: 1, graph: { latest: true } } });
      await session.flush();
      expect(api.save).toHaveBeenCalledExactlyOnceWith(
        'p-new',
        expect.objectContaining({
          requestKey: 'key-2',
          expectedRevision: 1,
          envelope: expect.objectContaining({ graph: { latest: true } }),
        }),
      );
      expect(api.create).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])(
      'offers lease recovery after replay when another editor holds the lease: %s',
      async (heldByAnother) => {
        api.create.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(
          detail({
            id: 'p-new',
            name: 'Untitled project',
            revision: 1,
            lease: lease({ heldByYou: false, heldByAnother }),
          }),
        );
        const session = create(null);
        await session.open();
        session.stage({ first: true });
        await session.flush();
        session.stage({ latest: true });
        await session.flush();
        expect(last()).toMatchObject({
          status: 'lease-lost',
          hasDraft: true,
          project: { id: 'p-new', revision: 1, hasLease: false, graph: { latest: true } },
          conflict: { reason: 'lease-lost', currentRevision: 1, lease: { heldByAnother } },
        });
        expect(api.acquireLease).not.toHaveBeenCalled();
        api.get.mockResolvedValue(detail({ id: 'p-new', revision: 1 }));
        expect(await session.reacquire()).toBe(true);
        expect(api.acquireLease).toHaveBeenCalledWith('p-new', { clientId: 'tab-a', takeover: false });
        expect(last()).toMatchObject({ status: 'dirty', hasDraft: true, project: { hasLease: true } });
      },
    );

    it.each(['reacquire', 'takeOver'] as const)(
      'keeps descendant drafts based on the initial creation when replay finds a newer head: %s',
      async (recover) => {
        const current = detail({
          id: 'p-new',
          revision: 2,
          envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { theirs: true } },
          lease: lease({ heldByYou: false, heldByAnother: true }),
        });
        api.create.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(current);
        api.get.mockResolvedValue(current);
        const session = create(null);
        await session.open();
        session.stageEditor({ first: true }, ['editor.save'], 0, 0);
        await session.flush();
        session.stageEditor({ latest: true }, ['editor.save'], 0, 0);
        await session.flush();
        expect(last()).toMatchObject({
          status: 'conflict',
          hasDraft: true,
          project: { id: 'p-new', revision: 1, graph: { latest: true }, hasLease: false },
          conflict: { reason: 'stale-revision', currentRevision: 2 },
        });
        // The editor still reports its old base; only its own accepted create may advance it to 1.
        session.stageEditor({ final: true }, ['editor.save'], 0, 0);
        expect(await session[recover]()).toBe(true);
        expect(last()).toMatchObject({
          status: 'conflict',
          project: { revision: 1, graph: { final: true }, hasLease: true },
          conflict: { reason: 'stale-revision', currentRevision: 2 },
        });
        await session.flush();
        expect(api.save).not.toHaveBeenCalled();
      },
    );

    it('replaces the editor graph with the current replay head when no newer draft remains', async () => {
      const current = detail({
        id: 'p-new',
        revision: 2,
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { theirs: true } },
        lease: lease({ heldByYou: false, heldByAnother: true }),
      });
      api.create.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(current);
      api.get.mockResolvedValue(current);
      const session = create(null);
      await session.open();
      session.stageEditor({ first: true }, ['editor.save'], 0, 0);
      await session.flush();
      await session.flush();
      expect(last()).toMatchObject({
        status: 'lease-lost',
        hasDraft: false,
        project: { id: 'p-new', revision: 2, graph: { theirs: true }, graphVersion: 1 },
      });
      expect(session.stageEditor({ stale: true }, ['editor.save'], 0, 0)).toBe('superseded');
      expect(await session.reacquire()).toBe(true);
      expect(last()).toMatchObject({
        status: 'saved',
        project: { revision: 2, graph: { theirs: true }, graphVersion: 1 },
      });
      expect(api.save).not.toHaveBeenCalled();
    });

    it('creates the project on the first save and switches to its id', async () => {
      api.create.mockResolvedValue(detail({ id: 'p-new', name: 'Untitled project', revision: 1 }));
      const session = create(null);
      await session.open();

      expect(api.get).not.toHaveBeenCalled();
      expect(last().project).toMatchObject({ id: STUDIO_DRAFT_PROJECT_ID, revision: 0, hasLease: true });

      session.stage({ tracks: [] }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      expect(api.create).toHaveBeenCalledWith({
        name: 'Untitled project',
        clientId: 'tab-a',
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { tracks: [] } },
        requestKey: 'key-1',
      });
      expect(last()).toMatchObject({ status: 'saved', project: { id: 'p-new', revision: 1, hasLease: true } });
      expect(timers.pending().map((timer) => timer.ms)).toEqual([30_000]);
    });

    it('creates nothing on the server until something is placed (FL-677)', async () => {
      api.create.mockResolvedValue(detail({ id: 'p-new', name: 'Untitled project', revision: 1 }));
      const session = create(null);
      await session.open();

      // Opening Studio stages the editor's empty project: it stays a draft in this tab.
      const empty = { id: 'g', timeline: { tracks: [{ id: 't1' }], items: [], compositions: [] } };
      session.stageEditor(empty, ['editor.save'], 0, 0);
      await session.flush();
      expect(api.create).not.toHaveBeenCalled();
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { id: STUDIO_DRAFT_PROJECT_ID } });

      // The first clip creates it.
      const placed = { ...empty, timeline: { ...empty.timeline, items: [{ id: 'clip', mediaId: 'a' }] } };
      session.stageEditor(placed, ['editor.save'], 0, 0);
      await session.flush();
      expect(api.create).toHaveBeenCalledOnce();
      expect(api.create.mock.calls[0][0].envelope.graph).toEqual(placed);
      expect(last()).toMatchObject({ status: 'saved', project: { id: 'p-new' } });
    });

    it('calls an export empty when its main timeline places nothing, as the server does (FL-677)', () => {
      const nestedOnly = { timeline: { items: [], compositions: [{ id: 'c', items: [{ id: 'clip' }] }] } };
      // A draft that holds a nested sequence is kept, but exporting it would render nothing.
      expect(isEmptyStudioGraph(nestedOnly)).toBe(false);
      expect(isEmptyStudioExport(nestedOnly)).toBe(true);
      expect(isEmptyStudioExport(null)).toBe(true);
      expect(isEmptyStudioExport({ timeline: { items: [{ id: 'clip' }] } })).toBe(false);
      // FL-2117: a new project nobody has touched has no timeline yet.
      expect(isEmptyStudioExport({ id: 'p', metadata: { width: 1920, height: 1080 } })).toBe(true);
    });

    it('calls a graph empty only when nothing is placed (FL-677)', () => {
      expect(isEmptyStudioGraph(null)).toBe(true);
      expect(isEmptyStudioGraph({ timeline: { items: [] } })).toBe(true);
      expect(isEmptyStudioGraph({ timeline: { items: [], compositions: [{ id: 'c', items: [] }] } })).toBe(true);
      expect(isEmptyStudioGraph({ timeline: { items: [{ id: 'clip' }] } })).toBe(false);
      expect(isEmptyStudioGraph({ timeline: { items: [], compositions: [{ id: 'c', items: [{}] }] } })).toBe(false);
      // Other shapes are left to the renderer.
      expect(isEmptyStudioGraph({ tracks: [] })).toBe(false);
    });

    it('creates nothing for the timeline-less draft a fresh /studio visit stages (FL-2233)', async () => {
      api.create.mockResolvedValue(detail({ id: 'p-new', name: 'Untitled project', revision: 1 }));
      const session = create(null);
      await session.open();

      const fresh = {
        id: 'frameleaf-draft',
        name: 'Untitled project',
        duration: 0,
        schemaVersion: 15,
        metadata: { width: 1920, height: 1080, fps: 30 },
      };
      expect(isEmptyStudioGraph(fresh)).toBe(true);
      session.stageEditor(fresh, ['editor.save'], 0, 0);
      await session.flush();
      expect(api.create).not.toHaveBeenCalled();
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { id: STUDIO_DRAFT_PROJECT_ID } });

      const placed = { ...fresh, timeline: { tracks: [{ id: 't1' }], items: [{ id: 'clip', mediaId: 'a' }] } };
      expect(isEmptyStudioGraph(placed)).toBe(false);
      session.stageEditor(placed, ['editor.save'], 0, 0);
      await session.flush();
      expect(api.create).toHaveBeenCalledOnce();
    });

    it('serializes creation and retries a lost response with the same request before saving to the returned project', async () => {
      let rejectCreate!: (error: Error) => void;
      api.create
        .mockReturnValueOnce(new Promise<StudioProjectDetailDto>((_, reject) => (rejectCreate = reject)))
        .mockResolvedValueOnce(
          detail({
            id: 'p-new',
            name: 'Untitled project',
            revision: 1,
            lease: lease({ renewMs: 45_000, autosaveDebounceMs: 2500 }),
          }),
        );
      api.save.mockResolvedValue(saved(2));
      const session = create(null);
      await session.open();
      session.stage({ tracks: ['a'] }, ['clip.add']);

      const first = session.flush();
      const concurrent = session.flush();
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(last()).toMatchObject({ status: 'saving', hasDraft: true });
      rejectCreate(new TypeError('Failed to fetch'));
      await Promise.all([first, concurrent]);

      expect(last()).toMatchObject({
        status: 'dirty',
        hasDraft: true,
        project: { id: STUDIO_DRAFT_PROJECT_ID, revision: 0, graph: { tracks: ['a'] } },
      });
      await timers.fire((timer) => timer.ms === 5000);

      const request = {
        name: 'Untitled project',
        clientId: 'tab-a',
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { tracks: ['a'] } },
        requestKey: 'key-1',
      };
      expect(api.create.mock.calls).toEqual([[request], [request]]);
      expect(last()).toMatchObject({
        status: 'saved',
        hasDraft: false,
        project: { id: 'p-new', revision: 1, hasLease: true, graph: { tracks: ['a'] } },
      });
      expect(timers.pending().map((timer) => timer.ms)).toEqual([45_000]);

      session.stage({ tracks: ['a', 'b'] }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 2500);

      expect(api.create).toHaveBeenCalledTimes(2);
      expect(api.save).toHaveBeenCalledExactlyOnceWith('p-new', {
        clientId: 'tab-a',
        requestKey: 'key-2',
        expectedRevision: 1,
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { tracks: ['a', 'b'] } },
        summary: { counts: { 'clip.add': 1 }, total: 1 },
      });
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false, project: { id: 'p-new', revision: 2 } });
    });
  });

  describe('restore', () => {
    it('flushes the draft, appends the restore against the current head and reloads the graph', async () => {
      api.save.mockResolvedValue(saved(4));
      api.restore.mockResolvedValue(saved(5));
      api.get.mockResolvedValueOnce(detail()).mockResolvedValueOnce(
        detail({
          revision: 5,
          envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { old: true } },
        }),
      );
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);

      const ok = await session.restore(1);

      expect(ok).toBe(true);
      expect(api.save).toHaveBeenCalledTimes(1);
      expect(api.restore).toHaveBeenCalledWith('p-1', {
        clientId: 'tab-a',
        requestKey: 'key-2',
        expectedRevision: 4,
        revision: 1,
      });
      expect(last()).toMatchObject({ status: 'saved', project: { revision: 5, graph: { old: true } } });
    });

    it('takes no edit while the restore is under way, and takes them again after it', async () => {
      let finish!: (value: StudioProjectSaveResponseDto) => void;
      api.restore.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
      const session = create();
      await session.open();
      const restoring = session.restore(1);
      await flushPromises();
      expect(session.stage({ step: 9 })).toBe('ignored');
      api.get.mockResolvedValue(detail({ revision: 4 }));
      finish(saved(4));
      await expect(restoring).resolves.toBe(true);
      expect(last()).toMatchObject({ status: 'saved', hasDraft: false });
      expect(session.stage({ step: 10 })).toBe('staged');
    });

    it('refuses to restore without the lease', async () => {
      api.get.mockResolvedValue(detail({ access: StudioProjectAccess.Reviewer }));
      const session = create();
      await session.open();

      expect(await session.restore(1)).toBe(false);
      expect(api.restore).not.toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('releases the lease, cancels timers and ignores late responses', async () => {
      let resolveSave!: (value: StudioProjectSaveResponseDto) => void;
      api.save.mockReturnValueOnce(new Promise<StudioProjectSaveResponseDto>((resolve) => (resolveSave = resolve)));
      const session = create();
      await session.open();
      session.stage({ mine: true }, ['clip.add']);
      await timers.fire((timer) => timer.ms === 1500);

      await session.dispose();
      const before = states.length;
      resolveSave(saved(4));
      await flushPromises();

      expect(api.releaseLease).toHaveBeenCalledWith('p-1', { clientId: 'tab-a' }, { keepalive: false });
      expect(timers.pending()).toEqual([]);
      expect(states.length).toBe(before);
    });

    it('releases with a keepalive request when the page is unloading, so a reload can take the lease', async () => {
      const session = create();
      await session.open();

      await session.dispose({ keepalive: true });

      expect(api.releaseLease).toHaveBeenCalledWith('p-1', { clientId: 'tab-a' }, { keepalive: true });
    });
  });
});

describe('a lease left by another window of this browser (FL-2060)', () => {
  const heldElsewhere = () =>
    httpError(409, { reason: 'lease-held', lease: lease({ heldByYou: false, heldByAnother: true }) });

  const setup = (holderGone: boolean) => {
    const api = makeApi();
    let released: ((projectId: string) => void) | undefined;
    const presence = {
      hold: vi.fn(),
      drop: vi.fn(),
      holderGone: vi.fn().mockResolvedValue(holderGone),
      listen: vi.fn((listener: (projectId: string) => void) => (released = listener)),
      close: vi.fn(),
    };
    const states: StudioProjectSessionState[] = [];
    const timers = makeTimers();
    const session = createStudioProjectSession({
      api,
      clientId: 'tab-b',
      projectId: 'p-1',
      name: 'Untitled project',
      engineRevision: 'rev',
      onChange: (state) => void states.push(state),
      setTimer: timers.setTimer,
      isOnline: () => true,
      presence,
    });
    return { api, presence, session, timers, last: () => states.at(-1)!, release: (id: string) => released?.(id) };
  };

  it('takes over at open when the window that held it is gone', async () => {
    const { api, presence, session, last } = setup(true);
    api.acquireLease.mockRejectedValueOnce(heldElsewhere());
    await session.open();

    expect(presence.holderGone).toHaveBeenCalledWith('p-1', '2026-09-22T12:01:30.000Z');
    // Bound to the lease it saw: one renewed or taken by another instance during the check is kept.
    expect(api.acquireLease).toHaveBeenLastCalledWith('p-1', {
      clientId: 'tab-b',
      takeover: true,
      expectedExpiresAt: '2026-09-22T12:01:30.000Z',
    });
    // The gone window may have saved meanwhile, so the project is read again before editing.
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(last()).toMatchObject({ status: 'saved', project: { hasLease: true } });
    expect(presence.hold).toHaveBeenCalledWith('p-1', '2026-09-22T12:01:30.000Z');
  });

  it('stays in review when a live window holds it', async () => {
    const { api, session, last } = setup(false);
    api.acquireLease.mockRejectedValueOnce(heldElsewhere());
    await session.open();

    expect(api.acquireLease).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject({ status: 'lease-lost', project: { hasLease: false } });
  });

  it('takes the lease as soon as the holding window gives it up', async () => {
    const { api, session, last, release } = setup(false);
    api.acquireLease.mockRejectedValueOnce(heldElsewhere());
    await session.open();

    release('p-other');
    expect(api.acquireLease).toHaveBeenCalledTimes(1);
    release('p-1');
    await flushPromises();

    // Asked for, never taken over: of several waiting windows exactly one gets it.
    expect(api.acquireLease).toHaveBeenLastCalledWith('p-1', { clientId: 'tab-b', takeover: false });
    expect(last()).toMatchObject({ status: 'saved', project: { hasLease: true } });
  });

  it('asks once more shortly after when the release has not landed yet', async () => {
    const { api, session, last, release, timers } = setup(false);
    api.acquireLease.mockRejectedValueOnce(heldElsewhere()).mockRejectedValueOnce(heldElsewhere());
    await session.open();

    release('p-1');
    await flushPromises();
    expect(last()).toMatchObject({ status: 'lease-lost' });
    await timers.fire((timer) => timer.ms === 1000);

    expect(api.acquireLease).toHaveBeenCalledTimes(3);
    expect(last()).toMatchObject({ status: 'saved', project: { hasLease: true } });
  });

  it('does not take over for a window that closed while it waited for an answer', async () => {
    const { api, presence, session } = setup(true);
    let answer!: (gone: boolean) => void;
    presence.holderGone.mockReturnValueOnce(new Promise<boolean>((resolve) => (answer = resolve)));
    api.acquireLease.mockRejectedValueOnce(heldElsewhere());
    const opening = session.open();
    await flushPromises();
    await session.dispose();
    answer(true);
    await opening;

    expect(api.acquireLease).toHaveBeenCalledTimes(1);
  });

  it('never records a copy’s lease under the project it was copied from', async () => {
    const { api, presence, session } = setup(false);
    api.acquireLease.mockRejectedValueOnce(heldElsewhere());
    await session.open();
    api.create.mockResolvedValue({
      ...detail({ id: 'p-2', revision: 1 }),
      lease: lease({ expiresAt: '2026-09-22T12:05:00.000Z' }),
    });

    await expect(session.saveAsCopy('Copy')).resolves.toBe('p-2');

    expect(presence.hold).not.toHaveBeenCalledWith('p-1', expect.anything());
    expect(presence.drop).not.toHaveBeenCalledWith('p-1', expect.anything());
    expect(presence.hold).toHaveBeenLastCalledWith('p-2', '2026-09-22T12:05:00.000Z');
  });

  it('tells the other windows when it gives the lease up', async () => {
    const { presence, session } = setup(false);
    await session.open();
    await session.dispose({ keepalive: true });

    expect(presence.drop).toHaveBeenCalledWith('p-1', true);
    expect(presence.close).toHaveBeenCalled();
  });
});

describe('rename (Studio.jsx renameProject)', () => {
  const make = (projectId: string | null) => {
    const api = makeApi();
    const timers = makeTimers();
    const session = createStudioProjectSession({
      api,
      clientId: 'tab-a',
      projectId,
      name: 'Untitled project',
      engineRevision: 'rev',
      onChange: () => {},
      now: () => 1000,
      setTimer: timers.setTimer,
      isOnline: () => true,
      newKey: () => 'key',
    });
    return { api, session };
  };

  it('renames a saved project on the server and keeps the stored name when refused', async () => {
    const { api, session } = make('p-1');
    await session.open();
    api.rename.mockResolvedValue({ name: 'Lake trip' });
    await expect(session.rename('  Lake trip  ')).resolves.toBe(true);
    expect(api.rename).toHaveBeenCalledWith('p-1', 'Lake trip');
    expect(session.state.project.name).toBe('Lake trip');

    api.rename.mockRejectedValue(new Error('403'));
    await expect(session.rename('Other')).resolves.toBe(false);
    expect(session.state.project.name).toBe('Lake trip');
    await expect(session.rename(' '.repeat(3))).resolves.toBe(false);
  });

  it('names a draft for its first save without asking the server', async () => {
    const { api, session } = make(null);
    await session.open();
    await expect(session.rename('Lake trip')).resolves.toBe(true);
    expect(api.rename).not.toHaveBeenCalled();
    expect(session.state.project.name).toBe('Lake trip');
  });
});

describe('saved-envelope acknowledgement across durable session operations', () => {
  const fixture = (projectId: string | null = 'p-1') => {
    const api = makeApi();
    const session = createStudioProjectSession({
      api,
      projectId,
      clientId: 'source-tab',
      name: 'Source acknowledgement',
      engineRevision: 'rev',
      onChange: () => undefined,
      now: () => 1000,
      isOnline: () => true,
      setTimer: makeTimers().setTimer,
      newKey: () => 'source-key',
    });
    return { api, session };
  };
  for (const mode of ['new', 'replayed', 'unchanged'] as const) {
    it(`${mode} save keeps only the returned server digest and clears it while saving`, async () => {
      const { api, session } = fixture();
      await session.open();
      expect(session.state.project.graphDigest).toBe('3'.repeat(64));
      let complete!: (value: StudioProjectSaveResponseDto) => void;
      api.save.mockReturnValue(
        new Promise<StudioProjectSaveResponseDto>((resolve) => {
          complete = resolve;
        }),
      );
      session.stage({ exactSavedGraph: mode });
      expect(session.state.project.graphDigest).toBeNull();
      const saving = session.flush();
      expect(session.state.project.graphDigest).toBeNull();
      complete({ ...saved(4), replayed: mode === 'replayed', unchanged: mode === 'unchanged' });
      await saving;
      expect(session.state.project.graphDigest).toBe('4'.repeat(64));
      await session.dispose();
      expect(session.state.project.graphDigest).toBeNull();
      expect(session.state.project.leaseExpiresAt).toBeNull();
    });
  }
  it('an unsaved draft has no acknowledgement; create keeps its actual initial saved digest', async () => {
    const { api, session } = fixture(null);
    await session.open();
    expect(session.state.project.graphDigest).toBeNull();
    api.create.mockResolvedValue(
      detail({
        id: 'created',
        revision: 1,
        digest: '1'.repeat(64),
        envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev', graph: { initial: true } },
      }),
    );
    session.stage({ initial: true });
    await session.flush();
    expect(session.state.project).toMatchObject({ id: 'created', revision: 1, graphDigest: '1'.repeat(64) });
    await session.dispose();
  });
  it('restore publishes only the reloaded saved envelope and advances the graph version', async () => {
    const { api, session } = fixture();
    await session.open();
    const version = session.state.project.graphVersion!;
    api.restore.mockResolvedValue(saved(4));
    api.get.mockResolvedValue(
      detail({
        revision: 4,
        digest: '4'.repeat(64),
        envelope: {
          schemaVersion: 1,
          engine: 'freecut',
          engineRevision: 'rev',
          graph: { restored: true },
        },
      }),
    );
    expect(await session.restore(1)).toBe(true);
    expect(session.state.project.graphDigest).toBe('4'.repeat(64));
    expect(session.state.project.graphVersion).toBeGreaterThan(version);
    await session.dispose();
  });
  it('withheld or absent acknowledgements never authorize source bytes', async () => {
    for (const withheld of [true, false]) {
      const { api, session } = fixture();
      api.get.mockResolvedValue(detail({ withheld, digest: withheld ? '3'.repeat(64) : null }));
      await session.open();
      expect(session.state.project.graphDigest).toBeNull();
      await session.dispose();
    }
  });
});
