import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DesktopWorkerService } from 'src/services/desktop-worker.service.js';
import { loadDesktopV3ModelProfilesByKey } from 'src/utils/desktop-model-catalogue.js';
import { assertDesktopResult } from 'src/utils/desktop-result.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';

const grant = { deviceId: 'device', sessionId: 'session', authorizationEpoch: 2, credentialHash: Buffer.alloc(32, 7) };
const auth = { authenticate: vi.fn(), renew: vi.fn() };
const broker = {
  hasPendingWork: vi.fn(),
  claim: vi.fn(),
  claimMany: vi.fn(),
  input: vi.fn(),
  heartbeatLease: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  attemptModelKey: vi.fn(),
  attemptTaskInfo: undefined as ReturnType<typeof vi.fn> | undefined,
  withdraw: vi.fn(),
  countFailure: vi.fn(),
  countCancel: vi.fn(),
  clearFailures: vi.fn(),
  withdrawnModels: vi.fn(),
  readyHolds: vi.fn(),
  clearExpiredWithdrawals: vi.fn(),
  pendingCounts: vi.fn(),
};
const warn = vi.spyOn(LoggingRepository.prototype, 'warn').mockImplementation(() => {});
const warnings = () => warn.mock.calls.map(([message]) => message);
const sessions = { revoke: vi.fn(), registerReadyModels: vi.fn(), deviceName: vi.fn() };
let service: DesktopWorkerService;
beforeEach(() => {
  vi.resetAllMocks();
  broker.attemptTaskInfo = undefined;
  warn.mockImplementation(() => {});
  auth.authenticate.mockResolvedValue(grant);
  broker.hasPendingWork.mockResolvedValue(true);
  broker.attemptModelKey.mockResolvedValue('face:model');
  broker.readyHolds.mockResolvedValue({ held: new Set(), expired: new Set() });
  service = new DesktopWorkerService(auth as never, broker as never, sessions as never, broker as never);
});
it('authenticates the exact claim bytes and returns only immutable task/lease metadata', async () => {
  broker.claim.mockResolvedValue({
    task: {
      id: 'task',
      modelKey: 'model',
      config: { z: 1, a: 2 },
      configSha256: 'config-hash',
      inputSha256: 'input-hash',
      inputKind: 'text',
      deadlineAt: new Date('2026-10-15T21:00:00Z'),
      input: Buffer.from('private'),
      ownerId: 'private-owner',
    },
    attempt: {
      id: 'attempt',
      qualificationId: 'qualification',
      generation: 3,
      expiresAt: new Date('2026-10-15T20:59:00Z'),
    },
    qualificationId: 'current-qualification',
    workerModelKey: 'model-of-this-desktop',
    qualificationExpiresAt: new Date('2026-10-15T20:59:30Z'),
  });
  const payload = '{"modelKeys":["model"],"waitMs":0}';
  const result = await service.claim('token', 'proof', payload, new AbortController().signal);
  expect(auth.authenticate).toHaveBeenCalledWith('token', 'proof', 'claim', payload);
  expect(broker.claim).toHaveBeenCalledWith(grant, ['model'], undefined);
  // a desktop that holds one lease says nothing about slots, and nothing is remembered about it
  expect(result.task).toMatchObject({
    id: 'attempt',
    taskId: 'task',
    sessionId: 'session',
    authorizationEpoch: 2,
    configJson: '{"a":2,"z":1}',
    generation: 3,
    maxInputBytes: 16_777_216,
    // the desktop's current qualification and the key it holds the model under, not the task's bookkeeping
    qualificationId: 'current-qualification',
    modelKey: 'model-of-this-desktop',
    qualificationExpiresAt: '2026-10-15T20:59:30.000Z',
  });
  expect(result.task).not.toHaveProperty('input');
  expect(result.task).not.toHaveProperty('ownerId');
});
it('returns an empty claim without retrying an empty model scope', async () => {
  expect(
    await service.claim('token', 'proof', '{"modelKeys":[],"waitMs":20000}', new AbortController().signal),
  ).toEqual({ task: null });
  expect(broker.claim).not.toHaveBeenCalled();
});
it('bounds claim windows and rejects unknown or malformed payloads', async () => {
  for (const payload of ['not json', '{"modelKeys":["m"],"waitMs":20001}', '{"modelKeys":["m"],"url":"https://other"}'])
    await expect(service.claim('token', 'proof', payload, new AbortController().signal)).rejects.toThrow();
  expect(broker.claim).not.toHaveBeenCalled();
});
it('cancels a waiting claim when the outbound connection closes', async () => {
  broker.claim.mockResolvedValue(undefined);
  const controller = new AbortController();
  const result = service.claim('token', 'proof', '{"modelKeys":["m"],"waitMs":20000}', controller.signal);
  await vi.waitFor(() => expect(broker.claim).toHaveBeenCalledTimes(1));
  controller.abort();
  await expect(result).rejects.toThrow();
});
it('hands a task straight back when the desktop hung up while its lease was being made', async () => {
  const controller = new AbortController();
  const lease = { task: { id: 'task', modelKey: 'face:model' }, attempt: { id: 'attempt' }, resumed: false };
  broker.fail.mockResolvedValue(true);
  broker.countCancel.mockResolvedValue(6);
  broker.countFailure.mockResolvedValue(1);
  broker.claim.mockImplementation(() => {
    controller.abort();
    return Promise.resolve(lease);
  });
  await expect(service.claim('token', 'proof', '{"modelKeys":["m"],"waitMs":0}', controller.signal)).rejects.toThrow();
  expect(broker.fail).toHaveBeenCalledExactlyOnceWith(grant, 'attempt', 'cancelled');
  // it is a hand-back like any other, and past the cap a failure
  expect(broker.countCancel).toHaveBeenCalledExactlyOnceWith(grant, 'face:model');
  expect(broker.countFailure).toHaveBeenCalledExactlyOnceWith(grant, 'face:model', false);
  // a lease the desktop already held and is working on is left alone
  broker.fail.mockClear();
  broker.claim.mockResolvedValue({ ...lease, resumed: true });
  await expect(service.claim('token', 'proof', '{"modelKeys":["m"],"waitMs":0}', controller.signal)).rejects.toThrow();
  expect(broker.fail).not.toHaveBeenCalled();
});
it('binds input and result proofs to the exact attempt and passes only scoped input', async () => {
  broker.input.mockResolvedValue(Buffer.from('fixture'));
  broker.complete.mockResolvedValue(true);
  expect(await service.input('token', 'proof', 'attempt')).toEqual(Buffer.from('fixture'));
  expect(auth.authenticate).toHaveBeenLastCalledWith('token', 'proof', 'input:attempt', '');
  expect(await service.complete('token', 'proof', 'attempt', '{"result":{"clip":"value"}}')).toEqual({
    accepted: true,
  });
  expect(auth.authenticate).toHaveBeenLastCalledWith('token', 'proof', 'result:attempt', '{"result":{"clip":"value"}}');
  expect(broker.complete).toHaveBeenCalledWith(
    grant,
    'attempt',
    { clip: 'value' },
    expect.any(Function),
    4 * 1024 * 1024,
  );
});
it('rejects stale input and malformed/nonfinite/oversized result envelopes', async () => {
  broker.input.mockResolvedValue(undefined);
  await expect(service.input('token', 'proof', 'attempt')).rejects.toThrow('desktop_lease_invalid');
  for (const payload of [
    '{"result":{"x":1e999}}',
    '{"result":[],"extra":1}',
    '{"result":{"x":"' + 'a'.repeat(4 * 1024 * 1024) + '"}}',
  ])
    await expect(service.complete('token', 'proof', 'attempt', payload)).rejects.toThrow();
  expect(broker.complete).not.toHaveBeenCalled();
});
it('requires signed bounded heartbeat/failure/renewal/revocation operations', async () => {
  broker.heartbeatLease.mockResolvedValue(new Date('2026-10-15T21:00:00Z'));
  broker.fail.mockResolvedValue(false);
  sessions.revoke.mockResolvedValue(true);
  expect(await service.heartbeat('token', 'proof', '{"id":"445bc2b6-f4cd-439e-b8bb-7e84d7ee0550"}')).toEqual({
    accepted: true,
    expiresAt: '2026-10-15T21:00:00.000Z',
  });
  expect(await service.fail('token', 'proof', 'attempt', '{"code":"inference-failed"}')).toEqual({ accepted: false });
  expect(auth.authenticate).toHaveBeenLastCalledWith('token', 'proof', 'fail:attempt', '{"code":"inference-failed"}');
  await expect(service.fail('token', 'proof', 'attempt', '{"code":"run-shell"}')).rejects.toThrow();
  expect(await service.revoke('token', 'proof')).toEqual({ accepted: true });
  expect(auth.authenticate).toHaveBeenLastCalledWith('token', 'proof', 'revoke', '');
  await service.renew('token', 'proof', '{}');
  expect(auth.renew).toHaveBeenCalledWith('token', 'proof', '{}');
});
it('never invokes the broker when credential authentication fails', async () => {
  auth.authenticate.mockRejectedValue(new Error('invalid credential'));
  await expect(
    service.claim('photo-token', 'proof', '{"modelKeys":["m"],"waitMs":0}', new AbortController().signal),
  ).rejects.toThrow();
  expect(broker.claim).not.toHaveBeenCalled();
});

