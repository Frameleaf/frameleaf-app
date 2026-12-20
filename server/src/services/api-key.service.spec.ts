import * as nestCommon from '@nestjs/common';
import * as enumMod from 'src/enum.js';
import * as apiKeyServiceMod from 'src/services/api-key.service.js';
import * as apiKeyFactoryMod from 'test/factories/api-key.factory.js';
import * as authFactoryMod from 'test/factories/auth.factory.js';
import * as sessionFactoryMod from 'test/factories/session.factory.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { type ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

const { BadRequestException, ForbiddenException } = nestCommon;
const { Permission } = enumMod;
const { ApiKeyService } = apiKeyServiceMod;
const { ApiKeyFactory } = apiKeyFactoryMod;
const { AuthFactory } = authFactoryMod;
const { SessionFactory } = sessionFactoryMod;
const { newUuid } = smallFactoryMod;
describe('ApiKeyService', runApiKeyServiceSpecs);
function runApiKeyServiceSpecs() {
  let sut!: InstanceType<typeof ApiKeyService>;
  let mocks!: ServiceMocks;
  beforeEach(resetApiKeyMocks);
  function resetApiKeyMocks() {
    const harness = newTestService(ApiKeyService);
    sut = harness.sut;
    mocks = harness.mocks;
    mocks.apiKey.getSignedInClients.mockResolvedValue({});
  }
  describe('getAll (usage & sign-in metadata)', () => {
    it('says when each key was last used (FL-367)', async () => {
      const auth = AuthFactory.create();
      const used = ApiKeyFactory.create({ userId: auth.user.id });
      const never = ApiKeyFactory.create({ userId: auth.user.id });
      mocks.apiKey.getByUserId.mockResolvedValue([used, never]);
      mocks.systemMetadata.get.mockResolvedValue({ [used.id]: '2026-10-20T10:00:00.000Z' });

      const keys = await sut.getAll(auth);

      expect(keys.map((key) => key.lastUsedAt)).toEqual(['2026-10-20T10:00:00.000Z', null]);
    });

    it('marks the access Save to Frameleaf added by signing in (FL-655)', async () => {
      const auth = AuthFactory.create();
      const extension = ApiKeyFactory.create({ userId: auth.user.id, name: 'Save to Frameleaf · Chrome' });
      const byHand = ApiKeyFactory.create({ userId: auth.user.id });
      mocks.apiKey.getByUserId.mockResolvedValue([extension, byHand]);
      mocks.apiKey.getSignedInClients.mockResolvedValue({ [extension.id]: 'chrome' });

      const keys = await sut.getAll(auth);

      expect(keys.map((key) => key.signedInFrom)).toEqual(['chrome', null]);
      expect(mocks.apiKey.getSignedInClients).toHaveBeenCalledWith(auth.user.id);
    });
  });

  describe('an access added by signing in (FL-655)', runSignedInClientSpecs);
  function runSignedInClientSpecs() {
    it('has no value to replace', async () => {
      const auth = AuthFactory.create();
      const apiKey = ApiKeyFactory.create({ userId: auth.user.id });
      mocks.apiKey.getById.mockResolvedValue(apiKey);
      mocks.apiKey.getSignedInClients.mockResolvedValue({ [apiKey.id]: 'edge' });

      await expect(sut.rotate(auth, apiKey.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.apiKey.update).not.toHaveBeenCalled();
    });

    it('has no permissions to change', async () => {
      const auth = AuthFactory.create();
      const apiKey = ApiKeyFactory.create({ userId: auth.user.id });
      mocks.apiKey.getById.mockResolvedValue(apiKey);
      mocks.apiKey.getSignedInClients.mockResolvedValue({ [apiKey.id]: 'chrome' });

      await expect(sut.update(auth, apiKey.id, { permissions: [Permission.All] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.apiKey.update).not.toHaveBeenCalled();
    });

    it('can still be removed', async () => {
      const auth = AuthFactory.create();
      const apiKey = ApiKeyFactory.create({ userId: auth.user.id });
      mocks.apiKey.getById.mockResolvedValue(apiKey);
      mocks.apiKey.getSignedInClients.mockResolvedValue({ [apiKey.id]: 'chrome' });
      mocks.apiKey.delete.mockResolvedValue();

      await sut.delete(auth, apiKey.id);

      expect(mocks.apiKey.delete).toHaveBeenCalledWith(auth.user.id, apiKey.id);
    });
  }

  const ctx = () => ({ service: sut, deps: mocks });
  registerApiKeyGroup('create', buildApiKeyCreateCases(ctx));
  registerApiKeyGroup('update', buildApiKeyUpdateCases(ctx));
  registerApiKeyGroup('rotate', buildApiKeyRotateCases(ctx));
  registerApiKeyGroup('delete', buildApiKeyDeleteCases(ctx));
  registerApiKeyGroup('getMine', buildApiKeyGetMineCases(ctx));
  registerApiKeyGroup('design permissions', buildApiKeyDesignCases(ctx));
  registerApiKeyGroup('getById and getAll', buildApiKeyLookupCases(ctx));
}

type ApiKeyCtx = () => { service: InstanceType<typeof ApiKeyService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

function registerApiKeyGroup(title: string, entries: SpecEntry[]) {
  describe(title, registerEntries);
  function registerEntries() {
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function buildApiKeyCreateCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'hashes the generated secret, stores the key, and logs a secret-free account event',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id, permissions: [Permission.All] });
        const rawSecret = 'generated-token-value';
        deps.crypto.randomBytesAsText.mockReturnValue(rawSecret);
        deps.apiKey.create.mockResolvedValue(record);
        await service.create(principal, { name: record.name, permissions: record.permissions });
        expect(deps.apiKey.create).toHaveBeenCalledWith({
          key: Buffer.from(`${rawSecret} (hashed)`),
          name: record.name,
          permissions: record.permissions,
          userId: record.userId,
        });
        expect(deps.crypto.randomBytesAsText).toHaveBeenCalled();
        expect(deps.crypto.hashSha256).toHaveBeenCalled();
        expect(deps.accountEvent.create).toHaveBeenCalledWith(
          expect.objectContaining({ userId: principal.user.id, action: 'api-key-created', subject: record.name }),
        );
        expectNoSecretsInAccountEvents(deps.accountEvent.create, [rawSecret]);
      },
    ],
    [
      'falls back to a default label when name is omitted',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        const rawSecret = 'unnamed-token-value';
        deps.crypto.randomBytesAsText.mockReturnValue(rawSecret);
        deps.apiKey.create.mockResolvedValue(record);
        await service.create(principal, { permissions: [Permission.All] });
        expect(deps.apiKey.create).toHaveBeenCalledWith({
          key: Buffer.from(`${rawSecret} (hashed)`),
          name: 'API Key',
          permissions: [Permission.All],
          userId: principal.user.id,
        });
        expect(deps.crypto.randomBytesAsText).toHaveBeenCalled();
        expect(deps.crypto.hashSha256).toHaveBeenCalled();
      },
    ],
    [
      'rejects creation when the calling API key lacks requested scopes',
      async () => {
        const { service } = ctx();
        const principal = AuthFactory.from()
          .apiKey({ permissions: [Permission.AssetRead] })
          .build();
        await expect(service.create(principal, { permissions: [Permission.AssetUpdate] })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      },
    ],
  ];
}

