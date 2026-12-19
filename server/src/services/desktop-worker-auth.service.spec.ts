import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { desktopSessionMessage, desktopWorkerMessage } from 'src/dtos/desktop-worker.dto.js';
import { DesktopWorkerAuthService } from 'src/services/desktop-worker-auth.service.js';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const deviceId = '445bc2b6-f4cd-439e-b8bb-7e84d7ee0550';
const sessionId = '1117c1ca-0495-46e9-b579-f321520c2b1a';
const auth = { user: { id: 'account', isAdmin: true }, session: { id: 'photo-session' } } as never;
const repository = {
  device: vi.fn(),
  issue: vi.fn(),
  session: vi.fn(),
  consume: vi.fn(),
  rotate: vi.fn(),
  allowed: vi.fn(),
  identity: vi.fn(),
  policyOff: vi.fn(),
};
const metadata = { get: vi.fn().mockResolvedValue({ id: 'server' }) };
let service: DesktopWorkerAuthService;
const token = 'a'.repeat(64);
const initial = () => {
  const request = { deviceId, requestId: 'd621bd72-ad35-4199-95ab-76300756a38e', timestamp: Date.now(), signature: '' };
  request.signature = sign(
    null,
    Buffer.from(desktopSessionMessage('server', 'account', request)),
    keys.privateKey,
  ).toString('base64');
  return request;
};
const proof = (operation = 'claim', payload = '{}') => {
  const request = { sessionId, sequence: 1, timestamp: Date.now(), signature: '' };
  request.signature = sign(
    null,
    Buffer.from(desktopWorkerMessage('server', 7, token, request, operation, payload)),
    keys.privateKey,
  ).toString('base64');
  return Buffer.from(JSON.stringify(request)).toString('base64');
};
beforeEach(() => {
  vi.clearAllMocks();
  repository.device.mockResolvedValue({ id: deviceId, publicKey, authorizationEpoch: 7 });
  repository.allowed.mockResolvedValue(true);
  repository.identity.mockResolvedValue({ publicKey });
  repository.policyOff.mockResolvedValue(undefined);
  repository.issue.mockImplementation(() =>
    Promise.resolve({
      id: sessionId,
      deviceId,
      authorizationEpoch: 7,
      expiresAt: new Date(Date.now() + 3_600_000),
      modelKeys: [],
    }),
  );
  repository.session.mockResolvedValue({ id: sessionId, publicKey, authorizationEpoch: 7 });
  repository.consume.mockResolvedValue({
    sessionId,
    deviceId,
    authorizationEpoch: 7,
    credentialHash: createHash('sha256').update(token).digest(),
  });
  service = new DesktopWorkerAuthService(repository as never, metadata as never);
});
it('requires an admitted device, photo session and possession of the installation key for initial issuance', async () => {
  const result = await service.issue(auth, initial());
  expect(result).toMatchObject({ sessionId, authorizationEpoch: 7, modelKeys: [], scopes: ['library-inference'] });
  expect(result.workerToken).toMatch(/^[a-f0-9]{64}$/);
  expect(repository.issue.mock.calls[0][0].tokenHash).not.toEqual(Buffer.from(result.workerToken));
  repository.device.mockResolvedValueOnce(undefined);
  await expect(
    service.issue({ user: { id: 'account', isAdmin: false }, session: {} } as never, initial()),
  ).rejects.toThrow();
  await expect(
    service.issue({ user: { id: 'account', isAdmin: true }, apiKey: {} } as never, initial()),
  ).rejects.toThrow();
});
it('issues only inference scope to a policy-admitted member device', async () => {
  const member = { user: { id: 'account', isAdmin: false }, session: { id: 'photo-session' } } as never;
  expect(await service.issue(member, initial())).toMatchObject({ scopes: ['library-inference'], modelKeys: [] });
  expect(repository.device).toHaveBeenCalledWith('account', deviceId);
});
it('rejects cross-server, cross-account and changed-device issuance proofs', async () => {
  await expect(service.issue(auth, { ...initial(), deviceId: sessionId })).rejects.toThrow();
  await expect(
    service.issue({ user: { id: 'different', isAdmin: true }, session: {} } as never, initial()),
  ).rejects.toThrow();
  const request = initial();
  request.signature = sign(
    null,
    Buffer.from(desktopSessionMessage('different-server', 'account', request)),
    keys.privateKey,
  ).toString('base64');
  await expect(service.issue(auth, request)).rejects.toThrow();
});
it('requires both the worker token and a proof bound to the exact operation and payload', async () => {
  expect(await service.authenticate('Bearer ' + token, proof(), 'claim', '{}')).toMatchObject({ deviceId, sessionId });
  await expect(service.authenticate('Bearer ' + token, proof(), 'heartbeat', '{}')).rejects.toThrow();
  await expect(service.authenticate('Bearer ' + token, proof(), 'claim', '{"changed":true}')).rejects.toThrow();
  await expect(service.authenticate('Bearer ' + 'b'.repeat(64), proof(), 'claim', '{}')).rejects.toThrow();
});
it('rejects expired proof timestamps and malformed or replayed requests', async () => {
  const request = initial();
  request.timestamp -= 180_000;
  request.signature = sign(
    null,
    Buffer.from(desktopSessionMessage('server', 'account', request)),
    keys.privateKey,
  ).toString('base64');
  await expect(service.issue(auth, request)).rejects.toThrow();
  await expect(service.authenticate('Bearer ' + token, '!bad base64!', 'claim', '{}')).rejects.toThrow();
  repository.consume.mockResolvedValue(undefined);
  await expect(service.authenticate('Bearer ' + token, proof(), 'claim', '{}')).rejects.toThrow();
});
it('never authenticates a photo session as a worker session and does not consume a failed signature', async () => {
  await expect(service.authenticate('Bearer photo-token', proof(), 'claim', '{}')).rejects.toThrow();
  await expect(service.authenticate('Bearer ' + token, proof('input:other'), 'claim', '{}')).rejects.toThrow();
  expect(repository.consume).not.toHaveBeenCalled();
});