it('checks durable source and policy authority instead of serving raw broker input', async () => {
  const authority = { input: vi.fn().mockRejectedValue(new Error('desktop_pool_queue_changed')) };
  const guarded = new DesktopWorkerService(auth as never, broker as never, sessions as never, authority as never);
  broker.input.mockResolvedValue(Buffer.from('must not disclose'));
  // the job behind the lease ended while the desktop asked: a lost lease, not a server error
  await expect(guarded.input('token', 'proof', 'attempt')).rejects.toMatchObject({
    status: 401,
    message: 'desktop_lease_invalid',
  });
  expect(authority.input).toHaveBeenCalledWith(grant, 'attempt');
  expect(broker.input).not.toHaveBeenCalled();
  expect(warnings()).toContainEqual(
    'Desktop worker input refused (device device, attempt attempt, face:model): 401 desktop_lease_invalid (desktop_pool_queue_changed)',
  );
  authority.input.mockRejectedValue(new Error('Asset inputs changed before publication'));
  await expect(guarded.input('token', 'proof', 'attempt')).rejects.toMatchObject({ status: 401 });
  // anything that is not a lost lease stays a server error
  authority.input.mockRejectedValue(new Error('connection terminated'));
  await expect(guarded.input('token', 'proof', 'attempt')).rejects.toThrow('connection terminated');
  // so does a broken server invariant, even one named like a desktop refusal
  for (const fault of [
    'desktop_input_authority_unavailable',
    'desktop_input_authority_invalid',
    'desktop_clip_index_invalid',
  ]) {
    authority.input.mockRejectedValue(new Error(fault));
    await expect(guarded.input('token', 'proof', 'attempt')).rejects.not.toMatchObject({ status: 401 });
  }
});

