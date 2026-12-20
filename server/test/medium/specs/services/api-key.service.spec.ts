import { Kysely } from 'kysely';
import { Permission } from 'src/enum.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { ApiKeyService } from 'src/services/api-key.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createHarness = (database?: Kysely<DB>) =>
  newMediumService(ApiKeyService, {
    database: database ?? sharedDb,
    // SystemMetadataRepository provides the persisted last-used timestamp metadata.
    real: [ApiKeyRepository, CryptoRepository, SystemMetadataRepository],
    mock: [LoggingRepository, WebsocketRepository],
  });

const provisionOwnerAndKey = async (
  harness: ReturnType<typeof createHarness>,
  permissions: Permission[] = [Permission.All],
) => {
  const { user: owner } = await harness.ctx.newUser();
  const ownerAuth = factory.auth({ user: owner });
  const created = await harness.sut.create(ownerAuth, { permissions });
  return { owner, ownerAuth, ...created };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(ApiKeyService.name, () => {
  describe('getById', () => {
    it('denies reading an API key owned by a different user', async () => {
      const harness = createHarness();
      const { apiKey } = await provisionOwnerAndKey(harness);
      const { user: intruder } = await harness.ctx.newUser();

      await expect(harness.sut.getById(factory.auth({ user: intruder }), apiKey.id)).rejects.toThrow(
        'API Key not found',
      );
    });
  });

  describe('update', () => {
    it('denies modifying an API key owned by a different user', async () => {
      const harness = createHarness();
      const { apiKey } = await provisionOwnerAndKey(harness);
      const { user: intruder } = await harness.ctx.newUser();

      await expect(
        harness.sut.update(factory.auth({ user: intruder }), apiKey.id, { name: 'renamed-key' }),
      ).rejects.toThrow('API Key not found');
    });
  });

  describe('delete', () => {
    it('denies deleting an API key owned by a different user and leaves it intact', async () => {
      const harness = createHarness();
      const { ownerAuth, apiKey } = await provisionOwnerAndKey(harness);
      const { user: intruder } = await harness.ctx.newUser();

      await expect(harness.sut.delete(factory.auth({ user: intruder }), apiKey.id)).rejects.toThrow(
        'API Key not found',
      );
      await expect(harness.sut.getById(ownerAuth, apiKey.id)).resolves.toEqual(
        expect.objectContaining({ id: apiKey.id }),
      );
    });
  });

  describe('rotate', () => {
    it('denies rotating an API key owned by a different user', async () => {
      const harness = createHarness();
      const { apiKey } = await provisionOwnerAndKey(harness);
      const { user: intruder } = await harness.ctx.newUser();

      await expect(harness.sut.rotate(factory.auth({ user: intruder }), apiKey.id)).rejects.toThrow(
        'API Key not found',
      );
    });

    it('rejects rotation when the target key grants permissions the caller lacks', async () => {
      const harness = createHarness();
      const { owner, apiKey } = await provisionOwnerAndKey(harness, [Permission.All]);
      const restrictedAuth = factory.auth({
        user: owner,
        apiKey: { permissions: [Permission.ApiKeyRotate] },
      });

      await expect(harness.sut.rotate(restrictedAuth, apiKey.id)).rejects.toThrow(
        'Cannot rotate an API Key with permissions you do not have',
      );
    });

    it('issues a new secret hash while preserving key identity and permissions', async () => {
      const harness = createHarness();
      const keyRepo = harness.ctx.get(ApiKeyRepository);
      const cryptoRepo = harness.ctx.get(CryptoRepository);
      const { ownerAuth, apiKey, secret: originalSecret } = await provisionOwnerAndKey(harness);

      const rotationResult = await harness.sut.rotate(ownerAuth, apiKey.id);

      expect(rotationResult.secret).not.toEqual(originalSecret);
      expect(rotationResult.apiKey).toEqual(
        expect.objectContaining({
          id: apiKey.id,
          name: apiKey.name,
          permissions: [Permission.All],
        }),
      );

      await expect(keyRepo.getKey(cryptoRepo.hashSha256(originalSecret))).resolves.toBeUndefined();
      await expect(keyRepo.getKey(cryptoRepo.hashSha256(rotationResult.secret))).resolves.toEqual(
        expect.objectContaining({ id: apiKey.id }),
      );
    });
  });
});