it('answers 403 desktop_pool_policy_required wherever Desktop AI processing is off for the account', async () => {
  repository.allowed.mockResolvedValue(false);
  await expect(service.issue(auth, initial())).rejects.toMatchObject({
    status: 403,
    message: 'desktop_pool_policy_required',
  });
  expect(repository.device).not.toHaveBeenCalled();
  expect(repository.issue).not.toHaveBeenCalled();
  // only a request this account's own computer signed is told so: a bad signature learns nothing
  const forged = initial();
  forged.signature = Buffer.alloc(64, 1).toString('base64');
  await expect(service.issue(auth, forged)).rejects.toMatchObject({
    status: 401,
    message: 'desktop_worker_credential_invalid',
  });
  repository.identity.mockResolvedValueOnce(undefined);
  await expect(service.issue(auth, initial())).rejects.toMatchObject({
    status: 401,
    message: 'desktop_worker_credential_invalid',
  });
  expect(repository.allowed).toHaveBeenCalledTimes(1);
  // a worker credential of an account whose approval was turned off afterwards
  repository.session.mockResolvedValue(undefined);
  repository.policyOff.mockResolvedValue({ deviceId, publicKey, authorizationEpoch: 7 });
  await expect(service.authenticate('Bearer ' + token, proof(), 'claim', '{}')).rejects.toMatchObject({
    status: 403,
    message: 'desktop_pool_policy_required',
  });
  // only to a caller that proves it holds the installation key: a bad proof learns nothing about the account
  await expect(service.authenticate('Bearer ' + token, proof('heartbeat'), 'claim', '{}')).rejects.toMatchObject({
    status: 401,
    message: 'desktop_worker_credential_invalid',
  });
  expect(repository.consume).not.toHaveBeenCalled();
  // any other credential that does not authenticate is still an invalid credential
  repository.policyOff.mockResolvedValue(undefined);
  await expect(service.authenticate('Bearer ' + token, proof(), 'claim', '{}')).rejects.toMatchObject({
    status: 401,
    message: 'desktop_worker_credential_invalid',
  });
});