describe('refusals (docs/desktop-worker-setup-protocol.md)', () => {
  it('logs a stale lease on input, heartbeat, result and fail with the device and model key', async () => {
    broker.input.mockResolvedValue(undefined);
    broker.heartbeatLease.mockResolvedValue(undefined);
    broker.complete.mockResolvedValue(false);
    broker.fail.mockResolvedValue(false);
    await expect(service.input('token', 'proof', 'attempt')).rejects.toMatchObject({ status: 401 });
    const id = '445bc2b6-f4cd-439e-b8bb-7e84d7ee0550';
    expect(await service.heartbeat('token', 'proof', `{"id":"${id}"}`)).toEqual({ accepted: false, expiresAt: null });
    expect(await service.complete('token', 'proof', 'attempt', '{"result":{}}')).toEqual({ accepted: false });
    expect(await service.fail('token', 'proof', 'attempt', '{"code":"cancelled"}')).toEqual({ accepted: false });
    expect(warnings()).toEqual([
      'Desktop worker input refused (device device, attempt attempt, face:model): 401 desktop_lease_invalid',
      `Desktop worker heartbeat refused (device device, attempt ${id}, face:model): 200 accepted:false`,
      'Desktop worker result refused (device device, attempt attempt, face:model): 200 accepted:false',
      'Desktop worker reported a failed task (device device, attempt attempt, face:model): cancelled, 200 accepted:false',
    ]);
  });

  it('logs a refused credential and a malformed payload on every endpoint', async () => {
    const { UnauthorizedException } = await import('@nestjs/common');
    await expect(service.fail('token', 'proof', 'attempt', '{"code":"run-shell"}')).rejects.toMatchObject({
      status: 400,
      message: 'desktop_worker_payload_invalid',
    });
    auth.authenticate.mockRejectedValue(new UnauthorizedException('desktop_worker_credential_invalid'));
    const signal = new AbortController().signal;
    await expect(service.claim('token', 'proof', '{"modelKeys":["m"],"waitMs":0}', signal)).rejects.toThrow();
    await expect(service.revoke('token', 'proof')).rejects.toThrow();
    // a refused credential is logged with the session its proof names, and a claim with the models it asked for
    const { ForbiddenException } = await import('@nestjs/common');
    const named = Buffer.from(
      JSON.stringify({
        sessionId: '1117c1ca-0495-46e9-b579-f321520c2b1a',
        sequence: 1,
        timestamp: 1,
        signature: Buffer.alloc(64).toString('base64'),
      }),
    ).toString('base64');
    await expect(service.revoke('token', named)).rejects.toThrow();
    auth.authenticate.mockResolvedValue(grant);
    broker.claim.mockRejectedValue(new ForbiddenException('desktop_pool_policy_required'));
    await expect(service.claim('token', 'proof', '{"modelKeys":["m1","m2"],"waitMs":0}', signal)).rejects.toThrow();
    expect(warnings()).toEqual([
      'Desktop worker fail refused (device device): 400 desktop_worker_payload_invalid',
      'Desktop worker claim refused (unauthenticated): 401 desktop_worker_credential_invalid',
      'Desktop worker session revoke refused (unauthenticated): 401 desktop_worker_credential_invalid',
      'Desktop worker session revoke refused (unauthenticated, session 1117c1ca-0495-46e9-b579-f321520c2b1a): 401 desktop_worker_credential_invalid',
      'Desktop worker claim refused (device device, models m1, m2): 403 desktop_pool_policy_required',
    ]);
  });

  it('refuses an oversized or malformed result when it is submitted, with a named 400', async () => {
    broker.complete.mockRejectedValue(new Error('desktop_result_too_large'));
    await expect(service.complete('token', 'proof', 'attempt', '{"result":{}}')).rejects.toMatchObject({
      status: 400,
      message: 'desktop_result_too_large',
    });
    // the broker runs the check on the task it has locked; a wrong shape never reaches the staged result
    broker.complete.mockImplementation((_grant, _id, result, validate) => {
      validate({ modelKey: 'face:model', inputKind: 'image' }, result);
      return Promise.resolve(true);
    });
    await expect(service.complete('token', 'proof', 'attempt', '{"result":{"faces":"none"}}')).rejects.toMatchObject({
      status: 400,
      message: 'desktop_result_invalid',
    });
    expect(warnings()).toEqual([
      'Desktop worker result refused (device device, attempt attempt, face:model): 400 desktop_result_too_large',
      'Desktop worker result refused (device device, attempt attempt, face:model): 400 desktop_result_invalid',
    ]);
  });

  it('checks a result against what its model returns', () => {
    const catalogue = JSON.parse(
      readFileSync(new URL('../../resources/desktop/model-catalogue.json', import.meta.url), 'utf8'),
    );
    for (const workload of ['clip', 'face', 'ocr']) {
      const profile = catalogue.profiles.find(
        (item: { workload: string; spec: { fixtureKind: string } }) =>
          item.workload === workload && item.spec.fixtureKind === 'image',
      );
      expect(() => assertDesktopResult(profile, profile.spec.expectedOutput)).not.toThrow();
      expect(() => assertDesktopResult(profile, {})).toThrow('desktop_result_invalid');
      expect(() => assertDesktopResult(profile, { ...profile.spec.expectedOutput, extra: 1 })).toThrow(
        'desktop_result_invalid',
      );
    }
    expect(() => assertDesktopResult({ modelKey: `clip:${'0'.repeat(64)}` }, { clip: '[]' })).toThrow(
      'desktop_result_invalid',
    );
  });
});