function buildApiKeyUpdateCases(ctx: ApiKeyCtx): SpecEntry[] {
  const escalations = [
    { label: 'Permission.All', requested: [Permission.All] },
    { label: 'an unheld permission', requested: [Permission.AssetCopy] },
  ];
  return [
    [
      'fails with BadRequestException when target key does not exist',
      async () => {
        const { service, deps } = ctx();
        const missingId = newUuid();
        const principal = AuthFactory.create();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(
          service.update(principal, missingId, { name: 'Renamed', permissions: [Permission.All] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.apiKey.update).not.toHaveBeenCalledWith(missingId);
      },
    ],
    [
      'updates the key name and permission set',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        const updatedName = 'Backup automation';
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.update.mockResolvedValue(record);
        await service.update(principal, record.id, { name: updatedName, permissions: [Permission.All] });
        expect(deps.apiKey.update).toHaveBeenCalledWith(principal.user.id, record.id, {
          name: updatedName,
          permissions: [Permission.All],
        });
      },
    ],
    [
      'replaces permissions with the requested subset',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        const scopes = [Permission.ActivityCreate, Permission.ActivityRead, Permission.ActivityUpdate];
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.update.mockResolvedValue(record);
        await service.update(principal, record.id, { name: record.name, permissions: scopes });
        expect(deps.apiKey.update).toHaveBeenCalledWith(principal.user.id, record.id, {
          name: record.name,
          permissions: scopes,
        });
      },
    ],
    ...escalations.map(({ label, requested }): SpecEntry => [
      `blocks API-key callers from escalating to ${label}`,
      async () => {
        const { service, deps } = ctx();
        const heldScopes = [Permission.ApiKeyCreate, Permission.ApiKeyUpdate, Permission.AssetRead];
        const principal = AuthFactory.from().apiKey({ permissions: heldScopes }).build();
        const record = ApiKeyFactory.create({ userId: principal.user.id, permissions: heldScopes });
        deps.apiKey.getById.mockResolvedValue(record);
        await expect(service.update(principal, record.id, { permissions: requested })).rejects.toThrow(
          'Cannot grant permissions you do not have',
        );
        expect(deps.apiKey.update).not.toHaveBeenCalled();
      },
    ]),
    [
      'permits API-key callers to narrow existing permissions',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.from()
          .apiKey({ permissions: [Permission.ApiKeyUpdate, Permission.AssetRead] })
          .build();
        const record = ApiKeyFactory.create({
          userId: principal.user.id,
          permissions: [Permission.AssetRead, Permission.AssetDelete],
        });
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.update.mockResolvedValue(record);
        await service.update(principal, record.id, { permissions: [Permission.AssetRead] });
        expect(deps.apiKey.update).toHaveBeenCalledWith(
          principal.user.id,
          record.id,
          expect.objectContaining({ permissions: [Permission.AssetRead] }),
        );
      },
    ],
    [
      'permits API-key callers to add scopes that the caller already possesses',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.from()
          .apiKey({ permissions: [Permission.ApiKeyUpdate, Permission.AssetRead, Permission.AssetUpdate] })
          .build();
        const record = ApiKeyFactory.create({ userId: principal.user.id, permissions: [Permission.AssetRead] });
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.update.mockResolvedValue(record);
        await service.update(principal, record.id, {
          name: record.name,
          permissions: [Permission.AssetRead, Permission.AssetUpdate],
        });
        expect(deps.apiKey.update).toHaveBeenCalledWith(
          principal.user.id,
          record.id,
          expect.objectContaining({ permissions: [Permission.AssetRead, Permission.AssetUpdate] }),
        );
      },
    ],
  ];
}

function buildApiKeyRotateCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'rejects rotation when the target key is absent',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const missingId = newUuid();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(service.rotate(principal, missingId)).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.rotate(principal, missingId)).rejects.toThrow(/^API Key not found$/);
        expect(deps.apiKey.update).not.toHaveBeenCalled();
      },
    ],
    [
      'issues and persists a fresh hashed secret',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        const rotatedSecret = 'rotated-token-value';
        deps.crypto.randomBytesAsText.mockReturnValue(rotatedSecret);
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.update.mockResolvedValue(record);
        await expect(service.rotate(principal, record.id)).resolves.toEqual(
          expect.objectContaining({ secret: rotatedSecret, apiKey: expect.objectContaining({ id: record.id }) }),
        );
        expect(deps.apiKey.update).toHaveBeenCalledWith(principal.user.id, record.id, {
          key: Buffer.from(`${rotatedSecret} (hashed)`),
        });
      },
    ],
    [
      'forbids rotating a key whose scopes exceed the caller scopes',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.from()
          .apiKey({ permissions: [Permission.ApiKeyRotate] })
          .build();
        const record = ApiKeyFactory.create({ userId: principal.user.id, permissions: [Permission.All] });
        deps.apiKey.getById.mockResolvedValue(record);
        await expect(service.rotate(principal, record.id)).rejects.toThrow(
          'Cannot rotate an API Key with permissions you do not have',
        );
        expect(deps.apiKey.update).not.toHaveBeenCalled();
      },
    ],
  ];
}

function buildApiKeyDeleteCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'fails with BadRequestException when target key is missing',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const missingId = newUuid();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(service.delete(principal, missingId)).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.apiKey.delete).not.toHaveBeenCalledWith(missingId);
      },
    ],
    [
      'removes the key, disconnects active sockets, and records an audit event',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        deps.apiKey.getById.mockResolvedValue(record);
        deps.apiKey.delete.mockResolvedValue();
        await service.delete(principal, record.id);
        expect(deps.apiKey.delete).toHaveBeenCalledWith(principal.user.id, record.id);
        expect(deps.websocket.clientDisconnect).toHaveBeenCalledWith(record.id);
        expect(deps.accountEvent.create).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'api-key-deleted', subject: record.name }),
        );
      },
    ],
  ];
}

function buildApiKeyGetMineCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'rejects session-authenticated requests with ForbiddenException',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.from().session(SessionFactory.create()).build();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(service.getMine(principal)).rejects.toBeInstanceOf(ForbiddenException);
        expect(deps.apiKey.getById).not.toHaveBeenCalled();
      },
    ],
    [
      'rejects when the authenticated API key record no longer exists',
      async () => {
        const { service, deps } = ctx();
        const record = ApiKeyFactory.create();
        const principal = AuthFactory.from().apiKey(record).build();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(service.getMine(principal)).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.apiKey.getById).toHaveBeenCalledWith(principal.user.id, record.id);
      },
    ],
    [
      'loads the key record by user and key identifier',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        deps.apiKey.getById.mockResolvedValue(record);
        await service.getById(principal, record.id);
        expect(deps.apiKey.getById).toHaveBeenCalledWith(principal.user.id, record.id);
      },
    ],
  ];
}

function buildApiKeyDesignCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'separates newer design scopes from the core permissions list',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({
          userId: principal.user.id,
          permissions: [Permission.CaptureCreate, Permission.AssetRead, Permission.CaptureCatalogRead],
        });
        deps.apiKey.getById.mockResolvedValue(record);
        await expect(service.getById(principal, record.id)).resolves.toMatchObject({
          permissions: [Permission.AssetRead],
          designPermissions: [Permission.CaptureCreate, Permission.CaptureCatalogRead],
          mediaPermissions: [],
        });
      },
    ],
  ];
}

function buildApiKeyLookupCases(ctx: ApiKeyCtx): SpecEntry[] {
  return [
    [
      'rejects getById with BadRequestException when key does not exist',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const missingId = newUuid();
        deps.apiKey.getById.mockResolvedValue(undefined);
        await expect(service.getById(principal, missingId)).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.apiKey.getById).toHaveBeenCalledWith(principal.user.id, missingId);
      },
    ],
    [
      'returns the requested key for its owner',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        deps.apiKey.getById.mockResolvedValue(record);
        await service.getById(principal, record.id);
        expect(deps.apiKey.getById).toHaveBeenCalledWith(principal.user.id, record.id);
      },
    ],
    [
      'lists every key belonging to the user',
      async () => {
        const { service, deps } = ctx();
        const principal = AuthFactory.create();
        const record = ApiKeyFactory.create({ userId: principal.user.id });
        deps.apiKey.getByUserId.mockResolvedValue([record]);
        await expect(service.getAll(principal)).resolves.toHaveLength(1);
        expect(deps.apiKey.getByUserId).toHaveBeenCalledWith(principal.user.id);
      },
    ],
  ];
}