it('names a proof whose timestamp is off by more than two minutes, so a wrong clock is not read as a refused computer', async () => {
  const request = initial();
  request.timestamp -= 180_000;
  request.signature = sign(
    null,
    Buffer.from(desktopSessionMessage('server', 'account', request)),
    keys.privateKey,
  ).toString('base64');
  await expect(service.issue(auth, request)).rejects.toMatchObject({ status: 401, message: 'desktop_proof_expired' });
  // an unknown device is still a refused device, whatever its clock says
  repository.identity.mockResolvedValueOnce(undefined);
  await expect(service.issue(auth, request)).rejects.toMatchObject({
    status: 401,
    message: 'desktop_worker_credential_invalid',
  });
  const late = { sessionId, sequence: 1, timestamp: Date.now() + 180_000, signature: '' };
  late.signature = sign(
    null,
    Buffer.from(desktopWorkerMessage('server', 7, token, late, 'claim', '{}')),
    keys.privateKey,
  ).toString('base64');
  await expect(
    service.authenticate('Bearer ' + token, Buffer.from(JSON.stringify(late)).toString('base64'), 'claim', '{}'),
  ).rejects.toMatchObject({ status: 401, message: 'desktop_proof_expired' });
});

it('matches the native UTF-8 request-signing protocol fixture', () => {
  expect(
    desktopWorkerMessage(
      'server',
      3,
      'token',
      { sessionId: 'session', sequence: 2, timestamp: 100, signature: '' },
      'claim',
      '{"name":"été"}',
    ),
  ).toBe(
    'frameleaf-desktop/request/v1\nserver\nsession\n3\n2\n100\nclaim\n8c30d66008a6ca268ddecf90c9bd57efe675508f1121bfe0fa49d6a22b8f0f14\n3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0',
  );
});

it('forwards the loaded worker grant to consume so it does not repeat the session join', async () => {
  const credentialHash = createHash('sha256').update(token).digest();
  repository.session.mockResolvedValueOnce({
    id: sessionId,
    deviceId,
    publicKey,
    authorizationEpoch: 7,
    tokenHash: credentialHash,
  });
  await service.authenticate('Bearer ' + token, proof(), 'claim', '{}');
  expect(repository.consume).toHaveBeenCalledWith(sessionId, credentialHash, 1, {
    deviceId,
    sessionId,
    authorizationEpoch: 7,
    credentialHash,
  });
});

it('verifies a pending proof the same way as claim, sequence included', async () => {
  const payload = '{"modelKeys":["clip:a"],"protocolVersion":3}';
  expect(await service.authenticate('Bearer ' + token, proof('pending', payload), 'pending', payload)).toMatchObject({
    deviceId,
    sessionId,
  });
  expect(repository.consume).toHaveBeenCalledWith(sessionId, expect.any(Buffer), 1, undefined);
  // a proof made for another operation does not open it
  await expect(service.authenticate('Bearer ' + token, proof('claim', payload), 'pending', payload)).rejects.toThrow();
});

it('FL-2189: renews with a malformed hardware profile but keeps the stored one', async () => {
  const mergeEntry = vi.fn().mockResolvedValue(true);
  const withTelemetry = new DesktopWorkerAuthService(repository as never, { ...metadata, mergeEntry } as never);
  repository.rotate.mockResolvedValue({
    id: sessionId,
    authorizationEpoch: 7,
    expiresAt: new Date(Date.now() + 3_600_000),
    modelKeys: [],
  });
  const payload = JSON.stringify({ protocolVersion: 3, hardwareProfile: { platform: 'macos', cpuCores: 'many' } });
  await expect(withTelemetry.renew('Bearer ' + token, proof('renew', payload), payload)).resolves.toMatchObject({
    sessionId,
    protocolVersion: 3,
  });
  expect(mergeEntry).toHaveBeenCalledOnce();
  expect(mergeEntry.mock.calls[0][3]).toMatchObject({ protocolVersion: 3 });
  expect(mergeEntry.mock.calls[0][3]).not.toHaveProperty('hardwareProfile');
});