describe('a desktop that can run several tasks at once', () => {
  const signal = new AbortController().signal;
  const claim = (slots: number) =>
    service.claim('token', 'proof', `{"modelKeys":["m"],"waitMs":0,"slots":${slots}}`, signal);
  beforeEach(() => broker.claim.mockResolvedValue(undefined));

  it('passes its free slots to the broker', async () => {
    await claim(3);
    expect(broker.claim).toHaveBeenCalledWith(grant, ['m'], 3);
  });

  it('refuses a number of slots that is not a small positive whole number', async () => {
    for (const slots of [0, -1, 1.5, 65])
      await expect(claim(slots)).rejects.toMatchObject({ status: 400, message: 'desktop_worker_payload_invalid' });
    expect(broker.claim).not.toHaveBeenCalled();
  });
});

describe('a model the server took away from this desktop', () => {
  const signal = new AbortController().signal;
  const claim = (extra: string) =>
    service.claim('token', 'proof', `{"modelKeys":["m1","m2"],"waitMs":0${extra}}`, signal);

  it('is named to a desktop that asks, at once and instead of a task', async () => {
    broker.withdrawnModels.mockResolvedValue(['m2']);
    await expect(claim(',"reportWithdrawn":true')).rejects.toMatchObject({
      status: 409,
      message: 'desktop_qualification_hold',
    });
    expect(broker.withdrawnModels).toHaveBeenCalledWith('device', ['m1', 'm2']);
    expect(broker.claim).not.toHaveBeenCalled();
    expect(warnings()).toEqual([
      'Desktop worker claim refused (device device, withdrawn m2): 409 desktop_qualification_hold',
    ]);
  });

  it('changes nothing for a desktop that does not ask, or when nothing was taken away', async () => {
    broker.claim.mockResolvedValue(undefined);
    broker.withdrawnModels.mockResolvedValue(['m2']);
    // a desktop in the field: its claim answers as it always has
    expect(await claim('')).toEqual({ task: null });
    expect(await claim(',"reportWithdrawn":false')).toEqual({ task: null });
    expect(broker.withdrawnModels).not.toHaveBeenCalled();
    broker.withdrawnModels.mockResolvedValue([]);
    expect(await claim(',"reportWithdrawn":true')).toEqual({ task: null });
    expect(broker.claim).toHaveBeenCalledTimes(3);
  });
});

describe('a desktop that keeps failing a model', () => {
  const fail = (code: string) => service.fail('token', 'proof', 'attempt', `{"code":"${code}"}`);
  beforeEach(() => {
    broker.fail.mockResolvedValue(true);
    broker.complete.mockResolvedValue(true);
    broker.withdraw.mockResolvedValue(true);
  });

  it('logs the code it gave, with the device and model key, and passes it to the broker', async () => {
    expect(await fail('input-invalid')).toEqual({ accepted: true });
    expect(broker.fail).toHaveBeenCalledWith(grant, 'attempt', 'input-invalid');
    expect(warnings()).toEqual([
      'Desktop worker reported a failed task (device device, attempt attempt, face:model): input-invalid',
    ]);
  });

  it('loses the model at the third failure in a row the database counts, and must qualify again', async () => {
    broker.countFailure.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    await fail('inference-failed');
    await fail('model-unavailable');
    expect(broker.countFailure).toHaveBeenLastCalledWith(grant, 'face:model', true);
    expect(broker.withdraw).not.toHaveBeenCalled();
    await fail('inference-failed');
    expect(broker.countFailure).toHaveBeenCalledTimes(3);
    expect(broker.countFailure).toHaveBeenLastCalledWith(grant, 'face:model', false);
    expect(broker.withdraw).toHaveBeenCalledExactlyOnceWith(grant, 'face:model');
    expect(warnings().at(-1)).toBe(
      'Desktop worker lost face:model after 3 failures in a row (device device): it must qualify again',
    );
  });

  it('counts a desktop that only ever hands work back as failing, past a few hand-backs in a while', async () => {
    // five hand-backs in the window are a person pausing; the sixth, seventh and eighth are failures
    for (const cancels of [1, 5]) {
      broker.countCancel.mockResolvedValueOnce(cancels);
      await fail('cancelled');
    }
    expect(broker.countCancel).toHaveBeenLastCalledWith(grant, 'face:model');
    expect(broker.countFailure).not.toHaveBeenCalled();
    broker.countFailure.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    // 0 is another task of a stop already counted: one stop is one hand-back past the cap too
    for (const cancels of [6, 0, 0, 7, 8]) {
      broker.countCancel.mockResolvedValueOnce(cancels);
      await fail('cancelled');
    }
    expect(broker.countFailure).toHaveBeenCalledTimes(3);
    expect(broker.withdraw).toHaveBeenCalledExactlyOnceWith(grant, 'face:model');
  });

  it('does not count a paused desktop, an unreadable photo or a stale lease', async () => {
    broker.countCancel.mockResolvedValueOnce(1);
    await fail('cancelled');
    await fail('input-invalid');
    broker.fail.mockResolvedValueOnce(false);
    await fail('inference-failed');
    expect(broker.countFailure).not.toHaveBeenCalled();
    expect(broker.withdraw).not.toHaveBeenCalled();
  });

  it('ends the run of failures with a result it got right, and not with one that was refused', async () => {
    await service.complete('token', 'proof', 'attempt', '{"result":{}}');
    expect(broker.clearFailures).toHaveBeenCalledExactlyOnceWith(grant, 'face:model');
    broker.complete.mockResolvedValue(false);
    await service.complete('token', 'proof', 'attempt', '{"result":{}}');
    expect(broker.clearFailures).toHaveBeenCalledOnce();
  });

  it('skips locking claim retries while long-polling when lock-free check reports no pending work', async () => {
    broker.claim.mockResolvedValue(undefined);
    broker.hasPendingWork.mockResolvedValue(false);
    const result = await service.claim(
      'token',
      'proof',
      '{"modelKeys":["m"],"waitMs":1200}',
      new AbortController().signal,
    );
    expect(result).toEqual({ task: null });
    expect(broker.claim).toHaveBeenCalledTimes(1);
    expect(broker.hasPendingWork).toHaveBeenCalledWith(['m']);
  });
});

it('registers ready models directly without qualification challenges', async () => {
  sessions.registerReadyModels.mockResolvedValue(['clip:visual', 'face:buffalo']);
  const payload = '{"modelKeys":["face:buffalo","clip:visual"]}';
  const result = await service.registerReady('token', 'proof', payload);
  expect(auth.authenticate).toHaveBeenCalledWith('token', 'proof', 'ready', payload);
  expect(sessions.registerReadyModels).toHaveBeenCalledWith(grant, ['face:buffalo', 'clip:visual']);
  // one read of the failure record for the whole request; nothing expired, so nothing is written
  expect(broker.readyHolds).toHaveBeenCalledExactlyOnceWith('device', ['face:buffalo', 'clip:visual']);
  expect(broker.clearExpiredWithdrawals).not.toHaveBeenCalled();
  expect(result).toEqual({ accepted: true, modelKeys: ['clip:visual', 'face:buffalo'] });
});

it('skips held or unconfigured models and admits clip vector indexes inside the readiness transaction', async () => {
  const fakeTx = {};
  const clipIndex = {
    spaceForModelKey: vi.fn((key: string) =>
      key === 'clip:admitted'
        ? { spaceKey: 'space:admitted' }
        : key === 'clip:unconfigured'
          ? { spaceKey: 'space:unconfigured' }
          : key === 'clip:failing'
            ? { spaceKey: 'space:failing' }
            : undefined,
    ),
    isClipModelConfigured: vi.fn((key: string) => Promise.resolve(key !== 'clip:unconfigured')),
    admit: vi.fn((spaceKey: string) =>
      spaceKey === 'space:failing' ? Promise.reject(new Error('index_init_failed')) : Promise.resolve(),
    ),
  };
  const guarded = new DesktopWorkerService(
    auth as never,
    broker as never,
    sessions as never,
    broker as never,
    clipIndex as never,
  );
  broker.readyHolds.mockResolvedValue({
    held: new Set(['face:held']),
    expired: new Set(['face:ready', 'clip:admitted', 'clip:failing']),
  });
  sessions.registerReadyModels.mockImplementation(
    async (
      _grant: unknown,
      keys: string[],
      _sequence: unknown,
      beforeCommit?: (tx: unknown, k: string[]) => Promise<string[]>,
    ) => (beforeCommit ? beforeCommit(fakeTx, keys) : keys),
  );
  const payload =
    '{"modelKeys":["face:held","face:ready","clip:admitted","clip:unconfigured","clip:failing","clip:unknown"]}';
  const result = await guarded.registerReady('token', 'proof', payload);
  expect(clipIndex.admit).toHaveBeenCalledWith('space:admitted', expect.objectContaining({ transaction: fakeTx }));
  expect(clipIndex.admit).toHaveBeenCalledWith('space:failing', expect.objectContaining({ transaction: fakeTx }));
  expect(clipIndex.admit).not.toHaveBeenCalledWith('space:unconfigured', expect.anything());
  // one batched clear, only for expired withdrawals of models that were granted again
  expect(broker.clearExpiredWithdrawals).toHaveBeenCalledExactlyOnceWith('device', ['face:ready', 'clip:admitted']);
  expect(result).toEqual({ accepted: true, modelKeys: ['face:ready', 'clip:admitted'] });

  // When the session is revoked before commit, beforeCommit never runs so CLIP admission does not happen.
  clipIndex.admit.mockClear();
  sessions.registerReadyModels.mockResolvedValueOnce(undefined);
  await expect(guarded.registerReady('token', 'proof', '{"modelKeys":["clip:admitted"]}')).rejects.toThrow(
    'desktop_worker_credential_invalid',
  );
  expect(clipIndex.admit).not.toHaveBeenCalled();
});

it('claims batches with inline inputs and nullable qualification fields', async () => {
  broker.claimMany.mockResolvedValue([
    {
      task: {
        id: 'task-1',
        modelKey: 'clip:visual',
        config: { clip: {} },
        configSha256: 'c1',
        inputSha256: 'i1',
        inputKind: 'image',
        deadlineAt: new Date('2026-10-15T21:00:00Z'),
      },
      attempt: {
        id: 'attempt-1',
        generation: 1,
        expiresAt: new Date('2026-10-15T20:59:00Z'),
      },
      qualificationId: null,
      workerModelKey: 'clip:visual',
      qualificationExpiresAt: null,
      resumed: false,
      inputBase64: Buffer.from('thumb').toString('base64'),
    },
  ]);
  const payload = '{"modelKeys":["clip:visual"],"waitMs":0,"maxTasks":8,"inlineInputMaxBytes":524288}';
  const result = await service.claim('token', 'proof', payload, new AbortController().signal);
  expect(broker.claimMany).toHaveBeenCalledWith(
    grant,
    ['clip:visual'],
    expect.objectContaining({ maxTasks: 8, inlineInputMaxBytes: 524_288 }),
  );
  expect(result.task).toMatchObject({
    id: 'attempt-1',
    qualificationId: 'attempt-1',
    qualificationExpiresAt: '2026-10-15T20:59:00.000Z',
    inputBase64: Buffer.from('thumb').toString('base64'),
  });
  expect(result.tasks).toHaveLength(1);
});

it('supports v3 12 MiB binary-base64 completion, chunked artifact upload, wake-on-resume, and zero-RAM streamInput', async () => {
  const metadata = { get: vi.fn().mockResolvedValue(null), setEntry: vi.fn().mockResolvedValue(undefined) };
  const jobs = { wakeDestinationDeferrals: vi.fn().mockResolvedValue(3) };
  const v3Broker = {
    ...broker,
    notifyWork: vi.fn(),
  };
  const v3Authority = {
    ...v3Broker,
    readInput: vi.fn(),
  };
  const v3Service = new DesktopWorkerService(
    auth as never,
    v3Broker as never,
    sessions as never,
    v3Authority as never,
    undefined,
    metadata as never,
    jobs as never,
  );

  // 1. streamInput returns streamPath without buffering large files into RAM
  v3Authority.readInput.mockResolvedValue({
    streamPath: '/library/private/clip.mov',
    mimeType: 'video/quicktime',
    bytes: 500_000_000,
  });
  await expect(v3Service.streamInput('token', 'proof', 'attempt')).resolves.toEqual({
    streamPath: '/library/private/clip.mov',
    mimeType: 'video/quicktime',
    bytes: 500_000_000,
  });

  // 2. v3 complete allows > 4 MiB up to 12 MiB envelopes (for <= 8 MiB base64 binary outputs)
  metadata.get.mockResolvedValueOnce({ devices: { [grant.deviceId]: { protocolVersion: 3 } } });
  v3Broker.attemptModelKey.mockResolvedValue('inpaint:' + 'a'.repeat(64));
  v3Broker.complete.mockResolvedValue(true);
  const largeBase64 = Buffer.alloc(4_500_000, 9).toString('base64');
  const sha = createHash('sha256').update(Buffer.from(largeBase64, 'base64')).digest('hex');
  const completePayload = JSON.stringify({
    resultKind: 'binary-base64',
    resultSha256: sha,
    resultBytes: 4_500_000,
    result: { base64: largeBase64, sha256: sha, bytes: 4_500_000 },
  });
  await expect(v3Service.complete('token', 'proof', 'attempt', completePayload)).resolves.toEqual({ accepted: true });
  expect(v3Broker.complete).toHaveBeenCalledWith(
    grant,
    'attempt',
    expect.any(Object),
    expect.any(Function),
    12 * 1024 * 1024,
  );

  // 3. uploadArtifact verifies SHA-256 and records chunk idempotently
  const chunk = Buffer.from('restored-chunk-bytes');
  const chunkSha = createHash('sha256').update(chunk).digest('hex');
  const artifactId = '33333333-3333-4333-8333-333333333333';
  await expect(
    v3Service.uploadArtifact(
      'token',
      'proof',
      'attempt',
      0,
      { sha256: chunkSha, bytes: chunk.length, artifactId },
      chunk,
    ),
  ).resolves.toEqual({
    accepted: true,
    artifactId,
    sequence: 0,
    sha256: chunkSha,
    bytes: chunk.length,
  });
  await expect(
    v3Service.uploadArtifact(
      'token',
      'proof',
      'attempt',
      0,
      { sha256: '0'.repeat(64), bytes: chunk.length, artifactId },
      chunk,
    ),
  ).rejects.toThrow('desktop_artifact_digest_mismatch');

  // 4. resume triggers notifyWork + wakeDestinationDeferrals
  await expect(v3Service.resume('token', 'proof', '{"modelKeys":["clip:a"]}')).resolves.toEqual({ accepted: true });
  expect(v3Broker.notifyWork).toHaveBeenCalled();
  expect(jobs.wakeDestinationDeferrals).toHaveBeenCalled();
});

describe('render admission (FL-2197)', () => {
  const deviceId = '11111111-1111-4111-8111-111111111111';
  const renderWorkerId = '0199a000-0000-7000-8000-000000000001';
  const metadata = { get: vi.fn(), setEntry: vi.fn() };
  const renderWorkers = {
    createWorker: vi.fn(),
    getWorker: vi.fn(),
    updateWorker: vi.fn(),
    setEnrolmentSecret: vi.fn(),
    recordAudit: vi.fn(),
  };
  const profile = {
    name: 'Office PC',
    kinds: ['studio_export'],
    engineDigest: STUDIO_ENGINE_REVISION,
    maxConcurrentOperations: 1,
    gpuWorkingBudgetApproval: { desktop: 'frameleaf-paired-desktop-v1', deviceId },
  };
  const unlimited = { maxWallClockMs: null, maxOutputBytes: null, gpuMemoryBytes: null };
  const current = JSON.stringify({ studioEngine: STUDIO_ENGINE_REVISION });
  let admit: (payload: string) => Promise<unknown>;

  const linked = (worker: Record<string, unknown>) => {
    const row = { id: renderWorkerId, destination: 'lan', ...worker };
    metadata.get.mockResolvedValue({ devices: { [deviceId]: { renderWorkerId } } });
    renderWorkers.getWorker.mockResolvedValue(row);
    return row;
  };

  beforeEach(() => {
    auth.authenticate.mockResolvedValue({ ...grant, deviceId });
    sessions.deviceName.mockResolvedValue('Office PC');
    metadata.get.mockResolvedValue(null);
    renderWorkers.createWorker.mockResolvedValue({ id: renderWorkerId, destination: 'lan' });
    renderWorkers.updateWorker.mockImplementation((id, patch) => Promise.resolve({ id, destination: 'lan', ...patch }));
    renderWorkers.setEnrolmentSecret.mockResolvedValue(true);
    const sut = new DesktopWorkerService(
      auth as never,
      broker as never,
      sessions as never,
      broker as never,
      undefined,
      metadata as never,
      undefined,
      renderWorkers as never,
    );
    admit = (payload) => sut.renderAdmission('token', 'proof', payload);
  });

  it('enrols a paired desktop to render exports without asking anyone', async () => {
    const admitted = await admit(current);
    expect(admitted).toEqual({
      renderWorkerId,
      enrollmentSecret: expect.stringMatching(/^[a-f0-9]{64}$/),
      destination: 'lan',
      kinds: ['studio_export'],
    });
    const { enrollmentSecret } = admitted as { enrollmentSecret: string };
    expect(renderWorkers.createWorker).toHaveBeenCalledWith({
      ...profile,
      ...unlimited,
      destination: 'lan',
      enrolmentSecret: createHash('sha256').update(enrollmentSecret).digest(),
    });
    expect(metadata.setEntry).toHaveBeenCalledWith(
      'frameleaf-desktop-render-link',
      'devices',
      deviceId,
      expect.objectContaining({ renderWorkerId }),
    );
    expect(renderWorkers.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: renderWorkerId, event: 'enrolled' }),
    );
  });

  it('upgrades the unapproved worker an older server made, in place', async () => {
    linked({ kinds: ['restoration', 'quick_edit'], engineDigest: null, gpuWorkingBudgetApproval: null });
    await expect(admit(current)).resolves.toMatchObject({ renderWorkerId });
    expect(renderWorkers.updateWorker).toHaveBeenCalledWith(renderWorkerId, { ...profile, ...unlimited });
    expect(renderWorkers.setEnrolmentSecret).toHaveBeenCalledWith(renderWorkerId, expect.any(Buffer));
    expect(renderWorkers.createWorker).not.toHaveBeenCalled();
  });

  it('keeps the limits an administrator set on a desktop that is already enrolled', async () => {
    linked(profile);
    await expect(admit(current)).resolves.toMatchObject({ renderWorkerId });
    expect(renderWorkers.updateWorker).toHaveBeenCalledWith(renderWorkerId, profile);
    expect(renderWorkers.recordAudit).not.toHaveBeenCalled();
  });

  it('leaves a worker that was revoked revoked', async () => {
    linked({ ...profile, status: 'revoked' });
    renderWorkers.updateWorker.mockResolvedValue(undefined);
    await expect(admit(current)).rejects.toThrow('desktop_render_unavailable');
    expect(renderWorkers.createWorker).not.toHaveBeenCalled();
    expect(renderWorkers.setEnrolmentSecret).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'names no engine', payload: '{"capabilities":["render"]}', code: 'desktop_render_unavailable' },
    { name: 'sends nothing', payload: '', code: 'desktop_render_unavailable' },
    { name: 'runs another engine', payload: '{"studioEngine":"older"}', code: 'desktop_render_engine_mismatch' },
  ])('gives nothing to a desktop that $name', async ({ payload, code }) => {
    linked({ gpuWorkingBudgetApproval: null });
    await expect(admit(payload)).rejects.toMatchObject({ status: 403, message: code });
    expect(renderWorkers.createWorker).not.toHaveBeenCalled();
    expect(renderWorkers.updateWorker).not.toHaveBeenCalled();
    expect(renderWorkers.setEnrolmentSecret).not.toHaveBeenCalled();
    expect(metadata.setEntry).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });
});

describe('FL-2189 desktop GPU memory policy', () => {
  const gib = 1024 ** 3;
  // An 8 GiB AMD card on Vulkan in a PC with 32 GiB of RAM.
  const vulkanPc = {
    schemaVersion: 1,
    platform: 'windows',
    architecture: 'x86_64',
    cpuCores: 16,
    systemMemoryBytes: 32 * gib,
    unifiedMemoryBytes: null,
    gpus: [
      {
        vendor: 'amd',
        name: 'Radeon RX 7600',
        vramBytes: 8 * gib,
        integrated: false,
        driverVersion: null,
        backend: 'vulkan',
      },
    ],
    installedEngines: [],
    proGpuPack: { available: false, installed: false, backend: null, version: null, error: null },
    hardwareEncoders: [],
    reportedAt: '2026-12-18T00:00:00.000Z',
  };
  const profilesByKey = loadDesktopV3ModelProfilesByKey();
  const keyWhere = (match: (profiles: readonly { spec: { provider: string; minMemoryBytes: number } }[]) => boolean) =>
    profilesByKey.entries().find(([, profiles]) => match(profiles))![0];

  it('ready holds each model to the budget of its own provider, as inventory does', async () => {
    // A CPU-only model bigger than the card's 8 GiB but within 75% of RAM (24 GiB): inventory approves it.
    const cpuModel = keyWhere(
      (profiles) =>
        profiles.every((profile) => profile.spec.provider === 'CPUExecutionProvider') &&
        profiles.some((profile) => profile.spec.minMemoryBytes > 8 * gib && profile.spec.minMemoryBytes <= 24 * gib),
    );
    // A model too big for every provider on this computer.
    const hugeModel = keyWhere((profiles) => profiles.every((profile) => profile.spec.minMemoryBytes > 24 * gib));
    sessions.registerReadyModels.mockImplementation((_grant: unknown, keys: string[]) => Promise.resolve(keys));
    const result = await service.registerReady(
      'token',
      'proof',
      JSON.stringify({ modelKeys: [cpuModel, hugeModel], hardwareProfile: vulkanPc }),
    );
    expect(result.modelKeys).toEqual([cpuModel]);
    expect(warnings().some((message) => message.includes(hugeModel))).toBe(true);
  });

  it('keeps the stored hardware profile when resume sends a malformed one, without failing', async () => {
    const mergeEntry = vi.fn().mockResolvedValue(true);
    const withMetadata = new DesktopWorkerService(
      auth as never,
      broker as never,
      sessions as never,
      broker as never,
      undefined,
      { mergeEntry, get: vi.fn() } as never,
    );
    const broken = { ...vulkanPc, gpus: [{ ...vulkanPc.gpus[0], vramBytes: 'lots' }] };
    await expect(
      withMetadata.resume('token', 'proof', JSON.stringify({ modelKeys: ['clip:a'], hardwareProfile: broken })),
    ).resolves.toEqual({ accepted: true });
    expect(mergeEntry).toHaveBeenCalledOnce();
    expect(mergeEntry.mock.calls[0][3]).not.toHaveProperty('hardwareProfile');
    expect(warnings().some((message) => message.includes('invalid hardware profile'))).toBe(true);

    // A valid one is saved.
    mergeEntry.mockClear();
    await withMetadata.resume('token', 'proof', JSON.stringify({ protocolVersion: 3, hardwareProfile: vulkanPc }));
    expect(mergeEntry.mock.calls[0][3]).toMatchObject({ protocolVersion: 3, hardwareProfile: { cpuCores: 16 } });
  });

  it('does not fail a renewal when only the hardware profile is bad', async () => {
    auth.renew.mockResolvedValue({ sessionId: 'session' });
    const broken = { ...vulkanPc, systemMemoryBytes: -1 };
    await expect(
      service.renew('token', 'proof', JSON.stringify({ protocolVersion: 3, hardwareProfile: broken })),
    ).resolves.toEqual({ sessionId: 'session' });
    // Anything else wrong still fails it, as before.
    await expect(service.renew('token', 'proof', '')).rejects.toThrow('desktop_worker_payload_invalid');
    await expect(service.renew('token', 'proof', '{"protocolVersion":9}')).rejects.toThrow();
    await expect(service.renew('token', 'proof', '{"other":true}')).rejects.toThrow();
  });

  it('FL-2380: persists Desktop-reported workloadRates on ready and observes completed task duration', async () => {
    const mergeEntry = vi.fn().mockResolvedValue(true);
    const withMetadata = new DesktopWorkerService(
      auth as never,
      broker as never,
      sessions as never,
      broker as never,
      undefined,
      { mergeEntry, get: vi.fn() } as never,
    );
    sessions.registerReadyModels.mockResolvedValue(['clip:a']);
    const withRates = { ...vulkanPc, workloadRates: { clip: 11_200, face: 7400 } };
    await expect(
      withMetadata.registerReady(
        'token',
        'proof',
        JSON.stringify({ modelKeys: ['clip:a'], protocolVersion: 3, hardwareProfile: withRates }),
      ),
    ).resolves.toEqual({ accepted: true, modelKeys: ['clip:a'] });
    expect(mergeEntry).toHaveBeenCalledWith(
      'frameleaf-desktop-telemetry',
      'devices',
      grant.deviceId,
      expect.objectContaining({
        workloadRates: { clip: 11_200, face: 7400 },
      }),
    );

    mergeEntry.mockClear();
    broker.attemptTaskInfo = vi.fn().mockResolvedValue({
      taskId: 'task-1',
      modelKey: 'clip:deadbeef',
      inputKind: 'image',
      createdAt: new Date(Date.now() - 400),
    });
    broker.complete.mockResolvedValue(true);
    await expect(
      withMetadata.complete('token', 'proof', 'attempt-1', JSON.stringify({ result: { embedding: [0.1] } })),
    ).resolves.toEqual({ accepted: true });
    expect(mergeEntry).toHaveBeenCalledWith(
      'frameleaf-desktop-telemetry',
      'devices',
      grant.deviceId,
      expect.objectContaining({
        observedWorkloadRates: expect.objectContaining({
          clip: expect.any(Number),
          'clip:deadbeef': expect.any(Number),
        }),
      }),
    );
  });
});

describe('pending', () => {
  it('signs as "pending" and returns the counts the broker finds for the ready keys', async () => {
    broker.pendingCounts.mockResolvedValue({ 'clip:a': 3 });
    const payload = '{"modelKeys":["clip:a","face:b"],"protocolVersion":3}';
    await expect(service.pending('token', 'proof', payload)).resolves.toEqual({ pending: { 'clip:a': 3 } });
    expect(auth.authenticate).toHaveBeenCalledWith('token', 'proof', 'pending', payload);
    expect(broker.pendingCounts).toHaveBeenCalledWith(grant, ['clip:a', 'face:b'], 3);
  });

  it('rejects empty, oversized and unknown payloads without counting', async () => {
    const tooMany = JSON.stringify({ modelKeys: Array.from({ length: 129 }, (_, index) => `clip:${index}`) });
    for (const payload of ['{"modelKeys":[]}', tooMany, '{"modelKeys":["clip:a"],"waitMs":0}', 'not json']) {
      await expect(service.pending('token', 'proof', payload)).rejects.toThrow();
    }
    expect(broker.pendingCounts).not.toHaveBeenCalled();
  });
});
